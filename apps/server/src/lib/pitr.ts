/**
 * R3: point-in-time recovery over the database rows. engine/postgresPitr.ts
 * does the Docker work; this module decides what may happen, keeps the rows
 * consistent with it, and runs the long parts in the background.
 *
 * - Enabling recreates the running container with archiving and takes the
 *   first base backup; disabling recreates it without and deletes the archive.
 * - Base backups run one at a time per database, under its operation lock.
 * - A recovery creates a NEW database (the source is never touched): a row
 *   and a `pitr_recoveries` row at once (202), then the replay, the start and
 *   a credential probe in the background. A failed recovery removes the new
 *   database again and keeps only the recovery row with a fixed diagnostic.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, notExists } from 'drizzle-orm';
import { databaseUpgrades, databases, pitrRecoveries, type Database, type DB } from '@ninedeploy/db';
import { encrypt, randomToken } from './crypto.js';
import { databaseRoom, isDatabaseLimitRefusal, racedLimit, withinDatabaseLimit } from './workspaceLimits.js';
import { conflict, HttpError, unprocessable } from './errors.js';
import { slugify } from './slug.js';
import { audit } from './audit.js';
import { getSettingJson } from './settings.js';
import { nodePitrDeps, assertNodePitrCapable, assertNodePitrRecoverable } from './nodePitr.js';
import { databaseContainerName } from './databaseRuntime.js';
import { withNodeDatabaseLifecycle } from './nodeDatabaseLifecycle.js';
import { pitrRemoteConfig, pitrStreamState } from './pitrRemoteState.js';
import { probeDatabaseCredentials, removeVolume, startDatabase, stopDatabase, volumeExists, withDatabaseOperationLock, ENGINES, defaultPort } from '../engine/database.js';
import { pitrArchiveOf } from '../engine/pitrArchive.js';
import { liveStandby, pinnedBaseBackups } from './databaseStandby.js';
import { assertNotStandbyName } from './standbyJournal.js';
import {
  archivingFailing,
  PitrRefusal,
  pitrArchiverStats,
  pitrPreflight,
  prunePitrArchive,
  readPitrInventory,
  recoverableRanges,
  recoverPostgresToPoint,
  removePitrArchive,
  takePitrBaseBackup,
  type PitrArchiverStats,
  type PitrInventory,
  type PitrRecoveryOutcome,
  stopPitrRecoveryOn,
} from '../engine/postgresPitr.js';

/** A new base backup once the newest is this old (the scheduler's interval). */
export const PITR_BASE_BACKUP_INTERVAL_MS = 24 * 60 * 60_000;
export const PITR_MAX_RETENTION_DAYS = 35;

/** Databases with a base backup running in this process. */
const baseBackupsRunning = new Set<number>();
/** Source databases with a recovery running in this process (their archive must not be pruned). */
const recoveriesRunning = new Set<number>();
/** The recovery rows this process is working on: the node sweep leaves them alone. */
const recoveryRowsActive = new Set<number>();
/** Archives with destructive retention in flight in this process. */
const prunesRunning = new Set<number>();
const archiveReaders = new Set<number>();

/** Pin the archive against retention/disable while copying a remote checkpoint. */
export async function withPitrArchiveRead<T>(target: number | Database, read: () => Promise<T>): Promise<T> {
  const id = typeof target === 'number' ? target : target.id;
  if (prunesRunning.has(id) || archiveReaders.has(id) || baseBackupsRunning.has(id)) throw new HttpError(409, 'pitr_busy', 'The WAL archive is busy; try again when it finishes.');
  archiveReaders.add(id);
  try {
    const copy = () => withDatabaseOperationLock(id, () => undefined, read);
    return await (typeof target !== 'number' && target.serverId != null ? withNodeDatabaseLifecycle(id, copy) : copy());
  }
  finally { archiveReaders.delete(id); }
}
/** One recovery at a time on this panel, wherever it replays: it is CPU, memory and disk heavy. */
export const MAX_PITR_RECOVERIES = 1;

export const pitrBusy = {
  archiveRead: (id: number) => archiveReaders.has(id),
  baseBackup: (id: number) => baseBackupsRunning.has(id),
  prune: (id: number) => prunesRunning.has(id),
  recovery: (id: number) => recoveriesRunning.has(id),
  recoveries: () => recoveriesRunning.size,
};

export interface PitrDeps {
  start(d: Database, log: (line: string) => void): Promise<void>;
  stop(d: Database, log: (line: string) => void): Promise<void>;
  probe(d: Database): Promise<boolean>;
  preflight(d: Database): Promise<string | null>;
  archiveExists(d: Database): Promise<boolean>;
  removeArchive(d: Database, log: (line: string) => void): Promise<void>;
  volumeExists(name: string): Promise<boolean>;
  removeVolume(name: string, log: (line: string) => void): Promise<void>;
  baseBackup(d: Database, log: (line: string) => void): Promise<string>;
  prune(d: Database, retentionDays: number, log: (line: string) => void, keepBases?: readonly string[]): Promise<{ removedBases: string[] }>;
  inventory(d: Database): Promise<PitrInventory>;
  archiver(d: Database): Promise<PitrArchiverStats | null>;
  /** The panel host: stop a replay an earlier panel process left running into `volume`. */
  stopReplay?(volume: string): Promise<void>;
  recover(source: Database, target: Database, targetTime: Date | null, log: (line: string) => void): Promise<PitrRecoveryOutcome>;
  /** A node: throws the reason when its agent cannot replay an archive. */
  assertRecoverable?(): Promise<void>;
  /** A node: remove everything a failed recovery made there. Throws when the node did not confirm it, and is then asked again. */
  discard?(target: Database, log: (line: string) => void): Promise<void>;
}

// Wrappers, not references: a test that mocks the engine modules sees its mocks.
export const pitrDeps: PitrDeps = {
  start: (d, log) => startDatabase(d, log),
  stop: (d, log) => stopDatabase(d, log),
  probe: (d) => probeDatabaseCredentials(d, 45, 2_000),
  preflight: (d) => pitrPreflight(d),
  archiveExists: (d) => {
    const archive = pitrArchiveOf(d);
    return archive ? volumeExists(archive) : Promise.resolve(false);
  },
  removeArchive: (d, log) => removePitrArchive(d, log),
  volumeExists: (name) => volumeExists(name),
  removeVolume: (name, log) => removeVolume(name, log),
  baseBackup: (d, log) => takePitrBaseBackup(d, log),
  prune: (d, days, log, keepBases) => prunePitrArchive(d, days, log, new Date(), keepBases ?? []),
  inventory: (d) => readPitrInventory(d),
  archiver: (d) => pitrArchiverStats(d),
  stopReplay: (volume) => stopPitrRecoveryOn(volume),
  recover: (source, target, at, log) => recoverPostgresToPoint(source, target, at, log),
};

/** Why `d` cannot use point-in-time recovery at all, or null. */
export function pitrUnavailable(d: Pick<Database, 'engine' | 'serverId' | 'previewCopyOf' | 'previewServiceId'>): string | null {
  if (d.engine !== 'postgres') return 'Point-in-time recovery is available for PostgreSQL databases.';
  if (d.previewCopyOf != null || d.previewServiceId != null) return "A preview's database copy does not archive its WAL.";
  return null;
}

async function reload(db: DB, id: number): Promise<Database> {
  const row = await db.query.databases.findFirst({ where: eq(databases.id, id) });
  if (!row) throw new HttpError(404, 'not_found', 'Database not found');
  return row;
}

/** Stop and start `d` so its container picks up (or drops) the archiving flags; a failed start marks it `error`. */
async function recreate(d: Database, log: (line: string) => void, deps: PitrDeps): Promise<void> {
  await deps.stop(d, log);
  await deps.start(d, log);
}

/**
 * Turn PITR on or off, or change its retention. Enabling needs the database
 * running (the preflight asks the server itself); the first base backup runs
 * in the background and its outcome lands on the row.
 */
export async function setPitr(db: DB, d: Database, input: { enabled: boolean; retentionDays?: number }, actor: number | null, log: (line: string) => void, deps: PitrDeps = d.serverId == null ? pitrDeps : nodePitrDeps(db, d)): Promise<Database> {
  if (d.serverId == null) return setPitrCore(db, d, input, actor, log, deps);
  await assertNodePitrCapable(db, d);
  let firstBackup = false;
  const result = await withNodeDatabaseLifecycle(d.id, () => withDatabaseOperationLock(d.id, log, async () => {
    const current = await reload(db, d.id);
    if (current.serverId !== d.serverId || current.slug !== d.slug || current.nodeContainerName !== d.nodeContainerName || current.nodeVolumeName !== d.nodeVolumeName) throw conflict('The node database target changed; refresh the page');
    firstBackup = input.enabled && !current.pitrEnabled;
    return setPitrCore(db, current, input, actor, log, deps);
  }));
  if (firstBackup) void runPitrBaseBackup(db, result, actor, log, deps).catch(() => undefined);
  return result;
}

async function setPitrCore(
  db: DB,
  d: Database,
  input: { enabled: boolean; retentionDays?: number },
  actor: number | null,
  log: (line: string) => void,
  deps: PitrDeps = pitrDeps,
): Promise<Database> {
  const unavailable = pitrUnavailable(d);
  if (unavailable) throw unprocessable(unavailable, 'pitr_unavailable');
  const retentionDays = input.retentionDays ?? d.pitrRetentionDays;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > PITR_MAX_RETENTION_DAYS) {
    throw unprocessable(`retentionDays must be between 1 and ${PITR_MAX_RETENTION_DAYS}`, 'pitr_retention_invalid');
  }
  if (input.enabled === d.pitrEnabled) {
    if (retentionDays !== d.pitrRetentionDays) {
      await db.update(databases).set({ pitrRetentionDays: retentionDays }).where(eq(databases.id, d.id));
      void audit(db, actor, 'database.pitr_retention', `${d.name}: ${retentionDays} day(s)`);
    }
    return reload(db, d.id);
  }
  if (input.enabled) {
    if (d.status !== 'running') throw conflict('The database must be running to enable point-in-time recovery');
    const why = await deps.preflight(d);
    if (why) throw unprocessable(why, 'pitr_preflight');
    if (await deps.archiveExists(d)) {
      throw new HttpError(
        409,
        'pitr_archive_exists',
        `A WAL archive volume ${pitrArchiveOf(d) ?? ''} is left from an earlier database; delete it (Volumes) before enabling point-in-time recovery.`,
      );
    }
    // In the statement itself: an upgrade admitted while the checks above ran stops this database and gives it another volume.
    const enabled = await db.update(databases).set({ pitrEnabled: true, pitrDisabledAt: null, pitrRetentionDays: retentionDays, pitrBaseBackupAt: null, pitrLastError: null })
      .where(and(eq(databases.id, d.id), notExists(db.select({ id: databaseUpgrades.id }).from(databaseUpgrades).where(and(eq(databaseUpgrades.databaseId, d.id), eq(databaseUpgrades.status, 'running'))))))
      .returning({ id: databases.id });
    if (!enabled.length) throw new HttpError(409, 'database_upgrade_running', 'A major version upgrade of this database is running. Wait for it to finish, then turn point-in-time recovery on.');
    const on = await reload(db, d.id);
    try {
      await recreate(on, log, deps);
    } catch (err) {
      // Put the database back the way it ran: without archiving.
      await db.update(databases).set({ pitrEnabled: false }).where(eq(databases.id, d.id));
      const off = await reload(db, d.id);
      try { await deps.start(off, log); } catch { await db.update(databases).set({ status: 'error' }).where(eq(databases.id, d.id)); }
      throw unprocessable(`The database did not start with WAL archiving: ${err instanceof Error ? err.message : String(err)}`, 'pitr_start_failed');
    }
    void audit(db, actor, 'database.pitr_enable', `${d.name}: retention ${retentionDays} day(s)`);
    if (on.serverId == null) void runPitrBaseBackup(db, on, actor, log, deps).catch(() => undefined);
    return reload(db, d.id);
  }
  // Disabling: the archive goes with it, and the row remembers since when —
  // from this moment the database has only its dumps (N12: the gap is shown
  // until point-in-time recovery is turned on again).
  if (recoveriesRunning.has(d.id) || baseBackupsRunning.has(d.id) || prunesRunning.has(d.id) || archiveReaders.has(d.id)) {
    throw new HttpError(409, 'pitr_busy', 'A recovery, base backup or retention pass is using the WAL archive; try again when it finishes.');
  }
  // N12: a standby replays this archive; removing it would stop the standby with no word.
  if (await liveStandby(db, d.id)) throw new HttpError(409, 'standby_exists', 'This database has a standby that replays its WAL archive. Remove the standby first.');
  await db.update(databases).set({ pitrEnabled: false, pitrDisabledAt: new Date(), pitrBaseBackupAt: null, pitrLastError: null, pitrRetentionDays: retentionDays, pitrArchiveVolume: null }).where(eq(databases.id, d.id));
  const off = await reload(db, d.id);
  if (off.status === 'running') {
    try {
      await recreate(off, log, deps);
    } catch (err) {
      await db.update(databases).set({ status: 'error' }).where(eq(databases.id, d.id));
      throw err;
    }
  }
  // By the name the row had: after a promotion the archive is still the first primary's, and the row has just let it go.
  await deps.removeArchive({ ...off, pitrArchiveVolume: d.pitrArchiveVolume }, log);
  void audit(db, actor, 'database.pitr_disable', `${d.name}: WAL archive deleted`);
  return reload(db, d.id);
}

/** Take one base backup now; the row records the outcome. 409 while one runs. */
export async function runPitrBaseBackup(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps: PitrDeps = d.serverId == null ? pitrDeps : nodePitrDeps(db, d)): Promise<string> {
  if (prunesRunning.has(d.id) || archiveReaders.has(d.id)) throw new HttpError(409, 'pitr_busy', 'WAL archive retention or a checkpoint copy is running; try again when it finishes.');
  if (baseBackupsRunning.has(d.id)) throw new HttpError(409, 'pitr_base_backup_running', 'A base backup of this database is already running.');
  baseBackupsRunning.add(d.id);
  try {
    const label = await deps.baseBackup(d, log);
    await db.update(databases).set({ pitrBaseBackupAt: new Date(), pitrLastError: null }).where(eq(databases.id, d.id));
    void audit(db, actor, 'database.pitr_base_backup', `${d.name}: ${label}`);
    return label;
  } catch (err) {
    await db.update(databases).set({ pitrLastError: 'The last base backup failed; see the panel log.' }).where(eq(databases.id, d.id));
    void audit(db, actor, 'database.pitr_failure', `${d.name}: base backup failed (${err instanceof Error ? err.message : String(err)})`);
    throw err;
  } finally {
    baseBackupsRunning.delete(d.id);
  }
}

export interface PitrStatus {
  available: boolean;
  unavailableReason: string | null;
  /** Why the archive works but a recovery from it does not (a node whose agent is too old to replay); absent when it can. */
  recoveryUnavailableReason?: string;
  enabled: boolean;
  retentionDays: number;
  lastBaseBackupAt: string | null;
  lastError: string | null;
  baseBackupRunning: boolean;
  recoveryRunning: boolean;
  /** pg_stat_archiver of the running database. */
  archiving: { failing: boolean; archivedCount: number; lastArchivedAt: string | null; failedCount: number; lastFailedAt: string | null } | null;
  /** What a recovery can reach right now (a gap in the archive splits it). */
  recoverable: Array<{ from: string; to: string }>;
  baseBackups: Array<{ label: string; startedAt: string; finishedAt: string; sizeBytes: number }>;
  archiveBytes: number;
  segmentCount: number;
  /** When point-in-time recovery was last turned off (null: never, or it is on). The archive went with it: since then only dumps recover this database. */
  offSince: string | null;
}

/**
 * N12: the gap a major upgrade asks for. Turning point-in-time recovery off
 * deletes its archive and base backups; the upgrade needs it off; and until it
 * is on again and its first base backup has finished, the database has only
 * its dumps. The row says since when, and which upgrade ran after that (the
 * usual reason it was turned off), so nothing has to remember it.
 */
export interface PitrGap {
  since: string;
  upgrade: { id: number; engine: string; status: string; fromSeries: string; toSeries: string; createdAt: string; completedAt: string | null } | null;
}

/** How long the Doctor waits before it mentions a database whose point-in-time recovery is still off. */
export const PITR_OFF_NOTICE_AFTER_MS = 60 * 60 * 1000;

export async function pitrGap(db: DB, d: Pick<Database, 'id' | 'pitrEnabled' | 'pitrDisabledAt'>): Promise<PitrGap | null> {
  if (d.pitrEnabled || !d.pitrDisabledAt) return null;
  const up = await db.query.databaseUpgrades.findFirst({
    where: and(eq(databaseUpgrades.databaseId, d.id), gte(databaseUpgrades.createdAt, d.pitrDisabledAt)),
    orderBy: desc(databaseUpgrades.id),
  });
  return {
    since: d.pitrDisabledAt.toISOString(),
    upgrade: up
      ? { id: up.id, engine: up.engine, status: up.status, fromSeries: up.fromSeries ?? String(up.fromMajor), toSeries: up.toSeries ?? String(up.toMajor), createdAt: up.createdAt.toISOString(), completedAt: up.completedAt ? up.completedAt.toISOString() : null }
      : null,
  };
}

export async function pitrStatus(d: Database, deps: PitrDeps = pitrDeps, db?: DB): Promise<PitrStatus> {
  const unavailableReason = pitrUnavailable(d);
  const status: PitrStatus = {
    available: unavailableReason === null,
    unavailableReason,
    enabled: d.pitrEnabled,
    retentionDays: d.pitrRetentionDays,
    lastBaseBackupAt: d.pitrBaseBackupAt ? d.pitrBaseBackupAt.toISOString() : null,
    lastError: d.pitrLastError,
    baseBackupRunning: baseBackupsRunning.has(d.id),
    recoveryRunning: recoveriesRunning.has(d.id),
    archiving: null,
    recoverable: [],
    baseBackups: [],
    archiveBytes: 0,
    segmentCount: 0,
    offSince: d.pitrDisabledAt ? d.pitrDisabledAt.toISOString() : null,
  };
  if (d.serverId != null && !unavailableReason) {
    if (deps === pitrDeps) {
      if (!db) { status.available = false; status.unavailableReason = 'Node archive status requires the panel database context'; return status; }
      try { await assertNodePitrCapable(db, d); deps = nodePitrDeps(db, d); }
      catch (err) { status.available = false; status.unavailableReason = err instanceof Error ? err.message : 'The node archive capability could not be confirmed'; return status; }
      try { await assertNodePitrRecoverable(db, d); }
      catch (err) { status.recoveryUnavailableReason = err instanceof Error ? err.message : 'The node could not confirm that it can replay its archive'; }
    }
  }
  if (!d.pitrEnabled || unavailableReason) return status;
  const [inv, stats] = await Promise.all([deps.inventory(d), deps.archiver(d).catch(() => null)]);
  status.recoverable = recoverableRanges(inv).map((r) => ({ from: r.from.toISOString(), to: r.to.toISOString() }));
  status.baseBackups = inv.baseBackups.map((b) => ({ label: b.label, startedAt: b.startedAt.toISOString(), finishedAt: b.finishedAt.toISOString(), sizeBytes: b.sizeBytes }));
  status.archiveBytes = inv.archiveBytes;
  status.segmentCount = inv.segments.length;
  if (stats) {
    status.archiving = {
      failing: archivingFailing(stats),
      archivedCount: stats.archivedCount,
      lastArchivedAt: stats.lastArchivedAt?.toISOString() ?? null,
      failedCount: stats.failedCount,
      lastFailedAt: stats.lastFailedAt?.toISOString() ?? null,
    };
  }
  return status;
}

/** A recovery's fixed diagnostic: an operator-actionable refusal as is, anything else generic. */
function recoveryError(err: unknown): string {
  return err instanceof PitrRefusal ? err.message : 'The recovery failed; the panel log has the details.';
}

/**
 * Admit a recovery of `source` into a new database named `name`: insert both
 * rows and return at once; the replay runs in the background. `onSettled`
 * (tests) resolves when it is done.
 */
export async function startPitrRecovery(
  db: DB,
  source: Database,
  input: { name: string; targetTime: Date | null },
  actor: number,
  log: (line: string) => void,
  deps: PitrDeps = source.serverId == null ? pitrDeps : nodePitrDeps(db, source),
  onSettled?: (outcome: { status: 'completed' | 'failed'; error: string | null }) => void,
): Promise<{ recoveryId: number; databaseId: number }> {
  const unavailable = pitrUnavailable(source);
  if (unavailable) throw unprocessable(unavailable, 'pitr_unavailable');
  if (!source.pitrEnabled) throw unprocessable('Point-in-time recovery is not enabled for this database.', 'pitr_disabled');
  if (input.targetTime && input.targetTime.getTime() > Date.now()) throw unprocessable('The target time is in the future.', 'pitr_target_future');
  if (prunesRunning.has(source.id)) throw new HttpError(409, 'pitr_busy', 'WAL archive retention is running; try again when it finishes.');
  if (recoveriesRunning.size >= MAX_PITR_RECOVERIES) {
    throw new HttpError(409, 'pitr_recovery_busy', 'Another point-in-time recovery is running on this panel. Try again when it finishes.');
  }
  // slugify falls back to a fixed word for a name without letters or digits.
  if (!/[a-z0-9]/i.test(input.name)) throw unprocessable('The name must contain letters or digits.', 'pitr_name_invalid');
  const slug = slugify(input.name);
  const volumeName = `nd-db-${slug}-data`;
  const cfg = ENGINES.postgres!;
  const onNode = source.serverId != null;
  const containerName = `nd-db-${slug}`;
  recoveriesRunning.add(source.id);
  let target: Database;
  let recoveryId: number;
  try {
    await deps.assertRecoverable?.();
    if (await db.query.databases.findFirst({ where: eq(databases.slug, slug) })) throw conflict('A database already uses this name');
    await assertNotStandbyName(db, slug);
    if (await deps.volumeExists(volumeName)) throw conflict(`A retained volume ${volumeName} already exists; pick another name.`);
    // N17: the recovered database is a new one in the source's workspace;
    // where that workspace has a limit, the INSERT carries the rule.
    const guarded = await databaseRoom(db, source.projectId);
    const [row] = await db
      .insert(databases)
      .values({
        projectId: source.projectId,
        ownerUserId: actor,
        name: input.name,
        slug: guarded ? withinDatabaseLimit(source.projectId, slug) : slug,
        engine: 'postgres',
        version: source.version,
        status: 'creating',
        // A node database keeps its names in its own columns (the panel host's stay null).
        ...(onNode ? { serverId: source.serverId, containerName: null, volumeName: null, nodeContainerName: containerName, nodeVolumeName: volumeName } : { containerName, volumeName }),
        username: source.username ?? cfg.username() ?? null,
        passwordEncrypted: encrypt(randomToken(18)),
        dbName: source.dbName ?? cfg.dbName() ?? null,
        extensions: source.extensions ?? [],
        cpuShares: source.cpuShares,
        cpuLimitMilli: source.cpuLimitMilli,
        memLimitMb: source.memLimitMb,
      })
      .returning()
      .catch((err: unknown) => {
        if (isDatabaseLimitRefusal(err)) throw racedLimit('database');
        throw err;
      });
    target = row!;
    const [recovery] = await db
      .insert(pitrRecoveries)
      .values({ sourceDatabaseId: source.id, databaseId: target.id, targetTime: input.targetTime, status: 'running', requestedBy: actor })
      .returning({ id: pitrRecoveries.id });
    recoveryId = recovery!.id;
    recoveryRowsActive.add(recoveryId);
  } catch (err) {
    recoveriesRunning.delete(source.id);
    throw err;
  }
  const what = input.targetTime ? input.targetTime.toISOString() : 'the latest archived point';
  void audit(db, actor, 'database.pitr_recover', `${source.name} → ${target.name}: recovery to ${what} started (#${recoveryId})`);
  const tag = `pitr-${randomUUID().slice(0, 8)}`;
  const runLog = (line: string) => log(`[${tag}] ${line}`);

  void (async () => {
    let started = false;
    try {
      const outcome = await deps.recover(source, target, input.targetTime, runLog);
      await deps.start(target, runLog);
      started = true;
      if (!(await deps.probe(target))) throw new Error(`${containerName} did not accept its credentials after the recovery`);
      await db
        .update(databases)
        .set({ status: 'running', internalHost: databaseContainerName(target), internalPort: defaultPort('postgres'), initializedAt: new Date() })
        .where(eq(databases.id, target.id));
      await db
        .update(pitrRecoveries)
        .set({ status: 'completed', baseBackup: outcome.baseBackup, recoveredTo: outcome.recoveredTo, restoreMs: outcome.restoreMs, completedAt: new Date() })
        .where(eq(pitrRecoveries.id, recoveryId));
      void audit(db, actor, 'database.pitr_recover', `${source.name} → ${target.name}: recovered to ${outcome.recoveredTo} (#${recoveryId})`);
      onSettled?.({ status: 'completed', error: null });
    } catch (err) {
      runLog(`recovery failed: ${err instanceof Error ? err.message : String(err)}`);
      const error = recoveryError(err);
      if (deps.discard) {
        try {
          await deps.discard(target, runLog);
        } catch (left) {
          // What it made is still on the node: both rows stay, so that the sweep finds it again once the node answers.
          runLog(`the node did not confirm the cleanup, it is tried again every minute: ${left instanceof Error ? left.message : String(left)}`);
          await db.update(pitrRecoveries).set({ error }).where(eq(pitrRecoveries.id, recoveryId)).catch(() => undefined);
          onSettled?.({ status: 'failed', error });
          return;
        }
      } else {
        if (started) await deps.stop(target, runLog).catch(() => undefined);
        await deps.removeVolume(volumeName, runLog).catch(() => undefined);
      }
      await db.update(pitrRecoveries).set({ status: 'failed', error, databaseId: null, completedAt: new Date() }).where(eq(pitrRecoveries.id, recoveryId)).catch(() => undefined);
      await db.delete(databases).where(eq(databases.id, target.id)).catch(() => undefined);
      void audit(db, actor, 'database.pitr_failure', `${source.name} → ${target.name}: recovery failed (#${recoveryId}): ${error}`);
      onSettled?.({ status: 'failed', error });
    } finally {
      recoveryRowsActive.delete(recoveryId);
      recoveriesRunning.delete(source.id);
    }
  })();
  return { recoveryId, databaseId: target.id };
}

/** How the row's error begins while WAL archiving fails. */
const ARCHIVING_FAILING = 'WAL archiving is failing';

export const INTERRUPTED_RECOVERY_ERROR = 'The panel restarted during the recovery.';

/**
 * Boot: a recovery row still `running` belongs to a process that is gone.
 * Mark it failed and remove the half-made database it was creating (its row
 * is still `creating`; a database that already reached `running` is kept).
 * One on a node waits for {@link sweepNodePitrRecoveries}: the boot never
 * waits for a node.
 */
export async function failInterruptedPitrRecoveries(db: DB, log: (line: string) => void, deps: PitrDeps = pitrDeps): Promise<number> {
  const stuck = await db.select().from(pitrRecoveries).where(eq(pitrRecoveries.status, 'running'));
  let failed = 0;
  for (const r of stuck) {
    const target = r.databaseId != null ? await db.query.databases.findFirst({ where: eq(databases.id, r.databaseId) }) : undefined;
    if (target?.serverId != null) continue;
    failed++;
    if (target && target.status === 'creating') {
      await deps.stop(target, log).catch(() => undefined);
      if (target.volumeName) {
        await deps.stopReplay?.(target.volumeName).catch(() => undefined);
        await deps.removeVolume(target.volumeName, log).catch(() => undefined);
      }
      await db.delete(databases).where(eq(databases.id, target.id));
    }
    await db
      .update(pitrRecoveries)
      .set({ status: 'failed', error: INTERRUPTED_RECOVERY_ERROR, databaseId: target && target.status !== 'creating' ? target.id : null, completedAt: new Date() })
      .where(and(eq(pitrRecoveries.id, r.id), eq(pitrRecoveries.status, 'running')));
  }
  if (failed) void audit(db, null, 'database.pitr_failure', `${failed} point-in-time recovery(ies) interrupted by a panel restart were marked failed`);
  return failed;
}

let nodeSweepRunning = false;
/**
 * O1: end the recoveries on nodes that no process works on any more: the
 * panel restarted, or the node did not answer when a failed one was to be
 * cleaned up. What it made there (a replay may still be running) is removed
 * first; only then do the rows go. A node that does not answer is asked again
 * at the next pass, so nothing is left on it without a row that says so.
 */
export async function sweepNodePitrRecoveries(db: DB, log: (line: string) => void, depsFor: (target: Database) => PitrDeps = (target) => nodePitrDeps(db, target)): Promise<number> {
  if (nodeSweepRunning) return 0;
  nodeSweepRunning = true;
  let ended = 0;
  try {
    for (const r of await db.select().from(pitrRecoveries).where(eq(pitrRecoveries.status, 'running'))) {
      if (recoveryRowsActive.has(r.id) || r.databaseId == null) continue;
      const target = await db.query.databases.findFirst({ where: eq(databases.id, r.databaseId) });
      if (target?.serverId == null) continue;
      const error = r.error ?? INTERRUPTED_RECOVERY_ERROR;
      if (target.status === 'creating') {
        try {
          await depsFor(target).discard!(target, log);
        } catch {
          continue;
        }
        await db.delete(databases).where(and(eq(databases.id, target.id), eq(databases.status, 'creating')));
      }
      await db
        .update(pitrRecoveries)
        .set({ status: 'failed', error, databaseId: target.status === 'creating' ? null : target.id, completedAt: new Date() })
        .where(and(eq(pitrRecoveries.id, r.id), eq(pitrRecoveries.status, 'running')));
      void audit(db, null, 'database.pitr_failure', `${target.name}: recovery failed (#${r.id}): ${error}`);
      ended++;
    }
  } finally {
    nodeSweepRunning = false;
  }
  return ended;
}

/**
 * The scheduler's pass over one database: report failing archiving, take a
 * base backup when the newest is a day old, then apply the retention. Errors
 * land on the row (`pitr_last_error`) and in the audit log, once per incident.
 */
export async function pitrMaintenance(db: DB, d: Database, log: (line: string) => void, deps: PitrDeps = d.serverId == null ? pitrDeps : nodePitrDeps(db, d), now = Date.now()): Promise<void> {
  if (!d.pitrEnabled || pitrUnavailable(d) || d.status !== 'running') return;
  const stats = await deps.archiver(d).catch(() => null);
  if (archivingFailing(stats)) {
    const message = `${ARCHIVING_FAILING} (last failure ${stats!.lastFailedAt!.toISOString()}); see the database log.`;
    if (d.pitrLastError !== message) {
      await db.update(databases).set({ pitrLastError: message }).where(eq(databases.id, d.id));
      // PostgreSQL retries all the time and each try moves the date: one incident is said once.
      if (!d.pitrLastError?.startsWith(ARCHIVING_FAILING)) void audit(db, null, 'database.pitr_failure', `${d.name}: ${message}`);
    }
    // A base backup would wait for an archive that does not move.
    return;
  }
  if (!archiveReaders.has(d.id) && !baseBackupsRunning.has(d.id) && (!d.pitrBaseBackupAt || now - d.pitrBaseBackupAt.getTime() >= PITR_BASE_BACKUP_INTERVAL_MS)) {
    await runPitrBaseBackup(db, d, null, log, deps).catch(() => undefined);
  }
  if (!archiveReaders.has(d.id) && !recoveriesRunning.has(d.id) && !baseBackupsRunning.has(d.id) && !prunesRunning.has(d.id)) {
    const current = await db.query.databases.findFirst({ where: eq(databases.id, d.id) });
    if (current?.pitrEnabled && !pitrUnavailable(current) && current.status === 'running' && !archiveReaders.has(d.id) && !recoveriesRunning.has(d.id) && !baseBackupsRunning.has(d.id) && !prunesRunning.has(d.id)) {
      prunesRunning.add(d.id);
      try {
        const remote = await getSettingJson(db, `pitr_remote:${d.id}`, null);
        const cfg = remote === null ? null : pitrRemoteConfig.parse(remote);
        let canPrune = true;
        if (cfg?.enabled && cfg.mode === 'continuous') {
          const raw = await getSettingJson(db, `pitr_stream_state:${d.id}`, null);
          const state = raw === null ? null : pitrStreamState.parse(raw);
          const inv = await deps.inventory(current);
          const base = inv.baseBackups.at(-1);
          canPrune = !!cfg.archiveId && state?.archiveId === cfg.archiveId && !!state.protection && state.protection.baseLabel === base?.label && inv.segments.some((s) => s.name === state.protection!.lastSegment);
        }
        // N12: a live standby still replays from its base backup; retention keeps that one and the WAL after it.
        if (canPrune) await deps.prune(current, current.pitrRetentionDays, log, await pinnedBaseBackups(db, d.id));
        else log(`Local WAL retention is held for ${d.name}: the newest base backup is not yet protected by the continuous remote archive.`);
      } catch (err) {
        log(`WAL archive retention failed for ${d.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        prunesRunning.delete(d.id);
      }
    }
  }
  // It archives again: the incident is over, and the next one is another. A server that did not answer says neither.
  const fresh = stats && await db.query.databases.findFirst({ where: eq(databases.id, d.id) });
  if (fresh?.pitrLastError?.startsWith(ARCHIVING_FAILING)) {
    await db.update(databases).set({ pitrLastError: null }).where(eq(databases.id, d.id));
  }
}

/** The databases the scheduler looks after. */
export async function pitrDatabases(db: DB): Promise<Database[]> {
  return db.select().from(databases).where(and(eq(databases.pitrEnabled, true), eq(databases.engine, 'postgres'), inArray(databases.status, ['running'])));
}

export { PITR_RECOVERY_MAX_AGE_MS, prunePitrRecoveries } from './pitrHousekeeping.js';
