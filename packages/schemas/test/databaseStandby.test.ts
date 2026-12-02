import { describe, expect, it } from 'vitest';
import { databaseStandby, databaseStandbyAutoFailover, databaseStandbyCreate, standbyStatus, standbyWaits, standbyWaitsMs } from '../src/databaseStandby.js';

/** N12: the automatic failover's waits as the API takes them (seconds and a count), and as the journal keeps them (milliseconds). */
describe('the waits of the automatic failover', () => {
  it('are seconds from one look (30) to a day, and a whole number of failovers from one to a hundred; each on its own', () => {
    expect(standbyWaits.parse({})).toEqual({});
    expect(standbyWaits.parse({ goneAfterSeconds: 30, silentAfterSeconds: 86_400, pauseAfter: 1 })).toEqual({ goneAfterSeconds: 30, silentAfterSeconds: 86_400, pauseAfter: 1 });
    expect(standbyWaits.parse({ pauseAfter: 100 })).toEqual({ pauseAfter: 100 });
    for (const bad of [{ goneAfterSeconds: 29 }, { goneAfterSeconds: 86_401 }, { goneAfterSeconds: 60.5 }, { goneAfterSeconds: '60' }, { silentAfterSeconds: 0 }, { pauseAfter: 0 }, { pauseAfter: 101 }, { pauseAfter: 2.5 }, { pauseAfter: null }]) {
      expect(standbyWaits.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('become milliseconds and the count, for the journal: only what was given', () => {
    expect(standbyWaitsMs.parse({})).toEqual({});
    expect(standbyWaitsMs.parse({ goneAfterSeconds: 90 })).toEqual({ goneAfterMs: 90_000 });
    expect(standbyWaitsMs.parse({ silentAfterSeconds: 600 })).toEqual({ silentAfterMs: 600_000 });
    expect(standbyWaitsMs.parse({ pauseAfter: 2 })).toEqual({ pauseAfter: 2 });
    expect(standbyWaitsMs.parse({ goneAfterSeconds: 30, silentAfterSeconds: 86_400, pauseAfter: 100 })).toEqual({ goneAfterMs: 30_000, silentAfterMs: 86_400_000, pauseAfter: 100 });
  });

  it('a standby is created armed or not, synchronous or not, with or without its waits, and with nothing else', () => {
    expect(databaseStandbyCreate.parse({})).toEqual({ autoFailover: false, synchronous: false });
    expect(databaseStandbyCreate.parse({ synchronous: true })).toEqual({ autoFailover: false, synchronous: true });
    expect(databaseStandbyCreate.parse({ autoFailover: true, goneAfterSeconds: 30, silentAfterSeconds: 60, pauseAfter: 2 })).toEqual({ autoFailover: true, synchronous: false, goneAfterSeconds: 30, silentAfterSeconds: 60, pauseAfter: 2 });
    for (const bad of [{ autoFailover: 'yes' }, { synchronous: 'yes' }, { armed: true }, { sync: true }, { autoFailover: true, pauseAfter: 0 }, undefined]) {
      expect(databaseStandbyCreate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('a change gives at least one of arming, synchronous replication and the three waits', () => {
    expect(databaseStandbyAutoFailover.safeParse({}).success).toBe(false);
    expect(databaseStandbyAutoFailover.safeParse({}).error?.issues[0]?.message).toBe('Give at least one of autoFailover, synchronous, goneAfterSeconds, silentAfterSeconds and pauseAfter.');
    expect(databaseStandbyAutoFailover.parse({ autoFailover: true })).toEqual({ autoFailover: true });
    expect(databaseStandbyAutoFailover.parse({ synchronous: true })).toEqual({ synchronous: true });
    expect(databaseStandbyAutoFailover.parse({ synchronous: false, autoFailover: false })).toEqual({ synchronous: false, autoFailover: false });
    expect(databaseStandbyAutoFailover.safeParse({ synchronous: 'no' }).success).toBe(false);
    expect(databaseStandbyAutoFailover.parse({ goneAfterSeconds: 30 })).toEqual({ goneAfterSeconds: 30 });
    expect(databaseStandbyAutoFailover.parse({ silentAfterSeconds: 60 })).toEqual({ silentAfterSeconds: 60 });
    expect(databaseStandbyAutoFailover.parse({ pauseAfter: 2 })).toEqual({ pauseAfter: 2 });
    for (const bad of [{ autoFailover: 'no' }, { waits: 60 }, { goneAfterSeconds: 10 }]) {
      expect(databaseStandbyAutoFailover.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('a change never makes the silent wait shorter than the gone one: in what it gives, and only there (the row is the server\u2019s to read)', () => {
    expect(databaseStandbyAutoFailover.safeParse({ goneAfterSeconds: 300, silentAfterSeconds: 240 }).success).toBe(false);
    expect(databaseStandbyAutoFailover.safeParse({ goneAfterSeconds: 300, silentAfterSeconds: 240 }).error?.issues[0]?.message).toBe(
      'The wait for a primary that only does not answer must not be shorter than the wait for a gone one.',
    );
    expect(databaseStandbyAutoFailover.parse({ goneAfterSeconds: 300, silentAfterSeconds: 300 })).toEqual({ goneAfterSeconds: 300, silentAfterSeconds: 300 });
    // One of the two alone is taken: the other is whatever the row keeps, which the server compares.
    expect(databaseStandbyAutoFailover.parse({ goneAfterSeconds: 600 })).toEqual({ goneAfterSeconds: 600 });
    expect(databaseStandbyAutoFailover.parse({ silentAfterSeconds: 60 })).toEqual({ silentAfterSeconds: 60 });
    expect(databaseStandbyAutoFailover.parse({ autoFailover: false, goneAfterSeconds: 30, silentAfterSeconds: 60, pauseAfter: 1 })).toEqual({ autoFailover: false, goneAfterSeconds: 30, silentAfterSeconds: 60, pauseAfter: 1 });
  });
});

describe('a standby as the API shows it', () => {
  const row = {
    id: 4, databaseId: 9, status: 'ready', phase: null, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb4', baseBackup: 'nd-20261128T110000000Z',
    previousVolume: null, replayLsn: null, lagBytes: null, measuredAt: null, streaming: true, handover: null, autoFailover: true, synchronous: false, goneAfterSeconds: 120, silentAfterSeconds: 600, pauseAfter: 3,
    failoverReason: null, error: null, createdAt: '2026-11-28T11:00:00.000Z', readyAt: null, promotedAt: null, finalizedAt: null,
  };

  it("carries its waits in seconds and its pause after, whether it streams, whether the database's writes wait for it, and refuses a row without them", () => {
    expect(databaseStandby.parse(row)).toEqual(row);
    expect(databaseStandby.parse({ ...row, synchronous: true })).toMatchObject({ synchronous: true });
    expect(databaseStandby.safeParse({ ...row, synchronous: undefined }).success).toBe(false);
    expect(databaseStandby.safeParse({ ...row, synchronous: 1 }).success).toBe(false);
    expect(databaseStandby.parse({ ...row, streaming: false })).toMatchObject({ streaming: false });
    expect(databaseStandby.safeParse({ ...row, streaming: undefined }).success).toBe(false);
    expect(databaseStandby.safeParse({ ...row, streaming: 'yes' }).success).toBe(false);
    expect(databaseStandby.safeParse({ ...row, goneAfterSeconds: undefined }).success).toBe(false);
    expect(databaseStandby.safeParse({ ...row, silentAfterSeconds: '600' }).success).toBe(false);
    expect(databaseStandby.safeParse({ ...row, pauseAfter: 1.5 }).success).toBe(false);
  });

  it('is read by the status, with a failover in waiting, the volume a promotion left, why it does not stream, why that volume cannot come back, or neither', () => {
    expect(standbyStatus.parse({ databaseId: 9, engine: 'postgres', standby: row, refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null })).toMatchObject({ standby: { autoFailover: true, goneAfterSeconds: 120, streaming: true } });
    expect(standbyStatus.parse({
      databaseId: 9, engine: 'postgres', standby: null, refusal: { code: 'standby_pitr', message: 'Turn it on.' }, promoteRefusal: null,
      failover: { since: '2026-11-28T11:05:00.000Z', at: '2026-11-28T11:07:00.000Z', reason: 'its container is gone' },
      previous: { standbyId: 3, volumeName: 'nd-db-orders-data', promotedAt: null, automatic: true },
      streamingRefusal: { code: 'standby_agent_streams', message: 'The node\u2019s agent is too old to stream a standby from its primary.' },
      rewindRefusal: { code: 'standby_agent_rewind', message: 'The node\u2019s agent is too old to bring the previous volume back; update it to 0.21.1 or newer.' },
    })).toMatchObject({ failover: { reason: 'its container is gone' }, previous: { automatic: true }, streamingRefusal: { code: 'standby_agent_streams' }, rewindRefusal: { code: 'standby_agent_rewind' } });
    // A standby that is the previous volume brought back runs on that volume and names no base backup: a row of the API all the same.
    expect(standbyStatus.parse({
      databaseId: 9, engine: 'postgres', standby: { ...row, status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '' }, refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null,
    }).standby).toMatchObject({ status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '' });
    // A standby of a Redis or Valkey database: the engine says so, nothing was copied for it, it is never armed, and the two fields that are PostgreSQL's alone are null.
    for (const engine of ['redis', 'valkey'] as const) {
      const cache = standbyStatus.parse({
        databaseId: 9, engine, standby: { ...row, status: 'ready', baseBackup: '', replayLsn: '14', autoFailover: false }, refusal: { code: 'standby_exists', message: 'This database already has a standby.' }, promoteRefusal: null,
        failover: null, previous: null, streamingRefusal: null, rewindRefusal: null,
      });
      expect(cache).toMatchObject({ engine, standby: { baseBackup: '', replayLsn: '14', autoFailover: false }, failover: null, streamingRefusal: null });
    }
    // Each of the status's own fields is said, even when there is nothing to say.
    const whole = { databaseId: 9, engine: 'postgres', standby: row, refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null };
    const { engine: _engine, ...withoutEngine } = whole;
    expect(standbyStatus.safeParse(withoutEngine).success).toBe(false);
    expect(standbyStatus.safeParse({ ...whole, engine: 'mysql' }).success).toBe(false);
    const { rewindRefusal: _rewind, ...withoutRewind } = whole;
    expect(standbyStatus.safeParse(withoutRewind).success).toBe(false);
    const { streamingRefusal: _streaming, ...withoutStreaming } = whole;
    expect(standbyStatus.safeParse(withoutStreaming).success).toBe(false);
    const { previous: _previous, ...withoutPrevious } = whole;
    expect(standbyStatus.safeParse(withoutPrevious).success).toBe(false);
  });
});
