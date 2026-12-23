/**
 * N12: a standby of a PostgreSQL database and its promotion (lib/databaseStandby.ts)
 * against a real migrated SQLite, with Docker's answers injected: what the
 * primary and the standby say, and what each step leaves behind.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databases, databaseStandbys, databaseUpgrades, users, type Database, type DB } from '@ninedeploy/db';

const audits = vi.hoisted(() => [] as Array<{ action: string; detail: string; meta: Record<string, unknown> }>);
vi.mock('../../src/lib/audit.js', () => ({
  audit: vi.fn(async (_db: unknown, _actor: unknown, action: string, detail: string, meta: Record<string, unknown> = {}) => { audits.push({ action, detail, meta }); }),
}));

import type { HttpError } from '../../src/lib/errors.js';
import type { ContainerFacts } from '../../src/engine/postgresStandby.js';
import {
  FAILOVER_GRACE_MS, SILENT_GRACE_MS, assertNoStandbyPromotion, configureFailover, createStandby, failoverSettings, finalizeStandby, finishPromotion, keptVolume, liveStandby, measureStandby, newestPromotion, newestStandby, pinnedBaseBackups, promoteStandby,
  recoverInterruptedStandbys, releaseSynchronousStandby, removeStandby, rewindStandby, setAutoFailover, standbyInfo, standbyRefusal, standbyStatus, standbyTick, type StandbyDeps, pruneFinishedStandbys,
} from '../../src/lib/databaseStandby.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let close: () => void;
let dir: string;

const BASE = 'nd-20261128T110000000Z';
const SB_VOLUME = 'nd-db-orders-data-sb1';
/** The volume the database ran on before a promotion, kept until a finalize or a rewind. */
const KEPT = 'nd-db-orders-data';
/** The world's clock starts here. */
const T0 = Date.UTC(2026, 10, 28, 11, 0);
const bytes = (hex: string): number => Number.parseInt(hex, 16);

/**
 * The world a standby lives in: whether the primary and the standby run, what
 * the standby has replayed, and the volumes that exist. Every step the
 * library takes is written to `calls`. The clock is the world's own: a sleep
 * moves it, so a wait ends when the code decides, not when the test is tired.
 * `over` replaces a hand; `worldOver` sets what the world is like.
 */
function world(over: Partial<StandbyDeps> = {}, worldOver: Partial<{ streams: boolean; configured: boolean; receiver: string | null; rewinds: boolean; rewindFails: string | null }> = {}) {
  const calls: string[] = [];
  const w = {
    primaryRunning: true,
    /** Whether the primary's server answers a query. */
    answers: true,
    /** How often the primary was asked. */
    asked: 0,
    standbyRunning: false,
    inRecovery: true,
    replay: null as string | null,
    /** How the standby's WAL receiver says it receives from the primary; null when it replays the archive only. */
    receiver: null as string | null,
    /** Whether the host can stream a standby from its primary (a node's agent may be too old to). */
    streams: true,
    /** Whether the standby's command streams, as Docker would say of it: it is, when it was started with streaming. */
    configured: false,
    /** Whether the host can bring the previous volume back (the same agent release as streaming). */
    rewinds: true,
    /** What a rewind on this host fails with; null when it succeeds. */
    rewindFails: null as string | null,
    /** The volume the standby's container was last started on. */
    startedOn: null as string | null,
    readOnly: false,
    /** What the primary holds for `synchronous_standby_names` (synchronous replication): empty when its commits wait for no standby. */
    sync: '' as string,
    clock: T0,
    /** What Docker would say of the primary's container; null when there is none, undefined when Docker itself does not answer. */
    facts: { status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00Z', streaming: false } as ContainerFacts | null | undefined,
    volumes: new Set(['nd-db-orders-data']),
    ...worldOver,
  };
  const deps: StandbyDeps = {
    containerRunning: async (container) => (container === 'nd-db-orders' ? w.primaryRunning : w.standbyRunning),
    containerFacts: async (container) => {
      if (w.facts === undefined) throw new Error('`docker inspect` exited 1: Cannot connect to the Docker daemon');
      // The standby's own container runs when the standby does, and streams when it was started with it.
      if (container === 'nd-db-orders-standby') return { status: w.standbyRunning ? 'running' : 'exited', restartCount: 0, startedAt: '2026-11-28T10:00:00Z', streaming: w.configured };
      return w.facts;
    },
    switchWal: async () => { calls.push('switch-wal'); w.replay = '0/4000000'; return '0/4000000'; },
    primaryLsn: async () => {
      w.asked++;
      if (!w.answers) throw new Error('`docker exec` exited 1: connection refused');
      return '0/5000000';
    },
    state: async () => (w.standbyRunning ? { inRecovery: w.inRecovery, replayLsn: w.replay, receiver: w.receiver } : null),
    setReadOnly: async (_d, readOnly) => { calls.push(`read-only ${readOnly}`); w.readOnly = readOnly; },
    waitReady: async (container) => { calls.push(`ready ${container}`); },
    promote: async () => { calls.push('promote'); w.inRecovery = false; },
    removePrimary: async () => { calls.push('remove-primary'); w.primaryRunning = false; },
    stopStandby: async () => { calls.push('stop-standby'); w.standbyRunning = false; },
    start: async (d) => { calls.push(`start ${d.volumeName}`); w.primaryRunning = true; },
    resetRestoreSetting: async () => { calls.push('reset-restore'); },
    syncState: async () => {
      if (!w.answers) throw new Error('`docker exec` exited 1: connection refused');
      return w.sync !== '';
    },
    setSynchronous: async (_d, on) => {
      calls.push(on ? 'sync on' : 'sync off');
      w.sync = on ? 'FIRST 1 (walreceiver)' : '';
    },
    standbyStreams: async () => w.standbyRunning && w.receiver === 'streaming',
    probe: async () => true,
    attachBridges: async (_d, slugs) => { calls.push(`bridges ${slugs.join(',')}`); },
    maintenance: (_d, _log, op) => op(),
    baseBackup: async () => { calls.push('base-backup'); return BASE; },
    inventory: async () => ({
      segments: [{ name: '000000010000000000000004', timeline: 1, ordinal: 4, sizeBytes: 1, archivedAt: new Date('2026-11-28T11:00:00Z') }],
      baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0,
    }),
    createVolume: async (d, id) => { calls.push(`create-volume nd-db-${d.slug}-data-sb${id}`); w.volumes.add(`nd-db-${d.slug}-data-sb${id}`); },
    prepareVolume: async (_d, _id, label) => { calls.push(`prepare ${label}`); },
    startStandby: async (_d, _id, _log, streaming, volume) => {
      calls.push('start-standby');
      w.startedOn = volume;
      w.standbyRunning = true;
      w.inRecovery = true;
      w.replay = '0/3000000';
      w.configured = streaming;
      // A standby started with streaming connects at once (measured: within a second).
      w.receiver = streaming ? 'streaming' : null;
    },
    canStream: async () => w.streams,
    allowStreaming: async () => { calls.push('allow-streaming'); return w.streams; },
    rewind: async (_d, volume) => {
      calls.push(`rewind ${volume}`);
      if (w.rewindFails) throw new Error(w.rewindFails);
    },
    canRewind: async () => w.rewinds,
    volumeExists: async (name) => w.volumes.has(name),
    removeVolume: async (name) => { calls.push(`remove-volume ${name}`); w.volumes.delete(name); },
    dataDirBytes: async () => 1024 * 1024,
    freeBytes: async () => 2 * 1024 ** 3,
    sleep: async (ms) => { w.clock += ms; },
    now: () => w.clock,
    ...over,
  };
  return { deps, calls, w };
}

let seq = 0;
/** A running PostgreSQL database with PITR on, on the panel host; the first is `orders`, the next `orders2`, … (the slug is unique). */
async function insertDb(over: Partial<typeof databases.$inferInsert> = {}): Promise<Database> {
  const slug = ++seq === 1 ? 'orders' : `orders${seq}`;
  const [row] = await db.insert(databases).values({
    name: 'orders', slug, engine: 'postgres', status: 'running', version: '18', pitrEnabled: true,
    containerName: `nd-db-${slug}`, volumeName: `nd-db-${slug}-data`, username: 'nine', passwordEncrypted: 'x', dbName: 'app', ...over,
  }).returning();
  return row!;
}
const database = async (id: number) => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
const standbyRow = async (id: number) => (await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) }))!;
const settled = async (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code, e.message] as const);
const until = (check: () => Promise<unknown>) => vi.waitFor(check, { timeout: 4000 });

beforeEach(async () => {
  audits.length = 0;
  seq = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-db-standby-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  // The actor the tests name (the journal row refers to it).
  await db.insert(users).values({ id: 7, email: 'op@example.com', passwordHash: 'x', isOperator: true } as never);
  // Every test's database numbers its standbys from 1 again: what the failover watcher saw in one test must not reach the next (the boot sweep forgets it).
  await recoverInterruptedStandbys(db, () => undefined);
});
afterEach(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

/** A standby that was built and is ready. */
async function readyStandby(deps: StandbyDeps): Promise<{ d: Database; standbyId: number }> {
  const d = await insertDb();
  const s = await createStandby(db, d, 7, () => undefined, deps);
  await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
  return { d: await database(d.id), standbyId: s.id };
}

const PLANNED = ['read-only true', 'switch-wal', 'remove-primary', 'promote', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup'];
const UNPLANNED = ['remove-primary', 'promote', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup'];

describe('what can have a standby', () => {
  it('a PostgreSQL database with point-in-time recovery on, on the panel host or on a node; nothing else', async () => {
    expect(standbyRefusal(await insertDb())).toBeNull();
    const refusal = (e: HttpError | null) => (e ? [e.statusCode, e.code] : null);
    expect(refusal(standbyRefusal(await insertDb({ engine: 'mysql' })))).toEqual([422, 'standby_engine']);
    expect(refusal(standbyRefusal(await insertDb({ pitrEnabled: false })))).toEqual([409, 'standby_pitr']);
    expect(refusal(standbyRefusal(await insertDb({ previewCopyOf: 3 })))).toEqual([409, 'standby_preview']);
    expect(refusal(standbyRefusal(await insertDb({ containerName: null })))).toEqual([409, 'standby_unmanaged']);
    // A node's database is not refused by what it is: whether its agent can build one is asked of the node (test/lib/databaseStandbyNode.test.ts).
    const onNode = { ...(await insertDb()), serverId: 3, containerName: null, volumeName: null, nodeContainerName: 'nd-db-orders', nodeVolumeName: 'nd-db-orders-data' };
    expect(standbyRefusal(onNode)).toBeNull();
    expect(refusal(standbyRefusal({ ...onNode, engine: 'mysql' }))).toEqual([422, 'standby_engine']);
    expect(refusal(standbyRefusal({ ...onNode, pitrEnabled: false }))).toEqual([409, 'standby_pitr']);
  });

  it('the page is told why none can be made', async () => {
    const off = await insertDb({ pitrEnabled: false });
    expect((await standbyStatus(db, off)).refusal).toEqual({ code: 'standby_pitr', message: 'Turn on point-in-time recovery first: the standby replays the database’s WAL archive.' });
    expect((await standbyStatus(db, off)).promoteRefusal?.code).toBe('conflict');
  });

  it('and, once there is one, why it cannot be promoted with the handover', async () => {
    const { deps } = world();
    const { d } = await readyStandby(deps);
    expect(await standbyStatus(db, d, deps)).toMatchObject({ standby: { status: 'ready' }, refusal: { code: 'standby_exists' }, promoteRefusal: null });
    const down = await standbyStatus(db, d, world({ containerRunning: async () => false }).deps);
    expect(down.promoteRefusal?.code).toBe('standby_primary_down');
  });
});

describe('building a standby', () => {
  it('takes a base backup, fills a volume of its own with it, starts the standby and measures its lag', async () => {
    const { deps, calls, w } = world();
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps);
    expect(s).toMatchObject({ status: 'building', phase: 'backup', containerName: 'nd-db-orders-standby', volumeName: SB_VOLUME });
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    expect(calls).toEqual(['base-backup', `create-volume ${SB_VOLUME}`, `prepare ${BASE}`, 'allow-streaming', 'start-standby', 'ready nd-db-orders-standby']);
    // The primary is at 0/5000000, the standby has replayed up to 0/3000000: 2 MiB behind.
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', phase: null, baseBackup: BASE, replayLsn: '0/3000000', lagBytes: bytes('5000000') - bytes('3000000'), streaming: true, error: null });
    expect(w.volumes.has(SB_VOLUME)).toBe(true);
    expect(audits.map((a) => a.action)).toEqual(['database.standby_create']);
    // One live standby per database; its base backup is pinned against the retention.
    expect(await settled(createStandby(db, d, 7, () => undefined, deps))).toEqual([409, 'standby_exists', 'This database already has a standby: remove it first, or promote it.']);
    expect(await pinnedBaseBackups(db, d.id)).toEqual([BASE]);
  });

  it('refuses a database that is not running, and a copy that does not fit', async () => {
    const { deps, calls } = world({ freeBytes: async () => 1024 });
    expect(await settled(createStandby(db, await insertDb({ status: 'stopped' }), 7, () => undefined, deps))).toEqual([409, 'standby_not_running', 'The database must be running to build a standby.']);
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('failed'));
    expect((await standbyRow(s.id)).error).toContain('Not enough room for a copy of the data directory');
    // Nothing was built; the cleanup still asks for the standby's container to go.
    expect(calls).toEqual(['stop-standby']);
    expect(await liveStandby(db, d.id)).toBeNull();
  });

  it('a failure after the volume was made removes the standby and its volume, and says why', async () => {
    const { deps, calls } = world({ prepareVolume: async () => { throw new Error('tar: unexpected end of file'); } });
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('failed'));
    expect(calls).toEqual(['base-backup', `create-volume ${SB_VOLUME}`, 'stop-standby', `remove-volume ${SB_VOLUME}`]);
    expect((await standbyRow(s.id)).error).toBe('tar: unexpected end of file');
    // Nothing is left live: a new standby can be built.
    expect((await standbyStatus(db, d)).refusal).toBeNull();
  });

  it('the lag is read again on each pass; a standby that is not running says so and recovers', async () => {
    const { deps, w } = world();
    const { d } = await readyStandby(deps);
    w.standbyRunning = false;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', lagBytes: null, error: 'The standby’s container is not running. Remove the standby and create it again.' });
    w.standbyRunning = true;
    w.replay = '0/5000000';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ lagBytes: 0, error: null });
  });
});

describe('streaming from the primary', () => {
  it('the build has the primary admit the standby\u2019s connection, then starts the standby with streaming; the row says it streams', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    expect(calls.slice(3, 5)).toEqual(['allow-streaming', 'start-standby']);
    expect(w.configured).toBe(true);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', streaming: true });
  });

  it('a host that cannot stream (a node whose agent is too old) gets the standby on the archive alone', async () => {
    const { deps, calls, w } = world({}, { streams: false });
    const { d } = await readyStandby(deps);
    expect(w.configured).toBe(false);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', streaming: false, error: null });
    expect(calls).toContain('start-standby');
  });

  it('a primary that cannot be made to admit the connection fails the build, and nothing is started', async () => {
    const { deps, calls } = world({ allowStreaming: async () => { throw new Error('The primary did not say whether it admits a replication connection (it said: nothing)'); } });
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('failed'));
    expect((await standbyRow(s.id)).error).toContain('admits a replication connection');
    expect(calls).not.toContain('start-standby');
  });

  it('a standby built to stream that has not connected yet is ready all the same, and says it does not stream', async () => {
    // The WAL receiver is given half a minute to connect; it is not insisted on, for the standby catches up from the archive until it does.
    const { deps, w } = world({ startStandby: async () => { w.configured = true; w.standbyRunning = true; w.inRecovery = true; w.replay = '0/3000000'; } });
    const { d } = await readyStandby(deps);
    expect(w.clock - T0).toBe(30_000);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', streaming: false });
  });

  it('a ready standby started without streaming is started again with it once its host can; the next pass only measures', async () => {
    const { deps, calls, w } = world({}, { streams: false });
    const { d } = await readyStandby(deps);
    calls.length = 0;
    // The node's agent was updated: the host can stream now.
    w.streams = true;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(calls).toEqual(['allow-streaming', 'start-standby', 'ready nd-db-orders-standby']);
    expect(w.configured).toBe(true);
    calls.length = 0;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(calls).toEqual([]);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', streaming: true });
  });

  it('a start that does not take is not repeated on every pass: once in ten minutes', async () => {
    const { deps, w } = world();
    const { d } = await readyStandby(deps);
    let starts = 0;
    deps.startStandby = async () => { starts++; };
    // Docker keeps saying the standby's command does not stream: the start does not take.
    w.configured = false;
    const s = (await liveStandby(db, d.id))!;
    await measureStandby(db, s, deps);
    await measureStandby(db, s, deps);
    expect(starts).toBe(1);
    w.clock += 10 * 60_000;
    await measureStandby(db, s, deps);
    expect(starts).toBe(2);
  });

  it('a host that still cannot stream is asked once in ten minutes, and its primary is left alone', async () => {
    const { deps, calls } = world({}, { streams: false });
    const { d } = await readyStandby(deps);
    calls.length = 0;
    const s = (await liveStandby(db, d.id))!;
    // Asked whether it can (for a node, the agent's version), and answered no: nothing is started.
    await measureStandby(db, s, deps);
    expect(calls).toEqual(['allow-streaming']);
    await measureStandby(db, s, deps);
    expect(calls).toEqual(['allow-streaming']);
  });

  it('a standby that streams and fell back to the archive is left alone: measured as not streaming until it receives again', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    calls.length = 0;
    w.receiver = null;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', streaming: false });
    expect(calls).toEqual([]);
    w.receiver = 'catchup';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ streaming: true });
    // Still trying to connect: not streaming yet.
    w.receiver = 'connect';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ streaming: false });
  });

  it('a standby that is not running is measured as not streaming, and says it is down', async () => {
    const { deps, w } = world();
    const { d } = await readyStandby(deps);
    w.standbyRunning = false;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(await liveStandby(db, d.id)).toMatchObject({ streaming: false, error: expect.stringContaining('not running') });
  });

  it('the page is told why a standby does not stream on a node whose agent is too old, and nothing else', async () => {
    const { deps, w } = world({}, { streams: false });
    const { d } = await readyStandby(deps);
    const refusal = (await standbyStatus(db, d, deps)).streamingRefusal!;
    expect(refusal.code).toBe('standby_agent_streams');
    expect(refusal.message).toContain('0.21.1 or newer');
    // A host that cannot say whether it can: that is what the page says, not a guess.
    const unsure = await standbyStatus(db, d, world({ canStream: async () => { throw new Error('the server row could not be read'); } }).deps);
    expect(unsure.streamingRefusal).toMatchObject({ code: 'conflict', message: 'the server row could not be read' });
    // A host that can stream says nothing, whether the standby streams or fell back for now.
    w.streams = true;
    w.receiver = null;
    expect((await standbyStatus(db, d, deps)).streamingRefusal).toBeNull();
    w.receiver = 'streaming';
    expect((await standbyStatus(db, d, deps)).streamingRefusal).toBeNull();
  });
});

describe('a planned promotion loses nothing', () => {
  it('hands over in order, switches the row, starts the promoted volume under the primary’s name and takes a base backup on the new timeline', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    const admitted = await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    expect(admitted).toMatchObject({ status: 'promoting', phase: 'catchup', handover: 'planned' });
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(calls.slice(6)).toEqual(PLANNED);
    expect(w.readOnly).toBe(true);
    // The archive stays where the primary wrote it, and the row names it now that the data volume is another.
    const after = await database(d.id);
    expect(after).toMatchObject({ volumeName: SB_VOLUME, pitrArchiveVolume: 'nd-db-orders-data-wal', status: 'running', pitrEnabled: true });
    expect(after.pitrBaseBackupAt).toBeInstanceOf(Date);
    const row = await standbyRow(standbyId);
    expect(row).toMatchObject({ status: 'promoted', phase: null, previousVolume: 'nd-db-orders-data', handover: 'planned', lagBytes: null, replayLsn: null });
    expect(row.promotedAt).toBeInstanceOf(Date);
    expect(audits.map((a) => a.action)).toEqual(['database.standby_create', 'database.standby_promote', 'database.standby_promoted']);
    // The lifecycle of the database is free again.
    await assertNoStandbyPromotion(db, d.id);
  });

  it('is refused with the handover while the primary does not answer', async () => {
    const { deps, w } = world();
    const { d } = await readyStandby(deps);
    w.primaryRunning = false;
    expect(await settled(promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps))).toEqual([409, 'standby_primary_down', expect.stringContaining('Promote without the handover')]);
    const bare = await insertDb({ name: 'none' });
    expect(await settled(promoteStandby(db, bare, { handover: 'planned' }, 7, () => undefined))).toEqual([409, 'conflict', 'This database has no standby to promote.']);
    expect((await liveStandby(db, d.id))?.status).toBe('ready');
  });

  it('is refused without the handover while the primary does answer', async () => {
    const { deps } = world();
    const { d } = await readyStandby(deps);
    expect(await settled(promoteStandby(db, d, { handover: 'unplanned' }, 7, () => undefined, deps))).toEqual([409, 'standby_primary_running', expect.stringContaining('stop the database first')]);
    expect((await liveStandby(db, d.id))?.status).toBe('ready');
  });
});

describe('a promotion without the handover', () => {
  it('removes the primary, promotes, and switches; nothing is asked of the primary', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    await promoteStandby(db, d, { handover: 'unplanned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(calls.slice(6)).toEqual(UNPLANNED);
    expect(w.readOnly).toBe(false);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: 'nd-db-orders-data', failoverReason: null });
  });
});

describe('a promotion without the handover replays the archive first', () => {
  const INVENTORY = {
    segments: [{ name: '000000010000000000000004', timeline: 1, ordinal: 4, sizeBytes: 1, archivedAt: new Date(T0) }],
    baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0,
  };

  it('waits until the standby replayed the end of the archive, read from the standby’s own container', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    // Behind by one segment (the end of the archive is at 0/4000000); it gets there at its third look.
    let looks = 0;
    deps.state = async () => ({ inRecovery: w.inRecovery, replayLsn: ++looks > 2 ? '0/4000000' : '0/3000000' });
    const inventories: unknown[][] = [];
    deps.inventory = async (...args: unknown[]) => { inventories.push(args); return INVENTORY; };
    await promoteStandby(db, d, { handover: 'unplanned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(calls.slice(6)).toEqual(UNPLANNED);
    // Not through the primary's container: there is nothing to ask of it.
    expect(inventories).toHaveLength(1);
    expect(inventories[0]![1]).toBe('nd-db-orders-standby');
    // Two seconds pass between a look and the next: the look that found it in recovery, one that found it behind, then the end.
    expect(w.clock - T0).toBe(2_000);
    expect((await standbyRow(standbyId)).error).toBeNull();
  });

  it('a standby that does not reach the end in two minutes is promoted with what it has, and it is said', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deps, w } = world({ promote: async () => { await gate; w.inRecovery = false; } });
    const { d, standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    const logs: string[] = [];
    await promoteStandby(db, d, { handover: 'unplanned' }, 7, (line) => logs.push(line), deps);
    // Two minutes of looks at a standby that stays behind; then it is promoted all the same.
    await until(async () => expect((await standbyRow(standbyId)).error).toContain('The standby was promoted without reaching the end of the archive: Timed out: the standby did not replay the end of the archive.'));
    expect(w.clock - T0).toBe(2 * 60_000);
    expect(logs.join('\n')).toContain('The standby is promoted without reaching the end of the archive: Timed out');
    release();
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect((await standbyRow(standbyId)).error).toBeNull();
  });

  it('a standby that is out of recovery already has nothing to wait for', async () => {
    const { deps, w } = world();
    let inventories = 0;
    deps.inventory = async () => { inventories++; throw new Error('the archive must not be read'); };
    const { standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    w.inRecovery = false;
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'promote', handover: 'unplanned' }).where(eq(databaseStandbys.id, standbyId));
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
    // The archive is not read, and no time passes.
    expect(inventories).toBe(0);
    expect(w.clock).toBe(T0);
  });
});

describe('a promotion that cannot go on', () => {
  it('an abandoned handover whose primary died in the meantime starts it again', async () => {
    let dead = false;
    const { deps, calls, w } = world({
      containerRunning: async (container) => (container === 'nd-db-orders' ? !dead : w.standbyRunning),
      now: () => { w.clock += 10 * 60_000; return w.clock; },
      switchWal: async () => { calls.push('switch-wal'); dead = true; throw new Error('the primary went away'); },
    });
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    // It answered at the admission and died during the handover: nothing irreversible happened, so it is brought back.
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('ready'));
    expect(calls.slice(6)).toEqual(['read-only true', 'switch-wal', 'start nd-db-orders-data', 'ready nd-db-orders', 'read-only false']);
    expect(w.readOnly).toBe(false);
    expect(await database(d.id)).toMatchObject({ volumeName: 'nd-db-orders-data', status: 'running' });
    expect((await standbyRow(standbyId)).error).toContain('the promotion was abandoned; the primary runs again');
  });

  it('is abandoned before the primary is removed: the primary runs again, writable, and the standby stays ready', async () => {
    // A clock that jumps ten minutes at every read, and a standby that never catches up: the wait ends at once.
    const { deps, calls, w } = world({
      now: () => { w.clock += 10 * 60_000; return w.clock; },
      switchWal: async () => { calls.push('switch-wal'); return '0/4000000'; },
    });
    const { d, standbyId } = await readyStandby(deps);
    w.replay = '0/1000000';
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('ready'));
    expect(calls.slice(6)).toEqual(['read-only true', 'switch-wal', 'read-only false']);
    expect(w.readOnly).toBe(false);
    expect(await database(d.id)).toMatchObject({ volumeName: 'nd-db-orders-data', status: 'running' });
    const row = await standbyRow(standbyId);
    expect(row.status).toBe('ready');
    expect(row.error).toContain('the promotion was abandoned; the primary runs again');
    // Nothing irreversible happened: the primary's volume is still the database's, and nothing was promoted.
    expect(calls).not.toContain('remove-primary');
    expect(calls).not.toContain('promote');
  });

  it('a failure after the standby was promoted leaves the row promoting, and the next pass continues', async () => {
    let answers = false;
    const { deps, calls } = world({ probe: async () => answers });
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await database(d.id)).volumeName).toBe(SB_VOLUME));
    await until(async () => expect(calls.filter((c) => c === `start ${SB_VOLUME}`)).toHaveLength(1));
    expect(calls).not.toContain('reset-restore');
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'promoting', phase: 'start' });
    answers = true;
    // The scheduler's pass finds the row promoting and continues it.
    await standbyTick(db, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    // Promoted once, started twice: the second start is the continuation.
    expect(calls.filter((c) => c === 'promote')).toHaveLength(1);
    expect(calls.filter((c) => c === `start ${SB_VOLUME}`)).toHaveLength(2);
  });

  it('keeps the lifecycle routes refusing while it runs', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deps, calls } = world({ removePrimary: async () => { calls.push('remove-primary'); await gate; } });
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect(calls).toContain('remove-primary'));
    expect(await settled(assertNoStandbyPromotion(db, d.id))).toEqual([409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.']);
    expect(await settled(removeStandby(db, d, 7, () => undefined, deps))).toEqual([409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.']);
    release();
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });
});

describe('after a restart of the panel', () => {
  it('a build that was running is removed and marked failed', async () => {
    const { deps } = world();
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('ready'));
    // What a restart leaves: the row still says building, and no process runs the build.
    await db.update(databaseStandbys).set({ status: 'building', phase: 'prepare' }).where(eq(databaseStandbys.id, s.id));
    const fresh = world();
    expect(await recoverInterruptedStandbys(db, () => undefined, fresh.deps)).toBe(1);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart of the panel; create the standby again.' });
    expect(await liveStandby(db, d.id)).toBeNull();
    expect(fresh.calls).toEqual(['stop-standby']);
    expect(audits.map((a) => a.action)).toContain('database.standby_failure');
  });

  const promoting = (standbyId: number, phase: string, handover: 'planned' | 'unplanned') =>
    db.update(databaseStandbys).set({ status: 'promoting', phase, handover }).where(eq(databaseStandbys.id, standbyId));

  it('continues a planned promotion from the drain: the handover is made again, then the rest', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await readyStandby(deps);
    await promoting(standbyId, 'drain', 'planned');
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(6)).toEqual(PLANNED);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
    void w;
  });

  it('continues from the stop of the primary: the standby is promoted and the row switched', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    // The standby had replayed the archive's last segment before the panel went away.
    w.replay = '0/4000000';
    await promoting(standbyId, 'stop-primary', 'planned');
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(6)).toEqual(['remove-primary', ...UNPLANNED.slice(1)]);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
  });

  it('continues from the promotion itself: a standby that is already out of recovery is not promoted twice', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    w.inRecovery = false;
    await promoting(standbyId, 'promote', 'unplanned');
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(6)).toEqual(['remove-primary', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup']);
  });

  it('continues after the switch: only the start and the base backup are left', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    w.inRecovery = false;
    await db.transaction(async (tx) => {
      await tx.update(databases).set({ volumeName: SB_VOLUME, pitrArchiveVolume: 'nd-db-orders-data-wal', status: 'stopped' }).where(eq(databases.id, d.id));
      await tx.update(databaseStandbys).set({ status: 'promoting', phase: 'start', handover: 'unplanned', previousVolume: 'nd-db-orders-data' }).where(eq(databaseStandbys.id, standbyId));
    });
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(6)).toEqual(['stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup']);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
  });
});

describe('removing and finalizing', () => {
  it('a ready standby goes with its volume; the archive keeps the base backup', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    await removeStandby(db, d, 7, () => undefined, deps);
    expect(calls.slice(6)).toEqual(['stop-standby', `remove-volume ${SB_VOLUME}`]);
    expect(w.volumes.has(SB_VOLUME)).toBe(false);
    expect(await liveStandby(db, d.id)).toBeNull();
    expect(await settled(removeStandby(db, d, 7, () => undefined, deps))).toEqual([409, 'conflict', 'This database has no standby to remove.']);
  });

  it('finalize deletes the previous volume once the database left it, and only then', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    expect(await settled(finalizeStandby(db, d, 7, () => undefined, deps))).toEqual([409, 'conflict', 'There is no promoted standby to finalize.']);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    await finalizeStandby(db, await database(d.id), 7, () => undefined, deps);
    expect(calls.at(-1)).toBe('remove-volume nd-db-orders-data');
    expect(w.volumes.has('nd-db-orders-data')).toBe(false);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'finalized', previousVolume: 'nd-db-orders-data' });
    // With no live standby, a new one can be built on the promoted database.
    expect((await standbyStatus(db, await database(d.id))).refusal).toBeNull();
  });
});

describe('the previous volume brought back', () => {
  const log = () => undefined;
  const ready = (databaseId: number) => until(async () => expect((await liveStandby(db, databaseId))?.status).toBe('ready'));
  const failed = (standbyId: number) => until(async () => expect((await standbyRow(standbyId)).status).toBe('failed'));
  /** A database whose standby was promoted by hand: it runs on the standby's volume, and the volume it ran on before is kept. */
  async function promotedDb(deps: StandbyDeps): Promise<{ d: Database; promotionId: number }> {
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(await keptVolume(db, await database(d.id))).toMatchObject({ standbyId, volumeName: KEPT, automatic: false });
    return { d: await database(d.id), promotionId: standbyId };
  }

  it('the page says whether the kept volume can be brought back, and why not when it cannot', async () => {
    const { deps, w } = world();
    const { d, promotionId } = await promotedDb(deps);
    expect(await standbyStatus(db, d, deps)).toMatchObject({ previous: { volumeName: KEPT }, rewindRefusal: null });
    // A node whose agent is too old for it.
    w.rewinds = false;
    const agent = (await standbyStatus(db, d, deps)).rewindRefusal!;
    expect(agent.code).toBe('standby_agent_rewind');
    expect(agent.message).toContain('0.21.1 or newer');
    // A host that cannot say whether it can: that is what the page says, not a guess.
    expect((await standbyStatus(db, d, world({ canRewind: async () => { throw new Error('the server row could not be read'); } }).deps)).rewindRefusal).toEqual({ code: 'conflict', message: 'the server row could not be read' });
    w.rewinds = true;
    // The database is not running, and an upgrade of it is (what the page is shown is read from the row as it is now).
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
    expect((await standbyStatus(db, await database(d.id), deps)).rewindRefusal?.code).toBe('standby_not_running');
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    await db.insert(databaseUpgrades).values({
      databaseId: d.id, engine: 'postgres', fromMajor: 17, toMajor: 18, targetVersion: '18', fromImage: 'postgres:17', toImage: 'postgres:18',
      previousVolume: 'nd-db-orders-data-sb1', targetVolume: 'nd-db-orders-data-sb1-new', status: 'running',
    });
    expect((await standbyStatus(db, await database(d.id), deps)).rewindRefusal?.message).toContain('A major upgrade of this database is running');
    await db.update(databaseUpgrades).set({ status: 'failed' }).where(eq(databaseUpgrades.databaseId, d.id));
    // A standby is live: it is the same reason no standby can be created.
    await createStandby(db, d, 7, log, deps);
    await ready(d.id);
    const status = await standbyStatus(db, d, deps);
    expect(status.rewindRefusal).toEqual(status.refusal);
    expect(status.rewindRefusal?.code).toBe('standby_exists');
    // Nothing is kept: nothing is said.
    await removeStandby(db, await database(d.id), 7, log, deps);
    await db.update(databaseStandbys).set({ previousVolume: null }).where(eq(databaseStandbys.id, promotionId));
    expect(await standbyStatus(db, d, deps)).toMatchObject({ previous: null, rewindRefusal: null });
  });

  it('brings it back as the standby: the primary admits the connection, the volume is rewound, and the standby is started on it, streaming; no copy is made', async () => {
    const { deps, calls, w } = world();
    const { d, promotionId } = await promotedDb(deps);
    const before = calls.length;
    const s = await rewindStandby(db, d, 7, log, deps);
    expect(s).toMatchObject({ status: 'building', phase: 'rewind', containerName: 'nd-db-orders-standby', volumeName: KEPT, baseBackup: '', autoFailover: false });
    // The volume is the standby's from here: no longer the one kept until a finalize, which must not delete it under the standby.
    expect(await standbyRow(promotionId)).toMatchObject({ status: 'promoted', previousVolume: null });
    expect(await standbyStatus(db, d, deps)).toMatchObject({ standby: { id: s.id, status: 'building', phase: 'rewind' }, previous: null, rewindRefusal: null });
    await ready(d.id);
    expect(calls.slice(before)).toEqual(['allow-streaming', `rewind ${KEPT}`, 'start-standby', 'ready nd-db-orders-standby']);
    expect(w.startedOn).toBe(KEPT);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', phase: null, volumeName: KEPT, baseBackup: '', streaming: true, lagBytes: bytes('5000000') - bytes('3000000'), error: null });
    expect(audits).toContainEqual({ action: 'database.standby_rewind', detail: `orders: bringing back ${KEPT} as the standby`, meta: { databaseId: d.id, standbyId: s.id, volume: KEPT } });
    // Nothing is kept now: a second one has nothing to bring back.
    expect(await settled(rewindStandby(db, await database(d.id), 7, log, deps))).toEqual([409, 'standby_rewind_none', 'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.']);
  });

  it('is refused, and nothing changes, when no volume is kept, when it is gone from its host, when the host cannot rewind, when the database is not running, or while a standby is live', async () => {
    const { deps, w } = world();
    const d = await insertDb();
    // Nothing was promoted.
    expect(await settled(rewindStandby(db, d, 7, log, deps))).toEqual([409, 'standby_rewind_none', 'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.']);
    const first = await createStandby(db, d, 7, log, deps);
    await ready(d.id);
    await promoteStandby(db, d, { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await standbyRow(first.id)).status).toBe('promoted'));
    // What the journal reads is the row as it is now.
    const promoted = async () => database(d.id);
    // The volume is no longer on its host.
    w.volumes.delete(KEPT);
    expect(await settled(rewindStandby(db, await promoted(), 7, log, deps))).toEqual([409, 'standby_rewind_volume', `The previous volume ${KEPT} is no longer on its host.`]);
    w.volumes.add(KEPT);
    // A node whose agent is too old for it.
    expect(await settled(rewindStandby(db, await promoted(), 7, log, world({}, { rewinds: false }).deps))).toEqual([409, 'standby_agent_rewind', "The node's agent is too old to bring the previous volume back; update it to 0.21.1 or newer."]);
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
    expect((await settled(rewindStandby(db, await promoted(), 7, log, deps)))[1]).toBe('standby_not_running');
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    // A standby is live: no second one, and not by a rewind either.
    const live = await createStandby(db, await promoted(), 7, log, deps);
    await ready(d.id);
    expect((await settled(rewindStandby(db, await promoted(), 7, log, deps)))[1]).toBe('standby_exists');
    expect(await liveStandby(db, d.id)).toMatchObject({ id: live.id, status: 'ready' });
    // Through all of it the volume is kept, and on its host.
    expect(await standbyRow(first.id)).toMatchObject({ status: 'promoted', previousVolume: KEPT });
    expect(w.volumes.has(KEPT)).toBe(true);
    expect(audits.map((a) => a.action)).not.toContain('database.standby_rewind');
  });

  it.each([
    { what: 'the rewind itself', rewindFails: 'pg_rewind: error: target server must be shut down cleanly', startFails: false },
    { what: 'the start of the volume', rewindFails: null, startFails: true },
  ] as const)('a build that fails at $what keeps the volume and gives it back to the promotion; the row says so, and finalize is what is left for it', async ({ rewindFails, startFails }) => {
    const { deps, calls, w } = world({}, { rewindFails });
    // The start of the kept volume alone fails; the standby built from a base backup starts as ever.
    const start = deps.startStandby;
    if (startFails) deps.startStandby = async (d, id, l, streaming, volume) => {
      if (volume === KEPT) throw new Error('the volume would not start');
      await start(d, id, l, streaming, volume);
    };
    const { d, promotionId } = await promotedDb(deps);
    const s = await rewindStandby(db, d, 7, log, deps);
    await failed(s.id);
    const why = rewindFails ?? 'the volume would not start';
    expect(await standbyRow(s.id)).toMatchObject({ status: 'failed', volumeName: KEPT, error: `The previous volume was not brought back: ${why} It is kept: delete it (finalize), or bring it back again.` });
    // Kept again, as before: the promotion names it, the page shows it, and it is still on its host.
    expect(await standbyRow(promotionId)).toMatchObject({ previousVolume: KEPT });
    expect(await standbyStatus(db, await database(d.id), deps)).toMatchObject({ previous: { standbyId: promotionId, volumeName: KEPT }, rewindRefusal: null });
    expect(w.volumes.has(KEPT)).toBe(true);
    expect(calls).not.toContain(`remove-volume ${KEPT}`);
    // Brought back again.
    const again = await rewindStandby(db, await database(d.id), 7, log, deps);
    await failed(again.id);
    expect(await standbyRow(again.id)).toMatchObject({ status: 'failed', volumeName: KEPT });
    // Or deleted: that is what is left for it.
    await finalizeStandby(db, await database(d.id), 7, log, deps);
    expect(w.volumes.has(KEPT)).toBe(false);
    expect(await standbyRow(promotionId)).toMatchObject({ status: 'finalized', previousVolume: KEPT });
  });

  it('a returned standby that does not connect to the database fails the build, and the volume is kept: it has nothing to fall back on but the WAL since the promotion', async () => {
    const { deps, calls, w } = world();
    // Docker would say of this standby that its receiver keeps trying and never streams: the database answers that the segment it asks for is gone.
    const start = deps.startStandby;
    deps.startStandby = async (d, id, l, streaming, volume) => {
      await start(d, id, l, streaming, volume);
      w.receiver = 'connect';
    };
    const { d, promotionId } = await promotedDb(deps);
    const before = w.clock;
    const s = await rewindStandby(db, d, 7, log, deps);
    await failed(s.id);
    // Half a minute is given for the connection; then it is said, where a standby built from a base backup would be ready all the same.
    expect(w.clock - before).toBe(30_000);
    expect(await standbyRow(s.id)).toMatchObject({
      status: 'failed',
      error: 'The previous volume was not brought back: the volume did not connect to the database within 30 seconds: the WAL it needs since the promotion may be gone from the database and from the archive (the retention removes it with the base backups before the newest). Create a standby from a base backup instead It is kept: delete it (finalize), or bring it back again.',
    });
    expect(await standbyRow(promotionId)).toMatchObject({ previousVolume: KEPT });
    expect(w.volumes.has(KEPT)).toBe(true);
    expect(calls).toContain('stop-standby');
    expect(calls).not.toContain(`remove-volume ${KEPT}`);
  });

  it('the returned volume is a standby like any other: it can be promoted again, and then the other volume comes back the same way', async () => {
    const { deps, calls, w } = world();
    const { d } = await promotedDb(deps);
    const back = await rewindStandby(db, d, 7, log, deps);
    await ready(d.id);
    await promoteStandby(db, await database(d.id), { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await standbyRow(back.id)).status).toBe('promoted'));
    expect(await database(d.id)).toMatchObject({ volumeName: KEPT, status: 'running' });
    expect(await standbyRow(back.id)).toMatchObject({ volumeName: KEPT, baseBackup: '', previousVolume: SB_VOLUME });
    expect(await keptVolume(db, await database(d.id))).toMatchObject({ standbyId: back.id, volumeName: SB_VOLUME, automatic: false });
    const again = await rewindStandby(db, await database(d.id), 7, log, deps);
    expect(again).toMatchObject({ status: 'building', phase: 'rewind', volumeName: SB_VOLUME });
    await ready(d.id);
    expect(w.startedOn).toBe(SB_VOLUME);
    expect(calls).toContain(`rewind ${SB_VOLUME}`);
  });

  it('after a restart of the panel a build that was bringing the volume back is cut, wherever it stopped: the volume stays, kept as before, and it can be brought back again', async () => {
    const { deps, w } = world();
    const { d, promotionId } = await promotedDb(deps);
    const s = await rewindStandby(db, d, 7, log, deps);
    await ready(d.id);
    // The build stays in its phase to the end: that is how a row is known for one that runs on the previous volume.
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', phase: null });
    // What a restart leaves: the row still says building, and no process runs the build.
    await db.update(databaseStandbys).set({ status: 'building', phase: 'rewind' }).where(eq(databaseStandbys.id, s.id));
    const fresh = world();
    expect(await recoverInterruptedStandbys(db, log, fresh.deps)).toBe(1);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'failed', volumeName: KEPT, error: 'Interrupted by a restart of the panel; the previous volume is kept, and may be unusable: delete it (finalize), or bring it back again.' });
    expect(fresh.calls).toEqual(['stop-standby']);
    expect(w.volumes.has(KEPT)).toBe(true);
    expect(await standbyRow(promotionId)).toMatchObject({ previousVolume: KEPT });
    expect(audits.map((a) => a.action)).toContain('database.standby_failure');
    // Again, from the start.
    const again = await rewindStandby(db, await database(d.id), 7, log, deps);
    await ready(d.id);
    expect(await standbyRow(again.id)).toMatchObject({ status: 'ready', volumeName: KEPT, streaming: true });
  });

  it('a build that belongs to no process any more is marked failed, and the volume it was bringing back stays kept', async () => {
    const { deps, calls, w } = world();
    const { d, promotionId } = await promotedDb(deps);
    const s = await rewindStandby(db, d, 7, log, deps);
    await ready(d.id);
    await db.update(databaseStandbys).set({ status: 'building', phase: 'rewind', updatedAt: new Date(w.clock - 31 * 60_000) }).where(eq(databaseStandbys.id, s.id));
    await standbyTick(db, log, deps);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'failed', error: 'The build stopped; the previous volume is kept, and may be unusable: delete it (finalize), or bring it back again.' });
    expect(calls.slice(-1)).toEqual(['stop-standby']);
    expect(w.volumes.has(KEPT)).toBe(true);
    expect(await standbyRow(promotionId)).toMatchObject({ previousVolume: KEPT });
  });

  it('the returned volume is the standby’s: removing the standby removes it, and nothing is left to finalize', async () => {
    const { deps, calls, w } = world();
    const { d } = await promotedDb(deps);
    const s = await rewindStandby(db, d, 7, log, deps);
    await ready(d.id);
    await removeStandby(db, await database(d.id), 7, log, deps);
    expect(calls.slice(-2)).toEqual(['stop-standby', `remove-volume ${KEPT}`]);
    expect(w.volumes.has(KEPT)).toBe(false);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'removed' });
    expect(await settled(finalizeStandby(db, await database(d.id), 7, log, deps))).toEqual([409, 'conflict', 'There is no previous volume to delete: it was deleted, or brought back as a standby.']);
  });

  it('a returned standby that does not stream is started again on the volume it runs on, never on one of its own', async () => {
    const { deps, calls, w } = world();
    const { d } = await promotedDb(deps);
    await rewindStandby(db, d, 7, log, deps);
    await ready(d.id);
    calls.length = 0;
    // Docker says its command does not stream.
    w.configured = false;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps);
    expect(calls).toEqual(['allow-streaming', 'start-standby', 'ready nd-db-orders-standby']);
    expect(w.startedOn).toBe(KEPT);
    expect(w.volumes.has(SB_VOLUME)).toBe(true);
  });
});

// ── the journal's own retention ────────────────────────────────────────────
describe('finished standbys leave the journal', () => {
  it('failed, finalized and removed rows go after 180 days; a promoted one names a volume and stays', async () => {
    const d = await insertDb();
    const now = Date.parse('2026-11-28T12:00:00Z');
    const day = 24 * 3600_000;
    const old = new Date(now - 200 * day);
    const recent = new Date(now - 10 * day);
    const row = (n: number, status: 'failed' | 'removed' | 'finalized' | 'promoted', at: Date) => ({
      databaseId: d.id, containerName: 'nd-db-orders-standby', volumeName: `nd-db-orders-data-sb${n}`, baseBackup: 'b', status, createdAt: at, updatedAt: at,
    });
    await db.insert(databaseStandbys).values([
      row(1, 'failed', old), row(2, 'removed', old), row(3, 'finalized', old),
      { ...row(4, 'promoted', old), previousVolume: 'nd-db-orders-data' },
      row(5, 'failed', recent),
    ]);
    expect(await pruneFinishedStandbys(db, undefined, now)).toBe(3);
    expect((await db.select().from(databaseStandbys)).map((s) => s.status).sort()).toEqual(['failed', 'promoted']);
  });
});

// ── the edge cases of an abandoned handover ────────────────────────────────
describe('the edge cases of an abandoned handover', () => {
  it('continues with the switch when the standby was promoted already, whatever failed in the handover', async () => {
    const { deps, calls, w } = world({ switchWal: async () => { throw new Error('pg_switch_wal failed: recovery is in progress'); } });
    const { standbyId } = await readyStandby(deps);
    // What a run cut after its `pg_promote()` leaves: the row still on the primary's volume, the standby a primary.
    w.inRecovery = false;
    w.replay = '0/4000000';
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'drain', handover: 'planned' }).where(eq(databaseStandbys.id, standbyId));
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(6)).toEqual(['read-only true', 'remove-primary', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup']);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
  });

  it('an abandoned handover whose standby no longer replays removes the standby with its volume', async () => {
    const { deps, calls, w } = world({
      now: () => { w.clock += 10 * 60_000; return w.clock; },
      switchWal: async () => { calls.push('switch-wal'); return '0/4000000'; },
    });
    const { d, standbyId } = await readyStandby(deps);
    // The standby is gone: nothing is left to promote, so the handover cannot be completed.
    w.replay = '0/1000000';
    w.standbyRunning = false;
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('failed'));
    expect(calls.slice(6)).toEqual(['read-only true', 'switch-wal', 'read-only false', 'stop-standby', `remove-volume ${SB_VOLUME}`]);
    expect(w.volumes.has(SB_VOLUME)).toBe(false);
    expect(await database(d.id)).toMatchObject({ volumeName: 'nd-db-orders-data', status: 'running' });
    expect((await standbyRow(standbyId)).error).toContain('the standby was removed');
    // Nothing lingers: a new standby can be built.
    expect((await standbyStatus(db, d, deps)).refusal).toBeNull();
  });

  it('a promotion a pass could not finish says why on its row, until a pass finishes it', async () => {
    let answers = false;
    const { deps } = world({ probe: async () => answers });
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await liveStandby(db, d.id))?.error).toContain('did not accept the stored credentials'));
    expect((await standbyRow(standbyId)).status).toBe('promoting');
    answers = true;
    await standbyTick(db, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', error: null });
  });
});

describe('the automatic failover', () => {
  /** What Docker says of a container a hand stopped (`docker kill`, `docker stop`): the policy leaves it so. */
  const EXITED: ContainerFacts = { status: 'exited', restartCount: 0, startedAt: 's0' };
  const RUNNING: ContainerFacts = { status: 'running', restartCount: 0, startedAt: 's0' };
  /** One pass of the scheduler, thirty seconds after the one before; what it says goes to `logs`. */
  const pass = async (deps: StandbyDeps, w: { clock: number }, logs: string[] = []) => {
    w.clock += 30_000;
    await standbyTick(db, (line) => logs.push(line), deps);
  };
  const armed = async (deps: StandbyDeps) => {
    const r = await readyStandby(deps);
    await setAutoFailover(db, r.d, 7, true);
    return r;
  };
  const plan = (d: Database, deps: StandbyDeps) => standbyStatus(db, d, deps).then((s) => s.failover);
  const actions = () => audits.map((a) => a.action);

  it('is off until it is armed, and an armed standby whose primary answers is left alone', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect(calls).not.toContain('start nd-db-orders-data');
    expect(await plan(d, deps)).toBeNull();
    expect((await standbyRow(standbyId)).status).toBe('ready');
    // Armed, with a primary that answers.
    await setAutoFailover(db, d, 7, true);
    w.answers = true;
    w.primaryRunning = true;
    w.facts = RUNNING;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect(await plan(d, deps)).toBeNull();
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(actions().slice(-1)).toEqual(['database.standby_auto_failover']);
  });

  it('a primary the watch finds silent is not asked for a setting left behind: a hung server would use up the failover\'s time', async () => {
    const { deps, w } = world();
    const { d } = await armed(deps);
    const asked = vi.spyOn(deps, 'syncState');
    await pass(deps, w);
    expect(asked).toHaveBeenCalledTimes(1);
    w.answers = false;
    await pass(deps, w);
    await pass(deps, w);
    expect(await plan(d, deps)).not.toBeNull();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a primary whose container was stopped is started again by the panel; still gone two minutes after, the standby takes over', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    const first = w.clock + 30_000;
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    await pass(deps, w);
    // Started again at once: a primary that comes back loses nothing.
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(1);
    expect(actions().slice(-2)).toEqual(['database.standby_auto_failover', 'database.standby_primary_restart']);
    expect(await plan(d, deps)).toMatchObject({ since: new Date(first), at: new Date(first + FAILOVER_GRACE_MS), reason: 'its container is exited' });
    // It does not come back: the policy restarts it, and it dies again every time.
    w.facts = { status: 'restarting', restartCount: 9, startedAt: 's9' };
    for (let i = 0; i < 3; i++) await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ since: new Date(first), reason: 'its container is restarting' });
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    // Started again once; then the promotion without the handover. (Its last call is the base backup on the new timeline; a standby is built again after it.)
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(1);
    const end = calls.lastIndexOf('base-backup');
    expect(calls.slice(end - 8, end + 1)).toEqual(UNPLANNED);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', handover: 'unplanned', failoverReason: 'The primary did not answer: its container is restarting.', previousVolume: 'nd-db-orders-data' });
    expect(actions().filter((a) => a !== 'database.standby_create').slice(-3)).toEqual(['database.standby_primary_restart', 'database.standby_failover', 'database.standby_promoted']);
    expect(audits.find((a) => a.action === 'database.standby_failover')).toMatchObject({
      detail: 'orders: automatic failover: The primary did not answer: its container is restarting.',
      meta: { databaseId: d.id, standbyId },
    });
    expect(await database(d.id)).toMatchObject({ volumeName: SB_VOLUME, status: 'running' });
  });

  it('a container that reads running between two restarts is still gone: it restarted since it last answered', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    w.answers = false;
    // A crash loop reads running now and then (measured: one to three per cent of the time).
    w.facts = { status: 'running', restartCount: 1, startedAt: 's1' };
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ reason: 'it does not answer' });
    w.facts = { status: 'running', restartCount: 2, startedAt: 's2' };
    await pass(deps, w);
    // One start since the look before: not a crash loop yet.
    expect(await plan(d, deps)).toMatchObject({ reason: 'it was started again and does not answer' });
    w.facts = { status: 'running', restartCount: 4, startedAt: 's4' };
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ reason: 'its container restarted 3 times since it last answered' });
    expect(await plan(d, deps)).toMatchObject({ at: new Date(w.clock + 60_000) });
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    // Never started again by the panel: its container was not stopped.
    expect(calls).not.toContain('start nd-db-orders-data');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect((await standbyRow(standbyId)).failoverReason).toBe('The primary did not answer: its container restarted 3 times since it last answered.');
    expect(actions()).not.toContain('database.standby_primary_restart');
  });

  it('a primary seen answering and then crash-looping is gone at once', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armed(deps);
    await pass(deps, w);
    expect(await plan(d, deps)).toBeNull();
    w.answers = false;
    w.facts = { status: 'running', restartCount: 5, startedAt: 's5' };
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ reason: 'its container restarted 5 times since it last answered', since: new Date(w.clock) });
    for (let i = 0; i < 3; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });

  it('a primary whose container runs and does not answer is given ten minutes: it may be recovering', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    const first = w.clock + 30_000;
    w.answers = false;
    w.facts = RUNNING;
    for (let i = 0; i < 19; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(await plan(d, deps)).toMatchObject({ since: new Date(first), at: new Date(first + SILENT_GRACE_MS), reason: 'it does not answer' });
    await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect((await standbyRow(standbyId)).failoverReason).toBe('The primary did not answer: it does not answer.');
    expect(calls).not.toContain('start nd-db-orders-data');
  });

  it('a primary that answers again ends the wait', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    await pass(deps, w);
    w.answers = true;
    w.facts = { status: 'running', restartCount: 1, startedAt: 's1' };
    await pass(deps, w);
    expect(await plan(d, deps)).toBeNull();
    w.answers = false;
    w.facts = { status: 'restarting', restartCount: 3, startedAt: 's3' };
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ since: new Date(w.clock) });
    await pass(deps, w);
    await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(1);
  });

  it('is not judged of a database the row does not say runs', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await armed(deps);
    w.asked = 0;
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, (await standbyRow(standbyId)).databaseId));
    w.answers = false;
    w.primaryRunning = false;
    w.standbyRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect(w.asked).toBe(0);
    expect(calls).not.toContain('start nd-db-orders-data');
    expect((await standbyRow(standbyId)).status).toBe('ready');
  });

  it('is not judged while Docker itself does not answer; the two minutes start when it does', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.standbyRunning = false;
    w.facts = undefined;
    w.asked = 0;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect(w.asked).toBe(6);
    expect(await plan(d, deps)).toBeNull();
    w.facts = EXITED;
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ since: new Date(w.clock) });
    for (let i = 0; i < 3; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(1);
  });

  it('is not judged while an upgrade of the database runs', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    await db.insert(databaseUpgrades).values({
      databaseId: d.id, engine: 'postgres', fromMajor: 17, toMajor: 18, targetVersion: '18', fromImage: 'postgres:17', toImage: 'postgres:18',
      previousVolume: 'nd-db-orders-data', targetVolume: 'nd-db-orders-data-new', status: 'running',
    });
    w.asked = 0;
    w.answers = false;
    w.primaryRunning = false;
    w.standbyRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    // An upgrade stops and starts the database on purpose: nothing is asked, started or promoted.
    expect(w.asked).toBe(0);
    expect(calls).not.toContain('start nd-db-orders-data');
    expect(await plan(d, deps)).toBeNull();
    expect((await standbyRow(standbyId)).status).toBe('ready');
    // Over and done: the watch begins at the next look, and the two minutes count from there.
    await db.update(databaseUpgrades).set({ status: 'failed' }).where(eq(databaseUpgrades.databaseId, d.id));
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ since: new Date(w.clock) });
  });

  it('says so when the primary could not be started again, tries it once in a run, and goes on watching', async () => {
    const { deps, w } = world({ start: async () => { throw new Error('the image could not be pulled'); } });
    const { d, standbyId } = await armed(deps);
    const logs: string[] = [];
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    await pass(deps, w, logs);
    expect(logs.join('\n')).toContain('The primary was not started again: the image could not be pulled.');
    expect(actions()).not.toContain('database.standby_primary_restart');
    await pass(deps, w, logs);
    expect(logs.join('\n').match(/it is started again, its standby being armed/g)).toHaveLength(1);
    expect(await plan(d, deps)).toMatchObject({ reason: 'its container is exited' });
    expect((await standbyRow(standbyId)).status).toBe('ready');
  });

  it('a build that belongs to no process any more is removed and marked failed; one touched a moment ago is left alone', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await readyStandby(deps);
    // A row that says building, nothing in this process running it, and half an hour since it was last touched.
    await db.update(databaseStandbys).set({ status: 'building', phase: 'prepare', updatedAt: new Date(w.clock - 31 * 60_000) }).where(eq(databaseStandbys.id, standbyId));
    await pass(deps, w);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'failed', error: 'The build stopped; create the standby again.' });
    expect(calls.slice(-2)).toEqual(['stop-standby', `remove-volume ${SB_VOLUME}`]);
    expect(w.volumes.has(SB_VOLUME)).toBe(false);
    // Touched a moment ago: its process may still be building it.
    await db.update(databaseStandbys).set({ status: 'building', phase: 'prepare', updatedAt: new Date(w.clock) }).where(eq(databaseStandbys.id, standbyId));
    await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('building');
  });

  it('waits for a standby that can take over: one that does not answer is not promoted', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await armed(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    w.standbyRunning = false;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(calls).not.toContain('remove-primary');
    // The standby answers again at the next pass: the database is gone for long enough.
    w.standbyRunning = true;
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });

  it('a disarmed standby is not watched', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.standbyRunning = false;
    w.facts = EXITED;
    await pass(deps, w);
    expect(await plan(d, deps)).not.toBeNull();
    await setAutoFailover(db, d, 7, false);
    expect(await plan(d, deps)).toBeNull();
    w.asked = 0;
    for (let i = 0; i < 6; i++) await pass(deps, w);
    expect(w.asked).toBe(0);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    expect(calls).not.toContain('remove-primary');
  });

  it('a restart of the panel starts the two minutes again', async () => {
    const { deps, w } = world();
    const { standbyId } = await armed(deps);
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 4; i++) await pass(deps, w);
    // The panel restarts (its boot sweep) a minute and a half into the two.
    expect(await recoverInterruptedStandbys(db, () => undefined, deps)).toBe(0);
    expect(await standbyStatus(db, await database((await standbyRow(standbyId)).databaseId), deps)).toMatchObject({ failover: null });
    w.facts = { status: 'restarting', restartCount: 9, startedAt: 's9' };
    for (let i = 0; i < 4; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });

  it('the pass does not wait for a promotion: one database’s catch-up does not hold back another’s failover', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deps } = world({ removePrimary: () => gate });
    const { standbyId } = await readyStandby(deps);
    // What a restart leaves: the row promoting, and nothing running in this process.
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'stop-primary', handover: 'unplanned' }).where(eq(databaseStandbys.id, standbyId));
    const first = await Promise.race([standbyTick(db, () => undefined, deps).then(() => 'the pass'), new Promise((resolve) => setTimeout(() => resolve('the timer'), 1_000))]);
    expect(first).toBe('the pass');
    release();
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });

  it('is armed and disarmed by an admin’s call, and refused while a promotion runs or without a standby', async () => {
    const { deps } = world();
    const { d, standbyId } = await readyStandby(deps);
    const bare = await insertDb({ name: 'none' });
    expect(await settled(setAutoFailover(db, bare, 7, true))).toEqual([409, 'conflict', 'This database has no standby.']);
    expect((await setAutoFailover(db, d, 7, true)).autoFailover).toBe(true);
    expect((await standbyRow(standbyId)).autoFailover).toBe(true);
    expect((await setAutoFailover(db, d, 7, false)).autoFailover).toBe(false);
    expect(audits.slice(-2)).toEqual([
      { action: 'database.standby_auto_failover', detail: 'orders: armed', meta: { databaseId: d.id, standbyId, on: true } },
      { action: 'database.standby_auto_failover', detail: 'orders: disarmed', meta: { databaseId: d.id, standbyId, on: false } },
    ]);
    await db.update(databaseStandbys).set({ status: 'promoting' }).where(eq(databaseStandbys.id, standbyId));
    expect(await settled(setAutoFailover(db, d, 7, true))).toEqual([409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.']);
  });

  it('a standby can be created armed', async () => {
    const { deps } = world();
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps, { autoFailover: true });
    await until(async () => expect((await standbyRow(s.id)).status).toBe('ready'));
    expect(await standbyRow(s.id)).toMatchObject({ autoFailover: true, failoverReason: null });
    expect(audits[0]).toMatchObject({ action: 'database.standby_create', meta: { autoFailover: true } });
  });

  it('is admitted on the watcher’s evidence: the container of the primary may read running at that moment', async () => {
    const { deps } = world();
    const { d, standbyId } = await readyStandby(deps);
    // The primary "runs" as far as Docker says at this instant (a crash loop reads so now and then): by hand that refuses.
    expect(await settled(promoteStandby(db, d, { handover: 'unplanned' }, 7, () => undefined, deps))).toEqual([409, 'standby_primary_running', expect.stringContaining('stop the database first')]);
    const admitted = await promoteStandby(db, d, { handover: 'unplanned', automatic: 'The primary did not answer: its container is restarting.' }, null, () => undefined, deps);
    expect(admitted).toMatchObject({ status: 'promoting', handover: 'unplanned', failoverReason: 'The primary did not answer: its container is restarting.' });
    expect(actions()).toEqual(['database.standby_create', 'database.standby_failover']);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect((await standbyRow(standbyId)).failoverReason).toBe('The primary did not answer: its container is restarting.');
  });
});

describe('after a promotion of an armed standby', () => {
  const EXITED: ContainerFacts = { status: 'exited', restartCount: 0, startedAt: 's0' };
  type World = ReturnType<typeof world>;
  /** What building a second standby from an existing base backup asks of the world: no base backup of its own. */
  const REBUILT = ['create-volume nd-db-orders-data-sb2', `prepare ${BASE}`, 'allow-streaming', 'start-standby', 'ready nd-db-orders-standby'];
  const PAUSED_NOTE = 'The automatic failover is paused: this database failed over by itself 3 times in 24 hours. Arm the standby again by hand once the cause is found.';
  const armed = async (deps: StandbyDeps) => {
    const r = await readyStandby(deps);
    await setAutoFailover(db, r.d, 7, true);
    return r;
  };
  const actions = () => audits.map((a) => a.action);

  /** The primary is stopped and never comes back; five looks later the armed standby has taken over. */
  const gone = async (deps: StandbyDeps, w: World['w'], standbyId: number) => {
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 5; i++) {
      w.clock += 30_000;
      await standbyTick(db, () => undefined, deps);
    }
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  };
  /** An earlier automatic failover of the database, `hoursAgo`. */
  const earlierFailover = (databaseId: number, now: number, hoursAgo: number, n: number) =>
    db.insert(databaseStandbys).values({
      databaseId, containerName: 'nd-db-orders-standby', volumeName: `nd-db-orders-data-old${n}`, baseBackup: '', status: 'promoted', handover: 'unplanned',
      failoverReason: 'The primary did not answer: its container is gone.', previousVolume: `nd-db-orders-data-older${n}`, promotedAt: new Date(now - hoursAgo * 60 * 60_000),
    });
  const standbyBuiltAgain = async (d: Database) => {
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    return (await liveStandby(db, d.id))!;
  };

  it('a new standby is built at once from the base backup the promotion took, and armed', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    await gone(deps, w, standbyId);
    const next = await standbyBuiltAgain(d);
    expect(next.id).toBe(standbyId + 1);
    expect(await standbyRow(next.id)).toMatchObject({ status: 'ready', autoFailover: true, baseBackup: BASE, volumeName: 'nd-db-orders-data-sb2', failoverReason: null, error: null });
    // From the promotion's base backup (the promotion's last call): none is taken again.
    const end = calls.lastIndexOf('base-backup');
    expect(calls.slice(end + 1)).toEqual(REBUILT);
    expect(calls.filter((c) => c === 'base-backup')).toHaveLength(2);
    expect(actions().slice(-2)).toEqual(['database.standby_promoted', 'database.standby_create']);
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_create', meta: { databaseId: d.id, standbyId: next.id, autoFailover: true } });
    // The page shows the new standby, and the volume the database ran on before.
    expect(await standbyStatus(db, await database(d.id), deps)).toMatchObject({
      standby: { id: next.id, status: 'ready', autoFailover: true },
      refusal: { code: 'standby_exists' },
      previous: { standbyId, volumeName: 'nd-db-orders-data', automatic: true },
    });
  });

  it('the same after a promotion by hand of an armed standby', async () => {
    const { deps } = world();
    const { d, standbyId } = await armed(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    const next = await standbyBuiltAgain(d);
    expect(next.autoFailover).toBe(true);
    expect(await standbyStatus(db, await database(d.id), deps)).toMatchObject({ previous: { standbyId, volumeName: 'nd-db-orders-data', automatic: false } });
  });

  it('nothing is built after a promotion by hand of a standby that was not armed', async () => {
    const { deps } = world();
    const { d, standbyId } = await readyStandby(deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', phase: null }));
    expect(await liveStandby(db, d.id)).toBeNull();
    // Only the standby that was promoted was ever created.
    expect(actions().filter((a) => a === 'database.standby_create')).toHaveLength(1);
  });

  it('after three automatic failovers of the database in twenty-four hours the new standby is built and left unarmed, and its row says why', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armed(deps);
    await earlierFailover(d.id, w.clock, 1, 1);
    await earlierFailover(d.id, w.clock, 23, 2);
    await gone(deps, w, standbyId);
    const next = await standbyBuiltAgain(d);
    expect(next.autoFailover).toBe(false);
    expect((await standbyRow(next.id)).error).toBe(PAUSED_NOTE);
  });

  it('a failover older than a day is not counted', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armed(deps);
    await earlierFailover(d.id, w.clock, 25, 1);
    await earlierFailover(d.id, w.clock, 30, 2);
    await gone(deps, w, standbyId);
    const next = await standbyBuiltAgain(d);
    expect(next.autoFailover).toBe(true);
    expect((await standbyRow(next.id)).error).toBeNull();
  });

  it('a promotion by hand is not counted either', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armed(deps);
    await db.insert(databaseStandbys).values({ databaseId: d.id, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-old1', baseBackup: '', status: 'promoted', handover: 'planned', previousVolume: 'nd-db-orders-data-older1', promotedAt: new Date(w.clock) });
    await gone(deps, w, standbyId);
    const next = await standbyBuiltAgain(d);
    expect(next.autoFailover).toBe(true);
  });

  it('a standby that cannot be built again, for want of room, fails with the reason and nothing else is touched', async () => {
    let room = 2 * 1024 ** 3;
    const { deps, w } = world({ freeBytes: async () => room });
    const { d, standbyId } = await armed(deps);
    // The old volume is kept beside the new copy now.
    room = 0;
    await gone(deps, w, standbyId);
    await until(async () => expect((await newestStandby(db, d.id))?.status).toBe('failed'));
    expect(await newestStandby(db, d.id)).toMatchObject({ status: 'failed', baseBackup: BASE, error: expect.stringContaining('Not enough room for a copy of the data directory') });
    expect(await liveStandby(db, d.id)).toBeNull();
    expect(await standbyStatus(db, await database(d.id), deps)).toMatchObject({ previous: { standbyId, volumeName: 'nd-db-orders-data' } });
    // The failed row is the record: the page shows its reason beside the way to try again.
    expect(actions().at(-1)).toBe('database.standby_create');
    expect(actions()).not.toContain('database.standby_rebuild_refused');
    expect(w.volumes.has('nd-db-orders-data')).toBe(true);
    expect(w.volumes.has(SB_VOLUME)).toBe(true);
  });

  it('a standby created at the same moment by hand wins: the one built again is refused, and that is said', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    const byHand = world();
    // A member clicks Create standby while the promotion takes its base backup on the new timeline.
    deps.baseBackup = async (row: Database) => {
      calls.push('base-backup');
      await createStandby(db, await database(row.id), 7, () => undefined, byHand.deps);
      return BASE;
    };
    await gone(deps, w, standbyId);
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    // The standby by hand is the one that lives: not armed, because nobody armed it.
    expect(await liveStandby(db, d.id)).toMatchObject({ id: standbyId + 1, status: 'ready', autoFailover: false });
    expect(audits.find((a) => a.action === 'database.standby_rebuild_refused')?.detail).toContain('This database already has a standby');
    expect(byHand.calls.slice(0, 5)).toEqual(['base-backup', 'create-volume nd-db-orders-data-sb2', `prepare ${BASE}`, 'allow-streaming', 'start-standby']);
  });

  it('the volume the database ran on before is deleted by a finalize while the standby built since is live', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    await gone(deps, w, standbyId);
    const next = await standbyBuiltAgain(d);
    await finalizeStandby(db, await database(d.id), 7, () => undefined, deps);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'finalized' });
    expect(w.volumes.has('nd-db-orders-data')).toBe(false);
    expect(calls.at(-1)).toBe('remove-volume nd-db-orders-data');
    // The standby built since is untouched, nothing is kept any more, and there is nothing left to finalize.
    expect(await standbyRow(next.id)).toMatchObject({ status: 'ready', autoFailover: true });
    expect((await standbyStatus(db, await database(d.id), deps)).previous).toBeNull();
    expect(await settled(finalizeStandby(db, await database(d.id), 7, () => undefined, deps))).toEqual([409, 'conflict', 'There is no promoted standby to finalize.']);
  });

  it('F2019: a base backup that fails after the promotion is taken again by the pass, and the standby is built then', async () => {
    let failures = 2;
    const { deps, calls, w } = world();
    const { d, standbyId } = await armed(deps);
    deps.baseBackup = async () => {
      calls.push('base-backup');
      if (failures-- > 0) throw new Error('no space left on device');
      return BASE;
    };
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', phase: 'backup', error: 'no space left on device' }));
    const starts = calls.filter((c) => c.startsWith('start nd-db')).length;
    const taken = () => calls.filter((c) => c === 'base-backup').length;
    // The next pass tries again at once, and fails; the passes of the next ten minutes leave it alone.
    const before = taken();
    await standbyTick(db, () => undefined, deps);
    await until(async () => expect(taken()).toBe(before + 1));
    await until(async () => expect((await standbyRow(standbyId)).error).toBe('no space left on device'));
    w.clock += 5 * 60_000;
    await standbyTick(db, () => undefined, deps);
    expect(taken()).toBe(before + 1);
    w.clock += 6 * 60_000;
    await standbyTick(db, () => undefined, deps);
    const next = await standbyBuiltAgain(d);
    expect(next).toMatchObject({ autoFailover: true, baseBackup: BASE });
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', phase: null, error: null });
    // The database that serves was not started again for it.
    expect(calls.filter((c) => c.startsWith('start nd-db')).length).toBe(starts);
  });

  it('F2019: a promotion finalized while its retry waits for the database is left as it is: the database is not started again', async () => {
    const { deps, calls } = world();
    const { d, standbyId } = await armed(deps);
    let fail = true;
    deps.baseBackup = async () => {
      calls.push('base-backup');
      if (fail) throw new Error('no space left on device');
      return BASE;
    };
    await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).error).toBe('no space left on device'));
    fail = false;
    // Another operation holds the database's locks: the retry queues behind it, and an admin finalizes meanwhile.
    let open!: () => void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    let done!: () => void;
    const ran = new Promise<void>((resolve) => { done = resolve; });
    deps.maintenance = async (_d, _log, op) => {
      await held;
      try { return await op(); } finally { done(); }
    };
    await standbyTick(db, () => undefined, deps);
    await finalizeStandby(db, await database(d.id), 7, () => undefined, deps);
    const before = [...calls];
    open();
    await ran;
    expect(calls).toEqual(before);
    expect((await standbyRow(standbyId)).status).toBe('finalized');
  });

  it('F2019: a promotion left without its base backup is not taken up again a day later, nor once a newer one took its place', async () => {
    const { deps, calls } = world();
    const { d, standbyId } = await armed(deps);
    await db.update(databaseStandbys).set({ status: 'promoted', phase: 'backup', promotedAt: new Date(T0 - 25 * 60 * 60_000) }).where(eq(databaseStandbys.id, standbyId));
    const before = calls.length;
    await standbyTick(db, () => undefined, deps);
    await until(async () => expect((await standbyRow(standbyId)).phase).toBeNull());
    expect(calls.length).toBe(before);
    expect(await liveStandby(db, d.id)).toBeNull();
  });

  it('with two promotions not finalized, the newest kept volume goes first', async () => {
    const { deps, calls, w } = world();
    const d = await insertDb();
    w.volumes.add('nd-db-orders-data-sb1');
    w.volumes.add('nd-db-orders-data-sb5');
    await db.insert(databaseStandbys).values([
      { databaseId: d.id, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb5', baseBackup: '', status: 'promoted', handover: 'planned', previousVolume: 'nd-db-orders-data-sb1', promotedAt: new Date(T0) },
      { databaseId: d.id, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb9', baseBackup: '', status: 'promoted', handover: 'planned', previousVolume: 'nd-db-orders-data-sb5', promotedAt: new Date(T0 + 60_000) },
    ]);
    await db.update(databases).set({ volumeName: 'nd-db-orders-data-sb9' }).where(eq(databases.id, d.id));
    expect(await keptVolume(db, await database(d.id))).toMatchObject({ standbyId: 2, volumeName: 'nd-db-orders-data-sb5', automatic: false });
    await finalizeStandby(db, await database(d.id), 7, () => undefined, deps);
    expect(calls).toEqual(['remove-volume nd-db-orders-data-sb5']);
    expect(await keptVolume(db, await database(d.id))).toMatchObject({ standbyId: 1, volumeName: 'nd-db-orders-data-sb1' });
    await finalizeStandby(db, await database(d.id), 7, () => undefined, deps);
    expect(await keptVolume(db, await database(d.id))).toBeNull();
    expect(await newestPromotion(db, d.id)).toBeNull();
  });
});

describe('the waits of the automatic failover', () => {
  const EXITED: ContainerFacts = { status: 'exited', restartCount: 0, startedAt: 's0' };
  const RUNNING: ContainerFacts = { status: 'running', restartCount: 0, startedAt: 's0' };
  type World = ReturnType<typeof world>;
  const pass = async (deps: StandbyDeps, w: World['w']) => {
    w.clock += 30_000;
    await standbyTick(db, () => undefined, deps);
  };
  const actions = () => audits.map((a) => a.action);
  const plan = (d: Database, deps: StandbyDeps) => standbyStatus(db, d, deps).then((s) => s.failover);
  /** An armed standby with the waits given (a silent primary is never given less time than a gone one). */
  const armedWith = async (deps: StandbyDeps, waits: { goneAfterMs: number; silentAfterMs?: number; pauseAfter?: number }) => {
    const r = await readyStandby(deps);
    await configureFailover(db, r.d, 7, { autoFailover: true, ...waits, ...(waits.silentAfterMs === undefined ? { silentAfterMs: waits.goneAfterMs } : {}) });
    return r;
  };
  const refused = (input: Parameters<typeof failoverSettings>[0], current: Parameters<typeof failoverSettings>[1] = {}) => {
    try {
      failoverSettings(input, current);
      return null;
    } catch (e) {
      return [(e as HttpError).statusCode, (e as HttpError).code];
    }
  };

  it('are two minutes, ten minutes and three until they are set; a silent primary is never given less time than a gone one', () => {
    expect(failoverSettings()).toEqual({ goneAfterMs: 120_000, silentAfterMs: 600_000, pauseAfter: 3 });
    expect(failoverSettings({ goneAfterMs: 300_000 }, { silentAfterMs: 900_000, pauseAfter: 5 })).toEqual({ goneAfterMs: 300_000, silentAfterMs: 900_000, pauseAfter: 5 });
    // From thirty seconds (one look) to twenty-four hours; a whole number of failovers from one to a hundred.
    expect(refused({ goneAfterMs: 29_000 })).toEqual([422, 'standby_wait']);
    expect(refused({ silentAfterMs: 86_401_000 })).toEqual([422, 'standby_wait']);
    expect(refused({ goneAfterMs: 90_000.5 })).toEqual([422, 'standby_wait']);
    expect(refused({ pauseAfter: 0 })).toEqual([422, 'standby_pause_after']);
    expect(refused({ pauseAfter: 101 })).toEqual([422, 'standby_pause_after']);
    // Against the row's other wait, too.
    expect(refused({ silentAfterMs: 60_000 }, { goneAfterMs: 120_000 })).toEqual([422, 'standby_wait']);
    expect(refused({ goneAfterMs: 700_000 }, { silentAfterMs: 600_000 })).toEqual([422, 'standby_wait']);
    // Both at once, so that the shorter silent wait is allowed when the gone one is shortened with it.
    expect(failoverSettings({ goneAfterMs: 60_000, silentAfterMs: 60_000 }, { goneAfterMs: 120_000, silentAfterMs: 600_000 })).toMatchObject({ goneAfterMs: 60_000, silentAfterMs: 60_000 });
  });

  it('a wait that was set when the standby was created is honoured: a primary gone for sixty seconds hands the database over at the third look', async () => {
    const { deps, w } = world();
    const d = await insertDb();
    const s = await createStandby(db, d, 7, () => undefined, deps, { autoFailover: true, settings: { goneAfterMs: 60_000, silentAfterMs: 60_000 } });
    await until(async () => expect((await standbyRow(s.id)).status).toBe('ready'));
    expect(await standbyRow(s.id)).toMatchObject({ goneAfterMs: 60_000, silentAfterMs: 60_000, pauseAfter: 3 });
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    await pass(deps, w);
    expect(await plan(d, deps)).toMatchObject({ at: new Date(w.clock + 60_000) });
    await pass(deps, w);
    expect((await standbyRow(s.id)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    expect(audits.find((a) => a.action === 'database.standby_failover')).toMatchObject({ meta: { databaseId: d.id, standbyId: s.id } });
  });

  it('a silent primary is given the wait that was set for it, and no more', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armedWith(deps, { goneAfterMs: 60_000, silentAfterMs: 180_000 });
    w.answers = false;
    w.facts = RUNNING;
    await pass(deps, w);
    const since = w.clock;
    expect(await plan(d, deps)).toMatchObject({ since: new Date(since), at: new Date(since + 180_000) });
    for (let i = 0; i < 5; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
  });

  it('a wait changed while a failover is waiting moves its time: lengthened, it waits; shortened past the time already gone, the next look takes over', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await armedWith(deps, { goneAfterMs: 120_000 });
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    await pass(deps, w);
    const since = w.clock;
    await pass(deps, w);
    await pass(deps, w);
    // Ninety seconds gone: the wait would end at the next look. It is lengthened to ten minutes instead.
    await configureFailover(db, d, 7, { goneAfterMs: 600_000, silentAfterMs: 600_000 });
    expect(await plan(d, deps)).toMatchObject({ since: new Date(since), at: new Date(since + 600_000) });
    for (let i = 0; i < 4; i++) await pass(deps, w);
    expect((await standbyRow(standbyId)).status).toBe('ready');
    // Then shortened to a minute: more than that has gone by, so the next look takes over.
    await configureFailover(db, d, 7, { goneAfterMs: 60_000 });
    expect(await plan(d, deps)).toMatchObject({ at: new Date(since + 60_000) });
    await pass(deps, w);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(actions()).toContain('database.standby_failover_settings');
  });

  it('the pause comes after the number that was set', async () => {
    const { deps, w } = world();
    const { d } = await armedWith(deps, { goneAfterMs: 120_000, pauseAfter: 2 });
    await db.insert(databaseStandbys).values({
      databaseId: d.id, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-old1', baseBackup: '', status: 'promoted', handover: 'unplanned',
      failoverReason: 'The primary did not answer: its container is gone.', previousVolume: 'nd-db-orders-data-older1', promotedAt: new Date(w.clock - 60 * 60_000),
    });
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 5; i++) await pass(deps, w);
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    const next = (await liveStandby(db, d.id))!;
    expect(next).toMatchObject({ autoFailover: false, pauseAfter: 2 });
    expect((await standbyRow(next.id)).error).toContain('failed over by itself 2 times in 24 hours');
  });

  it('the standby built again after a failover is given the same waits', async () => {
    const { deps, w } = world();
    const { d } = await armedWith(deps, { goneAfterMs: 90_000, silentAfterMs: 240_000, pauseAfter: 4 });
    w.answers = false;
    w.primaryRunning = false;
    w.facts = EXITED;
    for (let i = 0; i < 5; i++) await pass(deps, w);
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    expect(await liveStandby(db, d.id)).toMatchObject({ autoFailover: true, goneAfterMs: 90_000, silentAfterMs: 240_000, pauseAfter: 4 });
  });

  it('a primary whose container is gone is started again by the panel, once in a run, like a stopped one', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await armedWith(deps, { goneAfterMs: 120_000 });
    const logs: string[] = [];
    w.answers = false;
    w.primaryRunning = false;
    w.facts = null;
    w.clock += 30_000;
    await standbyTick(db, (line) => logs.push(line), deps);
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(1);
    expect(logs.join('\n')).toContain('its container is gone: it is started again');
    expect(audits.find((a) => a.action === 'database.standby_primary_restart')?.meta).toMatchObject({ databaseId: d.id, standbyId, state: 'gone' });
    // It comes back: nothing is promoted.
    w.answers = true;
    w.primaryRunning = true;
    w.facts = { status: 'running', restartCount: 1, startedAt: 's1' };
    await pass(deps, w);
    expect(await plan(d, deps)).toBeNull();
    // Gone again: a new run, so it is started once more, and then left alone until the wait is over.
    w.answers = false;
    w.facts = null;
    for (let i = 0; i < 4; i++) await pass(deps, w);
    expect(calls.filter((c) => c === 'start nd-db-orders-data')).toHaveLength(2);
    expect((await standbyRow(standbyId)).status).toBe('ready');
  });

  it('a row is shown with its waits in seconds, and without the journal\u2019s own columns', async () => {
    const { deps } = world();
    const { standbyId } = await armedWith(deps, { goneAfterMs: 90_000, silentAfterMs: 240_000, pauseAfter: 4 });
    const info = standbyInfo(await standbyRow(standbyId));
    expect(info).toMatchObject({ id: standbyId, autoFailover: true, goneAfterSeconds: 90, silentAfterSeconds: 240, pauseAfter: 4 });
    expect(info).not.toHaveProperty('goneAfterMs');
    expect(info).not.toHaveProperty('silentAfterMs');
  });

  it('setting the waits is audited with what they came to; arming with them carries them in its own audit', async () => {
    const { deps } = world();
    const { d, standbyId } = await readyStandby(deps);
    await configureFailover(db, d, 7, { goneAfterMs: 300_000 });
    expect(audits.at(-1)).toMatchObject({
      action: 'database.standby_failover_settings',
      detail: 'orders: gone 300 s, silent 600 s, paused after 3',
      meta: { databaseId: d.id, standbyId, goneAfterMs: 300_000, silentAfterMs: 600_000, pauseAfter: 3 },
    });
    await configureFailover(db, d, 7, { autoFailover: true, pauseAfter: 2 });
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_auto_failover', detail: 'orders: armed', meta: { on: true, pauseAfter: 2, goneAfterMs: 300_000, silentAfterMs: 600_000 } });
    // A change with nothing in it changes nothing and says nothing (the route refuses it).
    const before = audits.length;
    await configureFailover(db, d, 7, {});
    expect(audits.length).toBe(before);
  });
});

// ── synchronous replication ─────────────────────────────────────────────────

describe('synchronous replication', () => {
  const log = () => undefined;
  const tooOld = "The node's agent is too old for synchronous replication; it needs 0.21.1 or newer.";
  const notAnswering = (verb: string) => [409, 'standby_sync_primary', `The database does not answer, so its writes cannot be made to ${verb} the standby now. Start it first.`] as const;

  it('is off until an admin turns it on: the creation and the settings take it, and the page shows it', async () => {
    const { deps, calls } = world();
    const d = await insertDb();
    const s = await createStandby(db, d, 7, log, deps, { synchronous: true });
    expect(s).toMatchObject({ synchronous: true, autoFailover: false });
    expect(audits[0]).toMatchObject({ action: 'database.standby_create', meta: { autoFailover: false, synchronous: true } });
    await until(async () => expect((await liveStandby(db, d.id))?.status).toBe('ready'));
    // The build tells the primary nothing: the measure does, once the standby streams.
    expect(calls).not.toContain('sync on');
    expect(standbyInfo((await liveStandby(db, d.id))!)).toMatchObject({ synchronous: true });
    const plain = world();
    const { d: d2, standbyId } = await readyStandby(plain.deps);
    expect(await configureFailover(db, d2, 7, { synchronous: true }, log, plain.deps)).toMatchObject({ synchronous: true });
    expect(audits.at(-1)).toEqual({ action: 'database.standby_sync', detail: 'orders: synchronous replication on', meta: { databaseId: d2.id, standbyId, on: true } });
    expect(await configureFailover(db, d2, 7, { synchronous: false }, log, plain.deps)).toMatchObject({ synchronous: false });
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_sync', meta: { on: false } });
    // By default, and by a creation that does not say it.
    expect((await createStandby(db, await insertDb(), 7, log, world().deps)).synchronous).toBe(false);
  });

  it('a measure makes the primary agree with the row and the link: told once while the standby streams, and again only when it differs', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    // Off: the primary is not asked.
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).not.toContain('sync on');
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    // Told at once, since the standby streams.
    expect(calls).toContain('sync on');
    expect(w.sync).toBe('FIRST 1 (walreceiver)');
    calls.length = 0;
    // The measure asks what the primary holds, and tells it nothing while it agrees.
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual([]);
    // The link goes down: told not to wait, and told again once it streams.
    w.receiver = 'connect';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual(['sync off']);
    expect(w.sync).toBe('');
    calls.length = 0;
    w.receiver = 'streaming';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual(['sync on']);
    // The standby's container is gone: told not to wait.
    calls.length = 0;
    w.standbyRunning = false;
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual(['sync off']);
    expect(await liveStandby(db, d.id)).toMatchObject({ streaming: false, error: 'The standby\u2019s container is not running. Remove the standby and create it again.' });
  });

  it('F2041: a primary that kept the setting after it was turned off is told so by the next pass', async () => {
    const { deps, w } = world();
    const { d } = await readyStandby(deps);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    const stale = (await liveStandby(db, d.id))!;
    await configureFailover(db, d, 7, { synchronous: false }, log, deps);
    expect(w.sync).toBe('');
    // A pass that read the row before it was turned off.
    await measureStandby(db, stale, deps, log);
    expect(w.sync).toBe('');
    // The panel stopped between the row and the primary; then the same with the standby down.
    for (const running of [true, false]) {
      w.sync = 'FIRST 1 (walreceiver)';
      w.standbyRunning = running;
      await standbyTick(db, log, deps);
      expect(w.sync).toBe('');
    }
  });

  it('a primary that does not answer is told nothing, and nothing fails; a primary that lost the setting is told again', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    calls.length = 0;
    w.answers = false;
    w.receiver = 'connect';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual([]);
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', lagBytes: null, streaming: false });
    // It answers again with its setting and its standby: nothing to tell.
    w.answers = true;
    w.receiver = 'streaming';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual([]);
    // Told by hand to wait for none: told again.
    w.sync = '';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toEqual(['sync on']);
  });

  it('the settings need the database to answer; a standby that does not stream now is waited for once it does', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    w.answers = false;
    expect(await settled(configureFailover(db, d, 7, { synchronous: true }, log, deps))).toEqual(notAnswering('wait for'));
    expect(await settled(configureFailover(db, d, 7, { synchronous: false }, log, deps))).toEqual(notAnswering('stop waiting for'));
    expect((await standbyRow(standbyId)).synchronous).toBe(false);
    expect(audits.filter((a) => a.action === 'database.standby_sync')).toEqual([]);
    w.answers = true;
    w.receiver = 'connect';
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    expect((await standbyRow(standbyId)).synchronous).toBe(true);
    expect(calls).not.toContain('sync on');
    w.receiver = 'streaming';
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls).toContain('sync on');
  });

  it('a standby being built takes the setting on its row, and the database is asked nothing until it is ready', async () => {
    // The build waits at its base backup until the test lets it go: a build left running for good would be remembered under its standby's id, which the next test's database uses again.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stalled = world({ baseBackup: async () => { await gate; return BASE; } });
    const d = await insertDb();
    const s = await createStandby(db, d, 7, log, stalled.deps, { synchronous: true });
    expect(s).toMatchObject({ status: 'building', synchronous: true });
    await configureFailover(db, d, 7, { synchronous: false }, log, stalled.deps);
    expect((await standbyRow(s.id)).synchronous).toBe(false);
    expect(stalled.calls).toEqual([]);
    release();
    await until(async () => expect((await standbyRow(s.id)).status).toBe('ready'));
  });

  it("a node whose agent cannot stream cannot be told: refused at the creation and at the settings, and nothing is written", async () => {
    const old = world({}, { streams: false });
    const d = await insertDb();
    expect(await settled(createStandby(db, d, 7, log, old.deps, { synchronous: true }))).toEqual([409, 'standby_agent_sync', tooOld]);
    expect(await newestStandby(db, d.id)).toBeNull();
    expect(audits).toEqual([]);
    const { d: built, standbyId } = await readyStandby(old.deps);
    expect(await settled(configureFailover(db, built, 7, { synchronous: true }, log, old.deps))).toEqual([409, 'standby_agent_sync', tooOld]);
    expect((await standbyRow(standbyId)).synchronous).toBe(false);
  });

  it('a removal lets the primary wait for no standby first, whatever the row says', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    // Left behind by hand: lifted here too.
    w.sync = 'FIRST 1 (walreceiver)';
    calls.length = 0;
    await removeStandby(db, d, 7, log, deps);
    expect(calls).toEqual(['sync off', 'stop-standby', `remove-volume ${SB_VOLUME}`]);
    expect(w.sync).toBe('');
    const held = world();
    const second = await readyStandby(held.deps);
    await configureFailover(db, second.d, 7, { synchronous: true }, log, held.deps);
    calls.length = 0;
    await removeStandby(db, second.d, 7, log, held.deps);
    expect(held.calls.filter((c) => c.startsWith('sync'))).toEqual(['sync on', 'sync off']);
    // Off, and the primary does not answer: removed, as before.
    const silent = world();
    const third = await readyStandby(silent.deps);
    silent.w.answers = false;
    await removeStandby(db, third.d, 7, log, silent.deps);
    expect((await standbyRow(third.standbyId)).status).toBe('removed');
    expect(silent.calls).not.toContain('sync off');
  });

  it('a primary that cannot be asked while the row says it waits refuses the removal: the standby stays', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    w.answers = false;
    expect(await settled(removeStandby(db, d, 7, log, deps))).toEqual([
      409, 'standby_sync_primary',
      'The database does not answer, and its commits wait for the standby (synchronous replication). Start the database first: the standby is let go before it is removed.',
    ]);
    expect((await standbyRow(standbyId)).status).toBe('ready');
  });

  it('a handover waits for nothing from its read-only switch on, and the new primary is told to wait for no standby', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    expect(w.sync).toBe('FIRST 1 (walreceiver)');
    calls.length = 0;
    await promoteStandby(db, d, { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(standbyId)).phase).toBeNull());
    // Lifted before the WAL switch, whose own commit would wait for the standby; and told to the new primary with the restore setting,
    // for a base backup copies the file the primary kept it in.
    expect(calls).toEqual(['read-only true', 'sync off', 'switch-wal', 'remove-primary', 'promote', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'sync off', 'bridges ', 'base-backup']);
    expect(w.sync).toBe('');
  });

  it('a handover abandoned is not waited for until the standby streams again', async () => {
    const { deps, calls, w } = world({ switchWal: async () => { throw new Error('the switch did not answer'); } });
    const { d, standbyId } = await readyStandby(deps);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    calls.length = 0;
    await promoteStandby(db, d, { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('ready'));
    expect(calls).toEqual(['read-only true', 'sync off', 'read-only false']);
    // The row still says the database waits for it: the next measure, finding it streaming, tells the database again.
    await measureStandby(db, (await liveStandby(db, d.id))!, deps, log);
    expect(calls.at(-1)).toBe('sync on');
    expect(w.sync).toBe('FIRST 1 (walreceiver)');
  });

  it('the standby built again after a promotion of an armed standby is waited for too', async () => {
    const { deps, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    await configureFailover(db, d, 7, { autoFailover: true, synchronous: true }, log, deps);
    await promoteStandby(db, d, { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await newestStandby(db, d.id))?.status).toBe('ready'));
    const next = (await newestStandby(db, d.id))!;
    expect(next).toMatchObject({ status: 'ready', autoFailover: true, synchronous: true });
    expect(next.id).not.toBe(standbyId);
    // The new primary was told to wait for none at the switch; the measure makes it wait for the new standby.
    expect(w.sync).toBe('');
    await standbyTick(db, log, deps);
    expect(w.sync).toBe('FIRST 1 (walreceiver)');
    expect(audits.filter((a) => a.action === 'database.standby_create').at(-1)).toMatchObject({ meta: { standbyId: next.id, autoFailover: true, synchronous: true } });
  });

  it('a database that is deleted is told to wait for no standby while its primary answers; one that cannot be asked refuses', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    calls.length = 0;
    // Off: nothing to tell.
    await releaseSynchronousStandby(db, d, log, deps);
    expect(calls).toEqual([]);
    const bare = await insertDb();
    await releaseSynchronousStandby(db, bare, log, deps);
    expect(calls).toEqual([]);
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    await releaseSynchronousStandby(db, d, log, deps);
    expect(calls.at(-1)).toBe('sync off');
    expect(w.sync).toBe('');
    // Waiting, and the primary does not answer: its volume keeps the setting, so the deletion is refused.
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    w.answers = false;
    expect(await settled(releaseSynchronousStandby(db, d, log, deps))).toEqual([
      409, 'standby_sync_primary',
      'The database does not answer, and its commits wait for its standby (synchronous replication). Start the database first: the standby is let go before the database is deleted.',
    ]);
    // A Redis or Valkey database forgets its setting when it stops: nothing is asked of it, not even its host.
    const replica = await insertDb({ engine: 'redis' });
    const [row] = await db.insert(databaseStandbys).values({ databaseId: replica.id, containerName: 'nd-db-orders2-standby', volumeName: 'nd-db-orders2-data-sb1', baseBackup: '', status: 'ready', synchronous: true }).returning();
    await releaseSynchronousStandby(db, replica, log);
    expect((await standbyRow(row!.id)).synchronous).toBe(true);
  });
});
