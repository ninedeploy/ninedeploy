import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployments } from '@ninedeploy/db';

const pipelineMock = vi.hoisted(() => ({
  runDeployment: vi.fn(async () => undefined),
}));

vi.mock('../../src/engine/pipeline.js', () => pipelineMock);
// Queue-slot unit tests use a statement stub. CI admission and HTTP polling
// are covered with the real DB and worker in workerCi.test.ts.
vi.mock('../../src/lib/ciGate.js', () => ({
  holdForCiIfNeeded: vi.fn(async () => false), pollCiGates: vi.fn(async () => []),
}));
// R5 job gates: real DB and worker in workerCi.test.ts.
vi.mock('../../src/lib/ciDeployGate.js', () => ({
  holdForRunnerCiIfNeeded: vi.fn(async () => false), settleRunnerCiGates: vi.fn(async () => []),
}));
// Deploy freezes (G5.5) are covered with the real DB and worker in workerFreeze.test.ts.
vi.mock('../../src/lib/deployFreeze.js', () => ({
  anyDeployFreeze: vi.fn(async () => false), freezeHolding: vi.fn(async () => null), freezeLogLine: vi.fn(() => ''),
}));

const configMock = vi.hoisted(() => ({ config: { deployConcurrency: 1 } }));
vi.mock('../../src/config.js', () => configMock);

const auditMock = vi.hoisted(() => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/audit.js', () => auditMock);
// F881: the worker also holds a log writer from claim to settle (beginRun/end).
const logsMock = vi.hoisted(() => ({ logBus: { publish: vi.fn(), beginRun: vi.fn(), end: vi.fn(), on: vi.fn(), off: vi.fn() } }));
vi.mock('../../src/engine/logs.js', () => logsMock);
// r593: the boot recovery's container cleanup talks to docker — never for real.
const execMock = vi.hoisted(() => ({
  capture: vi.fn(async (_cmd: string, _args: string[]) => ''),
  run: vi.fn(async (_cmd: string, _args: string[], _opts?: unknown, _sink?: unknown) => undefined),
}));
vi.mock('../../src/lib/exec.js', () => execMock);

const {
  default: workerPlugin,
  STALE_SWEEP_EVERY_MS,
  REMOTE_INTERRUPT_GRACE_MS,
  INTERRUPTED_LOCAL_REASON,
  INTERRUPTED_REMOTE_REASON,
} = await import('../../src/plugins/worker.js');

const POLL_MS = 2000;

/** A controllable promise for gating worker runs. */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RecordedUpdate {
  table: unknown;
  status: unknown;
  whereArgs?: unknown;
}

function makeDb(opts: {
  queued: Array<{ id: number }>;
  building?: Array<Record<string, unknown>>;
  selectImpl?: () => Promise<unknown>;
  /** rowsAffected returned by the queued→building claim update (default 1 = won the claim). */
  claimRowsAffected?: number;
  /** Override the entire claim update result (e.g. undefined to simulate a missing payload). */
  claimResult?: unknown;
}) {
  const updates: RecordedUpdate[] = [];
  // The claim query runs notInArray subqueries and per-partition joins
  // through db.select too; all paths share this builder. Only outer calls
  // (cols = { id }) are counted by `outerSelect`; both query shapes are
  // awaitable (thenable) like drizzle builders.
  const outerSelect = vi.fn();
  const select = vi.fn((cols: unknown) => {
    const isOuter = cols !== undefined && 'id' in (cols as Record<string, unknown>);
    if (isOuter) outerSelect();
    const rows = isOuter ? opts.queued : (opts.building ?? []);
    const self: Record<string, unknown> = {
      // biome-ignore lint/suspicious/noThenProperty: intentional thenable — mirrors drizzle query builders.
      then: (ok: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        // Outer (candidate) queries resolve via selectImpl so tests can
        // simulate per-call results and failures; inner queries resolve rows.
        (isOuter && opts.selectImpl ? Promise.resolve().then(opts.selectImpl) : Promise.resolve(rows)).then(ok, rej),
    };
    self.from = vi.fn(() => self);
    self.innerJoin = vi.fn(() => self);
    self.where = vi.fn(() => self);
    self.orderBy = vi.fn(() => self);
    self.limit = vi.fn(opts.selectImpl ?? (async () => rows));
    return self;
  });
  const update = vi.fn((table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: (whereArgs?: unknown) => {
        updates.push({ table, status: values.status, whereArgs });
        if (values.status === 'building') {
          const result = 'claimResult' in opts ? opts.claimResult : { rowsAffected: opts.claimRowsAffected ?? 1 };
          return Promise.resolve(result);
        }
        return Promise.resolve({ rowsAffected: 1 });
      },
    }),
  }));
  return { db: { select, update } as never, select, outerSelect, update, updates };
}

async function buildApp(db: ReturnType<typeof makeDb>['db'], kernel?: unknown) {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  if (kernel) app.decorate('kernel', kernel as never);
  await app.register(workerPlugin);
  return app;
}

/** Minimal kernel stub exposing just the registry + configCenter the worker reads. */
function fakeKernel(opts: { caches: string[]; cacheName?: string; enabled?: boolean }) {
  const caches = opts.caches.map((name) => ({ name }));
  return {
    registry: {
      listBuildCaches: () => caches,
      getBuildCache: (name: string) => caches.find((c) => c.name === name),
    },
    configCenter: {
      get: async (key: string, fallback: unknown) => {
        if (key === 'plugin:build-cache:cache_name') return opts.cacheName ?? fallback;
        if (key === 'plugin:build-cache:enabled') return opts.enabled ?? fallback;
        return fallback;
      },
    },
    events: { emitCustom: () => {} },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pipelineMock.runDeployment.mockReset();
});

describe('worker plugin', () => {
  it('requeues stale `building` deployments on startup (crash recovery)', async () => {
    // Older than the 45-minute stale threshold → resumed; a fresh one is left alone.
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const { db, updates } = makeDb({ queued: [], building: [{ id: 7, startedAt: old }, { id: 8, startedAt: new Date() }] });
    const app = await buildApp(db);
    await app.close();

    const sweep = updates.find((u) => u.status === 'queued');
    expect(sweep).toBeDefined();
    expect(sweep!.table).toBe(deployments);
  });

  it('r169: re-sweeps periodically, so a row stranded by a restart resumes without another restart', async () => {
    vi.useFakeTimers();
    const building: Array<{ id: number; startedAt: Date }> = [{ id: 11, startedAt: new Date() }];
    const { db, updates } = makeDb({ queued: [], building });
    const app = await buildApp(db);
    expect(updates.find((u) => u.status === 'queued')).toBeUndefined();
    // The row ages past the 45-minute cutoff while the panel keeps running.
    vi.setSystemTime(Date.now() + 50 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(STALE_SWEEP_EVERY_MS);
    expect(updates.find((u) => u.status === 'queued')).toBeDefined();
    await app.close();
  });

  it('keeps an in-flight `building` deployment of another live worker', async () => {
    const { db, updates } = makeDb({ queued: [], building: [{ id: 9, startedAt: new Date() }] });
    const app = await buildApp(db);
    await app.close();
    expect(updates.find((u) => u.status === 'queued')).toBeUndefined();
  });

  it('immediately recovers legacy browser-owned provisioning rows', async () => {
    const { db, updates } = makeDb({
      queued: [],
      building: [{ id: 10, message: 'Provisioning template dependencies: Ghost', startedAt: new Date() }],
    });
    const app = await buildApp(db);
    await app.close();
    expect(updates.find((u) => u.status === 'queued')).toBeDefined();
  });

  it('starts anyway and warns when the startup sweep query fails', async () => {
    vi.useFakeTimers();
    const update = vi.fn((_table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () =>
          values.status === 'failed'
            ? Promise.reject(new Error('db locked'))
            : Promise.resolve({ rowsAffected: 1 }),
      }),
    }));
    const select = vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() =>
          // A col-less select (the sweep) is awaited directly and rejects.
          Promise.reject(new Error('db locked')),
        ),
        orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
      })),
    }));
    const app = Fastify({ logger: false });
    app.decorate('db', { select, update });
    const warnSpy = vi.spyOn(app.log, 'warn');
    await app.register(workerPlugin);

    expect(warnSpy).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'db locked' }) },
      'could not sweep stale building deployments',
    );
    await app.close();
  });

  it('counts local builds in the null-server partition', async () => {
    vi.useFakeTimers();
    const { db, updates } = makeDb({
      queued: [],
      building: [{ serverId: null }],
    });
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(updates.find((u) => u.status === 'building')).toBeUndefined();
    await app.close();
  });

  it('partitions concurrency by target server', async () => {
    vi.useFakeTimers();
    // Partition "1" already runs its full budget (1 building row on serverId 1);
    // the local partition (0) still has room, so its queued row is claimed.
    const { db, updates } = makeDb({
      queued: [{ id: 5, serverId: null }],
      building: [{ serverId: 1 }],
    });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    const claim = updates.find((u) => u.status === 'building');
    expect(claim).toBeDefined();
    // Sprint 4 G-01 PR-B: the worker now also forwards the active
    // `IBuildCache` + the `engine.use_buildkit` flag so the Docker
    // builder can route through `docker buildx`. The third argument
    // is an object with `useBuildKit: false` when the kernel has no
    // config center in the test app.
    const call = pipelineMock.runDeployment.mock.calls[0];
    expect(call?.[0]).toBe(db);
    expect(call?.[1]).toBe(5);
    expect(call?.[2]).toMatchObject({ useBuildKit: false });
    await app.close();
  });

  // Wiring guard (r034). The worker used to hand the pipeline
  // `listBuildCaches()[0]` unconditionally, so an operator who selected the
  // registry or S3 backend in the panel still built against the in-memory
  // LRU — the setting was accepted and silently ignored.
  // ── 0.16 T4 build placement ──
  // M2: the worker registers the build slots per build host and hands them
  // to every run; the panel's slot count is the deploy concurrency.
  it('registers the build slots (sized by the deploy concurrency for the panel) and hands them to the pipeline', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const slots = pipelineMock.runDeployment.mock.calls[0]?.[2]?.buildSlots as import('../../src/engine/buildSlots.js').BuildSlots;
    expect(typeof slots?.acquire).toBe('function');
    const release = await slots.acquire('build:panel');
    const onWait = vi.fn();
    void slots.acquire('build:panel', onWait);
    await vi.advanceTimersByTimeAsync(0);
    expect(onWait).toHaveBeenCalledWith(1);
    expect(slots.usage('build:panel')).toEqual({ active: 1, waiting: 1 });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(slots.usage('build:panel')).toEqual({ active: 1, waiting: 0 });
    await app.close();
  });
  // ── end 0.16 T4 ──

  it('forwards the build cache the operator selected, not merely the first registered', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db, fakeKernel({ caches: ['inline', 'registry', 's3'], cacheName: 's3' }));
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment.mock.calls[0]?.[2]).toMatchObject({
      buildCache: { name: 's3' },
    });
    await app.close();
  });

  it('falls back to the first registered cache when the configured name is unknown', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db, fakeKernel({ caches: ['inline', 's3'], cacheName: 'nope' }));
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment.mock.calls[0]?.[2]).toMatchObject({
      buildCache: { name: 'inline' },
    });
    await app.close();
  });

  it('passes no cache at all when the build-cache master switch is off', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db, fakeKernel({ caches: ['inline', 's3'], cacheName: 's3', enabled: false }));
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment.mock.calls[0]?.[2]).toMatchObject({ buildCache: undefined });
    await app.close();
  });

  it('degrades to no cache when the kernel has none registered', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db, fakeKernel({ caches: [] }));
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment.mock.calls[0]?.[2]).toMatchObject({ buildCache: undefined });
    await app.close();
  });

  it('falls back to the default backend when the config read rejects', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const kernel = fakeKernel({ caches: ['inline'] });
    kernel.configCenter.get = async () => {
      throw new Error('config centre down');
    };
    const app = await buildApp(db, kernel);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    // A broken config centre must not stop deployments.
    expect(pipelineMock.runDeployment.mock.calls[0]?.[2]).toMatchObject({
      useBuildKit: false,
      buildCache: { name: 'inline' },
    });
    await app.close();
  });

  it('keeps deploying when the event bus throws while publishing a cache observation', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const kernel = fakeKernel({ caches: ['inline'] });
    kernel.events.emitCustom = () => {
      throw new Error('bus exploded');
    };
    const app = await buildApp(db, kernel);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    const sink = pipelineMock.runDeployment.mock.calls[0]?.[2]?.onBuildCacheEvent as
      | ((e: unknown) => void)
      | undefined;
    expect(sink).toBeTypeOf('function');
    // The sink swallows it: observability is never a deploy dependency.
    expect(() => sink?.({ kind: 'miss', serviceId: 1, cache: 'inline', key: 'k' })).not.toThrow();
    await app.close();
  });

  it('starves a partition that exhausted its slots', async () => {
    vi.useFakeTimers();
    // Server 1 is at capacity AND the only candidate lives on server 1.
    const { db, updates } = makeDb({
      queued: [{ id: 5, serverId: 1 }],
      building: [{ serverId: 1 }],
    });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(updates.find((u) => u.status === 'building')).toBeUndefined();
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it('claims and runs a queued deployment', async () => {
    vi.useFakeTimers();
    const { db, updates } = makeDb({ queued: [{ id: 5 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    // The claim update sets status 'building'.
    const claim = updates.find((u) => u.status === 'building');
    expect(claim).toBeDefined();
    // Sprint 4 G-01 PR-B: 3rd arg is the cache flag bundle.
    const call = pipelineMock.runDeployment.mock.calls[0];
    expect(call?.[0]).toBe(db);
    expect(call?.[1]).toBe(5);
    // F881: the claimed run holds a log writer and releases it once the run settles.
    expect(logsMock.logBus.beginRun).toHaveBeenCalledWith(5);
    expect(logsMock.logBus.end).toHaveBeenCalledWith(5);
    expect(call?.[2]).toMatchObject({ useBuildKit: false });
    await app.close();
  });

  it('skips a deployment it did not win the claim for (rowsAffected 0)', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }], claimRowsAffected: 0 });

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it('skips a deployment when the claim result has no rowsAffected payload', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 5 }], claimResult: undefined });

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it('does nothing (no claim, no run) when no deployment is queued', async () => {
    vi.useFakeTimers();
    const { db, updates } = makeDb({ queued: [] });
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(updates.some((u) => u.status === 'building')).toBe(false);
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it('logs and continues when the pipeline fails', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 3 }] });
    pipelineMock.runDeployment.mockRejectedValueOnce(new Error('build failed'));
    const app = await buildApp(db);
    const errorSpy = vi.spyOn(app.log, 'error');

    await vi.advanceTimersByTimeAsync(POLL_MS);

    // r238: the run settles outside the tick, so its failure is logged as such.
    expect(errorSpy).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'build failed' }), deploymentId: 3 },
      'deployment run failed',
    );
    await app.close();
  });

  it('logs when the claim query itself fails', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({
      queued: [],
      selectImpl: async () => {
        throw new Error('query failed');
      },
    });
    const app = await buildApp(db);
    const errorSpy = vi.spyOn(app.log, 'error');

    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(errorSpy).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'query failed' }) },
      'worker tick failed',
    );
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    await app.close();
  });

  it('polls repeatedly while running', async () => {
    vi.useFakeTimers();
    const { db, outerSelect } = makeDb({ queued: [] });
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // One outer claim query per tick (the subquery does not count).
    expect(outerSelect).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('stop() clears the timer and settles even when the current run rejects', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 9 }] });
    pipelineMock.runDeployment.mockRejectedValueOnce(new Error('boom'));
    const app = await buildApp(db);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    await expect(app.worker.stop()).resolves.toBeUndefined();
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(1);

    // No further polls after stop.
    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(1);
  });

  it('guards against ticks after stop (timer already queued)', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [{ id: 1 }] });
    pipelineMock.runDeployment.mockResolvedValue(undefined);
    const app = await buildApp(db);

    // Neutralize clearTimeout so the pending timer still fires after stop().
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
    await app.worker.stop();
    await vi.advanceTimersByTimeAsync(POLL_MS); // tick fires while running === false

    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it('closes via the onClose hook', async () => {
    vi.useFakeTimers();
    const { db } = makeDb({ queued: [] });
    const app = await buildApp(db);
    await app.close();
    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
  });

  it('runs multiple concurrency slots in parallel', async () => {
    vi.useFakeTimers();
    configMock.config.deployConcurrency = 2;
    // Each slot's claim query sees a different queued deployment (outer calls
    // only — the notInArray subquery reuses db.select without the {id} cols).
    let outerCalls = 0;
    const { db } = makeDb({
      queued: [],
      selectImpl: async () => {
        outerCalls++;
        return outerCalls <= 2 ? [{ id: outerCalls, serviceId: outerCalls }] : [];
      },
    });
    // Both runs stay in flight until the test releases them.
    const gate1 = deferred();
    const gate2 = deferred();
    pipelineMock.runDeployment.mockReturnValueOnce(gate1.promise as never).mockReturnValueOnce(gate2.promise as never);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS + 1000);
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(2);
    const calls = pipelineMock.runDeployment.mock.calls;
    expect(calls[0]?.[0]).toBe(db);
    expect(calls[0]?.[1]).toBe(1);
    expect(calls[1]?.[0]).toBe(db);
    expect(calls[1]?.[1]).toBe(2);

    // Releasing both lets the slots settle and close cleanly.
    gate1.resolve();
    gate2.resolve();
    configMock.config.deployConcurrency = 1;
    await app.close();
  });

  it('r238: a long build on another server does not block local deploys at concurrency 1', async () => {
    vi.useFakeTimers();
    configMock.config.deployConcurrency = 1;
    let outerCalls = 0;
    const { db } = makeDb({
      queued: [],
      selectImpl: async () => {
        outerCalls++;
        if (outerCalls === 1) return [{ id: 1, serverId: 7, serviceId: 1 }];
        if (outerCalls === 2) return [{ id: 2, serverId: null, serviceId: 2 }];
        return [];
      },
    });
    const remote = deferred();
    pipelineMock.runDeployment.mockReturnValueOnce(remote.promise as never).mockResolvedValue(undefined);
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2 + 100);
    expect(pipelineMock.runDeployment.mock.calls.map((c) => c[1])).toEqual([1, 2]);
    remote.resolve();
    await app.close();
  });

  it('r272: a cancelled deploy whose pipeline is still running blocks a redeploy of that service', async () => {
    vi.useFakeTimers();
    configMock.config.deployConcurrency = 1;
    // Tick 1 claims #1 of service 42. The user then cancels it (the row
    // flips building→cancelled at once, so the DB shows nothing `building`)
    // and redeploys: #2 of service 42 is queued. The old pipeline has not
    // reached a cancellation checkpoint yet — it is still running.
    let outerCalls = 0;
    const { db, updates } = makeDb({
      queued: [],
      selectImpl: async () => {
        outerCalls++;
        return outerCalls === 1 ? [{ id: 1, serviceId: 42 }] : [{ id: 2, serviceId: 42 }];
      },
    });
    const old = deferred();
    pipelineMock.runDeployment.mockReturnValueOnce(old.promise as never).mockResolvedValue(undefined);
    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS * 3 + 100);
    // #2 waits in `queued`: never claimed, never run beside the old pipeline.
    expect(pipelineMock.runDeployment.mock.calls.map((c) => c[1])).toEqual([1]);
    expect(updates.filter((u) => u.status === 'building')).toHaveLength(1);
    // Once the old pipeline exits, the redeploy is claimed.
    old.resolve();
    await vi.advanceTimersByTimeAsync(POLL_MS + 100);
    expect(pipelineMock.runDeployment.mock.calls.map((c) => c[1])).toEqual([1, 2]);
    await app.close();
  });

  it('stop() waits for all in-flight slots and re-polls none', async () => {
    vi.useFakeTimers();
    configMock.config.deployConcurrency = 2;
    let outerCalls = 0;
    const { db } = makeDb({
      queued: [],
      selectImpl: async () => {
        outerCalls++;
        return outerCalls <= 2 ? [{ id: outerCalls, serviceId: outerCalls }] : [];
      },
    });
    const gate1 = deferred();
    const gate2 = deferred();
    pipelineMock.runDeployment.mockReturnValueOnce(gate1.promise as never).mockReturnValueOnce(gate2.promise as never);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS + 1000);
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(2);

    // stop() resolves once BOTH in-flight runs settle (no grace needed).
    const stopping = app.worker.stop();
    gate1.resolve();
    gate2.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(2);
    configMock.config.deployConcurrency = 1;
  });

  it('stop() gives up after the grace period when runs hang', async () => {
    vi.useFakeTimers();
    configMock.config.deployConcurrency = 1;
    const { db } = makeDb({ queued: [{ id: 4 }] });
    pipelineMock.runDeployment.mockReturnValue(new Promise(() => {}) as never);

    const app = await buildApp(db);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const stopping = app.worker.stop();
    // Hit the 60s backstop; the unref'd grace timer settles the race.
    await vi.advanceTimersByTimeAsync(61_000);
    await stopping;
    expect(pipelineMock.runDeployment).toHaveBeenCalledTimes(1);
  });

  it('does not reschedule after close while a tick is in flight', async () => {
    vi.useFakeTimers();
    let resolveQueued: (rows: Array<{ id: number }>) => void = () => undefined;
    const pending = new Promise<Array<{ id: number }>>((r) => {
      resolveQueued = r;
    });
    const { db, outerSelect } = makeDb({ queued: [], selectImpl: () => pending });
    const app = await buildApp(db);

    vi.advanceTimersByTime(POLL_MS); // first tick starts, suspends on the pending query
    await app.close(); // running = false
    resolveQueued([]);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(outerSelect).toHaveBeenCalledTimes(1); // no further polls scheduled
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
  });

  // F829: a tick suspended in its claim selection when stop() ran still
  // claimed the row and started its pipeline after stop() had resolved — the
  // system import swaps the database right after stop(), onClose exits.
  it('F829: a tick still selecting when stop() runs claims nothing afterwards', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let rows: Array<{ id: number; serviceId: number }> = [];
    const { db, updates } = makeDb({ queued: [], selectImpl: () => gate.promise.then(() => rows) });
    const app = await buildApp(db);

    vi.advanceTimersByTime(POLL_MS); // the tick suspends on the gated candidate query
    await app.worker.stop();

    rows = [{ id: 9, serviceId: 3 }];
    gate.resolve(); // the stale tick resumes after stop() resolved
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(updates.filter((u) => u.status === 'building')).toHaveLength(0);
    expect(pipelineMock.runDeployment).not.toHaveBeenCalled();
  });

  it('F829: a row claimed before stop() is run, and stop() waits for that run', async () => {
    vi.useFakeTimers();
    const cfgGate = deferred();
    let reached!: () => void;
    const inCfg = new Promise<void>((r) => {
      reached = r;
    });
    const kernel = {
      configCenter: {
        get: async (key: string, fallback: unknown) => {
          if (key === 'engine:use_buildkit') {
            reached();
            await cfgGate.promise;
          }
          return fallback;
        },
      },
    };
    const run = deferred();
    pipelineMock.runDeployment.mockReturnValueOnce(run.promise as never);
    const { db, updates } = makeDb({ queued: [{ id: 4 }] });
    const app = await buildApp(db, kernel);

    vi.advanceTimersByTime(POLL_MS);
    await inCfg; // claimed, run not launched yet
    expect(updates.filter((u) => u.status === 'building')).toHaveLength(1);
    let stopped = false;
    const stopping = app.worker.stop().then(() => {
      stopped = true;
    });
    cfgGate.resolve();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(pipelineMock.runDeployment.mock.calls.map((c) => c[1])).toEqual([4]);
    expect(stopped).toBe(false);
    run.resolve();
    await stopping;
    expect(stopped).toBe(true);
  });

  // F828: a failed system import stop()s the worker and restores the original
  // database; with no way to resume, queued deploys never ran until a restart.
  it('F828: start() resumes a stopped worker with exactly one loop per slot (idempotent)', async () => {
    vi.useFakeTimers();
    const { db, outerSelect } = makeDb({ queued: [] });
    const app = await buildApp(db);
    await app.worker.stop();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(outerSelect).toHaveBeenCalledTimes(0);

    app.worker.start();
    app.worker.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3 + 50);
    expect(outerSelect).toHaveBeenCalledTimes(3);

    await app.close();
    app.worker.start(); // no-op once closed
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(outerSelect).toHaveBeenCalledTimes(3);
  });

  it('F828: a tick hung across stop() (grace expired) and start() neither claims nor re-arms a second loop', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let first = true;
    const { db, updates, outerSelect } = makeDb({
      queued: [],
      selectImpl: () => {
        if (!first) return Promise.resolve([]);
        first = false;
        return gate.promise.then(() => [{ id: 99, serviceId: 9 }]);
      },
    });
    const app = await buildApp(db);
    vi.advanceTimersByTime(POLL_MS);
    const stopping = app.worker.stop();
    await vi.advanceTimersByTimeAsync(61_000); // grace backstop
    await stopping;

    app.worker.start();
    gate.resolve(); // the stale tick resumes inside the new generation
    await vi.advanceTimersByTimeAsync(POLL_MS + 50);
    expect(updates.filter((u) => u.status === 'building')).toHaveLength(0);
    const polls = outerSelect.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 4);
    expect(outerSelect.mock.calls.length - polls).toBe(4);
    await app.close();
  });
});

// r524: a restart mid-deploy left the row `building`; nothing could finish it
// and the 45-min sweep was the only recovery, so the local partition's slot
// stayed taken — every local deploy queued for up to 45 minutes.
describe('r524: deploys interrupted by a panel restart', () => {
  const old = () => new Date(Date.now() - 60 * 60 * 1000);
  const row = (over: Record<string, unknown>) => ({
    serviceId: 5,
    serverId: null,
    serviceName: 'Web',
    ownerUserId: 7,
    runtimeId: 'web-old',
    message: null,
    ...over,
  });

  beforeEach(() => {
    auditMock.audit.mockClear();
    logsMock.logBus.publish.mockClear();
  });

  it('fails a local row at boot, audits it, hands the service back to the reconcile, never requeues it', async () => {
    const { db, updates } = makeDb({
      queued: [],
      building: [row({ id: 21, deploymentId: 21, startedAt: old() })],
    });
    const app = await buildApp(db);
    await app.close();

    const failed = updates.find((u) => u.table === deployments && u.status === 'failed');
    expect(failed).toBeDefined();
    // The previous runtime was never retired — the reconcile verifies it.
    expect(updates.find((u) => u.table !== deployments && u.status === 'running')).toBeDefined();
    expect(auditMock.audit).toHaveBeenCalledWith(expect.anything(), 7, 'deploy.failed', 'Web #21', {
      reason: INTERRUPTED_LOCAL_REASON,
      serviceId: 5,
    });
    expect(logsMock.logBus.publish).toHaveBeenCalledWith(21, `✗ ${INTERRUPTED_LOCAL_REASON}`);
    // Old enough for the 45-min sweep, but owned by the boot recovery.
    expect(updates.find((u) => u.status === 'queued')).toBeUndefined();
  });

  it('a first deploy that was interrupted leaves the service errored, not running', async () => {
    const { db, updates } = makeDb({
      queued: [],
      building: [row({ id: 23, deploymentId: 23, runtimeId: null, startedAt: new Date() })],
    });
    const app = await buildApp(db);
    await app.close();
    expect(updates.find((u) => u.table !== deployments && u.status === 'error')).toBeDefined();
  });

  it('holds a node row through the agent-op grace window, then fails it', async () => {
    vi.useFakeTimers();
    const { db, updates } = makeDb({
      queued: [],
      building: [row({ id: 22, deploymentId: 22, serverId: 3, startedAt: old() })],
    });
    const app = await buildApp(db);
    // Inside the window: neither failed nor resumed — the node may still be
    // running the dead pipeline's last operation.
    expect(updates.find((u) => u.status === 'failed')).toBeUndefined();
    expect(updates.find((u) => u.status === 'queued')).toBeUndefined();

    await vi.advanceTimersByTimeAsync(REMOTE_INTERRUPT_GRACE_MS);
    expect(updates.find((u) => u.table === deployments && u.status === 'failed')).toBeDefined();
    expect(auditMock.audit).toHaveBeenCalledWith(expect.anything(), 7, 'deploy.failed', 'Web #22', {
      reason: INTERRUPTED_REMOTE_REASON,
      serviceId: 5,
    });
    expect(updates.find((u) => u.status === 'queued')).toBeUndefined();
    await app.close();
  });

  // r593: the interrupted deploy's blue-green candidate kept running
  // untracked after r524 failed the row — no later deploy names it again.
  describe('r593: removes the container the interrupted local deploy had started', () => {
    beforeEach(() => {
      execMock.capture.mockReset();
      execMock.run.mockReset();
    });
    /** `docker ps` answers with `listed`; `docker inspect` of the current runtime succeeds unless `currentGone`. */
    const dockerAnswers = (listed: string, currentGone = false) => {
      execMock.capture.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args[0] === 'ps') return listed;
        if (args[0] === 'inspect') {
          if (currentGone) throw new Error('Error: No such object: web-old');
          return 'running';
        }
        return '';
      });
    };
    const rmCalls = () => execMock.run.mock.calls.filter((c) => (c[1] as string[])[0] === 'rm');

    it('removes exactly the containers labelled for that deployment and service, never the live runtime', async () => {
      dockerAnswers('web-31\nweb-31-r2\nweb-old\n');
      const { db } = makeDb({ queued: [], building: [row({ id: 31, deploymentId: 31, serviceType: 'docker', startedAt: old() })] });
      const app = await buildApp(db);
      await app.close();

      const ps = execMock.capture.mock.calls.find((c) => (c[1] as string[])[0] === 'ps')![1] as string[];
      expect(ps).toEqual(['ps', '-a', '--filter', 'label=ninedeploy.deployment=31', '--filter', 'label=ninedeploy.service=5', '--format', '{{.Names}}']);
      expect(rmCalls()).toHaveLength(1);
      expect(rmCalls()[0]![1]).toEqual(['rm', '-f', 'web-31', 'web-31-r2']);
      expect(logsMock.logBus.publish).toHaveBeenCalledWith(31, 'Removed the container(s) this deploy had started: web-31, web-31-r2');
      expect(auditMock.audit).toHaveBeenCalledWith(expect.anything(), 7, 'deploy.failed', 'Web #31', {
        reason: INTERRUPTED_LOCAL_REASON,
        serviceId: 5,
        removedContainers: ['web-31', 'web-31-r2'],
      });
    });

    it('leaves the candidate alone when the previous runtime is gone — it may be all that serves', async () => {
      dockerAnswers('web-32\n', true);
      const { db } = makeDb({ queued: [], building: [row({ id: 32, deploymentId: 32, serviceType: 'docker', startedAt: old() })] });
      const app = await buildApp(db);
      await app.close();
      expect(rmCalls()).toHaveLength(0);
    });

    it('removes the candidate of an interrupted FIRST deploy (no runtime to protect)', async () => {
      dockerAnswers('web-33\n');
      const { db } = makeDb({ queued: [], building: [row({ id: 33, deploymentId: 33, serviceType: 'docker', runtimeId: null, startedAt: old() })] });
      const app = await buildApp(db);
      await app.close();
      expect(rmCalls()[0]![1]).toEqual(['rm', '-f', 'web-33']);
    });

    it('touches nothing for unlabelled (pre-0.10.38) containers, non-docker services or node rows', async () => {
      dockerAnswers('');
      const { db } = makeDb({ queued: [], building: [row({ id: 34, deploymentId: 34, serviceType: 'docker', startedAt: old() })] });
      await (await buildApp(db)).close();
      expect(rmCalls()).toHaveLength(0);

      execMock.capture.mockClear();
      const compose = makeDb({ queued: [], building: [row({ id: 35, deploymentId: 35, serviceType: 'compose', startedAt: old() })] });
      await (await buildApp(compose.db)).close();
      expect(execMock.capture).not.toHaveBeenCalled();
    });

    it('a docker daemon that is down at boot never blocks the recovery', async () => {
      execMock.capture.mockRejectedValue(new Error('Cannot connect to the Docker daemon'));
      const { db, updates } = makeDb({ queued: [], building: [row({ id: 36, deploymentId: 36, serviceType: 'docker', startedAt: old() })] });
      await (await buildApp(db)).close();
      expect(updates.find((u) => u.table === deployments && u.status === 'failed')).toBeDefined();
      expect(rmCalls()).toHaveLength(0);
    });
  });
});
