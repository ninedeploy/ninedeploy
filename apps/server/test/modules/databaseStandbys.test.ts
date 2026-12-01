import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databases, databaseStandbys, type DB, runMigrations, users } from '@ninedeploy/db';
import { buildTestApp } from '../helpers.js';

const audit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../src/lib/audit.js', () => ({ audit }));

/**
 * N12: the routes of a database's standby replica (modules/databaseStandbys.ts)
 * over a real migrated SQLite, with Docker's answers injected where the
 * library takes them, and the PITR switch refused while a standby replays. A Redis
 * database goes through the same routes with its own journal (the cache one).
 */
const { standbyDeps, standbyTick } = await import('../../src/lib/databaseStandby.js');
const { cacheStandbyDeps } = await import('../../src/lib/cacheStandby.js');
const { databaseStandbyRoutes } = await import('../../src/modules/databaseStandbys.js');
const { pitrRoutes } = await import('../../src/modules/pitr.js');
const { databasesRoutes } = await import('../../src/modules/databases.js');

let db: DB;
const real = { ...standbyDeps };
const realCache = { ...cacheStandbyDeps };

/** The world the standby lives in (as in test/lib/databaseStandby.test.ts). */
function world() {
  const calls: string[] = [];
  const w = {
    primaryRunning: true, answers: true, standbyRunning: false, inRecovery: true, replay: null as string | null, clock: Date.UTC(2026, 10, 28, 11, 0),
    /** What the database holds for `synchronous_standby_names` (synchronous replication): whether its commits wait for the standby. */
    sync: false,
    facts: { status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00Z', streaming: false } as { status: string; restartCount: number; startedAt: string; streaming: boolean } | null,
    volumes: new Set(['nd-db-orders-data']),
  };
  Object.assign(standbyDeps, {
    containerRunning: async (container: string) => (container === 'nd-db-orders' ? w.primaryRunning : w.standbyRunning),
    // The standby's container streams (it is started with streaming on the panel host).
    containerFacts: async (container: string) => (container === 'nd-db-orders-standby' ? { status: w.standbyRunning ? 'running' : 'exited', restartCount: 0, startedAt: '2026-11-28T11:00:00Z', streaming: true } : w.facts),
    canStream: async () => true,
    allowStreaming: async () => true,
    switchWal: async () => { calls.push('switch-wal'); w.replay = '0/4000000'; return '0/4000000'; },
    primaryLsn: async () => {
      if (!w.answers) throw new Error('the primary does not answer');
      return '0/5000000';
    },
    state: async () => (w.standbyRunning ? { inRecovery: w.inRecovery, replayLsn: w.replay, receiver: 'streaming' } : null),
    setReadOnly: async () => undefined,
    waitReady: async () => undefined,
    promote: async () => { calls.push('promote'); w.inRecovery = false; },
    removePrimary: async () => { calls.push('remove-primary'); w.primaryRunning = false; },
    stopStandby: async () => { calls.push('stop-standby'); w.standbyRunning = false; },
    start: async () => { calls.push('start'); w.primaryRunning = true; },
    resetRestoreSetting: async () => undefined,
    // Synchronous replication: what the database holds (nothing, unless a test says otherwise), and what it was told.
    syncState: async () => {
      if (!w.answers) throw new Error('`docker exec` exited 1: connection refused');
      return w.sync;
    },
    setSynchronous: async (_d: unknown, on: boolean) => { calls.push(on ? 'sync on' : 'sync off'); w.sync = on; },
    standbyStreams: async () => true,
    probe: async () => true,
    attachBridges: async () => undefined,
    maintenance: (_d: unknown, _log: unknown, op: () => Promise<unknown>) => op(),
    baseBackup: async () => 'nd-20261128T110000000Z',
    inventory: async () => ({ segments: [{ name: '000000010000000000000004', timeline: 1, ordinal: 4, sizeBytes: 1, archivedAt: new Date() }], baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0 }),
    createVolume: async (_d: unknown, id: number) => { w.volumes.add(`nd-db-orders-data-sb${id}`); },
    prepareVolume: async () => undefined,
    startStandby: async () => { calls.push('start-standby'); w.standbyRunning = true; w.inRecovery = true; w.replay = '0/3000000'; },
    rewind: async (_d: unknown, volume: string) => { calls.push(`rewind ${volume}`); },
    canRewind: async () => true,
    volumeExists: async (name: string) => w.volumes.has(name),
    removeVolume: async (name: string) => { calls.push(`remove-volume ${name}`); w.volumes.delete(name); },
    dataDirBytes: async () => 1024 * 1024,
    freeBytes: async () => 2 * 1024 ** 3,
    sleep: async (ms: number) => { w.clock += ms; },
    now: () => w.clock,
  } satisfies Partial<typeof standbyDeps>);
  return { calls, w };
}

beforeEach(async () => {
  audit.mockClear();
  Object.assign(standbyDeps, real);
  Object.assign(cacheStandbyDeps, realCache);
  ({ db } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true } as never);
  await db.insert(databases).values({
    id: 10, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'postgres', status: 'running', version: '18', pitrEnabled: true,
    containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x',
  } as never);
});
afterEach(() => {
  Object.assign(standbyDeps, real);
  Object.assign(cacheStandbyDeps, realCache);
});

async function app(opts: { pitr?: boolean; databases?: boolean } = {}) {
  const a = await buildTestApp({ db });
  await a.register(databaseStandbyRoutes, { prefix: '/v1/databases' });
  if (opts.pitr) await a.register(pitrRoutes, { prefix: '/v1/databases' });
  if (opts.databases) await a.register(databasesRoutes, { prefix: '/v1/databases' });
  await a.ready();
  return a;
}
const as = { 'x-test-user': '1', 'x-test-operator': 'true' };
const standbyUrl = '/v1/databases/10/standby';
const row = async () => (await db.query.databases.findFirst({ where: eq(databases.id, 10) }))!;
const settledReady = () =>
  vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('ready'), { timeout: 4000 });

describe('standby routes', () => {
  it('GET says why no standby can be made while point-in-time recovery is off', async () => {
    await db.update(databases).set({ pitrEnabled: false }).where(eq(databases.id, 10));
    const a = await app();
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toEqual({
      databaseId: 10, engine: 'postgres', standby: null, refusal: { code: 'standby_pitr', message: 'Turn on point-in-time recovery first: the standby replays the database’s WAL archive.' }, promoteRefusal: { code: 'conflict', message: 'This database has no standby to promote.' }, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null,
    });
    expect((await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} })).json().error.code).toBe('standby_pitr');
  });

  it('POST builds one (202), GET follows it, and promoting with the handover ends on the standby’s volume', async () => {
    const { calls } = world();
    const a = await app();
    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as });
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({ databaseId: 10, standby: { status: 'building', containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb1' } });
    await settledReady();
    const status = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(status).toMatchObject({ standby: { status: 'ready', lagBytes: 2 * 16 * 1024 * 1024 }, refusal: { code: 'standby_exists' }, promoteRefusal: null });

    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: { handover: 'maybe' } })).statusCode).toBe(422);
    const running = await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: { handover: 'unplanned' } });
    expect(running.statusCode).toBe(409);
    expect(running.json().error.code).toBe('standby_primary_running');

    const promoted = await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: {} });
    expect(promoted.statusCode).toBe(202);
    expect(promoted.json().standby).toMatchObject({ status: 'promoting', handover: 'planned' });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('promoted'), { timeout: 4000 });
    expect(calls).toContain('switch-wal');
    expect(await row()).toMatchObject({ volumeName: 'nd-db-orders-data-sb1', pitrArchiveVolume: 'nd-db-orders-data-wal', status: 'running' });
    // The page names the volume that is kept from before.
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().previous).toEqual({
      standbyId: 1, volumeName: 'nd-db-orders-data', promotedAt: expect.any(String), automatic: false,
    });

    // The previous volume is deleted only on finalize.
    expect((await a.inject({ method: 'DELETE', url: standbyUrl, headers: as })).statusCode).toBe(409);
    const finalized = await a.inject({ method: 'POST', url: `${standbyUrl}/finalize`, headers: as, payload: {} });
    expect(finalized.statusCode).toBe(200);
    expect(calls.at(-1)).toBe('remove-volume nd-db-orders-data');
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ standby: { status: 'finalized' }, previous: null });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_create', 'orders', { databaseId: 10, standbyId: 1, autoFailover: false, synchronous: false });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_promote', 'orders: planned handover', { databaseId: 10, standbyId: 1 });
  });

  it('POST rewind brings the volume a promotion left back as the standby (202); 409 when there is none, and nothing to finalize afterwards', async () => {
    const { w, calls } = world();
    const a = await app();
    // Nothing was promoted: nothing to bring back. A caller without a user is refused before that.
    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/rewind` })).statusCode).toBe(401);
    const none = await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as });
    expect(none.statusCode).toBe(409);
    expect(none.json().error.code).toBe('standby_rewind_none');
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await settledReady();
    // With the handover the primary answers again after the promotion: the database runs on the standby's volume from then on.
    await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: {} });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('promoted'), { timeout: 4000 });
    expect(await row()).toMatchObject({ volumeName: 'nd-db-orders-data-sb1' });
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ previous: { volumeName: 'nd-db-orders-data' }, rewindRefusal: null });

    const before = calls.length;
    const rewound = await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as });
    expect(rewound.statusCode).toBe(202);
    expect(rewound.json()).toEqual({ databaseId: 10, standby: expect.objectContaining({ id: 2, status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '' }) });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, 2) }))?.status).toBe('ready'), { timeout: 4000 });
    expect(calls.slice(before)).toEqual(['rewind nd-db-orders-data', 'start-standby']);
    expect(w.volumes.has('nd-db-orders-data')).toBe(true);
    // The volume is the standby's now: nothing is kept, and finalize says so.
    const status = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(status).toMatchObject({ standby: { id: 2, status: 'ready', volumeName: 'nd-db-orders-data', baseBackup: '' }, previous: null, rewindRefusal: null });
    const finalized = await a.inject({ method: 'POST', url: `${standbyUrl}/finalize`, headers: as, payload: {} });
    expect(finalized.statusCode).toBe(409);
    expect(finalized.json().error.message).toBe('There is no previous volume to delete: it was deleted, or brought back as a standby.');
    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as })).json().error.code).toBe('standby_rewind_none');
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_rewind', 'orders: bringing back nd-db-orders-data as the standby', { databaseId: 10, standbyId: 2, volume: 'nd-db-orders-data' });
    expect((await a.inject({ method: 'POST', url: '/v1/databases/999/standby/rewind', headers: as })).statusCode).toBe(404);
  });

  it('the page is told why the previous volume cannot be brought back: a standby is live, the database is not running, or the node\u2019s agent is too old', async () => {
    const { w } = world();
    const a = await app();
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await settledReady();
    await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: {} });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('promoted'), { timeout: 4000 });
    // The database does not run.
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, 10));
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().rewindRefusal.code).toBe('standby_not_running');
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, 10));
    // A node whose agent is too old for it.
    Object.assign(standbyDeps, { canRewind: async () => false });
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ previous: { volumeName: 'nd-db-orders-data' }, rewindRefusal: { code: 'standby_agent_rewind', message: "The node's agent is too old to bring the previous volume back; update it to 0.22.0 or newer." } });
    const refused = await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('standby_agent_rewind');
    expect(w.volumes.has('nd-db-orders-data')).toBe(true);
    // A standby is live: the one built from a base backup (the second row; the first is the promotion).
    Object.assign(standbyDeps, { canRewind: async () => true });
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, 2) }))?.status).toBe('ready'), { timeout: 4000 });
    const live = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(live.rewindRefusal.code).toBe('standby_exists');
    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as })).json().error.code).toBe('standby_exists');
  });

  it('after an armed standby took over, a new one is built and armed, and the old volume is finalized while it is live', async () => {
    const { w, calls } = world();
    const a = await app();
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true } });
    await settledReady();
    // The primary is stopped for good.
    w.answers = false;
    w.primaryRunning = false;
    w.facts = { status: 'exited', restartCount: 0, startedAt: '2026-11-28T10:00:00Z' };
    for (let i = 0; i < 5; i++) {
      w.clock += 30_000;
      await standbyTick(db, () => undefined, standbyDeps);
    }
    // The page follows the standby built again, and names the volume kept from before.
    await vi.waitFor(async () => expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ standby: { id: 2, status: 'ready', autoFailover: true }, previous: { standbyId: 1, volumeName: 'nd-db-orders-data', automatic: true } }), { timeout: 4000 });
    expect(await row()).toMatchObject({ volumeName: 'nd-db-orders-data-sb1', status: 'running' });
    // Finalize takes the old volume, not the standby built since; then that standby goes like any other.
    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/finalize`, headers: as, payload: {} })).statusCode).toBe(200);
    expect(calls).toContain('remove-volume nd-db-orders-data');
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ standby: { id: 2, status: 'ready' }, previous: null });
    expect((await a.inject({ method: 'DELETE', url: standbyUrl, headers: as })).statusCode).toBe(200);
    expect(calls.slice(-2)).toEqual(['stop-standby', 'remove-volume nd-db-orders-data-sb2']);
  });

  it('the waits are set when the standby is created and changed after; the page shows them in seconds', async () => {
    world();
    const a = await app();
    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true, goneAfterSeconds: 90, silentAfterSeconds: 240, pauseAfter: 4 } });
    expect(created.statusCode).toBe(202);
    expect(created.json().standby).toMatchObject({ autoFailover: true, goneAfterSeconds: 90, silentAfterSeconds: 240, pauseAfter: 4 });
    expect(created.json().standby).not.toHaveProperty('goneAfterMs');
    await settledReady();
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().standby).toMatchObject({ goneAfterSeconds: 90, silentAfterSeconds: 240, pauseAfter: 4 });
    // One wait given: the others stay.
    const shorter = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 30 } });
    expect(shorter.statusCode).toBe(200);
    expect(shorter.json().standby).toMatchObject({ autoFailover: true, goneAfterSeconds: 30, silentAfterSeconds: 240, pauseAfter: 4 });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_failover_settings', 'orders: gone 30 s, silent 240 s, paused after 4', { databaseId: 10, standbyId: 1, goneAfterMs: 30_000, silentAfterMs: 240_000, pauseAfter: 4 });
    // Both in one call, the silent one shorter than the gone one in the body: refused there.
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 300, silentAfterSeconds: 240 } })).statusCode).toBe(422);
    // The gone one longer than the silent wait the row keeps: refused against the row.
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 300 } })).json().error.message).toBe(
      'The wait for a primary that only does not answer must not be shorter than the wait for a gone one.',
    );
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 29 } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 86_401 } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { pauseAfter: 0 } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { pauseAfter: 2.5 } })).statusCode).toBe(422);
    // Arming and a wait together.
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: false, pauseAfter: 2 } })).json().standby).toMatchObject({ autoFailover: false, pauseAfter: 2, goneAfterSeconds: 30 });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_auto_failover', 'orders: disarmed', { databaseId: 10, standbyId: 1, on: false, goneAfterMs: 30_000, silentAfterMs: 240_000, pauseAfter: 2 });
  });

  it('PUT makes the database’s writes wait for the standby, or not: the database answers first, and one that does not refuses', async () => {
    const { calls, w } = world();
    const a = await app();
    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { synchronous: true } });
    expect(created.statusCode).toBe(202);
    expect(created.json().standby).toMatchObject({ synchronous: true, autoFailover: false });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_create', 'orders', { databaseId: 10, standbyId: 1, autoFailover: false, synchronous: true });
    await settledReady();
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().standby).toMatchObject({ status: 'ready', synchronous: true });
    // While it is built nothing was asked of the database; the first measure makes it wait.
    expect(calls).not.toContain('sync on');
    // Off, on and off again, each told at once and audited. (The database was never told while the standby was built: the first change has nothing to lift.)
    const off = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { synchronous: false } });
    expect(off.statusCode).toBe(200);
    expect(off.json().standby).toMatchObject({ synchronous: false, autoFailover: false });
    expect(calls).not.toContain('sync off');
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_sync', 'orders: synchronous replication off', { databaseId: 10, standbyId: 1, on: false });
    const on = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { synchronous: true, autoFailover: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json().standby).toMatchObject({ synchronous: true, autoFailover: true });
    expect(calls.at(-1)).toBe('sync on');
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_sync', 'orders: synchronous replication on', { databaseId: 10, standbyId: 1, on: true });
    const again = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { synchronous: false } });
    expect(again.statusCode).toBe(200);
    expect(calls.at(-1)).toBe('sync off');
    // Nothing that reads as the setting is refused before anything is asked.
    for (const payload of [{ synchronous: 'yes' }, { sync: true }, {}]) {
      expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload })).statusCode).toBe(422);
    }
    // The database does not answer: 409, and the row keeps its word.
    w.answers = false;
    const refused = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { synchronous: true } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('standby_sync_primary');
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().standby).toMatchObject({ synchronous: false });
  });

  it('DELETE removes a standby that is ready, and is refused when there is none', async () => {
    const { calls } = world();
    const a = await app();
    expect((await a.inject({ method: 'DELETE', url: standbyUrl, headers: as })).statusCode).toBe(409);
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await settledReady();
    expect((await a.inject({ method: 'DELETE', url: standbyUrl, headers: as })).json()).toEqual({ ok: true });
    expect(calls.slice(-2)).toEqual(['stop-standby', 'remove-volume nd-db-orders-data-sb1']);
    expect(await row()).toMatchObject({ volumeName: 'nd-db-orders-data' });
  });

  it('POST arms the standby it builds, PUT arms and disarms a ready one, and both take an admin', async () => {
    world();
    const a = await app();
    // A body is optional, and nothing unknown is taken.
    expect((await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: 'yes' } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true, armed: true } })).statusCode).toBe(422);
    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true } });
    expect(created.statusCode).toBe(202);
    expect(created.json().standby).toMatchObject({ status: 'building', autoFailover: true, failoverReason: null });
    await settledReady();
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_create', 'orders', { databaseId: 10, standbyId: 1, autoFailover: true, synchronous: false });

    // A caller without a user, and a body that is not the one thing PUT takes.
    expect((await a.inject({ method: 'PUT', url: standbyUrl, payload: { autoFailover: false } })).statusCode).toBe(401);
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: 'no' } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: {} })).statusCode).toBe(422);
    const disarmed = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: false } });
    expect(disarmed.statusCode).toBe(200);
    expect(disarmed.json()).toMatchObject({ databaseId: 10, standby: { id: 1, status: 'ready', autoFailover: false } });
    const armed = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: true } });
    expect(armed.json().standby.autoFailover).toBe(true);
    expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.autoFailover).toBe(true);
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_auto_failover', 'orders: disarmed', { databaseId: 10, standbyId: 1, on: false });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_auto_failover', 'orders: armed', { databaseId: 10, standbyId: 1, on: true });

    // Refused while a promotion runs, and without a standby.
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'promote' }).where(eq(databaseStandbys.databaseId, 10));
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: false } })).json().error.code).toBe('database_standby_promoting');
    await db.update(databaseStandbys).set({ status: 'finalized' }).where(eq(databaseStandbys.databaseId, 10));
    expect((await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: true } })).statusCode).toBe(409);
    expect((await a.inject({ method: 'PUT', url: '/v1/databases/999/standby', headers: as, payload: { autoFailover: true } })).statusCode).toBe(404);
  });

  it('GET shows a failover in waiting once the pass found the primary gone, and nothing once it answers again', async () => {
    const { w } = world();
    const a = await app();
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true } });
    await settledReady();
    // The primary is gone: its container was stopped.
    w.answers = false;
    w.primaryRunning = false;
    w.facts = { status: 'exited', restartCount: 0, startedAt: '2026-11-28T10:00:00Z' };
    w.clock += 30_000;
    await standbyTick(db, () => undefined, standbyDeps);
    const waiting = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(waiting.standby).toMatchObject({ status: 'ready', autoFailover: true });
    expect(waiting.failover).toEqual({ since: new Date(w.clock).toISOString(), at: new Date(w.clock + 2 * 60_000).toISOString(), reason: 'its container is exited' });
    // It answers again: nothing is waiting.
    w.answers = true;
    w.primaryRunning = true;
    w.facts = { status: 'running', restartCount: 1, startedAt: '2026-11-28T10:05:00Z' };
    w.clock += 30_000;
    await standbyTick(db, () => undefined, standbyDeps);
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().failover).toBeNull();
    // Disarmed: never shown.
    await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: false } });
    w.answers = false;
    w.facts = { status: 'exited', restartCount: 1, startedAt: '2026-11-28T10:05:00Z' };
    w.clock += 30_000;
    await standbyTick(db, () => undefined, standbyDeps);
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json().failover).toBeNull();
  });

  it('the database of another id, and a caller without a user', async () => {
    world();
    const a = await app();
    expect((await a.inject({ method: 'GET', url: '/v1/databases/999/standby', headers: as })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: standbyUrl })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: standbyUrl, payload: {} })).statusCode).toBe(401);
  });

  it('stop, start, restart, limits and delete of the database refuse while its standby is being promoted', async () => {
    world();
    const a = await app({ databases: true });
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await settledReady();
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'promote' }).where(eq(databaseStandbys.databaseId, 10));
    for (const [method, url, payload] of [
      ['POST', '/v1/databases/10/stop', undefined],
      ['POST', '/v1/databases/10/start', undefined],
      ['POST', '/v1/databases/10/restart', undefined],
      ['PATCH', '/v1/databases/10/limits', { memLimitMb: 256 }],
      ['DELETE', '/v1/databases/10', undefined],
    ] as const) {
      const res = await a.inject({ method, url, headers: as, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(409);
      expect(res.json().error?.message ?? res.body, `${method} ${url}`).toContain('promotion of the standby');
    }
  });

  it('point-in-time recovery cannot be turned off while a standby replays the archive', async () => {
    world();
    const a = await app({ pitr: true });
    await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    await settledReady();
    const off = await a.inject({ method: 'PUT', url: '/v1/databases/10/pitr', headers: as, payload: { enabled: false } });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toEqual({ code: 'standby_exists', message: 'This database has a standby that replays its WAL archive. Remove the standby first.' });
    expect(await row()).toMatchObject({ pitrEnabled: true, pitrDisabledAt: null });
    await a.inject({ method: 'DELETE', url: standbyUrl, headers: as });
    expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('removed');
  });
});

/** A Redis database's primary and replica as the panel host would answer them. */
function cacheWorld() {
  const calls: string[] = [];
  const data = 'nd-db-cache-data';
  const standby = 'nd-db-cache-standby';
  const w = {
    primaryRunning: true, replicaRunning: false, role: 'slave' as 'slave' | 'master', offset: 5000, held: false, volumes: new Set([data]),
    // The watch of an armed standby: whether the database answers, and what Docker says of its container.
    answers: true, facts: { status: 'running', restartCount: 0, startedAt: 's0' } as { status: string; restartCount: number; startedAt: string } | null,
  };
  Object.assign(cacheStandbyDeps, {
    containerRunning: async (container: string) => (container === 'nd-db-cache' ? w.primaryRunning : container === standby && w.replicaRunning),
    // Linked at once; it has everything the primary acknowledges once its writes are held for the handover.
    replicaState: async (_d: unknown, container: string) =>
      container !== standby || !w.replicaRunning
        ? null
        : { role: w.role, linked: w.role === 'slave', syncing: false, masterOffset: w.offset, replicaOffset: w.role === 'master' || w.held ? w.offset : w.offset - 2000, lastIoSecondsAgo: w.role === 'slave' ? 0 : null },
    primaryOffset: async () => {
      if (!w.primaryRunning) throw new Error('The primary does not answer.');
      return w.offset;
    },
    primaryAnswers: async () => w.answers,
    syncState: async () => false,
    setSynchronous: async () => undefined,
    standbyStreams: async () => true,
    containerFacts: async () => w.facts,
    pauseWrites: async () => { calls.push('pause'); w.held = true; },
    resumeWrites: async () => { calls.push('resume'); w.held = false; },
    promote: async (_d: unknown, container: string) => { calls.push(`promote ${container}`); w.role = 'master'; },
    persist: async () => { calls.push('persist'); },
    maintenance: (_d: unknown, _log: unknown, op: () => Promise<unknown>) => op(),
    createVolume: async (_d: unknown, id: number) => { w.volumes.add(`${data}-sb${id}`); },
    startReplica: async () => { calls.push('start-replica'); w.replicaRunning = true; w.role = 'slave'; },
    stopStandby: async (container: string) => { calls.push(`stop ${container}`); if (container === standby) w.replicaRunning = false; else w.primaryRunning = false; },
    removePrimary: async () => { calls.push('remove-primary'); w.primaryRunning = false; },
    start: async (d: { volumeName?: string | null }) => { calls.push(`start ${d.volumeName}`); w.primaryRunning = true; w.held = false; },
    probe: async () => true,
    attachBridges: async (_d: unknown, slugs: string[]) => { calls.push(`bridges ${slugs.join(',')}`); },
    volumeExists: async (name: string) => w.volumes.has(name),
    removeVolume: async (name: string) => { calls.push(`remove-volume ${name}`); w.volumes.delete(name); },
    sleep: async () => undefined,
    now: () => Date.now(),
  } satisfies Partial<typeof cacheStandbyDeps>);
  return { calls, w, data, standby };
}

describe('the standby routes of a Redis database', () => {
  const asRedis = () =>
    db.update(databases).set({ name: 'cache', slug: 'cache', engine: 'redis', version: '8', pitrEnabled: false, containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data' }).where(eq(databases.id, 10));

  it('GET offers a standby with no point-in-time recovery needed; it is built without a base backup, promoted by hand, and the previous volume comes back', async () => {
    await asRedis();
    const { calls, w, data, standby } = cacheWorld();
    const a = await app({ pitr: true });
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toEqual({
      databaseId: 10, engine: 'redis', standby: null, refusal: null, promoteRefusal: { code: 'conflict', message: 'This database has no standby to promote.' },
      failover: null, previous: null, streamingRefusal: null, rewindRefusal: null,
    });
    // Armed only once there is a standby to arm (the next test), and nothing written before.
    const none = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: true } });
    expect(none.statusCode).toBe(409);
    expect((await db.query.databaseStandbys.findMany()).length).toBe(0);

    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: {} });
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({ databaseId: 10, standby: { status: 'building', phase: 'start', containerName: standby, volumeName: `${data}-sb1`, baseBackup: '', autoFailover: false } });
    await settledReady();
    const status = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(status).toMatchObject({ engine: 'redis', standby: { status: 'ready', replayLsn: '3000', lagBytes: 2000, streaming: true, autoFailover: false, baseBackup: '' }, refusal: { code: 'standby_exists' }, promoteRefusal: null, failover: null });
    // Its waits can be set without arming it.
    const waits = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { goneAfterSeconds: 45 } });
    expect(waits.statusCode).toBe(200);
    expect(waits.json().standby).toMatchObject({ autoFailover: false, goneAfterSeconds: 45, silentAfterSeconds: 600 });

    // The handover needs the primary; without it the switch is refused while the primary runs.
    expect((await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: { handover: 'unplanned' } })).json().error.code).toBe('standby_primary_running');
    const promoted = await a.inject({ method: 'POST', url: `${standbyUrl}/promote`, headers: as, payload: {} });
    expect(promoted.statusCode).toBe(202);
    expect(promoted.json().standby).toMatchObject({ status: 'promoting', handover: 'planned' });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, 10) }))?.status).toBe('promoted'), { timeout: 4000 });
    // The primary's writes are held until the replica has them; the old primary is removed, never unpaused.
    expect(calls.filter((c) => !c.startsWith('state'))).toEqual(['start-replica', 'pause', 'remove-primary', `promote ${standby}`, 'persist', `stop ${standby}`, `start ${data}-sb1`, 'bridges ']);
    expect(await row()).toMatchObject({ volumeName: `${data}-sb1`, pitrArchiveVolume: null, status: 'running' });
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({
      engine: 'redis', previous: { standbyId: 1, volumeName: data, promotedAt: expect.any(String), automatic: false }, rewindRefusal: null, streamingRefusal: null,
    });

    // The previous volume is brought back as the replica: no copy, the phase says so.
    const before = calls.length;
    const rewound = await a.inject({ method: 'POST', url: `${standbyUrl}/rewind`, headers: as });
    expect(rewound.statusCode).toBe(202);
    expect(rewound.json()).toMatchObject({ databaseId: 10, standby: { id: 2, status: 'building', phase: 'rewind', volumeName: data, baseBackup: '' } });
    await vi.waitFor(async () => expect((await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, 2) }))?.status).toBe('ready'), { timeout: 4000 });
    expect(calls.slice(before).filter((c) => !c.startsWith('state'))).toEqual(['start-replica']);
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ standby: { id: 2, status: 'ready', volumeName: data }, previous: null });

    // Removed: the volume the standby runs on goes, and the one the database runs on stays.
    expect((await a.inject({ method: 'DELETE', url: standbyUrl, headers: as })).statusCode).toBe(200);
    expect(calls.slice(-2)).toEqual([`stop ${standby}`, `remove-volume ${data}`]);
    expect(w.volumes.has(`${data}-sb1`)).toBe(true);
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ standby: { id: 2, status: 'removed' }, previous: null });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_create', 'cache', { databaseId: 10, standbyId: 1, autoFailover: false, synchronous: false });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_promote', 'cache: planned handover', { databaseId: 10, standbyId: 1 });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_rewind', `cache: bringing back ${data} as the standby`, { databaseId: 10, standbyId: 2, volume: data });
  });

  it('PUT arms a Redis standby, and the page shows a failover in waiting once the database does not answer; disarming ends it', async () => {
    await asRedis();
    const { calls, w, data } = cacheWorld();
    const a = await app();
    // A wait shorter than a look is refused before a row is written.
    expect((await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true, goneAfterSeconds: 20 } })).statusCode).toBe(422);
    const created = await a.inject({ method: 'POST', url: standbyUrl, headers: as, payload: { autoFailover: true, goneAfterSeconds: 30 } });
    expect(created.statusCode).toBe(202);
    expect(created.json().standby).toMatchObject({ status: 'building', autoFailover: true, goneAfterSeconds: 30, silentAfterSeconds: 600 });
    await settledReady();
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_create', 'cache', { databaseId: 10, standbyId: 1, autoFailover: true, synchronous: false });
    // The database answers: no failover in waiting.
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ failover: null, standby: { status: 'ready', autoFailover: true } });
    // The database does not answer, and its container was stopped: the panel starts it again at once, and the wait is on the page.
    w.answers = false;
    w.primaryRunning = false;
    w.facts = { status: 'exited', restartCount: 0, startedAt: 's0' };
    await standbyTick(db, () => undefined, cacheStandbyDeps as never);
    expect(calls).toContain(`start ${data}`);
    const waiting = (await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json();
    expect(waiting.failover).toMatchObject({ reason: 'its container is exited', since: expect.any(String), at: expect.any(String) });
    expect(Date.parse(waiting.failover.at) - Date.parse(waiting.failover.since)).toBe(30_000);
    expect(audit).toHaveBeenCalledWith(db, null, 'database.standby_primary_restart', 'cache', { databaseId: 10, standbyId: 1, state: 'exited' });
    // Disarmed: the wait is over, and the database is not watched any more.
    const disarmed = await a.inject({ method: 'PUT', url: standbyUrl, headers: as, payload: { autoFailover: false } });
    expect(disarmed.statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: standbyUrl, headers: as })).json()).toMatchObject({ failover: null, standby: { autoFailover: false, goneAfterSeconds: 30 } });
    expect(audit).toHaveBeenCalledWith(db, 1, 'database.standby_auto_failover', 'cache: disarmed', { databaseId: 10, standbyId: 1, on: false });
  });

// A Redis database on a node has its standby through the agent: test/lib/cacheStandbyNode.test.ts (the agent client is not mocked in this file).
});
