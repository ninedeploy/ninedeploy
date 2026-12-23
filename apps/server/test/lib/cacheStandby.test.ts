/**
 * N12: a standby replica of a Redis or Valkey database and its promotion
 * (lib/cacheStandby.ts) against a real migrated SQLite, with what the two
 * servers say injected: the build, the handover, the switch, the previous
 * volume, and what a restart of the panel or a pass of the scheduler does
 * with a row. The entry points the PostgreSQL journal shares (lib/databaseStandby.ts)
 * are gone through where the dispatch matters.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databases, databaseStandbys, databaseUpgrades, servers, users, type Database, type DB } from '@ninedeploy/db';

const audits = vi.hoisted(() => [] as Array<{ action: string; detail: string; meta: Record<string, unknown> }>);
vi.mock('../../src/lib/audit.js', () => ({
  audit: vi.fn(async (_db: unknown, _actor: unknown, action: string, detail: string, meta: Record<string, unknown> = {}) => { audits.push({ action, detail, meta }); }),
}));

import type { HttpError } from '../../src/lib/errors.js';
import {
  cacheStandbyDeps, cacheStandbyStatus, createCacheStandby, finalizeCacheStandby, finishCachePromotion, measureCacheStandby, promoteCacheStandby, removeCacheStandby, type CacheStandbyDeps,
} from '../../src/lib/cacheStandby.js';
import {
  configureFailover, discardStandby, FAILOVER_GRACE_MS, finalizeStandby, liveStandby, newestStandby, recoverInterruptedStandbys, removeStandby, rewindStandby, standbyRefusal, standbyStatus, standbyTick,
} from '../../src/lib/databaseStandby.js';
import type { WatchedContainer } from '../../src/lib/standbyJournal.js';
import { admitUpgrade } from '../../src/lib/databaseUpgrade.js';
import { CATCHUP_TIMEOUT_MS, LINK_TIMEOUT_MS } from '../../src/engine/redisStandby.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let close: () => void;
let dir: string;

const T0 = Date.UTC(2026, 10, 30, 21, 0);
const linkTimeout = 'Timed out: the standby did not link to the database';
const catchupTimeout = 'Timed out: the standby did not catch up with the primary';
const STANDBY_DOWN = 'The standby\u2019s container is not running. Remove the standby and create it again.';
const NOT_A_REPLICA = 'The standby does not answer as a replica of the database any more. Remove the standby and create it again.';

/**
 * The world a standby of a Redis database lives in, named after the database:
 * whether the primary's and the standby's containers run, how far the
 * primary's writes go and whether they are held, what the standby's server
 * says, and the volumes that exist. Every step the journal takes is written to
 * `calls`; the clock is the world's own. `over` replaces a hand.
 */
function world(slug: string, over: Partial<CacheStandbyDeps> = {}) {
  const calls: string[] = [];
  const data = `nd-db-${slug}-data`;
  const primary = `nd-db-${slug}`;
  const standby = `nd-db-${slug}-standby`;
  const w = {
    primaryRunning: true,
    clock: T0,
    /** How many times the standby's server was asked about its replication. */
    looks: 0,
    /** How far the primary's writes go, and whether they are held for a handover. */
    offset: 120,
    held: false,
    /** What the database holds for `min-replicas-to-write` (synchronous replication): 0 when its writes wait for no replica. */
    sync: 0 as number,
    /** The standby's server: running, its role, and how far it applied as a master. */
    replica: { running: false, role: 'slave' as 'slave' | 'master', offset: 0 },
    /** What goes wrong, when a test says so. */
    fault: null as null | 'link' | 'catchup' | 'persist' | 'pause',
    /** After how many looks the standby links to the primary, and after how many it has everything. */
    linksAfter: 2,
    catchesAfter: 3,
    volumes: new Set<string>([data]),
    /** The volumes the database was started on, in order. */
    starts: [] as string[],
    /** Whether the database's server answers the watch of an armed standby, and what Docker says of its container (null: gone); whether Docker answers at all. */
    answers: true,
    facts: { status: 'running', restartCount: 0, startedAt: 's0' } as WatchedContainer | null,
    dockerAnswers: true,
  };
  const deps: CacheStandbyDeps = {
    containerRunning: async (container) => (container === primary ? w.primaryRunning : container === standby && w.replica.running),
    replicaState: async (_d, container) => {
      calls.push('state');
      if (container !== standby || !w.replica.running) return null;
      w.looks++;
      if (w.replica.role === 'master') return { role: 'master', linked: false, syncing: false, masterOffset: w.offset, replicaOffset: w.replica.offset, lastIoSecondsAgo: null };
      const linked = w.fault !== 'link' && w.looks >= w.linksAfter;
      const caught = w.fault !== 'catchup' && w.looks >= w.catchesAfter;
      return { role: 'slave', linked, syncing: !linked, masterOffset: linked ? w.offset : 0, replicaOffset: linked && caught ? w.offset : 0, lastIoSecondsAgo: linked ? 1 : null };
    },
    primaryOffset: async () => {
      calls.push('primary-offset');
      if (!w.primaryRunning) throw new Error('The primary does not answer.');
      return w.offset;
    },
    primaryAnswers: async () => w.answers,
    syncState: async () => {
      if (!w.primaryRunning) return null;
      return w.sync > 0;
    },
    setSynchronous: async (_d, on) => {
      calls.push(on ? 'sync on' : 'sync off');
      w.sync = on ? 1 : 0;
    },
    standbyStreams: async (_d, container) => container === standby && w.replica.running && w.replica.role === 'slave' && w.fault !== 'link',
    containerFacts: async () => {
      if (!w.dockerAnswers) throw new Error('Cannot connect to the Docker daemon');
      return w.facts;
    },
    pauseWrites: async () => {
      calls.push('pause');
      if (w.fault === 'pause') throw new Error('NOAUTH Authentication required.');
      w.held = true;
    },
    resumeWrites: async () => {
      calls.push('resume');
      w.held = false;
    },
    promote: async (_d, container) => {
      calls.push(`promote ${container}`);
      w.replica.role = 'master';
      w.replica.offset = w.offset;
    },
    persist: async () => {
      calls.push('persist');
      if (w.fault === 'persist') throw new Error('The server could not save its dataset: its last background save failed');
    },
    maintenance: (_d, _log, op) => op(),
    createVolume: async (_d, id) => {
      calls.push(`create-volume ${id}`);
      w.volumes.add(`${data}-sb${id}`);
    },
    startReplica: async (_d, _id, volume) => {
      calls.push(`start-replica ${volume}`);
      w.replica.running = true;
      w.replica.role = 'slave';
      w.replica.offset = 0;
      w.looks = 0;
    },
    stopStandby: async (container) => {
      calls.push(`stop ${container}`);
      if (container === standby) w.replica.running = false;
      else w.primaryRunning = false;
    },
    removeVolume: async (name) => {
      calls.push(`remove-volume ${name}`);
      w.volumes.delete(name);
    },
    removePrimary: async () => {
      calls.push('remove-primary');
      w.primaryRunning = false;
    },
    start: async (d) => {
      calls.push(`start ${d.volumeName}`);
      w.starts.push(d.volumeName!);
      w.primaryRunning = true;
      w.held = false;
      // A new container: the setting of synchronous replication lived in the old one's memory.
      w.sync = 0;
    },
    probe: async () => true,
    attachBridges: async (_d, slugs) => {
      calls.push(`bridges ${slugs.join(',')}`);
    },
    volumeExists: async (name) => w.volumes.has(name),
    sleep: async (ms) => {
      w.clock += ms;
    },
    now: () => w.clock,
    ...over,
  };
  return { deps, calls, w, slug, data, primary, standby };
}

let seq = 0;
/** A running Redis or Valkey database on the panel host; the first is `cache`, the next `cache2`, … (the slug is unique). */
async function insertDb(engine: 'redis' | 'valkey' = 'redis', over: Partial<typeof databases.$inferInsert> = {}): Promise<Database> {
  const slug = ++seq === 1 ? 'cache' : `cache${seq}`;
  const [row] = await db.insert(databases).values({
    name: 'cache', slug, engine, status: 'running', version: engine === 'redis' ? '8.8' : '9.1', pitrEnabled: false,
    containerName: `nd-db-${slug}`, volumeName: `nd-db-${slug}-data`, username: null, passwordEncrypted: 'enc:secret', dbName: null, ...over,
  }).returning();
  return row!;
}
/** A database and the world its standby lives in. */
async function setup(engine: 'redis' | 'valkey' = 'redis', hands: Partial<CacheStandbyDeps> = {}) {
  const d = await insertDb(engine);
  return { d, ...world(d.slug, hands) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const database = async (id: number) => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
const rowOf = async (id: number) => (await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) }))!;
/** A failure as [status, code]. */
const settled = async (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code] as const);
/** A failure as [status, code, message]. */
const refused = async (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code, e.message] as const);
const until = (check: () => Promise<unknown>) => vi.waitFor(check, { timeout: 4000 });
const log = () => undefined;
/** A standby that was built and is ready; `standbyId` is its row's id, `sb` the volume it made. */
async function readyStandby(setup: Setup): Promise<Setup & { standbyId: number; sb: string }> {
  const s = await createCacheStandby(db, setup.d, 7, log, setup.deps);
  await until(async () => expect((await liveStandby(db, setup.d.id))?.status).toBe('ready'));
  return { ...setup, d: await database(setup.d.id), standbyId: s.id, sb: `nd-db-${setup.slug}-data-sb${s.id}` };
}
/** A standby that is ready and was promoted with the handover. */
async function promotedDb(setup: Setup): Promise<Setup & { standbyId: number; sb: string }> {
  const ready = await readyStandby(setup);
  await promoteCacheStandby(db, ready.d, { handover: 'planned' }, 7, log, ready.deps);
  await until(async () => expect((await rowOf(ready.standbyId)).status).toBe('promoted'));
  await until(async () => expect((await rowOf(ready.standbyId)).phase).toBeNull());
  return { ...ready, d: await database(ready.d.id) };
}
/** What a crash of the panel leaves of a standby that was being built: its row says building again (the volume and the container are there). */
const crashedBuild = (standbyId: number, phase: 'start' | 'rewind' = 'start', at = new Date()) =>
  db.update(databaseStandbys).set({ status: 'building', phase, updatedAt: at }).where(eq(databaseStandbys.id, standbyId));

beforeEach(async () => {
  audits.length = 0;
  seq = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-cache-standby-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  await db.insert(users).values({ id: 7, email: 'op@example.com', passwordHash: 'x', isOperator: true } as never);
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' } as never);
  // A standby id is used again by the next test: what is remembered per id is forgotten at boot.
  await recoverInterruptedStandbys(db, log);
});
afterEach(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

describe('what can have a standby', () => {
  it('a Redis or Valkey database, on the panel host or on its node: nothing else is asked of it', async () => {
    expect(standbyRefusal(await insertDb())).toBeNull();
    expect(standbyRefusal(await insertDb('valkey'))).toBeNull();
    // KeyDB and Dragonfly are not offered; the message names what is.
    const keydb = standbyRefusal(await insertDb('redis', { engine: 'keydb' }));
    expect([keydb?.statusCode, keydb?.code, keydb?.message]).toEqual([422, 'standby_engine', 'A standby is offered for PostgreSQL, Redis and Valkey databases.']);
    expect(standbyRefusal(await insertDb('redis', { engine: 'mysql' }))?.code).toBe('standby_engine');
    // A node's Redis or Valkey database can have one too: whether its agent can build it, the journal's hands for that node say (lib/nodeCacheStandby.ts assertHost).
    expect(standbyRefusal(await insertDb('redis', { serverId: 3, containerName: null, volumeName: null, nodeContainerName: 'nd-db-x', nodeVolumeName: 'nd-db-x-data' }))).toBeNull();
    // A preview's copy keeps none.
    const source = await insertDb();
    expect(standbyRefusal(await insertDb('redis', { previewCopyOf: source.id }))).toMatchObject({ statusCode: 409, code: 'standby_preview', message: "A preview's database copy keeps no standby." });
  });

  it('the page says what it can do, in the shape a PostgreSQL standby has, with the engine', async () => {
    const s = await setup();
    expect(await cacheStandbyStatus(db, s.d, s.deps)).toEqual({
      databaseId: s.d.id, engine: 'redis', standby: null, refusal: null, promoteRefusal: { code: 'conflict', message: 'This database has no standby to promote.' }, failover: null, previous: null,
      streamingRefusal: null, rewindRefusal: null,
    });
    // Through the shared entry point: the engine chooses the journal.
    expect(await standbyStatus(db, s.d, s.deps as never)).toMatchObject({ engine: 'redis', standby: null });
    const valkey = await setup('valkey');
    expect(await standbyStatus(db, valkey.d, valkey.deps as never)).toMatchObject({ engine: 'valkey', standby: null });
    // Armed only once there is a standby to arm (the automatic failover itself: below).
    expect(await refused(configureFailover(db, s.d, 7, { autoFailover: true }))).toEqual([409, 'conflict', 'This database has no standby.']);
    expect(await liveStandby(db, s.d.id)).toBeNull();
    // With a standby: the primary does not answer, so the handover is refused, and the way without it is said.
    const ready = await readyStandby(s);
    expect(await cacheStandbyStatus(db, ready.d, ready.deps)).toMatchObject({ promoteRefusal: null, standby: { id: ready.standbyId, status: 'ready' }, refusal: { code: 'standby_exists' } });
    ready.w.primaryRunning = false;
    expect((await cacheStandbyStatus(db, ready.d, ready.deps)).promoteRefusal).toEqual({
      code: 'standby_primary_down',
      message: 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not replicated will be missing, and its volume keeps it.',
    });
  });
});

describe('building a standby', () => {
  it('makes a volume of its own, starts the replica on it, waits for the link, and the row says how far behind it is', async () => {
    const s = await setup();
    const row = await createCacheStandby(db, s.d, 7, log, s.deps);
    expect(row).toMatchObject({ status: 'building', phase: 'start', containerName: s.standby, volumeName: 'nd-db-cache-data-sb1', baseBackup: '' });
    await until(async () => expect((await liveStandby(db, s.d.id))?.status).toBe('ready'));
    expect(s.calls).toEqual(['create-volume 1', 'start-replica nd-db-cache-data-sb1', 'state', 'state']);
    // Looked at twice: linking first, then up. Behind by what it has not applied yet, and receiving.
    expect(await liveStandby(db, s.d.id)).toMatchObject({ status: 'ready', phase: null, volumeName: 'nd-db-cache-data-sb1', baseBackup: '', replayLsn: '0', lagBytes: 120, streaming: true, error: null });
    expect(s.w.volumes.has('nd-db-cache-data-sb1')).toBe(true);
    expect(s.w.clock - T0).toBe(500);
    expect(audits).toEqual([{ action: 'database.standby_create', detail: 'cache', meta: { databaseId: s.d.id, standbyId: row.id, autoFailover: false, synchronous: false } }]);
    // One live standby per database.
    expect(await refused(createCacheStandby(db, s.d, 7, log, s.deps))).toEqual([409, 'standby_exists', 'This database already has a standby: remove it first, or promote it.']);
    expect((await cacheStandbyStatus(db, s.d, s.deps)).refusal).toEqual({ code: 'standby_exists', message: 'This database already has a standby.' });
  });

  it('refuses a database that is not running, and a build that cannot start its container or wait long enough', async () => {
    const stopped = await insertDb('redis', { status: 'stopped' });
    expect(await refused(createCacheStandby(db, stopped, 7, log, world(stopped.slug).deps))).toEqual([409, 'standby_not_running', 'The database must be running to build a standby.']);
    expect(await liveStandby(db, stopped.id)).toBeNull();
    // The link never comes: given up after two minutes, and what was made goes.
    const s = await setup();
    s.w.fault = 'link';
    const row = await createCacheStandby(db, s.d, 7, log, s.deps);
    await until(async () => expect((await rowOf(row.id))?.status).toBe('failed'));
    expect(await rowOf(row.id)).toMatchObject({ status: 'failed', error: `The standby was not built: ${linkTimeout}` });
    expect(s.w.clock - T0).toBe(LINK_TIMEOUT_MS);
    expect(s.calls.slice(-2)).toEqual([`stop ${s.standby}`, `remove-volume ${s.data}-sb${row.id}`]);
    expect(s.w.volumes.has(`${s.data}-sb${row.id}`)).toBe(false);
    // A volume of that name there already: nothing is started, and that volume is not ours to remove.
    const taken = await setup();
    taken.w.volumes.add(`${taken.data}-sb2`);
    const second = await createCacheStandby(db, taken.d, 7, log, taken.deps);
    await until(async () => expect((await rowOf(second.id))?.status).toBe('failed'));
    expect(await rowOf(second.id)).toMatchObject({ error: `The standby was not built: A volume named ${taken.data}-sb2 already exists.` });
    expect(taken.calls).not.toContain(`remove-volume ${taken.data}-sb2`);
    expect(taken.w.volumes.has(`${taken.data}-sb2`)).toBe(true);
    // The container cannot be started: what was made goes, and it is said.
    const failing = await setup('redis', { startReplica: async () => { throw new Error('docker: driver failed programming external connectivity'); } });
    const third = await createCacheStandby(db, failing.d, 7, log, failing.deps);
    await until(async () => expect((await rowOf(third.id))?.status).toBe('failed'));
    expect(await rowOf(third.id)).toMatchObject({ error: 'The standby was not built: docker: driver failed programming external connectivity' });
    expect(failing.calls.filter((c) => c.startsWith('remove-volume'))).toEqual([`remove-volume ${failing.data}-sb${third.id}`]);
  });

  it('removes a ready standby with its container and its volume, and only a ready one', async () => {
    const s = await setup();
    const ready = await readyStandby(s);
    ready.calls.length = 0;
    await removeCacheStandby(db, ready.d, 7, log, ready.deps);
    expect(ready.calls).toEqual([`stop ${s.standby}`, `remove-volume ${ready.sb}`]);
    expect(await rowOf(ready.standbyId)).toMatchObject({ status: 'removed' });
    expect(await liveStandby(db, s.d.id)).toBeNull();
    expect(s.w.volumes.has(ready.sb)).toBe(false);
    expect(await refused(removeCacheStandby(db, ready.d, 7, log, ready.deps))).toEqual([409, 'conflict', 'This database has no standby to remove.']);
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_remove', detail: 'cache' });
    // A standby being built is not removed.
    const other = await readyStandby(await setup());
    await crashedBuild(other.standbyId);
    expect(await refused(removeCacheStandby(db, other.d, 7, log, other.deps))).toEqual([409, 'standby_building', 'The standby is still being built; wait until it is ready.']);
    expect(await rowOf(other.standbyId)).toMatchObject({ status: 'building' });
  });

  it('keeps a major upgrade of the database out while a standby is live, and lets one in once it is gone', async () => {
    const s = await setup();
    const ready = await readyStandby(s);
    // Said before anything of the plan is read or recorded.
    expect(await refused(admitUpgrade(db, ready.d, {} as never, 7))).toEqual([
      409,
      'standby_exists',
      'This database has a standby, a replica of the server the upgrade replaces. Remove the standby first, or promote it.',
    ]);
    expect((await db.query.databaseUpgrades.findMany()).length).toBe(0);
    await removeCacheStandby(db, ready.d, 7, log, ready.deps);
    // Past the standby check: the empty plan is refused further down, not here.
    expect(await settled(admitUpgrade(db, ready.d, {} as never, 7))).not.toEqual([409, 'standby_exists']);
  });

  it('a database deleted with its standby discards it by this journal\u2019s hands', async () => {
    const s = await setup();
    const ready = await readyStandby(s);
    const calls: string[] = [];
    const saved = { stopStandby: cacheStandbyDeps.stopStandby, volumeExists: cacheStandbyDeps.volumeExists, removeVolume: cacheStandbyDeps.removeVolume };
    Object.assign(cacheStandbyDeps, {
      stopStandby: async (container: string) => { calls.push(`stop ${container}`); },
      volumeExists: async () => true,
      removeVolume: async (name: string) => { calls.push(`remove-volume ${name}`); },
    });
    try {
      // No deps given: the default hands are the engine's own.
      await discardStandby(db, ready.d, { containerName: s.standby, volumeName: ready.sb }, log);
    } finally {
      Object.assign(cacheStandbyDeps, saved);
    }
    expect(calls).toEqual([`stop ${s.standby}`, `remove-volume ${ready.sb}`]);
  });
});

describe('a promotion with the handover loses nothing the primary acknowledged', () => {
  it('holds the primary, waits for the standby to have everything, stops the primary, promotes, saves and switches; the standby runs under the primary’s name', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, data, standbyId, d } = ready;
    calls.length = 0;
    await promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, ready.deps);
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoting', phase: 'pause', handover: 'planned', error: null });
    await until(async () => expect((await rowOf(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(standbyId)).phase).toBeNull());
    // In order: the hold, the looks (the standby's two offsets and the primary's own), the primary's removal, the promotion, the save, the switch.
    const order = (needle: string) => calls.indexOf(needle);
    expect(order('pause')).toBeGreaterThan(-1);
    expect(order('pause')).toBeLessThan(order('primary-offset'));
    expect(order('primary-offset')).toBeLessThan(order('remove-primary'));
    expect(order('remove-primary')).toBeLessThan(order(`promote ${standby}`));
    expect(order(`promote ${standby}`)).toBeLessThan(order('persist'));
    expect(order('persist')).toBeLessThan(order(`stop ${standby}`));
    expect(order(`stop ${standby}`)).toBeLessThan(order(`start ${sb}`));
    expect(calls.filter((c) => c.startsWith('start '))).toEqual([`start ${sb}`]);
    expect(calls.at(-1)).toBe('bridges ');
    // The row: promoted, the database on the standby's volume, the previous volume kept.
    expect(await rowOf(standbyId)).toMatchObject({
      status: 'promoted', phase: null, handover: 'planned', volumeName: sb, previousVolume: data, lagBytes: null, replayLsn: null, streaming: false, error: null, promotedAt: expect.any(Date),
    });
    expect(await database(d.id)).toMatchObject({ volumeName: sb, status: 'running' });
    expect(await liveStandby(db, d.id)).toBeNull();
    expect(w.held).toBe(false);
    expect(w.starts).toEqual([sb]);
    expect(audits.map((a) => a.action)).toEqual(['database.standby_create', 'database.standby_promote', 'database.standby_promoted']);
    expect(audits[1]).toMatchObject({ detail: 'cache: planned handover', meta: { databaseId: d.id, standbyId } });
    expect(audits[2]).toMatchObject({ detail: `cache: now on ${sb}`, meta: { databaseId: d.id, standbyId } });
    // Nothing to promote a second time.
    expect(await refused(promoteCacheStandby(db, await database(d.id), { handover: 'planned' }, 7, log, ready.deps))).toEqual([409, 'conflict', 'This database has no standby to promote.']);
  });

  it('is abandoned before the primary is touched when the standby never catches up: the primary’s writes go again, and the standby is ready as before', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, standbyId, d } = ready;
    w.fault = 'catchup';
    calls.length = 0;
    await promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, ready.deps);
    await until(async () => expect((await rowOf(standbyId)).status).toBe('ready'));
    expect(await rowOf(standbyId)).toMatchObject({
      status: 'ready', phase: null, handover: 'planned', volumeName: sb, lagBytes: null, streaming: false, error: `${catchupTimeout} (the promotion was abandoned)`,
    });
    // Two minutes of looking, then the release.
    expect(w.clock - T0).toBe(CATCHUP_TIMEOUT_MS + 500);
    expect(w.held).toBe(false);
    expect(calls.indexOf('resume')).toBeGreaterThan(calls.indexOf('pause'));
    expect(calls).not.toContain('remove-primary');
    expect(calls).not.toContain(`promote ${standby}`);
    expect(await database(d.id)).toMatchObject({ volumeName: 'nd-db-cache-data', status: 'running' });
    expect(w.replica.role).toBe('slave');
  });

  it('is abandoned when the primary dies while its writes are held, or when it refuses the hold; the promotion goes on when the standby was promoted already', async () => {
    // The primary dies during the wait: nothing can be undone on it, and the row says why.
    const dying = await setup('redis', { primaryOffset: async () => { throw new Error('The primary does not answer.'); } });
    const first = await readyStandby(dying);
    await promoteCacheStandby(db, first.d, { handover: 'planned' }, 7, log, first.deps);
    await until(async () => expect((await rowOf(first.standbyId)).status).toBe('ready'));
    expect((await rowOf(first.standbyId)).error).toBe('The primary does not answer. (the promotion was abandoned)');
    expect(dying.calls).toContain('resume');
    // The primary's answer to the hold is an error, or never came: whether it holds is not known, so it is told to let go (F2043).
    const refusing = await setup();
    refusing.w.fault = 'pause';
    const second = await readyStandby(refusing);
    await promoteCacheStandby(db, second.d, { handover: 'planned' }, 7, log, second.deps);
    await until(async () => expect((await rowOf(second.standbyId)).status).toBe('ready'));
    expect((await rowOf(second.standbyId)).error).toBe('NOAUTH Authentication required. (the promotion was abandoned)');
    expect(refusing.calls).toContain('resume');
    // The standby was promoted by a run that was cut after its REPLICAOF NO ONE: the switch goes on, and it is not promoted twice.
    const cut = await setup();
    const third = await readyStandby(cut);
    third.w.replica.role = 'master';
    third.w.fault = 'link';
    await promoteCacheStandby(db, third.d, { handover: 'planned' }, 7, log, third.deps);
    await until(async () => expect((await rowOf(third.standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(third.standbyId)).phase).toBeNull());
    expect(cut.calls).not.toContain(`promote ${cut.standby}`);
    expect(await database(third.d.id)).toMatchObject({ volumeName: third.sb });
  });

  it('a run cut while the primary\u2019s writes were held, and taken up again with the standby gone, lets them go', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, sb, standbyId, d, deps } = ready;
    // What the cut leaves: the row waiting for the catch-up, the writes held by the run that died; and the standby's container is gone since.
    w.held = true;
    w.replica.running = false;
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'catchup', handover: 'planned' }).where(eq(databaseStandbys.id, standbyId));
    calls.length = 0;
    await recoverInterruptedStandbys(db, log, deps as never);
    await until(async () => expect((await rowOf(standbyId)).status).toBe('failed'));
    expect(w.held).toBe(false);
    expect(calls).toContain('resume');
    expect(calls).not.toContain('pause');
    expect(calls).toContain(`remove-volume ${sb}`);
    expect((await rowOf(standbyId)).error).toBe('The standby does not answer as a replica; it cannot be promoted with the handover. (the promotion was abandoned); the standby was removed');
    expect(await database(d.id)).toMatchObject({ status: 'running' });
  });

  it('is refused with the handover while the primary does not answer, and without it while the primary does; and while the standby is being built, promoting, or not running', async () => {
    const building = await readyStandby(await setup());
    await crashedBuild(building.standbyId);
    expect(await refused(promoteCacheStandby(db, building.d, { handover: 'planned' }, 7, log, building.deps))).toEqual([409, 'standby_building', 'The standby is still being built; wait until it is ready.']);
    expect((await cacheStandbyStatus(db, building.d, building.deps)).promoteRefusal).toEqual({ code: 'standby_building', message: 'The standby is still being built; wait until it is ready.' });
    expect((await cacheStandbyStatus(db, building.d, building.deps)).refusal).toEqual({ code: 'standby_building', message: 'The standby is still being built.' });
    const ready = await readyStandby(await setup());
    const { w, deps, d, standbyId } = ready;
    w.primaryRunning = false;
    expect(await refused(promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, deps))).toEqual([
      409,
      'standby_primary_down',
      'The primary does not answer. Promote without the handover to switch anyway; what the primary had not replicated will be missing, and its volume keeps it.',
    ]);
    w.primaryRunning = true;
    expect(await refused(promoteCacheStandby(db, d, { handover: 'unplanned' }, 7, log, deps))).toEqual([
      409,
      'standby_primary_running',
      'The primary still answers. A promotion without the handover would lose what it has not replicated: stop the database first, or promote with the handover.',
    ]);
    // The standby's container is not running.
    w.replica.running = false;
    expect(await refused(promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, deps))).toEqual([409, 'standby_down', 'The standby\u2019s container is not running; it cannot be promoted. Start the standby again first.']);
    w.replica.running = true;
    // Promoting already.
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'pause' }).where(eq(databaseStandbys.id, standbyId));
    expect(await refused(promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, deps))).toEqual([409, 'database_standby_promoting', 'A promotion of the standby is already running.']);
    expect((await cacheStandbyStatus(db, d, deps)).promoteRefusal).toEqual({ code: 'database_standby_promoting', message: 'A promotion of the standby is running.' });
    expect((await cacheStandbyStatus(db, d, deps)).refusal).toEqual({ code: 'database_standby_promoting', message: 'A promotion of the standby is running.' });
  });

  it('a failure after the primary is removed leaves the row promoting, and the next pass goes on from where it stopped', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, standbyId, d } = ready;
    w.fault = 'persist';
    await promoteCacheStandby(db, d, { handover: 'planned' }, 7, log, ready.deps);
    await until(async () => expect((await rowOf(standbyId)).error).toContain('could not save its dataset'));
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoting', phase: 'persist' });
    expect(await database(d.id)).toMatchObject({ volumeName: 'nd-db-cache-data', status: 'stopped' });
    // The save works now: the pass continues from the phase.
    w.fault = null;
    calls.length = 0;
    await standbyTick(db, log, ready.deps as never);
    await until(async () => expect((await rowOf(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(standbyId)).phase).toBeNull());
    // The primary's removal is asked again where the run stopped after it: the container is gone, and the call is idempotent.
    expect(calls.filter((c) => !c.startsWith('state'))).toEqual(['remove-primary', 'persist', `stop ${standby}`, `start ${sb}`, 'bridges ']);
    expect(await database(d.id)).toMatchObject({ volumeName: sb, status: 'running' });
    expect(await rowOf(standbyId)).toMatchObject({ error: null });
  });

  it('a run cut after the primary was removed, before the standby is promoted, goes on to the switch: nothing is asked of the primary, and the standby is not abandoned', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, data, standbyId, d, deps } = ready;
    // What the cut leaves: the primary gone for good, the standby still a replica, the row where the removal was asked.
    w.primaryRunning = false;
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'stop-primary', handover: 'planned' }).where(eq(databaseStandbys.id, standbyId));
    calls.length = 0;
    await recoverInterruptedStandbys(db, log, deps as never);
    await until(async () => expect((await rowOf(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(standbyId)).phase).toBeNull());
    expect(calls.filter((c) => !c.startsWith('state'))).toEqual(['remove-primary', `promote ${standby}`, 'persist', `stop ${standby}`, `start ${sb}`, 'bridges ']);
    expect(calls).not.toContain('resume');
    expect(await database(d.id)).toMatchObject({ volumeName: sb, status: 'running' });
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: data, error: null });
  });
});

describe('a promotion without the handover', () => {
  it('promotes the standby where it stands, saves it, removes the dead primary and switches; the primary must not answer', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, data, standbyId, d } = ready;
    calls.length = 0;
    w.primaryRunning = false;
    await promoteCacheStandby(db, d, { handover: 'unplanned' }, 7, log, ready.deps);
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoting', phase: 'promote', handover: 'unplanned' });
    await until(async () => expect((await rowOf(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(standbyId)).phase).toBeNull());
    expect(calls.filter((c) => !c.startsWith('state'))).toEqual(['remove-primary', `promote ${standby}`, 'persist', `stop ${standby}`, `start ${sb}`, 'bridges ']);
    expect(calls).not.toContain('pause');
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: data, volumeName: sb });
    expect(await database(d.id)).toMatchObject({ volumeName: sb, status: 'running' });
  });
});

describe('the previous volume', () => {
  it('is kept after the promotion and comes back as the standby on that same volume; then it is the standby’s, and nothing is left to finalize', async () => {
    const promoted = await promotedDb(await setup());
    const { calls, w, data, standby, standbyId, d, deps, sb } = promoted;
    expect(await cacheStandbyStatus(db, d, deps)).toMatchObject({ previous: { standbyId, volumeName: data, automatic: false }, rewindRefusal: null, refusal: null, promoteRefusal: { code: 'conflict' } });
    calls.length = 0;
    // Through the shared entry point.
    const back = await rewindStandby(db, d, 7, log, deps as never);
    expect(back).toMatchObject({ status: 'building', phase: 'rewind', volumeName: data, baseBackup: '' });
    expect(await rowOf(standbyId)).toMatchObject({ status: 'promoted', previousVolume: null });
    await until(async () => expect((await rowOf(back.id)).status).toBe('ready'));
    expect(await rowOf(back.id)).toMatchObject({ status: 'ready', phase: null, volumeName: data, streaming: true });
    // No volume was made: the replica was started on the previous volume.
    expect(calls).toEqual([`start-replica ${data}`, 'state', 'state']);
    expect(w.volumes.has(sb)).toBe(true);
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_rewind', detail: `cache: bringing back ${data} as the standby`, meta: { databaseId: d.id, standbyId: back.id, volume: data } });
    expect(await cacheStandbyStatus(db, d, deps)).toMatchObject({ previous: null, rewindRefusal: null });
    expect(await refused(finalizeStandby(db, d, 7, log, deps as never))).toEqual([409, 'conflict', 'There is no previous volume to delete: it was deleted, or brought back as a standby.']);
    expect(await refused(rewindStandby(db, d, 7, log, deps as never))).toEqual([
      409,
      'standby_rewind_none',
      'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.',
    ]);
    // The returned volume is promoted again: the database runs on the volume it ran on before all this, and the other is kept.
    calls.length = 0;
    w.looks = 0;
    await promoteCacheStandby(db, await database(d.id), { handover: 'planned' }, 7, log, deps);
    await until(async () => expect((await rowOf(back.id)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(back.id)).phase).toBeNull());
    expect(await database(d.id)).toMatchObject({ volumeName: data });
    expect(await rowOf(back.id)).toMatchObject({ previousVolume: sb });
    expect(await cacheStandbyStatus(db, await database(d.id), deps)).toMatchObject({ previous: { standbyId: back.id, volumeName: sb } });
    // Finalize deletes that one.
    await finalizeCacheStandby(db, await database(d.id), 7, log, deps);
    expect(await rowOf(back.id)).toMatchObject({ status: 'finalized', previousVolume: sb });
    expect(w.volumes.has(sb)).toBe(false);
    expect(w.volumes.has(data)).toBe(true);
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_finalize', detail: `cache: deleted ${sb}` });
    void standby;
  });

  it('is refused when nothing is kept or the volume is gone, and given back when the build fails', async () => {
    const never = await setup();
    expect(await refused(rewindStandby(db, never.d, 7, log, never.deps as never))).toEqual([
      409,
      'standby_rewind_none',
      'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.',
    ]);
    const promoted = await promotedDb(await setup());
    const { w, data, standbyId, deps } = promoted;
    const d = await database(promoted.d.id);
    w.volumes.delete(data);
    expect(await refused(rewindStandby(db, d, 7, log, deps as never))).toEqual([409, 'standby_rewind_volume', `The previous volume ${data} is no longer on its host.`]);
    expect(await rowOf(standbyId)).toMatchObject({ previousVolume: data });
    w.volumes.add(data);
    // The page says why not, when the database is not running.
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
    expect((await cacheStandbyStatus(db, await database(d.id), deps)).rewindRefusal).toEqual({ code: 'standby_not_running', message: 'The database must be running: the previous volume is started as its replica.' });
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    expect((await cacheStandbyStatus(db, await database(d.id), deps)).rewindRefusal).toBeNull();
    // The replica cannot link on it: the volume is the kept previous one again.
    w.fault = 'link';
    const back = await rewindStandby(db, d, 7, log, deps as never);
    await until(async () => expect((await rowOf(back.id)).status).toBe('failed'));
    expect(await rowOf(back.id)).toMatchObject({ status: 'failed', volumeName: data, error: `The standby was not built: ${linkTimeout}` });
    expect(await rowOf(standbyId)).toMatchObject({ previousVolume: data });
    expect(w.volumes.has(data)).toBe(true);
    expect(promoted.calls).not.toContain(`remove-volume ${data}`);
    // Deleting it is what is left for it.
    await finalizeStandby(db, d, 7, log, deps as never);
    expect(w.volumes.has(data)).toBe(false);
    expect(await rowOf(standbyId)).toMatchObject({ status: 'finalized' });
  });

  it('a standby that is the previous volume brought back is removed with that volume', async () => {
    const promoted = await promotedDb(await setup());
    const { calls, w, data, standby, d, deps } = promoted;
    const back = await rewindStandby(db, d, 7, log, deps as never);
    await until(async () => expect((await rowOf(back.id)).status).toBe('ready'));
    calls.length = 0;
    await removeStandby(db, await database(d.id), 7, log, deps as never);
    expect(calls).toEqual([`stop ${standby}`, `remove-volume ${data}`]);
    expect(w.volumes.has(data)).toBe(false);
    expect(await rowOf(back.id)).toMatchObject({ status: 'removed' });
  });
});

describe('after a restart of the panel, and the pass of the scheduler', () => {
  it('a build that was running is removed and marked failed with its volume; a volume that was being brought back stays, kept as before', async () => {
    const s = await setup();
    const ready = await readyStandby(s);
    await crashedBuild(ready.standbyId);
    s.calls.length = 0;
    expect(await recoverInterruptedStandbys(db, log, s.deps as never)).toBe(1);
    expect(await rowOf(ready.standbyId)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart of the panel; create the standby again.' });
    expect(s.calls.slice(-2)).toEqual([`stop ${s.standby}`, `remove-volume ${ready.sb}`]);
    expect(s.w.volumes.has(ready.sb)).toBe(false);
    expect(audits.map((a) => a.action)).toContain('database.standby_failure');
    // The previous volume being brought back.
    const promoted = await promotedDb(await setup());
    const { w, data, standby, standbyId, d, deps } = promoted;
    const back = await rewindStandby(db, d, 7, log, deps as never);
    await until(async () => expect((await rowOf(back.id)).status).toBe('ready'));
    await crashedBuild(back.id, 'rewind');
    promoted.calls.length = 0;
    await recoverInterruptedStandbys(db, log, deps as never);
    expect(await rowOf(back.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart of the panel; the previous volume is kept: bring it back again, or delete it (finalize).' });
    expect(promoted.calls.slice(-1)).toEqual([`stop ${standby}`]);
    expect(await rowOf(standbyId)).toMatchObject({ previousVolume: data });
    expect(w.volumes.has(data)).toBe(true);
  });

  it('a promotion that was running continues from where its journal says', async () => {
    const ready = await readyStandby(await setup());
    const { calls, w, standby, sb, standbyId, d, deps } = ready;
    // What a crash leaves: the primary gone, the standby a master already, the row in the phase of the save.
    w.primaryRunning = false;
    w.replica.role = 'master';
    await db.update(databaseStandbys).set({ status: 'promoting', phase: 'persist', handover: 'unplanned' }).where(eq(databaseStandbys.id, standbyId));
    calls.length = 0;
    await recoverInterruptedStandbys(db, log, deps as never);
    await until(async () => expect((await rowOf(standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(standbyId)).phase).toBeNull());
    // The primary's removal is asked again where the run stopped after it: the container is gone, and the call is idempotent.
    expect(calls.filter((c) => !c.startsWith('state'))).toEqual(['remove-primary', 'persist', `stop ${standby}`, `start ${sb}`, 'bridges ']);
    expect(await database(d.id)).toMatchObject({ volumeName: sb, status: 'running' });
    expect(audits.map((a) => a.action)).toContain('database.standby_promoted');
  });

  it('the pass measures a ready standby: its lag, whether its link is up, and when it is down or no replica any more', async () => {
    const ready = await readyStandby(await setup());
    const { w, standbyId, deps, d } = ready;
    w.catchesAfter = 0;
    await standbyTick(db, log, deps as never);
    expect(await rowOf(standbyId)).toMatchObject({ status: 'ready', lagBytes: 0, replayLsn: '120', streaming: true, error: null });
    // The link falls (the primary restarts): not receiving, and it connects again by itself.
    w.linksAfter = Number.MAX_SAFE_INTEGER;
    await standbyTick(db, log, deps as never);
    expect(await rowOf(standbyId)).toMatchObject({ streaming: false });
    w.linksAfter = 0;
    await standbyTick(db, log, deps as never);
    expect(await rowOf(standbyId)).toMatchObject({ streaming: true, lagBytes: 0 });
    // The standby's container is not running.
    w.replica.running = false;
    await measureCacheStandby(db, await rowOf(standbyId), deps);
    expect(await rowOf(standbyId)).toMatchObject({ lagBytes: null, streaming: false, error: STANDBY_DOWN });
    w.replica.running = true;
    // A master while the row says ready (promoted by something else): no standby to keep.
    w.replica.role = 'master';
    await measureCacheStandby(db, await rowOf(standbyId), deps);
    expect(await rowOf(standbyId)).toMatchObject({ lagBytes: null, streaming: false, error: NOT_A_REPLICA });
    expect((await cacheStandbyStatus(db, d, deps)).standby).toMatchObject({ status: 'ready' });
  });

  it('a build that belongs to no process any more is given up, and one touched a moment ago is left alone', async () => {
    const s = await setup();
    const ready = await readyStandby(s);
    await crashedBuild(ready.standbyId, 'start', new Date(s.w.clock - 31 * 60_000));
    s.calls.length = 0;
    await standbyTick(db, log, s.deps as never);
    expect(await rowOf(ready.standbyId)).toMatchObject({ status: 'failed', error: 'The build stopped; create the standby again.' });
    expect(s.calls.slice(-2)).toEqual([`stop ${s.standby}`, `remove-volume ${ready.sb}`]);
    // Touched a moment ago: its process may still be building it.
    const other = await readyStandby(await setup());
    await crashedBuild(other.standbyId, 'start', new Date(other.w.clock));
    await standbyTick(db, log, other.deps as never);
    expect((await rowOf(other.standbyId)).status).toBe('building');
  });

  it('a build that was being brought back and belongs to no process any more keeps the volume', async () => {
    const promoted = await promotedDb(await setup());
    const { w, data, standbyId, d, deps } = promoted;
    const back = await rewindStandby(db, d, 7, log, deps as never);
    await until(async () => expect((await rowOf(back.id)).status).toBe('ready'));
    await crashedBuild(back.id, 'rewind', new Date(w.clock - 31 * 60_000));
    await standbyTick(db, log, deps as never);
    expect(await rowOf(back.id)).toMatchObject({ status: 'failed', error: 'The build stopped; the previous volume is kept: bring it back again, or delete it (finalize).' });
    expect(await rowOf(standbyId)).toMatchObject({ previousVolume: data });
    expect(w.volumes.has(data)).toBe(true);
  });
});

describe('what the journal waits for', () => {
  it('is bounded: the link two minutes, the catch-up for the handover two minutes', () => {
    expect(LINK_TIMEOUT_MS).toBe(2 * 60_000);
    expect(CATCHUP_TIMEOUT_MS).toBe(2 * 60_000);
  });
});

describe('the automatic failover of a standby of a Redis or Valkey database', () => {
  /** What Docker says of a container a hand stopped (`docker kill`, `docker stop`): the policy leaves it so. */
  const EXITED: WatchedContainer = { status: 'exited', restartCount: 0, startedAt: 's0' };
  const RUNNING: WatchedContainer = { status: 'running', restartCount: 0, startedAt: 's0' };
  /** One pass of the scheduler, thirty seconds after the one before. */
  const pass = async (s: Setup) => {
    s.w.clock += 30_000;
    await standbyTick(db, log, s.deps as never);
  };
  /** A ready standby, armed, with the waits given (a silent wait not given is the gone one's). */
  const armedWith = async (waits: { goneAfterMs: number; silentAfterMs?: number; pauseAfter?: number }) => {
    const ready = await readyStandby(await setup());
    await configureFailover(db, ready.d, 7, { autoFailover: true, ...waits, ...(waits.silentAfterMs === undefined ? { silentAfterMs: waits.goneAfterMs } : {}) });
    return ready;
  };
  const plan = (s: Setup) => cacheStandbyStatus(db, s.d, s.deps).then((status) => status.failover);
  const actions = () => audits.map((a) => a.action);
  /** The database does not answer, and its container is as Docker says. */
  const gone = (s: Setup, facts: WatchedContainer | null) => {
    s.w.answers = false;
    s.w.facts = facts;
  };
  /** The database answers again, its container running: after a failover the new database does. */
  const back = (s: Setup) => {
    s.w.answers = true;
    s.w.facts = RUNNING;
    s.w.primaryRunning = true;
  };
  /** Waits until the standby is promoted, and the standby built again is ready. */
  const failed = async (s: Setup & { standbyId: number }) => {
    await until(async () => expect((await rowOf(s.standbyId)).status).toBe('promoted'));
    await until(async () => expect((await liveStandby(db, s.d.id))?.status).toBe('ready'));
    return (await liveStandby(db, s.d.id))!;
  };

  it('is off until it is armed, and an armed standby whose database answers is left alone', async () => {
    const s = await readyStandby(await setup());
    gone(s, EXITED);
    s.w.primaryRunning = false;
    for (let i = 0; i < 6; i++) await pass(s);
    expect(s.calls).not.toContain(`start ${s.data}`);
    expect(await plan(s)).toBeNull();
    expect((await rowOf(s.standbyId)).status).toBe('ready');
    await configureFailover(db, s.d, 7, { autoFailover: true });
    back(s);
    for (let i = 0; i < 6; i++) await pass(s);
    expect(await plan(s)).toBeNull();
    expect(await rowOf(s.standbyId)).toMatchObject({ status: 'ready', autoFailover: true });
    expect(actions().slice(-1)).toEqual(['database.standby_auto_failover']);
  });

  it('a database the watch finds silent is not asked for a setting left behind: a hung server would use up the failover\'s time', async () => {
    const s = await armedWith({ silentAfterMs: 600_000 });
    const asked = vi.spyOn(s.deps, 'syncState');
    await pass(s);
    expect(asked).toHaveBeenCalledTimes(1);
    s.w.answers = false;
    await pass(s);
    await pass(s);
    expect(await plan(s)).not.toBeNull();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a database whose container was stopped is started again by the panel; still gone two minutes after, the standby takes over by itself, and a new standby is built and armed', async () => {
    const s = await armedWith({ goneAfterMs: 120_000 });
    const first = s.w.clock + 30_000;
    gone(s, EXITED);
    s.w.primaryRunning = false;
    await pass(s);
    // Started again at once: a database that comes back loses nothing.
    expect(s.calls.filter((c) => c === `start ${s.data}`)).toHaveLength(1);
    expect(actions().slice(-2)).toEqual(['database.standby_auto_failover', 'database.standby_primary_restart']);
    expect(await plan(s)).toMatchObject({ since: new Date(first), at: new Date(first + FAILOVER_GRACE_MS), reason: 'its container is exited' });
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_primary_restart', detail: s.d.name, meta: { databaseId: s.d.id, standbyId: s.standbyId, state: 'exited' } });
    // It does not come back: the policy restarts it, and it dies again every time.
    gone(s, { status: 'restarting', restartCount: 9, startedAt: 's9' });
    for (let i = 0; i < 2; i++) await pass(s);
    expect(await plan(s)).toMatchObject({ since: new Date(first), at: new Date(first + FAILOVER_GRACE_MS), reason: 'its container is restarting' });
    // Not started again a second time in this run.
    expect(s.calls.filter((c) => c === `start ${s.data}`)).toHaveLength(1);
    // A minute and a half after the first look: not yet.
    await pass(s);
    expect((await rowOf(s.standbyId)).status).toBe('ready');
    // Two minutes after it: the standby is promoted without the handover, where it stands.
    await pass(s);
    const rebuilt = await failed(s);
    expect(await rowOf(s.standbyId)).toMatchObject({
      status: 'promoted', handover: 'unplanned', failoverReason: 'The primary did not answer: its container is restarting.', previousVolume: s.data, phase: null,
    });
    expect(await database(s.d.id)).toMatchObject({ volumeName: s.sb, status: 'running' });
    expect(audits.map((a) => [a.action, a.detail])).toEqual(expect.arrayContaining([
      ['database.standby_failover', `${s.d.name}: automatic failover: The primary did not answer: its container is restarting.`],
      ['database.standby_promoted', `${s.d.name}: now on ${s.sb}`],
    ]));
    // No handover was tried on the dead primary: no hold, no catch-up.
    expect(s.calls).not.toContain('pause');
    // The standby built again: a replica of the database as it is now, armed, with the same waits; its watch is its own.
    expect(rebuilt).toMatchObject({ status: 'ready', autoFailover: true, goneAfterMs: 120_000, silentAfterMs: 120_000, pauseAfter: 3, volumeName: `nd-db-${s.slug}-data-sb${rebuilt.id}` });
    expect(rebuilt.id).toBeGreaterThan(s.standbyId);
    expect(s.calls).toContain(`start-replica nd-db-${s.slug}-data-sb${rebuilt.id}`);
    expect(await plan(s)).toBeNull();
  });

  it('a database that comes back after it was started again loses nothing: the watch starts again', async () => {
    const s = await armedWith({ goneAfterMs: 60_000 });
    gone(s, EXITED);
    s.w.primaryRunning = false;
    await pass(s);
    expect(await plan(s)).toMatchObject({ reason: 'its container is exited' });
    back(s);
    await pass(s);
    expect(await plan(s)).toBeNull();
    for (let i = 0; i < 6; i++) await pass(s);
    expect(await rowOf(s.standbyId)).toMatchObject({ status: 'ready', autoFailover: true });
  });

  it('a database whose container runs and does not answer is given its silent wait, here five minutes: it may be recovering, or hung', async () => {
    const s = await armedWith({ goneAfterMs: 60_000, silentAfterMs: 300_000 });
    const first = s.w.clock + 30_000;
    gone(s, RUNNING);
    await pass(s);
    // Nothing is started: its container runs.
    expect(s.calls).not.toContain(`start ${s.data}`);
    expect(await plan(s)).toMatchObject({ since: new Date(first), at: new Date(first + 300_000), reason: 'it does not answer' });
    for (let i = 0; i < 8; i++) await pass(s);
    expect((await rowOf(s.standbyId)).status).toBe('ready');
    // Gone long ago (two minutes of running without an answer), but silent is given five.
    await pass(s);
    expect((await rowOf(s.standbyId)).status).toBe('ready');
    await pass(s);
    await failed(s);
    expect(await rowOf(s.standbyId)).toMatchObject({ handover: 'unplanned', failoverReason: 'The primary did not answer: it does not answer.' });
  });

  it('a container that keeps restarting reads running now and then: the count of its restarts says it is gone', async () => {
    const s = await armedWith({ goneAfterMs: 120_000 });
    gone(s, { status: 'restarting', restartCount: 0, startedAt: 's0' });
    await pass(s);
    expect(await plan(s)).toMatchObject({ reason: 'its container is restarting' });
    // Started again by the policy: running now, once.
    gone(s, { status: 'running', restartCount: 1, startedAt: 's1' });
    await pass(s);
    expect(await plan(s)).toMatchObject({ reason: 'it was started again and does not answer' });
    // Twice: not coming back by itself, whatever its status reads.
    gone(s, { status: 'running', restartCount: 2, startedAt: 's2' });
    await pass(s);
    expect(await plan(s)).toMatchObject({ reason: 'its container restarted 2 times since it last answered' });
    // The panel did not start it: the policy did.
    expect(s.calls).not.toContain(`start ${s.data}`);
  });

  it('is not judged where the row does not say running, while an upgrade runs, while Docker does not answer, or by a standby that cannot take over', async () => {
    const stopped = await armedWith({ goneAfterMs: 30_000 });
    gone(stopped, EXITED);
    stopped.w.primaryRunning = false;
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, stopped.d.id));
    for (let i = 0; i < 6; i++) await pass(stopped);
    expect(await plan(stopped)).toBeNull();
    expect(stopped.calls).not.toContain(`start ${stopped.data}`);
    expect((await rowOf(stopped.standbyId)).status).toBe('ready');

    const upgrading = await armedWith({ goneAfterMs: 30_000 });
    gone(upgrading, EXITED);
    upgrading.w.primaryRunning = false;
    await db.insert(databaseUpgrades).values({
      databaseId: upgrading.d.id, engine: 'redis', fromMajor: 8, toMajor: 9, targetVersion: '9', fromImage: 'redis:8.8', toImage: 'redis:9',
      previousVolume: upgrading.data, targetVolume: `${upgrading.data}-new`, status: 'running',
    });
    for (let i = 0; i < 6; i++) await pass(upgrading);
    expect(await plan(upgrading)).toBeNull();
    expect((await rowOf(upgrading.standbyId)).status).toBe('ready');

    const silent = await armedWith({ goneAfterMs: 30_000 });
    gone(silent, EXITED);
    silent.w.primaryRunning = false;
    silent.w.dockerAnswers = false;
    await pass(silent);
    expect(await plan(silent)).toBeNull();
    // Docker answers again: the watch begins with this look.
    silent.w.dockerAnswers = true;
    await pass(silent);
    expect(await plan(silent)).toMatchObject({ reason: 'its container is exited' });

    // The time comes, and the standby's own server does not answer: it is not promoted (the Doctor says it is down).
    const dumb = await armedWith({ goneAfterMs: 30_000 });
    gone(dumb, EXITED);
    dumb.w.primaryRunning = false;
    await pass(dumb);
    dumb.w.replica.running = false;
    await pass(dumb);
    expect((await rowOf(dumb.standbyId)).status).toBe('ready');
    expect(actions()).not.toContain('database.standby_failover');
  });

  it('the waits can be changed while a failover is waiting: one shortened brings it forward, and disarming ends the watch', async () => {
    const s = await armedWith({ goneAfterMs: 120_000 });
    const first = s.w.clock + 30_000;
    gone(s, EXITED);
    s.w.primaryRunning = false;
    await pass(s);
    await configureFailover(db, s.d, 7, { goneAfterMs: 30_000 });
    expect(await plan(s)).toMatchObject({ since: new Date(first), at: new Date(first + 30_000) });
    await pass(s);
    await failed(s);
    expect((await rowOf(s.standbyId)).failoverReason).toBe('The primary did not answer: its container is exited.');
    const disarmed = await armedWith({ goneAfterMs: 30_000 });
    gone(disarmed, EXITED);
    disarmed.w.primaryRunning = false;
    await pass(disarmed);
    expect(await plan(disarmed)).toMatchObject({ reason: 'its container is exited' });
    await configureFailover(db, disarmed.d, 7, { autoFailover: false });
    expect(await plan(disarmed)).toBeNull();
    for (let i = 0; i < 6; i++) await pass(disarmed);
    expect(await rowOf(disarmed.standbyId)).toMatchObject({ status: 'ready', autoFailover: false });
  });

  it('after as many automatic failovers of the database in a day as its row says, the standby built again is left unarmed, with the reason on its row', async () => {
    const s = await armedWith({ goneAfterMs: 30_000, pauseAfter: 2 });
    // One automatic failover already today.
    await db.insert(databaseStandbys).values({
      databaseId: s.d.id, containerName: `nd-db-${s.slug}-standby-old`, volumeName: `${s.data}-old`, status: 'promoted', handover: 'unplanned', promotedAt: new Date(s.w.clock - 60_000),
      baseBackup: '', failoverReason: 'The primary did not answer: its container is gone.', previousVolume: `${s.data}-older`,
    });
    gone(s, EXITED);
    s.w.primaryRunning = false;
    await pass(s);
    await pass(s);
    const rebuilt = await failed(s);
    // Two in 24 hours: as many as the row says.
    expect(rebuilt).toMatchObject({ status: 'ready', autoFailover: false, goneAfterMs: 30_000, silentAfterMs: 30_000, pauseAfter: 2 });
    expect(rebuilt.error).toBe('The automatic failover is paused: this database failed over by itself 2 times in 24 hours. Arm the standby again by hand once the cause is found.');
    // One before, and not paused: armed again.
    const once = await armedWith({ goneAfterMs: 30_000, pauseAfter: 2 });
    gone(once, EXITED);
    once.w.primaryRunning = false;
    await pass(once);
    await pass(once);
    expect(await failed(once)).toMatchObject({ status: 'ready', autoFailover: true, error: null });
  });

  it('a creation may arm the standby and give its waits; the waits are checked before a row is written', async () => {
    const s = await setup();
    expect(await refused(createCacheStandby(db, s.d, 7, log, s.deps, { autoFailover: true, settings: { goneAfterMs: 10_000 } }))).toEqual([422, 'standby_wait', 'The wait for a primary that is gone must be from 30 seconds to 24 hours.']);
    expect(await refused(createCacheStandby(db, s.d, 7, log, s.deps, { settings: { silentAfterMs: 30_000, pauseAfter: 0 } }))).toEqual([
      422,
      'standby_pause_after',
      'The number of automatic failovers a day after which the standby built again is left unarmed must be from 1 to 100.',
    ]);
    expect((await db.query.databaseStandbys.findMany()).length).toBe(0);
    const row = await createCacheStandby(db, s.d, 7, log, s.deps, { autoFailover: true, settings: { goneAfterMs: 90_000 } });
    expect(row).toMatchObject({ status: 'building', autoFailover: true, goneAfterMs: 90_000, silentAfterMs: 600_000, pauseAfter: 3 });
    await until(async () => expect((await liveStandby(db, s.d.id))?.status).toBe('ready'));
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_create', meta: { databaseId: s.d.id, standbyId: row.id, autoFailover: true } });
    // The waits, changed: an audit of their own; a wait too short, or a silent one shorter than the gone one, is refused.
    expect(await refused(configureFailover(db, s.d, 7, { goneAfterMs: 120_000, silentAfterMs: 60_000 }))).toEqual([422, 'standby_wait', 'The wait for a primary that only does not answer must not be shorter than the wait for a gone one.']);
    expect(await configureFailover(db, s.d, 7, { goneAfterMs: 60_000, silentAfterMs: 120_000, pauseAfter: 5 })).toMatchObject({ autoFailover: true, goneAfterMs: 60_000, silentAfterMs: 120_000, pauseAfter: 5 });
    expect(audits.at(-1)).toMatchObject({
      action: 'database.standby_failover_settings', detail: `${s.d.name}: gone 60 s, silent 120 s, paused after 5`, meta: { databaseId: s.d.id, standbyId: row.id, goneAfterMs: 60_000, silentAfterMs: 120_000, pauseAfter: 5 },
    });
  });

  it('a restart of the panel starts the watch again: nothing seen before is trusted', async () => {
    const s = await armedWith({ goneAfterMs: 30_000 });
    gone(s, EXITED);
    s.w.primaryRunning = false;
    await pass(s);
    expect(await plan(s)).toMatchObject({ reason: 'its container is exited' });
    await recoverInterruptedStandbys(db, log);
    expect(await plan(s)).toBeNull();
  });
});

// ── synchronous replication ─────────────────────────────────────────────────

describe('synchronous replication', () => {
  const syncCalls = (calls: string[]) => calls.filter((c) => c.startsWith('sync'));

  it('is off until an admin turns it on: the creation and the settings take it', async () => {
    const s = await setup();
    const row = await createCacheStandby(db, s.d, 7, log, s.deps, { synchronous: true });
    expect(row).toMatchObject({ status: 'building', synchronous: true, autoFailover: false });
    expect(audits[0]).toMatchObject({ action: 'database.standby_create', meta: { autoFailover: false, synchronous: true } });
    await until(async () => expect((await liveStandby(db, s.d.id))?.status).toBe('ready'));
    // The build tells the database nothing: the measure does, once the replica is linked.
    expect(s.calls).not.toContain('sync on');
    const plain = await readyStandby(await setup());
    expect(await configureFailover(db, plain.d, 7, { synchronous: true }, log, plain.deps as never)).toMatchObject({ synchronous: true });
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_sync', detail: 'cache: synchronous replication on', meta: { databaseId: plain.d.id, standbyId: plain.standbyId, on: true } });
    expect(await configureFailover(db, plain.d, 7, { synchronous: false }, log, plain.deps as never)).toMatchObject({ synchronous: false });
    expect(audits.at(-1)).toMatchObject({ action: 'database.standby_sync', meta: { on: false } });
    // By default.
    expect((await createCacheStandby(db, (await setup()).d, 7, log, world('cache3').deps)).synchronous).toBe(false);
  });

  it('a measure makes the database agree with the row and the link: told once while the replica is linked, and again after a restart that forgot it', async () => {
    const s = await readyStandby(await setup());
    // Off: not asked.
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(s.calls).not.toContain('sync on');
    await configureFailover(db, s.d, 7, { synchronous: true }, log, s.deps as never);
    // Told at once, since the replica is linked.
    expect(s.calls).toContain('sync on');
    expect(s.w.sync).toBe(1);
    s.calls.length = 0;
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(syncCalls(s.calls)).toEqual([]);
    // The database restarted and forgot its setting: told again within a pass.
    s.w.sync = 0;
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(syncCalls(s.calls)).toEqual(['sync on']);
    // The link is down: told not to refuse writes, and again once it is up.
    s.calls.length = 0;
    s.w.fault = 'link';
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(syncCalls(s.calls)).toEqual(['sync off']);
    expect(await liveStandby(db, s.d.id)).toMatchObject({ streaming: false });
    s.w.fault = null;
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(syncCalls(s.calls)).toEqual(['sync off', 'sync on']);
    // The standby's container is gone: told not to.
    s.calls.length = 0;
    s.w.replica.running = false;
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(syncCalls(s.calls)).toEqual(['sync off']);
  });

  it('the settings need the database to answer; a replica that is not linked now is waited for once it is', async () => {
    const s = await readyStandby(await setup());
    s.w.primaryRunning = false;
    expect(await settled(configureFailover(db, s.d, 7, { synchronous: true }, log, s.deps as never))).toEqual([409, 'standby_sync_primary']);
    expect((await rowOf(s.standbyId)).synchronous).toBe(false);
    expect(audits.filter((a) => a.action === 'database.standby_sync')).toEqual([]);
    s.w.primaryRunning = true;
    s.w.fault = 'link';
    await configureFailover(db, s.d, 7, { synchronous: true }, log, s.deps as never);
    expect((await rowOf(s.standbyId)).synchronous).toBe(true);
    expect(s.calls).not.toContain('sync on');
    s.w.fault = null;
    await measureCacheStandby(db, (await liveStandby(db, s.d.id))!, s.deps, log);
    expect(s.calls).toContain('sync on');
  });

  it('a removal lets the database refuse writes for no standby, whatever the row says; a promotion needs nothing told', async () => {
    const s = await readyStandby(await setup());
    // Left behind by hand: lifted here too.
    s.w.sync = 1;
    s.calls.length = 0;
    await removeCacheStandby(db, s.d, 7, log, s.deps);
    expect(s.calls.filter((c) => c.startsWith('sync') || c.startsWith('stop'))).toEqual(['sync off', `stop ${s.standby}`]);
    expect(s.w.sync).toBe(0);
    const held = await readyStandby(await setup());
    await configureFailover(db, held.d, 7, { synchronous: true }, log, held.deps as never);
    const before = held.calls.length;
    await promoteCacheStandby(db, held.d, { handover: 'planned' }, 7, log, held.deps);
    await until(async () => expect((await rowOf(held.standbyId)).status).toBe('promoted'));
    await until(async () => expect((await rowOf(held.standbyId)).phase).toBeNull());
    // The promoted volume starts under a new container, which has no setting: nothing is told.
    expect(syncCalls(held.calls.slice(before))).toEqual([]);
  });

  it('the standby built again after a promotion of an armed standby is waited for too', async () => {
    const s = await readyStandby(await setup());
    await configureFailover(db, s.d, 7, { autoFailover: true, synchronous: true }, log, s.deps as never);
    await promoteCacheStandby(db, s.d, { handover: 'planned' }, 7, log, s.deps);
    await until(async () => expect((await newestStandby(db, s.d.id))?.status).toBe('ready'));
    const next = (await newestStandby(db, s.d.id))!;
    expect(next).toMatchObject({ status: 'ready', autoFailover: true, synchronous: true });
    expect(next.id).not.toBe(s.standbyId);
    expect(audits.filter((a) => a.action === 'database.standby_create').at(-1)).toMatchObject({ meta: { standbyId: next.id, autoFailover: true, synchronous: true } });
    s.calls.length = 0;
    await standbyTick(db, log, s.deps as never);
    expect(syncCalls(s.calls)).toEqual(['sync on']);
  });
});

describe('what a failure, a restart or a slow pass must not leave behind', () => {
  it('F2041: synchronous replication that was turned off is off in the database after the next pass, whatever a pass or a cut left there', async () => {
    let atTheLook: (() => Promise<unknown>) | null = null;
    const base = await setup();
    const own = base.deps.replicaState;
    base.deps.replicaState = async (d, c) => { const once = atTheLook; atTheLook = null; await once?.(); return own(d, c); };
    const s = await readyStandby(base);
    await configureFailover(db, s.d, 7, { synchronous: true }, log, s.deps as never);
    expect(s.w.sync).toBe(1);
    // Turned off while a pass that read the row before is at the standby.
    atTheLook = () => configureFailover(db, s.d, 7, { synchronous: false }, log, s.deps as never);
    await standbyTick(db, log, s.deps as never);
    expect(s.w.sync).toBe(0);
    // The row was written, and the panel stopped before the database was told.
    s.w.sync = 1;
    await standbyTick(db, log, s.deps as never);
    expect(s.w.sync).toBe(0);
    s.w.sync = 1;
    s.w.replica.running = false;
    await standbyTick(db, log, s.deps as never);
    expect(s.w.sync).toBe(0);
  });

  it('F2042: a cut build that cannot be cleaned up is marked failed all the same, and the next one is looked at', async () => {
    const both = [await readyStandby(await setup()), await readyStandby(await setup())];
    for (const s of both) await crashedBuild(s.standbyId);
    const hands = { ...both[0]!.deps, volumeExists: async () => true, removeVolume: async () => { throw new Error('Volume is still on node #3'); } };
    await recoverInterruptedStandbys(db, log, hands as never);
    for (const s of both) expect(await rowOf(s.standbyId)).toMatchObject({ status: 'failed', error: expect.stringContaining('Interrupted by a restart') });
  });

  it('F2043: writes held by a pause whose answer never came go again when the handover is abandoned', async () => {
    const s = await readyStandby(await setup());
    s.deps.pauseWrites = async () => { s.w.held = true; throw new Error('docker exec timed out'); };
    await promoteCacheStandby(db, s.d, { handover: 'planned' }, 7, log, s.deps);
    await until(async () => expect((await rowOf(s.standbyId)).status).toBe('ready'));
    expect(s.w.held).toBe(false);
  });

  it('F2040: a pass that read the row before the promotion ended does not run it again', async () => {
    const s = await promotedDb(await setup());
    const before = s.calls.length;
    await finishCachePromotion(db, s.standbyId, log, s.deps);
    expect(s.calls.slice(before)).toEqual([]);
  });

  it('F2046: after the newest kept volume was brought back, an older one can still be deleted', async () => {
    const s = await promotedDb(await setup());
    const second = await promotedDb(s);
    await rewindStandby(db, second.d, 7, log, second.deps as never);
    await until(async () => expect((await liveStandby(db, s.d.id))?.status).toBe('ready'));
    expect((await liveStandby(db, s.d.id))!.volumeName).toBe(s.sb);
    await finalizeCacheStandby(db, await database(s.d.id), 7, log, s.deps);
    expect(s.w.volumes.has(s.data)).toBe(false);
    expect(s.w.volumes.has(s.sb)).toBe(true);
    expect(await rowOf(s.standbyId)).toMatchObject({ status: 'finalized' });
    await expect(finalizeCacheStandby(db, await database(s.d.id), 7, log, s.deps)).rejects.toThrow('There is no previous volume to delete');
  });
});
