/**
 * N12: a standby replica of a PostgreSQL database on the panel host, and its
 * manual promotion. engine/postgresStandby.ts does the Docker work; this
 * module decides what may happen and keeps the rows consistent with it.
 *
 * A standby is built from the database's WAL archive (point-in-time recovery
 * must be on): the newest base backup, extracted into a volume of its own,
 * replaying the archive from then on. Nothing is asked of the primary: no
 * streaming, no replication role. With `archive_timeout` 60 s a commit is on
 * the standby within about a minute, and a few seconds after a WAL switch.
 *
 * A promotion, in order (the planned handover):
 *  1. a WAL switch, then the primary is made read-only: everything committed
 *     is in the archive from here, and nothing more is committed;
 *  2. the standby replays past the switch;
 *  3. the primary is stopped cleanly (its shutdown archives the last segment)
 *     and removed: nothing may write that volume again;
 *  4. the standby replays the end of the archive;
 *  5. `pg_promote()`, then the switch: the row points at the standby's volume,
 *     and names the archive where the primary wrote it (it does not move);
 *  6. the promoted volume starts under the primary's name (every attached
 *     service keeps its hostname and password), and a base backup is taken on
 *     the new timeline, so recoveries after the fork start from it.
 * Without the handover (the primary does not answer): 3, 5 and 6, and what
 * the primary had not archived is missing. The previous volume is kept until
 * a finalize deletes it; it must never be started again as this database: it
 * comes up as a primary of the old timeline with the rows the standby never
 * saw.
 *
 * After a restart of the panel a promotion continues from where it was; a
 * standby that was being built is removed and marked failed. A planned
 * promotion abandoned before the standby was promoted brings the primary
 * back.
 */
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { databaseAttachments, databases, databaseStandbys, services, type Database, type DatabaseStandby, type DB } from '@ninedeploy/db';
import { audit } from './audit.js';
import { conflict, HttpError } from './errors.js';
import { createLogger } from './log.js';
import { assertNoRunningUpgrade } from './databaseUpgrade.js';
import { capture } from './exec.js';
import { lsnBytes, PITR_SEGMENT_BYTES, type PitrInventory, readPitrInventory, takePitrBaseBackupHeld, waitForPostgres } from '../engine/postgresPitr.js';
import { pitrArchiveOf } from '../engine/pitrArchive.js';
import { attachDatabaseToServiceBridges, containerRunning, probeDatabaseCredentials, removeVolume, startDatabase, volumeExists, withDatabaseMaintenance } from '../engine/database.js';
import {
  createStandbyVolume, prepareStandbyVolume, primaryLsn, promoteStandby as promoteStandbyContainer, removePrimaryContainer, resetRestoreSetting,
  setPrimaryReadOnly, standbyContainerName, standbySpec, standbyState, standbyVolumeName, startStandby, stopAndRemoveStandby, switchWal, type StandbyState,
} from '../engine/postgresStandby.js';

const logger = createLogger('database-standby');
const warn = (standbyId: number, what: string, err: unknown): void => logger.warn(`standby #${standbyId}: ${what}: ${err instanceof Error ? err.message : String(err)}`);

/** Room kept free on top of a copy of the data directory. */
const FREE_SPACE_MARGIN_BYTES = 1024 * 1024 * 1024;
/** After a WAL switch, how long the standby has to replay up to it. */
const CATCHUP_TIMEOUT_MS = 10 * 60_000;
/** After the primary's clean stop, how long the standby has to replay the archive's last segment (it polls every 5 s). */
const DRAIN_TIMEOUT_MS = 2 * 60_000;
/** How long `pg_promote()` may take to end the recovery. */
const PROMOTE_TIMEOUT_MS = 60_000;
/** A standby still `building` whose row was not touched for this long belongs to a process that is gone. */
const STALE_BUILD_MS = 30 * 60_000;
const POLL_MS = 2_000;

/** Where a building or a promoting standby is. */
export type StandbyPhase = 'backup' | 'prepare' | 'start' | 'catchup' | 'drain' | 'stop-primary' | 'promote' | 'switch' | 'start' | 'backup';

export const LIVE_STATUSES = ['building', 'ready', 'promoting'] as const;

const refuse = (status: 409 | 422, code: string, message: string): HttpError => new HttpError(status, code, message);
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const userOf = (d: Pick<Database, 'username'>): string => d.username ?? 'nine';

export interface StandbyDeps {
  containerRunning(container: string): Promise<boolean>;
  /** `pg_switch_wal()` on the primary; answers the LSN it switched at. */
  switchWal(d: Database): Promise<string>;
  /** `pg_current_wal_lsn()` of the primary. */
  primaryLsn(d: Database): Promise<string>;
  /** What the standby's server says, or null while it does not answer. */
  state(container: string, user: string): Promise<StandbyState | null>;
  setReadOnly(d: Database, readOnly: boolean): Promise<void>;
  waitReady(container: string): Promise<void>;
  promote(container: string, user: string): Promise<void>;
  removePrimary(d: Database, log: (line: string) => void): Promise<void>;
  stopStandby(container: string, log: (line: string) => void): Promise<void>;
  start(d: Database, log: (line: string) => void): Promise<void>;
  resetRestoreSetting(d: Database): Promise<void>;
  probe(d: Database): Promise<boolean>;
  /** Put the database's container on the bridges of the services attached to it. */
  attachBridges(d: Database, serviceSlugs: string[], log: (line: string) => void): Promise<void>;
  /** The database's operation locks, held across a build or a promotion. */
  maintenance<T>(d: Database, log: (line: string) => void, op: () => Promise<T>): Promise<T>;
  /** A base backup into the archive, for a caller that holds the locks. */
  baseBackup(d: Database, log: (line: string) => void): Promise<string>;
  inventory(d: Database): Promise<PitrInventory>;
  createVolume(d: Database, standbyId: number, log: (line: string) => void): Promise<void>;
  prepareVolume(d: Database, standbyId: number, label: string, log: (line: string) => void): Promise<void>;
  startStandby(d: Database, standbyId: number, log: (line: string) => void): Promise<void>;
  volumeExists(name: string): Promise<boolean>;
  removeVolume(name: string, log: (line: string) => void): Promise<void>;
  /** Bytes the primary's data directory holds, and bytes free where Docker keeps volumes (both read inside the primary's container). */
  dataDirBytes(d: Database): Promise<number>;
  freeBytes(d: Database): Promise<number>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** `docker exec` in the primary's container; the command's output, trimmed. */
async function inPrimary(d: Database, command: string[]): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', ['exec', d.containerName, ...command], { timeoutMs: 60_000 })).trim();
}

export const standbyDeps: StandbyDeps = {
  containerRunning: (container) => containerRunning(container),
  switchWal: (d) => switchWal(d),
  primaryLsn: (d) => primaryLsn(d),
  state: (container, user) => standbyState(container, user),
  setReadOnly: (d, readOnly) => setPrimaryReadOnly(d, readOnly),
  waitReady: (container) => waitForPostgres(container, 90, 2_000),
  promote: (container, user) => promoteStandbyContainer(container, user),
  removePrimary: (d, log) => removePrimaryContainer(d, log),
  stopStandby: (container, log) => stopAndRemoveStandby(container, log),
  start: (d, log) => startDatabase(d, log),
  resetRestoreSetting: (d) => resetRestoreSetting(d),
  probe: (d) => probeDatabaseCredentials(d, 45, 2_000),
  attachBridges: (d, slugs, log) => attachDatabaseToServiceBridges(d, slugs, log),
  maintenance: (d, log, op) => withDatabaseMaintenance(d, log, op),
  baseBackup: (d, log) => takePitrBaseBackupHeld(d, log),
  inventory: (d) => readPitrInventory(d),
  createVolume: (d, standbyId, log) => createStandbyVolume(d, standbySpec(d, standbyId), standbyId, log),
  prepareVolume: (d, standbyId, label, log) => prepareStandbyVolume(standbySpec(d, standbyId), label, log),
  startStandby: (d, standbyId, log) => startStandby(d, standbySpec(d, standbyId), standbyId, log),
  volumeExists: (name) => volumeExists(name),
  removeVolume: (name, log) => removeVolume(name, log),
  dataDirBytes: async (d) => {
    const dir = standbySpec(d, 0).dataDir;
    const n = Number.parseInt((await inPrimary(d, ['du', '-sb', dir])).split(/\s+/)[0] ?? '', 10);
    if (!Number.isFinite(n)) throw new Error(`could not measure ${dir}`);
    return n;
  },
  freeBytes: async (d) => {
    const dir = standbySpec(d, 0).mount;
    const last = (await inPrimary(d, ['df', '-PB1', dir])).split('\n').at(-1) ?? '';
    const n = Number.parseInt(last.trim().split(/\s+/)[3] ?? '', 10);
    if (!Number.isFinite(n)) throw new Error(`could not read the free space of ${dir}`);
    return n;
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

// ── rows ───────────────────────────────────────────────────────────────────

async function load(db: DB, standbyId: number): Promise<DatabaseStandby> {
  const row = await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, standbyId) });
  if (!row) throw conflict('The standby is gone.');
  return row;
}

async function loadDatabase(db: DB, id: number): Promise<Database> {
  const row = await db.query.databases.findFirst({ where: eq(databases.id, id) });
  if (!row) throw conflict('The database is gone.');
  return row;
}

async function set(db: DB, standbyId: number, values: Partial<typeof databaseStandbys.$inferInsert>): Promise<void> {
  await db.update(databaseStandbys).set(values).where(eq(databaseStandbys.id, standbyId));
}

/** The standby of a database that is live (being built, ready or promoting), or null. */
export async function liveStandby(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: and(eq(databaseStandbys.databaseId, databaseId), inArray(databaseStandbys.status, [...LIVE_STATUSES])) })) ?? null;
}

const asRefusal = (e: HttpError): { code: string; message: string } => ({ code: e.code ?? 'conflict', message: e.message });

/** What the page shows: the newest standby, why none can be created, and why one cannot be promoted with the handover. */
export async function standbyStatus(db: DB, d: Database, deps: StandbyDeps = standbyDeps): Promise<{
  databaseId: number;
  standby: DatabaseStandby | null;
  refusal: { code: string; message: string } | null;
  promoteRefusal: { code: string; message: string } | null;
}> {
  const standby = await newestStandby(db, d.id);
  const live = standby && (LIVE_STATUSES as readonly string[]).includes(standby.status) ? standby : null;
  let refusal = standbyRefusal(d);
  if (!refusal && live) {
    refusal = live.status === 'building'
      ? refuse(409, 'standby_building', 'The standby is still being built.')
      : live.status === 'promoting'
        ? refuse(409, 'database_standby_promoting', 'A promotion of the standby is running.')
        : refuse(409, 'standby_exists', 'This database already has a standby.');
  }
  let promoteRefusal: HttpError | null = null;
  if (!live) promoteRefusal = conflict('This database has no standby to promote.');
  else if (live.status === 'building') promoteRefusal = refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
  else if (live.status === 'promoting') promoteRefusal = refuse(409, 'database_standby_promoting', 'A promotion of the standby is running.');
  else if (!(await deps.containerRunning(d.containerName!))) {
    promoteRefusal = refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not archived (up to a minute of commits) will be missing, and its volume keeps it.');
  }
  return { databaseId: d.id, standby, refusal: refusal ? asRefusal(refusal) : null, promoteRefusal: promoteRefusal ? asRefusal(promoteRefusal) : null };
}

/** The newest standby row of a database, whatever its status: what the page shows. */
export async function newestStandby(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, databaseId), orderBy: [desc(databaseStandbys.id)] })) ?? null;
}

/** Why a standby cannot be created for `d`, as a refusal; null when it can. */
export function standbyRefusal(d: Database): HttpError | null {
  if (d.engine !== 'postgres') return refuse(422, 'standby_engine', 'A standby is offered for PostgreSQL databases.');
  if (d.serverId != null) return refuse(409, 'standby_node', 'A standby is built on the panel host in this release; a database on a node cannot have one yet.');
  if (d.previewCopyOf != null || d.previewServiceId != null) return refuse(409, 'standby_preview', "A preview's database copy does not archive its WAL, so it has nothing to replay.");
  if (!d.pitrEnabled) return refuse(409, 'standby_pitr', 'Turn on point-in-time recovery first: the standby replays the database\u2019s WAL archive.');
  if (!d.containerName || !d.volumeName) return refuse(409, 'standby_unmanaged', 'This database has no container or volume on the panel host.');
  return null;
}

/** Refuse a lifecycle change of a database while its standby is being promoted. */
export async function assertNoStandbyPromotion(db: DB, databaseId: number): Promise<void> {
  const row = await db.query.databaseStandbys.findFirst({ where: and(eq(databaseStandbys.databaseId, databaseId), eq(databaseStandbys.status, 'promoting')) });
  if (row) throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.');
}

/** The base backups the retention must keep: the ones a live standby still replays from (with the WAL after them). */
export async function pinnedBaseBackups(db: DB, databaseId: number): Promise<string[]> {
  const rows = await db
    .select({ label: databaseStandbys.baseBackup })
    .from(databaseStandbys)
    .where(and(eq(databaseStandbys.databaseId, databaseId), inArray(databaseStandbys.status, ['building', 'ready'])));
  return rows.map((r) => r.label).filter((label) => label !== '');
}

/** A database is being deleted: its standby is a copy, not a backup. The container and the volume go. */
export async function discardStandby(s: Pick<DatabaseStandby, 'containerName' | 'volumeName'>, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  await deps.stopStandby(s.containerName, log);
  if (await deps.volumeExists(s.volumeName)) await deps.removeVolume(s.volumeName, log);
}

const attachedSlugs = async (db: DB, databaseId: number): Promise<string[]> => {
  const rows = await db
    .select({ slug: services.slug })
    .from(databaseAttachments)
    .innerJoin(services, eq(services.id, databaseAttachments.serviceId))
    .where(eq(databaseAttachments.databaseId, databaseId));
  return rows.map((r) => r.slug);
};

// ── build ──────────────────────────────────────────────────────────────────

const buildsRunning = new Set<number>();
const promotionsRunning = new Set<number>();

/**
 * Admit a standby for `d`: the journal row is the admission (at most one live
 * standby per database, by a unique index). The build runs in the background.
 */
export async function createStandby(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<DatabaseStandby> {
  const why = standbyRefusal(d);
  if (why) throw why;
  if (d.status !== 'running') throw refuse(409, 'standby_not_running', 'The database must be running to build a standby.');
  await assertNoRunningUpgrade(db, d.id);
  const [row] = await db
    .insert(databaseStandbys)
    .values({ databaseId: d.id, containerName: standbyContainerName(d.slug), volumeName: '', baseBackup: '', status: 'building', phase: 'backup', createdByUserId: actor })
    .returning()
    .catch((err: unknown) => {
      // The driver wraps the database's own message (the cause).
      const said = `${message(err)} ${message((err as { cause?: unknown }).cause)}`;
      if (/UNIQUE constraint failed/.test(said)) throw refuse(409, 'standby_exists', 'This database already has a standby: remove it first, or promote it.');
      throw err;
    });
  const standbyId = row!.id;
  // The volume is named once the id is known: unique per standby, so a retry never meets a leftover.
  await set(db, standbyId, { volumeName: standbyVolumeName(d.slug, standbyId) });
  void audit(db, actor, 'database.standby_create', d.name, { databaseId: d.id, standbyId });
  void runStandbyBuild(db, standbyId, log, deps).catch((err: unknown) => warn(standbyId, 'standby build could not run', err));
  return load(db, standbyId);
}

/**
 * Build the standby: a base backup, its volume, its container, and a first
 * measurement of the lag. A failure removes what was built; the base backup
 * stays (it is a base backup of the archive like any other).
 */
export async function runStandbyBuild(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  if (buildsRunning.has(standbyId)) return;
  buildsRunning.add(standbyId);
  let volumeCreated = false;
  try {
    const s = await load(db, standbyId);
    const d = await loadDatabase(db, s.databaseId);
    await deps.maintenance(d, log, async () => {
      const need = (await deps.dataDirBytes(d)) + FREE_SPACE_MARGIN_BYTES;
      const free = await deps.freeBytes(d);
      if (free < need) {
        throw refuse(409, 'database_standby_disk', `Not enough room for a copy of the data directory: ${Math.round(free / 1024 ** 3)} GiB free, ${Math.ceil(need / 1024 ** 3)} GiB needed.`);
      }
      await set(db, standbyId, { phase: 'backup' });
      const label = await deps.baseBackup(d, log);
      await set(db, standbyId, { baseBackup: label, phase: 'prepare' });
      if (await deps.volumeExists(s.volumeName)) throw new Error(`A volume named ${s.volumeName} already exists.`);
      await deps.createVolume(d, standbyId, log);
      volumeCreated = true;
      await deps.prepareVolume(d, standbyId, label, log);
      await set(db, standbyId, { phase: 'start' });
      await deps.startStandby(d, standbyId, log);
      await deps.waitReady(s.containerName);
      const state = await deps.state(s.containerName, userOf(d));
      if (!state?.inRecovery) throw new Error('The standby did not start in recovery; see its log.');
      await set(db, standbyId, { status: 'ready', phase: null, readyAt: new Date(), error: null, ...(await lagOf(d, s, deps)) });
      log(`Standby ${s.containerName} is ready, built from base backup ${label}`);
    });
  } catch (err) {
    await removeBuilt(db, standbyId, log, deps, volumeCreated).catch((e: unknown) => warn(standbyId, 'could not remove a failed standby', e));
    await set(db, standbyId, { status: 'failed', error: message(err) }).catch(() => undefined);
    warn(standbyId, 'standby build failed', err);
  } finally {
    buildsRunning.delete(standbyId);
  }
}

/** The standby's container, and its volume when it was created: what a failed or interrupted build leaves. */
async function removeBuilt(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps, volumeCreated: boolean): Promise<void> {
  const s = await load(db, standbyId).catch(() => null);
  if (!s) return;
  await deps.stopStandby(s.containerName, log);
  if (volumeCreated && s.volumeName && (await deps.volumeExists(s.volumeName))) await deps.removeVolume(s.volumeName, log);
}

/** The lag of standby `s`: its replayed LSN and its distance to the primary's. An unreachable primary leaves the distance unknown, never zero. */
async function lagOf(d: Database, s: Pick<DatabaseStandby, 'containerName'>, deps: StandbyDeps): Promise<{ replayLsn: string | null; lagBytes: number | null; measuredAt: Date }> {
  const state = await deps.state(s.containerName, userOf(d));
  let lagBytes: number | null = null;
  if (state?.replayLsn) {
    const replayed = lsnBytes(state.replayLsn);
    const primary = await deps.primaryLsn(d).then(lsnBytes, () => null);
    if (replayed !== null && primary !== null) lagBytes = Math.max(0, primary - replayed);
  }
  return { replayLsn: state?.replayLsn ?? null, lagBytes, measuredAt: new Date() };
}

const STANDBY_DOWN = 'The standby\u2019s container is not running. Remove the standby and create it again.';

/** The scheduler's pass over one ready standby: its lag, and whether it answers at all. */
export async function measureStandby(db: DB, s: DatabaseStandby, deps: StandbyDeps = standbyDeps): Promise<void> {
  const d = await loadDatabase(db, s.databaseId);
  if (!(await deps.containerRunning(s.containerName))) {
    if (s.error !== STANDBY_DOWN) await set(db, s.id, { error: STANDBY_DOWN, lagBytes: null });
    return;
  }
  await set(db, s.id, { ...(await lagOf(d, s, deps)), ...(s.error ? { error: null } : {}) });
}

/** Remove a standby that is ready: its container and its volume. The archive's base backup stays. */
export async function removeStandby(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.');
    throw conflict('This database has no standby to remove.');
  }
  await deps.stopStandby(s.containerName, log);
  if (await deps.volumeExists(s.volumeName)) await deps.removeVolume(s.volumeName, log);
  await set(db, s.id, { status: 'removed' });
  void audit(db, actor, 'database.standby_remove', d.name, { databaseId: d.id, standbyId: s.id });
}

/** Delete the volume the database ran on before its standby was promoted. Nothing leads back to it after this. */
export async function finalizeStandby(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  const s = await newestStandby(db, d.id);
  if (!s || s.status !== 'promoted') throw conflict('There is no promoted standby to finalize.');
  if (!s.previousVolume || d.volumeName === s.previousVolume) throw conflict('The database still runs on that volume.');
  if (await deps.volumeExists(s.previousVolume)) await deps.removeVolume(s.previousVolume, log);
  await set(db, s.id, { status: 'finalized', finalizedAt: new Date() });
  void audit(db, actor, 'database.standby_finalize', `${d.name}: deleted ${s.previousVolume}`, { databaseId: d.id, standbyId: s.id });
}

// ── promote ────────────────────────────────────────────────────────────────

/**
 * Admit a promotion. `planned`: the primary must answer, and the handover
 * loses nothing. `unplanned`: the primary must not answer, and what it had
 * not archived is missing. The rest runs in the background.
 */
export async function promoteStandby(
  db: DB,
  d: Database,
  input: { handover: 'planned' | 'unplanned' },
  actor: number | null,
  log: (line: string) => void,
  deps: StandbyDeps = standbyDeps,
): Promise<DatabaseStandby> {
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is already running.');
    throw conflict('This database has no standby to promote.');
  }
  await assertNoRunningUpgrade(db, d.id);
  const running = await deps.containerRunning(d.containerName!);
  if (input.handover === 'planned' && !running) {
    throw refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not archived (up to a minute of commits) will be missing, and its volume keeps it.');
  }
  if (input.handover === 'unplanned' && running) {
    throw refuse(409, 'standby_primary_running', 'The primary still answers. A promotion without the handover would lose what it has not archived: stop the database first, or promote with the handover.');
  }
  const admitted = await db
    .update(databaseStandbys)
    .set({ status: 'promoting', phase: 'catchup', handover: input.handover, error: null })
    .where(and(eq(databaseStandbys.id, s.id), eq(databaseStandbys.status, 'ready')))
    .returning({ id: databaseStandbys.id });
  if (!admitted.length) throw conflict('The standby is not ready.');
  void audit(db, actor, 'database.standby_promote', `${d.name}: ${input.handover} handover`, { databaseId: d.id, standbyId: s.id });
  void resumePromotion(db, s.id, log, deps);
  return load(db, s.id);
}

/** Run {@link finishPromotion} unless this process already runs it. A failure is logged and left to the next pass. */
export function resumePromotion(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  if (promotionsRunning.has(standbyId)) return Promise.resolve();
  promotionsRunning.add(standbyId);
  return finishPromotion(db, standbyId, log, deps)
    .catch(async (err: unknown) => {
      warn(standbyId, 'standby promotion did not finish', err);
      await set(db, standbyId, { error: message(err) }).catch(() => undefined);
    })
    .finally(() => promotionsRunning.delete(standbyId));
}

/**
 * The promotion itself, from wherever the journal says. Every step reads the
 * state it needs, so a run cut by a restart of the panel continues here
 * without repeating what was done. Until the primary is removed, a failure of
 * the planned handover brings the primary back and leaves the standby ready;
 * from the removal on, a failure leaves the row `promoting`, and the next
 * pass continues.
 */
export async function finishPromotion(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  const first = await loadDatabase(db, (await load(db, standbyId)).databaseId);
  await deps.maintenance(first, log, async () => {
    const s = await load(db, standbyId);
    let d = await loadDatabase(db, s.databaseId);
    const user = userOf(d);
    const phase = s.phase as StandbyPhase | null;
    const step = (name: StandbyPhase) => set(db, standbyId, { phase: name });
    const planned = s.handover === 'planned';

    if (d.volumeName !== s.volumeName) {
      if (planned && (phase === null || phase === 'catchup' || phase === 'drain')) {
        // Nothing irreversible until the primary is removed: a failure here undoes the handover.
        let failed: unknown = null;
        try {
          if (!(await deps.containerRunning(d.containerName!))) throw new Error('The primary does not answer.');
          await step('catchup');
          await deps.setReadOnly(d, true);
          const switchAt = await deps.switchWal(d);
          await step('drain');
          await waitReplay(deps, s.containerName, user, switchAt, CATCHUP_TIMEOUT_MS, 'the standby did not replay up to the WAL switch');
        } catch (err) {
          failed = err;
        }
        if (failed !== null) {
          // A standby that is out of recovery was promoted already (a run that was cut after its
          // `pg_promote()`): the handover is behind it, and the switch goes on.
          if ((await deps.state(s.containerName, user))?.inRecovery === false) log(`The standby was promoted already; continuing with the switch (${message(failed)})`);
          else {
            await abandonPromotion(db, standbyId, log, deps, message(failed));
            return;
          }
        }
      }
      await step('stop-primary');
      log(`Stopping the primary ${d.containerName}: its volume is never written again …`);
      await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
      await deps.removePrimary(d, log);
      if (planned) {
        // The clean stop archived the last segment; the standby replays it before it is promoted.
        const last = (await deps.inventory(d)).segments.at(-1);
        if (last) await waitReplay(deps, s.containerName, user, lsnOfSegment(last.ordinal), DRAIN_TIMEOUT_MS, 'the standby did not replay the end of the archive');
      }
      await step('promote');
      const state = await deps.state(s.containerName, user);
      if (!state) throw new Error('The standby does not answer; it cannot be promoted.');
      // Already out of recovery: a run that was cut after its `pg_promote()` continues here.
      if (state.inRecovery) {
        await deps.promote(s.containerName, user);        await waitFor(deps, async () => (await deps.state(s.containerName, user))?.inRecovery === false, PROMOTE_TIMEOUT_MS, 'the standby did not leave recovery');
      }
      log(`${s.containerName} was promoted`);
      await step('switch');
      // One transaction: the row's volume and archive, and which volume it left.
      const archive = pitrArchiveOf(d);
      await db.transaction(async (tx) => {
        await tx.update(databases).set({ volumeName: s.volumeName, ...(archive ? { pitrArchiveVolume: archive } : {}) }).where(eq(databases.id, d.id));
        await tx.update(databaseStandbys).set({ previousVolume: d.volumeName }).where(eq(databaseStandbys.id, standbyId));
      });
      d = await loadDatabase(db, d.id);
    }

    await step('start');
    // The volume runs under one name only: the promoted container goes before the primary's name comes back.
    await deps.stopStandby(s.containerName, log);
    await deps.start(d, log);
    await deps.waitReady(d.containerName!);
    if (!(await deps.probe(d))) throw new Error('The promoted database did not accept the stored credentials.');
    await deps.resetRestoreSetting(d);
    await deps.attachBridges(d, await attachedSlugs(db, d.id), log);
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    await set(db, standbyId, { status: 'promoted', promotedAt: new Date(), phase: 'backup', lagBytes: null, replayLsn: null, error: null });
    log('Taking a base backup on the new timeline …');
    const label = await deps.baseBackup(d, log);
    await db.update(databases).set({ pitrBaseBackupAt: new Date() }).where(eq(databases.id, d.id));
    await set(db, standbyId, { phase: null });
    log(`Promotion done: base backup ${label} on the new timeline; the previous volume ${s.previousVolume ?? d.volumeName} is kept until finalized.`);
    void audit(db, null, 'database.standby_promoted', `${d.name}: now on ${s.volumeName}`, { databaseId: d.id, standbyId, baseBackup: label });
  });
}

/** A planned handover that cannot go on before the primary was removed: the primary runs again as before, and the standby stays a standby. */
async function abandonPromotion(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps, why: string): Promise<void> {
  const s = await load(db, standbyId);
  const d = await loadDatabase(db, s.databaseId);
  log(`The promotion is abandoned: ${why}`);
  if (!(await deps.containerRunning(d.containerName!))) {
    await deps.start(d, log);
    await deps.waitReady(d.containerName!);
  }
  await deps.setReadOnly(d, false).catch((err: unknown) => log(`Could not make the primary writable again: ${message(err)}`));
  await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
  const state = await deps.state(s.containerName, userOf(d));
  const note = `${why} (the promotion was abandoned; the primary runs again)`;
  if (state?.inRecovery) {
    await set(db, standbyId, { status: 'ready', phase: null, lagBytes: null, error: note });
    return;
  }
  // No standby to keep: what was built goes, so that nothing lingers beside the next one.
  await deps.stopStandby(s.containerName, log);
  if (await deps.volumeExists(s.volumeName)) await deps.removeVolume(s.volumeName, log);
  await set(db, standbyId, { status: 'failed', phase: null, lagBytes: null, error: `${note}; the standby was removed` });
}

/** The first LSN of WAL segment number `ordinal` (16 MiB segments, 256 to a log id). */
export const lsnOfSegment = (ordinal: number): string =>
  `${Math.floor(ordinal / 0x100).toString(16).toUpperCase().padStart(8, '0')}/${((ordinal % 0x100) * PITR_SEGMENT_BYTES).toString(16).toUpperCase().padStart(8, '0')}`;

async function waitFor(deps: StandbyDeps, done: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    if (await done()) return;
    if (deps.now() >= deadline) throw new Error(`Timed out: ${what}.`);
    await deps.sleep(POLL_MS);
  }
}

async function waitReplay(deps: StandbyDeps, container: string, user: string, lsn: string, timeoutMs: number, what: string): Promise<void> {
  const target = lsnBytes(lsn);
  if (target === null) throw new Error(`Not an LSN: ${lsn}`);
  await waitFor(
    deps,
    async () => {
      const replayed = lsnBytes((await deps.state(container, user))?.replayLsn ?? '');
      return replayed !== null && replayed >= target;
    },
    timeoutMs,
    what,
  );
}

// ── after a restart, and the pass of the scheduler ────────────────────────

/**
 * At boot. Nothing this process started can be running: a standby that was
 * being built is removed and marked failed; a promotion that was running is
 * continued (not awaited: Docker may be slow to answer at boot).
 */
export async function recoverInterruptedStandbys(db: DB, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<number> {
  const rows = await db.select().from(databaseStandbys).where(inArray(databaseStandbys.status, [...LIVE_STATUSES]));
  let swept = 0;
  for (const s of rows) {
    if (s.status === 'building') {
      await removeBuilt(db, s.id, log, deps, true).catch((err: unknown) => log(`Could not remove the standby being built: ${message(err)}`));
      await set(db, s.id, { status: 'failed', error: 'Interrupted by a restart of the panel; create the standby again.' });
      swept++;
    } else if (s.status === 'promoting') {
      void resumePromotion(db, s.id, log, deps);
    }
  }
  if (swept) void audit(db, null, 'database.standby_failure', `${swept} standby build(s) interrupted by a panel restart were marked failed`);
  return swept;
}

/**
 * The scheduler's pass: the lag of every ready standby, a promotion left
 * `promoting` by a failure (it continues), and a build that belongs to no
 * process any more.
 */
export async function standbyTick(db: DB, log: (line: string) => void, deps: StandbyDeps = standbyDeps): Promise<void> {
  const rows = await db.select().from(databaseStandbys).where(inArray(databaseStandbys.status, [...LIVE_STATUSES]));
  for (const s of rows) {
    if (s.status === 'ready') await measureStandby(db, s, deps).catch((err: unknown) => warn(s.id, 'could not measure a standby', err));
    else if (s.status === 'promoting') await resumePromotion(db, s.id, log, deps);
    else if (s.status === 'building' && !buildsRunning.has(s.id) && deps.now() - s.updatedAt.getTime() > STALE_BUILD_MS) {
      await removeBuilt(db, s.id, log, deps, true).catch((err: unknown) => log(`Could not remove a stale standby build: ${message(err)}`));
      await set(db, s.id, { status: 'failed', error: 'The build stopped; create the standby again.' });
    }
  }
}

/** Finished standbys older than `maxAgeMs` leave the journal (their volumes are long gone). */
export async function pruneFinishedStandbys(db: DB, maxAgeMs = 180 * 24 * 60 * 60_000, now = Date.now()): Promise<number> {
  const gone = await db
    .delete(databaseStandbys)
    .where(and(inArray(databaseStandbys.status, ['failed', 'finalized', 'removed']), lt(databaseStandbys.updatedAt, new Date(now - maxAgeMs))))
    .returning({ id: databaseStandbys.id });
  return gone.length;
}

export { standbyContainerName, standbyVolumeName };
