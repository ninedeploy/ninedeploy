import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  reconcile: vi.fn(),
  audit: vi.fn(async () => undefined),
}));

vi.mock('../../src/lib/nodeLifecycleRuntime.js', () => ({ reconcileNodeLifecycleIntents: h.reconcile }));
vi.mock('../../src/lib/audit.js', () => ({ audit: h.audit }));
vi.mock('../../src/lib/nodeLifecycleAlerts.js', () => ({ createNodeRecoveryNotifier: () => ({ held: vi.fn() }) }));

const { default: nodeLifecyclePlugin } = await import('../../src/plugins/nodeLifecycle.js');

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

describe('nodeLifecycle plugin', () => {
  afterEach(() => {
    vi.useRealTimers();
    h.reconcile.mockReset();
    h.audit.mockReset().mockResolvedValue(undefined);
  });

  it('drops stale settled audit and kernel events when app.close() aborts mid-flight (F2279)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const emitted: unknown[] = [];
    const inLookup = gate();
    const aborted = gate();
    const resumeLookup = gate();
    h.reconcile.mockImplementationOnce(async (_db: unknown, opts: { signal: AbortSignal; settled: (sid: number, action: string, id: string) => Promise<void> }) => {
      opts.signal.addEventListener('abort', () => aborted.release(), { once: true });
      await opts.settled(9, 'stop', 'cmd-2');
    });
    const app = Fastify({ logger: false });
    app.decorate('db', {
      query: {
        services: {
          findFirst: vi.fn(async () => {
            inLookup.release();
            await resumeLookup.promise;
            return { id: 9, name: 'api' };
          }),
        },
      },
    } as never);
    app.decorate('kernel', { events: { emit: (ev: string, data: unknown) => emitted.push([ev, data]) } } as never);
    await app.register(nodeLifecyclePlugin);
    await app.ready();

    vi.advanceTimersByTime(1000);
    await inLookup.promise;
    const closing = app.close();
    await aborted.promise;
    resumeLookup.release();
    await closing;

    expect(h.audit).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });
});
