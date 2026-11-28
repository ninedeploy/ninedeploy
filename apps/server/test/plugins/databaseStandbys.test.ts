/**
 * N12: plugins/databaseStandbys.ts — the boot sweep, then a pass every thirty
 * seconds while a standby is live (one indexed query when none is); nothing
 * after close.
 */
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lib = vi.hoisted(() => ({ swept: 0, ticks: 0, live: [] as unknown[], failSweep: false, failQuery: false }));
vi.mock('../../src/lib/databaseStandby.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/databaseStandby.js')>('../../src/lib/databaseStandby.js');
  return {
    ...actual,
    recoverInterruptedStandbys: vi.fn(async () => { if (lib.failSweep) throw new Error('db locked'); lib.swept++; return 1; }),
    standbyTick: vi.fn(async () => { lib.ticks++; }),
  };
});

import databaseStandbys from '../../src/plugins/databaseStandbys.js';

async function boot() {
  const app = Fastify({ logger: false });
  app.decorate(
    'db',
    {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              if (lib.failQuery) throw new Error('db gone');
              return lib.live;
            },
          }),
        }),
      }),
    } as never,
  );
  await app.register(databaseStandbys);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.useFakeTimers();
  lib.swept = 0;
  lib.ticks = 0;
  lib.live = [];
  lib.failSweep = false;
  lib.failQuery = false;
});
afterEach(() => { vi.useRealTimers(); });

describe('databaseStandbys', () => {
  it('sweeps at boot, and passes every thirty seconds only while a standby is live', async () => {
    const app = await boot();
    expect(lib.swept).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 30_000);
    expect(lib.ticks).toBe(0);
    lib.live = [{ id: 4 }];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lib.ticks).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lib.ticks).toBe(2);
    await app.close();
    await vi.advanceTimersByTimeAsync(2 * 30_000);
    expect(lib.ticks).toBe(2);
  });

  it('boots, and keeps ticking, when the database cannot be read', async () => {
    lib.failSweep = true;
    const app = await boot();
    expect(lib.swept).toBe(0);
    lib.failQuery = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lib.ticks).toBe(0);
    lib.failQuery = false;
    lib.live = [{ id: 4 }];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lib.ticks).toBe(1);
    await app.close();
  });
});
