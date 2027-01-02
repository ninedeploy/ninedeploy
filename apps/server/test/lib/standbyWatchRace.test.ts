import { beforeEach, describe, expect, it } from 'vitest';
import type { Database, DB } from '@ninedeploy/db';
import { failoverPlan, lookAtPrimary, resetWatch, resetWatches, type WatchHands } from '../../src/lib/standbyJournal.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const fakeDb = {
  insert: () => ({
    values: () => Promise.resolve(),
  }),
} as unknown as DB;

const fakeDatabase = {
  id: 1,
  name: 'main',
  slug: 'main',
  containerName: 'nd-db-main',
} as unknown as Database;

describe('standbyJournal lookAtPrimary stale-watch guard', () => {
  beforeEach(() => {
    resetWatches();
  });

  it('aborts without restarting primary when resetWatch runs while suspended in primaryAnswers', async () => {
    const gate = deferred<boolean>();
    let starts = 0;
    const hands: WatchHands = {
      primaryAnswers: () => gate.promise,
      containerFacts: async () => ({ status: 'exited', restartCount: 0, startedAt: '2027-01-01T00:00:00Z' }),
      maintenance: async (_d, _log, op) => op(),
      start: async () => { starts++; },
      now: () => 1_000_000,
    };
    const pending = lookAtPrimary(fakeDb, fakeDatabase, { id: 10 }, () => undefined, hands);
    resetWatch(10);
    gate.resolve(false);
    const result = await pending;
    expect(result).toEqual({ seen: 'unjudged', since: null });
    expect(starts).toBe(0);
    expect(failoverPlan({ id: 10, goneAfterMs: 120_000, silentAfterMs: 600_000 })).toBeNull();
  });

  it('aborts without starting primary when resetWatch runs while waiting for the maintenance lock', async () => {
    const lockGate = deferred<void>();
    let starts = 0;
    const hands: WatchHands = {
      primaryAnswers: async () => false,
      containerFacts: async () => ({ status: 'exited', restartCount: 0, startedAt: '2027-01-01T00:00:00Z' }),
      maintenance: async (_d, _log, op) => {
        await lockGate.promise;
        return op();
      },
      start: async () => { starts++; },
      now: () => 2_000_000,
    };
    const pending = lookAtPrimary(fakeDb, fakeDatabase, { id: 11 }, () => undefined, hands);
    await Promise.resolve();
    await Promise.resolve();
    resetWatch(11);
    lockGate.resolve();
    const result = await pending;
    expect(result).toEqual({ seen: 'unjudged', since: null });
    expect(starts).toBe(0);
  });
});
