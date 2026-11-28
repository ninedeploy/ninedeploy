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
import { createDb, databases, databaseStandbys, users, type Database, type DB } from '@ninedeploy/db';

const audits = vi.hoisted(() => [] as Array<{ action: string; detail: string; meta: Record<string, unknown> }>);
vi.mock('../../src/lib/audit.js', () => ({
  audit: vi.fn(async (_db: unknown, _actor: unknown, action: string, detail: string, meta: Record<string, unknown> = {}) => { audits.push({ action, detail, meta }); }),
}));

import type { HttpError } from '../../src/lib/errors.js';
import { assertNoStandbyPromotion, createStandby, finalizeStandby, finishPromotion, liveStandby, measureStandby, pinnedBaseBackups, promoteStandby, recoverInterruptedStandbys, removeStandby, standbyRefusal, standbyStatus, standbyTick, type StandbyDeps, pruneFinishedStandbys } from '../../src/lib/databaseStandby.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let close: () => void;
let dir: string;

const BASE = 'nd-20261128T110000000Z';
const SB_VOLUME = 'nd-db-orders-data-sb1';
const bytes = (hex: string): number => Number.parseInt(hex, 16);

/**
 * The world a standby lives in: whether the primary and the standby run, what
 * the standby has replayed, and the volumes that exist. Every step the
 * library takes is written to `calls`.
 */
function world(over: Partial<StandbyDeps> = {}) {
  const calls: string[] = [];
  const w = { primaryRunning: true, standbyRunning: false, inRecovery: true, replay: null as string | null, readOnly: false, clock: 0, volumes: new Set(['nd-db-orders-data']) };
  const deps: StandbyDeps = {
    containerRunning: async (container) => (container === 'nd-db-orders' ? w.primaryRunning : w.standbyRunning),
    switchWal: async () => { calls.push('switch-wal'); w.replay = '0/4000000'; return '0/4000000'; },
    primaryLsn: async () => '0/5000000',
    state: async () => (w.standbyRunning ? { inRecovery: w.inRecovery, replayLsn: w.replay } : null),
    setReadOnly: async (_d, readOnly) => { calls.push(`read-only ${readOnly}`); w.readOnly = readOnly; },
    waitReady: async (container) => { calls.push(`ready ${container}`); },
    promote: async () => { calls.push('promote'); w.inRecovery = false; },
    removePrimary: async () => { calls.push('remove-primary'); w.primaryRunning = false; },
    stopStandby: async () => { calls.push('stop-standby'); w.standbyRunning = false; },
    start: async (d) => { calls.push(`start ${d.volumeName}`); w.primaryRunning = true; },
    resetRestoreSetting: async () => { calls.push('reset-restore'); },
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
    startStandby: async () => { calls.push('start-standby'); w.standbyRunning = true; w.inRecovery = true; w.replay = '0/3000000'; },
    volumeExists: async (name) => w.volumes.has(name),
    removeVolume: async (name) => { calls.push(`remove-volume ${name}`); w.volumes.delete(name); },
    dataDirBytes: async () => 1024 * 1024,
    freeBytes: async () => 2 * 1024 ** 3,
    sleep: async () => undefined,
    now: () => Date.now(),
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

const PLANNED = ['read-only true', 'switch-wal', 'remove-primary', 'promote', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'bridges ', 'base-backup'];
const UNPLANNED = ['remove-primary', 'promote', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'bridges ', 'base-backup'];

describe('what can have a standby', () => {
  it('a PostgreSQL database on the panel host with point-in-time recovery on; nothing else', async () => {
    expect(standbyRefusal(await insertDb())).toBeNull();
    const refusal = (e: HttpError | null) => (e ? [e.statusCode, e.code] : null);
    expect(refusal(standbyRefusal(await insertDb({ engine: 'mysql' })))).toEqual([422, 'standby_engine']);
    expect(refusal(standbyRefusal(await insertDb({ pitrEnabled: false })))).toEqual([409, 'standby_pitr']);
    expect(refusal(standbyRefusal(await insertDb({ previewCopyOf: 3 })))).toEqual([409, 'standby_preview']);
    expect(refusal(standbyRefusal(await insertDb({ containerName: null })))).toEqual([409, 'standby_unmanaged']);
    expect(refusal(standbyRefusal({ ...(await insertDb()), serverId: 3 }))).toEqual([409, 'standby_node']);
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
    expect(calls).toEqual(['base-backup', `create-volume ${SB_VOLUME}`, `prepare ${BASE}`, 'start-standby', 'ready nd-db-orders-standby']);
    // The primary is at 0/5000000, the standby has replayed up to 0/3000000: 2 MiB behind.
    expect(await liveStandby(db, d.id)).toMatchObject({ status: 'ready', phase: null, baseBackup: BASE, replayLsn: '0/3000000', lagBytes: bytes('5000000') - bytes('3000000'), error: null });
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

describe('a planned promotion loses nothing', () => {
  it('hands over in order, switches the row, starts the promoted volume under the primary’s name and takes a base backup on the new timeline', async () => {
    const { deps, calls, w } = world();
    const { d, standbyId } = await readyStandby(deps);
    const admitted = await promoteStandby(db, d, { handover: 'planned' }, 7, () => undefined, deps);
    expect(admitted).toMatchObject({ status: 'promoting', phase: 'catchup', handover: 'planned' });
    await until(async () => expect((await standbyRow(standbyId)).status).toBe('promoted'));
    expect(calls.slice(5)).toEqual(PLANNED);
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
    expect(calls.slice(5)).toEqual(UNPLANNED);
    expect(w.readOnly).toBe(false);
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: 'nd-db-orders-data' });
  });
});

describe('a promotion that cannot go on', () => {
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
    expect(calls.slice(5)).toEqual(['read-only true', 'switch-wal', 'read-only false']);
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
    expect((await standbyRow(standbyId)).status).toBe('promoted');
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
    expect(calls.slice(5)).toEqual(PLANNED);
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
    expect(calls.slice(5)).toEqual(['remove-primary', ...UNPLANNED.slice(1)]);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
  });

  it('continues from the promotion itself: a standby that is already out of recovery is not promoted twice', async () => {
    const { deps, calls, w } = world();
    const { standbyId } = await readyStandby(deps);
    w.primaryRunning = false;
    w.inRecovery = false;
    await promoting(standbyId, 'promote', 'unplanned');
    await finishPromotion(db, standbyId, () => undefined, deps);
    expect(calls.slice(5)).toEqual(['remove-primary', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'bridges ', 'base-backup']);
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
    expect(calls.slice(5)).toEqual(['stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'bridges ', 'base-backup']);
    expect((await standbyRow(standbyId)).status).toBe('promoted');
  });
});

describe('removing and finalizing', () => {
  it('a ready standby goes with its volume; the archive keeps the base backup', async () => {
    const { deps, calls, w } = world();
    const { d } = await readyStandby(deps);
    await removeStandby(db, d, 7, () => undefined, deps);
    expect(calls.slice(5)).toEqual(['stop-standby', `remove-volume ${SB_VOLUME}`]);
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
    expect(calls.slice(5)).toEqual(['read-only true', 'remove-primary', 'stop-standby', `start ${SB_VOLUME}`, 'ready nd-db-orders', 'reset-restore', 'bridges ', 'base-backup']);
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
    expect(calls.slice(5)).toEqual(['read-only true', 'switch-wal', 'read-only false', 'stop-standby', `remove-volume ${SB_VOLUME}`]);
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
    expect(await standbyRow(standbyId)).toMatchObject({ status: 'promoted', error: null });
  });
});
