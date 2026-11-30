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
import { createDb, databases, databaseStandbys, servers, users, type Database, type DB } from '@ninedeploy/db';

const audits = vi.hoisted(() => [] as Array<{ action: string; detail: string; meta: Record<string, unknown> }>);
vi.mock('../../src/lib/audit.js', () => ({
  audit: vi.fn(async (_db: unknown, _actor: unknown, action: string, detail: string, meta: Record<string, unknown> = {}) => { audits.push({ action, detail, meta }); }),
}));

import type { HttpError } from '../../src/lib/errors.js';
import {
  cacheStandbyDeps, cacheStandbyStatus, CACHE_NO_FAILOVER, createCacheStandby, finalizeCacheStandby, measureCacheStandby, promoteCacheStandby, removeCacheStandby, type CacheStandbyDeps,
} from '../../src/lib/cacheStandby.js';
import { configureFailover, discardStandby, finalizeStandby, liveStandby, recoverInterruptedStandbys, removeStandby, rewindStandby, standbyRefusal, standbyStatus, standbyTick } from '../../src/lib/databaseStandby.js';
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
  it('a Redis or Valkey database on the panel host: nothing else is asked of it', async () => {
    expect(standbyRefusal(await insertDb())).toBeNull();
    expect(standbyRefusal(await insertDb('valkey'))).toBeNull();
    // KeyDB and Dragonfly are not offered; the message names what is.
    const keydb = standbyRefusal(await insertDb('redis', { engine: 'keydb' }));
    expect([keydb?.statusCode, keydb?.code, keydb?.message]).toEqual([422, 'standby_engine', 'A standby is offered for PostgreSQL, Redis and Valkey databases.']);
    expect(standbyRefusal(await insertDb('redis', { engine: 'mysql' }))?.code).toBe('standby_engine');
    // A node's Redis or Valkey database: not yet.
    expect(standbyRefusal(await insertDb('redis', { serverId: 3, containerName: null, volumeName: null, nodeContainerName: 'nd-db-x', nodeVolumeName: 'nd-db-x-data' }))).toMatchObject({ statusCode: 409, code: 'standby_host' });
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
    // Arming is not offered: a standby of these engines is promoted by hand.
    expect(await refused(configureFailover(db, s.d, 7, { autoFailover: true }))).toEqual([
      409,
      'standby_engine',
      'The automatic failover and its waits are offered for PostgreSQL databases; a standby of a Redis or Valkey database is promoted by hand.',
    ]);
    expect(await liveStandby(db, s.d.id)).toBeNull();
    // Said at the creation as well: asked for, the automatic failover is refused, and nothing is written.
    expect(await refused(createCacheStandby(db, s.d, 7, log, s.deps, { autoFailover: true }))).toEqual([409, 'standby_engine', CACHE_NO_FAILOVER]);
    // The waits are the failover's: asked for, refused the same way.
    expect(await refused(createCacheStandby(db, s.d, 7, log, s.deps, { settings: { goneAfterMs: 10_000 } }))).toEqual([409, 'standby_engine', CACHE_NO_FAILOVER]);
    expect((await db.query.databaseStandbys.findMany()).length).toBe(0);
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
    expect(audits).toEqual([{ action: 'database.standby_create', detail: 'cache', meta: { databaseId: s.d.id, standbyId: row.id, autoFailover: false } }]);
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
    // The primary refuses the hold: nothing was held, and nothing is released.
    const refusing = await setup();
    refusing.w.fault = 'pause';
    const second = await readyStandby(refusing);
    await promoteCacheStandby(db, second.d, { handover: 'planned' }, 7, log, second.deps);
    await until(async () => expect((await rowOf(second.standbyId)).status).toBe('ready'));
    expect((await rowOf(second.standbyId)).error).toBe('NOAUTH Authentication required. (the promotion was abandoned)');
    expect(refusing.calls).not.toContain('resume');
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
