/**
 * N12: a standby replica of a PostgreSQL database, and its manual promotion.
 * The journal is one code for the panel host and for a node: it asks one
 * interface ({@link StandbyDeps}) for everything that touches Docker, and the
 * panel host's Docker (engine/postgresStandby.ts) or a node's agent
 * (lib/nodeDatabaseStandby.ts) answers. This module decides what may happen
 * and keeps the rows consistent with it.
 *
 * A standby is built from the database's WAL archive (point-in-time recovery
 * must be on): the newest base backup, extracted into a volume of its own,
 * replaying the archive from then on — and streaming from the primary where
 * its host can (engine/standbySpec.ts): the primary is made to admit the
 * connection (one line in its `pg_hba.conf`), and the standby starts with
 * `primary_conninfo`. A commit is on the standby within a few tenths of a
 * second; where it has the archive alone (a node whose agent is too old to
 * stream), within about a minute. A standby that is ready without streaming
 * is started again with it once its host can.
 *
 * On a node the standby is built where its primary is: the archive is a
 * volume there, and the standby's volume starts under the primary's name on
 * the database's own bridge after a promotion. A node whose agent is too old
 * for it (`db.standby`) is told to update before anything is built. A row is
 * read in its host's names (lib/databaseUpgradeNames.ts `hostView`) and
 * written in the column its host keeps (the `node_*` ones on a node).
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
 * the primary had not passed on is missing — with streaming, the commits of
 * its last moment; with the archive alone, up to a minute. The previous
 * volume is kept until a finalize deletes it; it must never be started again
 * as this database: it comes up as a primary of the old timeline with the
 * rows the standby never saw.
 *
 * After a restart of the panel a promotion continues from where it was; a
 * standby that was being built is removed and marked failed. A planned
 * promotion abandoned before the standby was promoted brings the primary
 * back.
 *
 * Automatic failover (an admin arms it on a standby). Every thirty seconds
 * the primary is asked to answer, and Docker is asked what its container is:
 * a primary that does not answer and whose container is not running, is gone,
 * or keeps restarting is "gone"; one whose container runs without answering is
 * "silent" (it may be recovering after a crash, or hung). A stopped container
 * is started again by the panel once: the restart policy does not after a stop
 * by hand, and a primary that comes back loses nothing. Gone for two minutes,
 * or silent for ten, the standby is promoted without the handover. What the
 * panel cannot judge it leaves alone: a database the row does not say runs, a
 * Docker that does not answer (a node that cannot be reached), an upgrade in
 * progress, a standby that does not answer. The observation lives in memory:
 * a restart of the panel starts the two minutes again.
 *
 * An armed standby means the database is to keep one. After a promotion of
 * an armed standby (by the automatic failover or by hand) a new standby is
 * built at once from the base backup the promotion takes on the new
 * timeline, and armed, with the same waits. After three automatic failovers
 * of one database in twenty-four hours (as many as its row says) the new
 * standby is built and left unarmed: each failover costs what the primary
 * had not passed on, and the third says that the cause is not going away by
 * itself. The volume the database ran on before a promotion is kept until a
 * finalize, which takes the newest promotion whose volume is still kept,
 * whatever became of the standbys built since.
 *
 * Synchronous replication (opt-in per standby: `synchronous` on its row).
 * While the standby streams, the primary's commits wait for it
 * (`synchronous_standby_names = 'FIRST 1 (walreceiver)'`, by `ALTER SYSTEM`:
 * it survives a restart of the primary); a commit returns once the standby
 * flushed it, so the crash of the primary loses nothing it acknowledged. The
 * measure of the pass makes the primary agree with the row, asking what it
 * holds and telling it only when it differs: a standby that does not stream is
 * not waited for (told so within one pass; measured: a commit waits for ever
 * while no standby is connected, and no statement timeout cuts that wait),
 * and it is again once it streams. It is lifted before a standby is removed,
 * before the handover's WAL switch, and after every promotion (a base backup
 * copies the file the primary kept it in); a volume brought back by a rewind
 * has it dropped by the rewind's script; a database that is deleted is told
 * while its primary still answers, and one that cannot be asked refuses the
 * removal and the deletion. The standby built again after a promotion keeps
 * it. A session that must not wait sets `synchronous_commit = local`.
 *
 * The waits are the standby row's (`gone_after_ms`, `silent_after_ms`,
 * `pause_after`), two, ten minutes and three until an admin sets them: a
 * large database may take longer than ten minutes to recover, and is given
 * as long as it needs.
 */
import { and, eq, gt, inArray, isNotNull, lt, or } from 'drizzle-orm';
import { databases, databaseStandbys, type Database, type DatabaseStandby, type DB } from '@ninedeploy/db';
import { audit } from './audit.js';
import { conflict, type HttpError } from './errors.js';
import { createLogger } from './log.js';
import type { DatabaseStandbyInfo } from '@ninedeploy/schemas';
// The engine-neutral part of a standby's journal (a leaf: this journal and the one of a Redis or Valkey standby share it without loading each other).
import {
  assertStandbyNameFree,
  asRefusal, attachedSlugs, DAY_MS, type FailoverPatch, type FailoverPlan, type FailoverSettings, failoverPlan, failoverSettings, lookAtPrimary, releaseLeftSynchronous, resetWatch, resetWatches, type KeptVolume, keptVolume, keepSynchronous, LIVE_STATUSES, liveStandby, load, loadDatabase, message, newestKeptPromotion, newestPromotion, newestStandby, refuse, refusalOf, set, standbyInfo, standbyRefusal, type SyncHands } from './standbyJournal.js';
import { assertNoRunningUpgrade } from './databaseUpgrade.js';
import { isReplicaEngine } from '../engine/redisStandby.js';
import {
  cacheHandsFor, cacheStandbyStatus, cacheStandbyTick, createCacheStandby, finalizeCacheStandby, promoteCacheStandby, recoverCacheStandby, removeCacheStandby, type CacheStandbyDeps,
} from './cacheStandby.js';
import { hostView, volumeSet } from './databaseUpgradeNames.js';
import { AGENT_STANDBY_STREAMING_VERSION } from './agentCapabilities.js';
import { capture } from './exec.js';
import { lsnBytes, PITR_SEGMENT_BYTES, type PitrInventory, readPitrInventory, takePitrBaseBackupHeld, waitForPostgres } from '../engine/postgresPitr.js';
import { pitrArchiveOf } from '../engine/pitrArchive.js';
import { attachDatabaseToServiceBridges, containerRunning, probeDatabaseCredentials, removeVolume, startDatabase, volumeExists, withDatabaseMaintenance } from '../engine/database.js';
import {
  allowStandbyReplication, containerFacts, createStandbyVolume, prepareStandbyVolume, primaryLsn, promoteStandby as promoteStandbyContainer, removePrimaryContainer, resetRestoreSetting, setSynchronous, synchronousNow,
  rewindPreviousVolume, setPrimaryReadOnly, standbyContainerName, standbySpec, standbyState, standbyVolumeName, startStandby, stopAndRemoveStandby, switchWal, streamingNow, type ContainerFacts, type StandbyState,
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
/** How long a standby built to stream is given to connect to its primary before it is called ready (it streams within a second or two; measured). */
const STREAM_START_TIMEOUT_MS = 30_000;
/** A standby still `building` whose row was not touched for this long belongs to a process that is gone. */
const STALE_BUILD_MS = 30 * 60_000;
/** How often the PostgreSQL journal polls while it waits (the standby after its start, the archive after a switch). */
const POLL_MS = 2_000;

// The automatic failover's waits, its defaults and its bounds are the leaf's (lib/standbyJournal.ts), with the watch of an armed standby's primary: a standby of a Redis or Valkey database is watched and armed the same way.
export { FAILOVER_GRACE_MS, FAILOVERS_A_DAY, SILENT_GRACE_MS } from './standbyJournal.js';
export type { PrimarySeen } from './standbyJournal.js';
export { failoverPlan, failoverSettings };
export type { FailoverPatch, FailoverPlan, FailoverSettings };
/** Where a building or a promoting standby is. `rewind`: the previous volume is being brought back as this standby. */
export type StandbyPhase = 'rewind' | 'backup' | 'prepare' | 'start' | 'catchup' | 'drain' | 'stop-primary' | 'promote' | 'switch' | 'backup';

export { LIVE_STATUSES, liveStandby, newestPromotion, newestStandby, standbyInfo, standbyRefusal, keptVolume, type KeptVolume } from './standbyJournal.js';
const userOf = (d: Pick<Database, 'username'>): string => d.username ?? 'nine';

/** The engine of a standby's database: the journal that deals with its row (a Redis or Valkey database has its own, lib/cacheStandby.ts). */
async function engineOf(db: DB, databaseId: number): Promise<string> {
  return (await db.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { engine: true } }))?.engine ?? 'postgres';
}

export interface StandbyDeps {
  containerRunning(container: string): Promise<boolean>;
  /**
   * Docker's own account of a container (its state, how often the policy
   * restarted it, when it last started, and whether its command streams from
   * a primary); null when there is none. Throws when Docker itself does not
   * answer.
   */
  containerFacts(container: string): Promise<ContainerFacts | null>;
  /** `pg_switch_wal()` on the primary; answers the LSN it switched at. */
  switchWal(d: Database): Promise<string>;
  /** `pg_current_wal_lsn()` of the primary; it throws while the primary does not answer. */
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
  /** Whether the primary's commits wait for a standby now (`synchronous_standby_names`); null while it does not answer. */
  syncState(d: Database): Promise<boolean | null>;
  /** Make the primary's commits wait for a standby (`FIRST 1 (walreceiver)`), or for none. */
  setSynchronous(d: Database, on: boolean): Promise<void>;
  /** Whether standby `container` streams from the primary now (its WAL receiver is connected). */
  standbyStreams(d: Database, container: string): Promise<boolean>;
  probe(d: Database): Promise<boolean>;
  /** Put the database's container on the bridges of the services attached to it. */
  attachBridges(d: Database, serviceSlugs: string[], log: (line: string) => void): Promise<void>;
  /** The database's operation locks, held across a build or a promotion. */
  maintenance<T>(d: Database, log: (line: string) => void, op: () => Promise<T>): Promise<T>;
  /** A base backup into the archive, for a caller that holds the locks. */
  baseBackup(d: Database, log: (line: string) => void): Promise<string>;
  /** The archive's segments and base backups; through the container `from` when one is named (the standby, when the primary cannot be asked). */
  inventory(d: Database, from?: string): Promise<PitrInventory>;
  createVolume(d: Database, standbyId: number, log: (line: string) => void): Promise<void>;
  prepareVolume(d: Database, standbyId: number, label: string, log: (line: string) => void): Promise<void>;
  /**
   * Start the standby's container on `volume`, the one its row names: its
   * own, or the previous volume brought back by a rewind; with `streaming`,
   * so that it streams from the primary (engine/standbySpec.ts). Always the
   * row's: a volume of the standby's own that does not exist would be
   * created, empty, and started as a primary.
   */
  startStandby(d: Database, standbyId: number, log: (line: string) => void, streaming: boolean, volume: string): Promise<void>;
  /** Bring `volume`, the previous volume of the database, back as a standby's (engine/standbySpec.ts `STANDBY_REWIND_SCRIPT`); a failure is thrown, and nothing is started then. */
  rewind(d: Database, volume: string, log: (line: string) => void): Promise<void>;
  /** Whether this host can bring the previous volume back (a node's agent may be too old). */
  canRewind(d: Database): Promise<boolean>;
  /** Whether this host can stream a standby from its primary (a node's agent may be too old). */
  canStream(d: Database): Promise<boolean>;
  /**
   * Make the primary admit its standby's replication connection, and answer
   * whether the standby is to be started with streaming: a host that cannot
   * stream is not asked for anything, and answers false.
   */
  allowStreaming(d: Database, log: (line: string) => void): Promise<boolean>;
  volumeExists(name: string): Promise<boolean>;
  removeVolume(name: string, log: (line: string) => void): Promise<void>;
  /** Bytes the primary's data directory holds, and bytes free where Docker keeps volumes (both read inside the primary's container). */
  dataDirBytes(d: Database): Promise<number>;
  freeBytes(d: Database): Promise<number>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Whether this host can build a standby at all: a node whose agent is too old for it, or that cannot be reached, refuses here. The panel host never does. */
  assertHost?(d: Database): Promise<void>;
}

/** `docker exec` in the primary's container; the command's output, trimmed. */
async function inPrimary(d: Database, command: string[]): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', ['exec', d.containerName, ...command], { timeoutMs: 60_000 })).trim();
}

export const standbyDeps: StandbyDeps = {
  containerRunning: (container) => containerRunning(container),
  containerFacts: (container) => containerFacts(container),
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
  syncState: async (d) => {
    try {
      return await synchronousNow(d);
    } catch {
      return null; // it does not answer
    }
  },
  setSynchronous: (d, on) => setSynchronous(d, on),
  standbyStreams: async (d, container) => streamingNow(await standbyState(container, userOf(d))),
  probe: (d) => probeDatabaseCredentials(d, 45, 2_000),
  attachBridges: (d, slugs, log) => attachDatabaseToServiceBridges(d, slugs, log),
  maintenance: (d, log, op) => withDatabaseMaintenance(d, log, op),
  baseBackup: (d, log) => takePitrBaseBackupHeld(d, log),
  inventory: (d, from) => readPitrInventory(d, from),
  createVolume: (d, standbyId, log) => createStandbyVolume(d, standbySpec(d, standbyId), standbyId, log),
  prepareVolume: (d, standbyId, label, log) => prepareStandbyVolume(standbySpec(d, standbyId), label, log),
  startStandby: (d, standbyId, log, streaming, volume) => startStandby(d, standbySpec(d, standbyId, volume), standbyId, log, streaming),
  // The panel host always can: the previous volume's file and the primary's are this host's to change.
  rewind: (d, volume, log) => rewindPreviousVolume(d, volume, log),
  canRewind: async () => true,
  // The panel host always can: the primary's file is this host's to change.
  canStream: async () => true,
  allowStreaming: async (d, log) => {
    const rule = await allowStandbyReplication(d);
    log(rule === 'added' ? 'The primary now admits its standby\u2019s replication connection.' : 'The primary already admits its standby\u2019s replication connection.');
    return true;
  },
  volumeExists: (name) => volumeExists(name),
  // Resolves only when the volume is gone, as on a node: Docker keeps one that a container still uses.
  removeVolume: async (name, log) => {
    await removeVolume(name, log);
    if (await volumeExists(name)) throw conflict(`Volume ${name} could not be removed: a container may still use it.`);
  },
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

/**
 * The hands of the journal for this database: the panel host's Docker or, for
 * a node, its agent (lib/nodeDatabaseStandby.ts — loaded here, lazily, so
 * this module and that one never load each other). A row in its reading
 * shape ({@link hostView}) or as stored: both say which it is.
 */
export async function standbyDepsFor(db: DB, d: Pick<Database, 'serverId'>): Promise<StandbyDeps> {
  if (d.serverId == null) return standbyDeps;
  const { nodeDatabaseStandbyDeps } = await import('./nodeDatabaseStandby.js');
  return nodeDatabaseStandbyDeps(db, d as Database);
}

/** What the page shows: the newest standby, why none can be created, why one cannot be promoted with the handover, a failover in waiting, the volume a promotion left, why a standby does not stream when its host cannot, and why the kept volume cannot be brought back when it cannot. */
export async function standbyStatus(db: DB, d: Database, deps?: StandbyDeps): Promise<{
  databaseId: number;
  /** Which engine's standby this is about: the rest reads by it. */
  engine: 'postgres' | 'redis' | 'valkey';
  standby: DatabaseStandbyInfo | null;
  refusal: { code: string; message: string } | null;
  promoteRefusal: { code: string; message: string } | null;
  failover: FailoverPlan | null;
  previous: KeptVolume | null;
  streamingRefusal: { code: string; message: string } | null;
  rewindRefusal: { code: string; message: string } | null;
}> {
  // A standby of a Redis or Valkey database has its own journal; the page shows the same things of it.
  if (isReplicaEngine(d.engine)) return cacheStandbyStatus(db, d, deps as unknown as CacheStandbyDeps | undefined);
  const row = hostView(d);
  const hands = deps ?? (await standbyDepsFor(db, row));
  const standby = await newestStandby(db, d.id);
  const live = standby && (LIVE_STATUSES as readonly string[]).includes(standby.status) ? standby : null;
  let refusal = standbyRefusal(row);
  if (!refusal && live) {
    refusal = live.status === 'building'
      ? refuse(409, 'standby_building', 'The standby is still being built.')
      : live.status === 'promoting'
        ? refuse(409, 'database_standby_promoting', 'A promotion of the standby is running.')
        : refuse(409, 'standby_exists', 'This database already has a standby.');
  }
  // Whether this host can build one at all is asked before there is any: never on each look at a standby that is live.
  if (!refusal && !live) {
    try {
      await hands.assertHost?.(row);
    } catch (err) {
      refusal = refusalOf(err);
    }
  }
  let promoteRefusal: HttpError | null = null;
  if (!live) promoteRefusal = conflict('This database has no standby to promote.');
  else if (live.status === 'building') promoteRefusal = refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
  else if (live.status === 'promoting') promoteRefusal = refuse(409, 'database_standby_promoting', 'A promotion of the standby is running.');
  else {
    try {
      if (!(await hands.containerRunning(row.containerName!))) promoteRefusal = refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not archived (up to a minute of commits) will be missing, and its volume keeps it.');
    } catch (err) {
      // A node that cannot say what its container is: not a primary that is down.
      promoteRefusal = refusalOf(err);
    }
  }
  // A standby that does not stream because its node's agent is too old: the page says so, and that it streams by itself once the agent is updated.
  let streamingRefusal: HttpError | null = null;
  if (live?.status === 'ready' && !live.streaming) {
    try {
      if (!(await hands.canStream(row))) {
        streamingRefusal = refuse(409, 'standby_agent_streams', `The node's agent is too old to stream a standby from its primary, so this one replays the archive, about a minute behind. Update it to ${AGENT_STANDBY_STREAMING_VERSION} or newer: the standby streams again by itself.`);
      }
    } catch (err) {
      streamingRefusal = refusalOf(err);
    }
  }
  // The volume the database ran on before its newest promotion, while it is kept.
  const previous = await keptVolume(db, row);
  // Of that volume: why it cannot be brought back as the standby now. Nothing to say when nothing is kept.
  let rewindRefusal: HttpError | null = null;
  if (previous) {
    // What keeps a standby from being created at all (a live one, point-in-time recovery off, a host that cannot) keeps this too.
    if (refusal) rewindRefusal = refusal;
    else if (d.status !== 'running') rewindRefusal = refuse(409, 'standby_not_running', 'The database must be running: the previous volume is rewound to it.');
    else {
      try {
        await assertNoRunningUpgrade(db, d.id);
        if (!(await hands.canRewind(row))) rewindRefusal = refuse(409, 'standby_agent_rewind', `The node's agent is too old to bring the previous volume back; update it to ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
      } catch (err) {
        rewindRefusal = refusalOf(err);
      }
    }
  }
  return {
    databaseId: d.id,
    engine: 'postgres',
    standby: standby ? standbyInfo(standby) : null,
    refusal: refusal ? asRefusal(refusal) : null,
    promoteRefusal: promoteRefusal ? asRefusal(promoteRefusal) : null,
    failover: live?.status === 'ready' && live.autoFailover ? failoverPlan(live) : null,
    previous,
    streamingRefusal: streamingRefusal ? asRefusal(streamingRefusal) : null,
    rewindRefusal: rewindRefusal ? asRefusal(rewindRefusal) : null,
  };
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

/** A database is being deleted: its standby is a copy, not a backup. The container and the volume go, where the standby is. */
export async function discardStandby(db: DB, d: Database, s: Pick<DatabaseStandby, 'containerName' | 'volumeName'>, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  // A standby of a Redis or Valkey database goes by its own journal's hands: chosen by the engine and by the database's host (cacheHandsFor), not because the calls coincide.
  const hands = isReplicaEngine(d.engine) ? await cacheHandsFor(db, d, deps as unknown as CacheStandbyDeps | undefined) : (deps ?? (await standbyDepsFor(db, d)));
  await hands.stopStandby(s.containerName, log);
  if (await hands.volumeExists(s.volumeName)) await hands.removeVolume(s.volumeName, log);
}

/**
 * A database is about to be deleted: its commits must not wait for its
 * standby once the standby is gone with it. Told while the primary still
 * answers — on the panel host before the database is stopped, on a node
 * before anything is removed there. A primary that does not answer while the
 * row says it waits refuses: its volume keeps the setting (it survives a
 * restart), and a retained volume started again under a new database must not
 * wait for a standby that is no more. A Redis or Valkey database forgets its
 * setting when it stops: there is nothing to tell.
 */
export async function releaseSynchronousStandby(db: DB, d: Database, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  const s = await liveStandby(db, d.id);
  if (!s?.synchronous || isReplicaEngine(d.engine)) return;
  const row = hostView(d);
  const hands = deps ?? (await standbyDepsFor(db, row));
  if ((await hands.syncState(row).catch(() => null)) === null) {
    throw refuse(409, 'standby_sync_primary', 'The database does not answer, and its commits wait for its standby (synchronous replication). Start the database first: the standby is let go before the database is deleted.');
  }
  await keepSynchronous(hands, row, false, log);
}

// ── build ──────────────────────────────────────────────────────────────────

const buildsRunning = new Set<number>();
const promotionsRunning = new Set<number>();

/**
 * Admit a standby for `d`: the journal row is the admission (at most one live
 * standby per database, by a unique index). The build runs in the background.
 *
 * `fromBaseBackup` builds from a base backup that exists (the one a promotion
 * took on the new timeline) instead of taking one; `note` is written on the
 * row once the standby is ready (the pause of the automatic failover).
 */
export async function createStandby(
  db: DB,
  d: Database,
  actor: number | null,
  log: (line: string) => void,
  deps?: StandbyDeps,
  opts: { autoFailover?: boolean; synchronous?: boolean; fromBaseBackup?: string; note?: string; settings?: Partial<FailoverSettings>; rewind?: boolean } = {},
): Promise<DatabaseStandby> {
  // A standby of a Redis or Valkey database has its own journal: nothing is copied for it, and its previous volume comes back as any volume would.
  if (isReplicaEngine(d.engine)) return createCacheStandby(db, d, actor, log, deps as unknown as CacheStandbyDeps | undefined, { rewind: opts.rewind, autoFailover: opts.autoFailover, synchronous: opts.synchronous, settings: opts.settings, note: opts.note });
  await assertStandbyNameFree(db, d.slug);
  const row = hostView(d);
  const why = standbyRefusal(row);
  if (why) throw why;
  if (d.status !== 'running') throw refuse(409, 'standby_not_running', 'The database must be running to build a standby.');
  await assertNoRunningUpgrade(db, d.id);
  const hands = deps ?? (await standbyDepsFor(db, row));
  // A node whose agent cannot build a standby says so before a row is written.
  await hands.assertHost?.(row);
  // Synchronous replication needs the statements of the streaming release: a node's agent too old to stream is too old for it. Said before a row is written.
  if (opts.synchronous && !(await hands.canStream(row))) throw refuse(409, 'standby_agent_sync', `The node's agent is too old for synchronous replication; it needs ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
  // The previous volume brought back: the one the newest promotion left and that is still kept — no other can.
  let promotion: KeptVolume | null = null;
  if (opts.rewind) {
    promotion = await keptVolume(db, row);
    if (!promotion) throw refuse(409, 'standby_rewind_none', 'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.');
    if (!(await hands.volumeExists(promotion.volumeName))) throw refuse(409, 'standby_rewind_volume', `The previous volume ${promotion.volumeName} is no longer on its host.`);
    if (!(await hands.canRewind(row))) throw refuse(409, 'standby_agent_rewind', `The node's agent is too old to bring the previous volume back; update it to ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
  }
  const [inserted] = await db
    .insert(databaseStandbys)
    .values({
      databaseId: d.id, containerName: standbyContainerName(d.slug), volumeName: promotion?.volumeName ?? '', baseBackup: promotion ? '' : (opts.fromBaseBackup ?? ''), status: 'building',
      phase: promotion ? 'rewind' : opts.fromBaseBackup ? 'prepare' : 'backup', autoFailover: opts.autoFailover === true, synchronous: opts.synchronous === true, ...failoverSettings(opts.settings), createdByUserId: actor,
    })
    .returning()
    .catch((err: unknown) => {
      // The driver wraps the database's own message (the cause).
      const said = `${message(err)} ${message((err as { cause?: unknown }).cause)}`;
      if (/UNIQUE constraint failed/.test(said)) throw refuse(409, 'standby_exists', 'This database already has a standby: remove it first, or promote it.');
      throw err;
    });
  const standbyId = inserted!.id;
  if (promotion) {
    // The volume is the standby's from here: no longer the one kept until a finalize, which must not delete it under the standby.
    // A build that fails gives it back (runStandbyBuild); a panel that dies mid-build too (recoverInterruptedStandbys).
    await set(db, promotion.standbyId, { previousVolume: null });
    void audit(db, actor, 'database.standby_rewind', `${d.name}: bringing back ${promotion.volumeName} as the standby`, { databaseId: d.id, standbyId, volume: promotion.volumeName });
  } else {
    // The volume is named once the id is known: unique per standby, so a retry never meets a leftover.
    await set(db, standbyId, { volumeName: standbyVolumeName(d.slug, standbyId) });
    void audit(db, actor, 'database.standby_create', d.name, { databaseId: d.id, standbyId, autoFailover: opts.autoFailover === true, synchronous: opts.synchronous === true });
  }
  void runStandbyBuild(db, standbyId, log, hands)
    .then(async () => {
      if (!opts.note) return;
      if ((await load(db, standbyId).catch(() => null))?.status === 'ready') await set(db, standbyId, { error: opts.note }).catch(() => undefined);
    })
    .catch((err: unknown) => warn(standbyId, 'standby build could not run', err));
  return load(db, standbyId);
}

/**
 * Give the newest promotion its kept volume back: a build that was bringing
 * that volume back as a standby failed or was cut, so the volume is the
 * previous one again (kept until a finalize, which may be the only use left
 * of it after a rewind that stopped half-way).
 */
async function keepPreviousVolumeAgain(db: DB, s: Pick<DatabaseStandby, 'databaseId' | 'volumeName'>): Promise<void> {
  const promotion = await newestPromotion(db, s.databaseId);
  // The promotion's own volume is never its previous one.
  if (!promotion || promotion.volumeName === s.volumeName) return;
  await set(db, promotion.id, { previousVolume: s.volumeName });
}

/**
 * Whether a building standby is the previous volume of its database brought
 * back by a rewind ({@link createStandby}): its build stays in the phase
 * `rewind` until the standby is ready, and a failure or a cut leaves it
 * there. Such a row runs on a volume that is data the database had: it is
 * never removed with the build, and it is given back to the promotion as its
 * kept volume.
 */
const broughtBack = (s: Pick<DatabaseStandby, 'phase'>): boolean => s.phase === 'rewind';

/**
 * Build the standby: a base backup (unless the row names one), its volume,
 * its container, and a first measurement of the lag. A failure removes what
 * was built; the base backup stays (it is a base backup of the archive like
 * any other).
 *
 * A standby that is the previous volume brought back (`phase` `rewind`, kept
 * until it is ready) takes no copy and no room for one: the database is made
 * to admit the connection, the volume is rewound to it
 * (engine/standbySpec.ts), and started as the standby with streaming. Only
 * after the rewind succeeded: started without `standby.signal`, that volume
 * is a primary of the old timeline. A failure removes the container, keeps
 * the volume, and gives it back to the promotion as its kept volume.
 */
export async function runStandbyBuild(db: DB, standbyId: number, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  if (buildsRunning.has(standbyId)) return;
  buildsRunning.add(standbyId);
  let volumeCreated = false;
  let rewinding = false;
  try {
    const s = await load(db, standbyId);
    const d = await loadDatabase(db, s.databaseId);
    const hands = deps ?? (await standbyDepsFor(db, d));
    rewinding = broughtBack(s);
    let builtFrom = `base backup ${s.baseBackup}`;
    await hands.maintenance(d, log, async () => {
      let streaming: boolean;
      if (rewinding) {
        // The database admits the replication connection: the helper's, and the standby's after it.
        streaming = await hands.allowStreaming(d, log);
        if (!streaming) throw new Error('This host cannot stream a standby, so the previous volume was not rewound.');
        await hands.rewind(d, s.volumeName, log);
        builtFrom = `the previous volume ${s.volumeName}, rewound`;
        await hands.startStandby(d, standbyId, log, true, s.volumeName);
      } else {
        const need = (await hands.dataDirBytes(d)) + FREE_SPACE_MARGIN_BYTES;
        const free = await hands.freeBytes(d);
        if (free < need) {
          throw refuse(409, 'database_standby_disk', `Not enough room for a copy of the data directory: ${Math.round(free / 1024 ** 3)} GiB free, ${Math.ceil(need / 1024 ** 3)} GiB needed.`);
        }
        // A standby built again after a promotion starts from the base backup that promotion took on the new timeline: none is taken again.
        let label = s.baseBackup;
        if (label) {
          await set(db, standbyId, { phase: 'prepare' });
        } else {
          await set(db, standbyId, { phase: 'backup' });
          label = await hands.baseBackup(d, log);
          await set(db, standbyId, { baseBackup: label, phase: 'prepare' });
        }
        if (await hands.volumeExists(s.volumeName)) throw new Error(`A volume named ${s.volumeName} already exists.`);
        await hands.createVolume(d, standbyId, log);
        volumeCreated = true;
        await hands.prepareVolume(d, standbyId, label, log);
        await set(db, standbyId, { phase: 'start' });
        // The primary admits its standby's connection where the host can stream; an agent too old for it is not asked.
        streaming = await hands.allowStreaming(d, log);
        builtFrom = `base backup ${label}`;
        await hands.startStandby(d, standbyId, log, streaming, s.volumeName);
      }
      await hands.waitReady(s.containerName);
      const state = await hands.state(s.containerName, userOf(d));
      if (!state?.inRecovery) throw new Error('The standby did not start in recovery; see its log.');
      if (streaming && rewinding) {
        // Insisted on for a volume brought back: it goes on from where the promotion left it, and has nothing to fall back to but the
        // WAL since then, on the database or in the archive. Once the retention removed it (with the base backups before the newest),
        // the database answers "requested WAL segment … has already been removed" and the standby never moves again (measured: a rewind
        // after a prune to the base backup taken after the promotion). A standby built from a base backup is never in that place.
        await waitFor(hands, async () => streamingNow(await hands.state(s.containerName, userOf(d))), STREAM_START_TIMEOUT_MS, 'not connected').catch(() => {
          throw new Error(`the volume did not connect to the database within ${STREAM_START_TIMEOUT_MS / 1000} seconds: the WAL it needs since the promotion may be gone from the database and from the archive (the retention removes it with the base backups before the newest). Create a standby from a base backup instead`);
        });
      } else if (streaming) {
        // Not insisted on: a standby that does not connect is no worse off than one on the archive alone (it catches up from there), and the page says which it is.
        await waitFor(hands, async () => streamingNow(await hands.state(s.containerName, userOf(d))), STREAM_START_TIMEOUT_MS, 'not connected').catch(() => log(`Standby ${s.containerName} has not connected to the primary yet; it replays the archive until it does.`));
      }
      const lag = await lagOf(d, s, hands);
      await set(db, standbyId, { status: 'ready', phase: null, readyAt: new Date(), error: null, ...lag });
      log(`Standby ${s.containerName} is ready, built from ${builtFrom}${lag.streaming ? ', streaming from the primary' : ''}`);
    });
  } catch (err) {
    await failBuild(db, standbyId, log, deps, volumeCreated, rewinding ? `The previous volume was not brought back: ${message(err)} It is kept: delete it (finalize), or bring it back again.` : message(err));
    warn(standbyId, 'standby build failed', err);
  } finally {
    buildsRunning.delete(standbyId);
  }
}

/**
 * The standby's container, and its volume when it is the standby's own and
 * `removeVolume` says so (this build created it, or no process owns the build
 * any more). A volume that is the previous volume of the database, brought
 * back by a rewind, is never removed here: it is data the database had.
 */
async function removeBuilt(db: DB, s: DatabaseStandby, log: (line: string) => void, deps: StandbyDeps | undefined, removeVolume: boolean): Promise<void> {
  const hands = deps ?? (await standbyDepsFor(db, await loadDatabase(db, s.databaseId)));
  await hands.stopStandby(s.containerName, log);
  if (removeVolume && !broughtBack(s) && s.volumeName && (await hands.volumeExists(s.volumeName))) await hands.removeVolume(s.volumeName, log);
}

/**
 * Mark standby `standbyId` failed with `why`, after a build that failed or
 * was cut. What was built goes ({@link removeBuilt}); a volume that is the
 * previous volume of the database stays and is the promotion's kept one
 * again, wherever the rewind stopped.
 */
async function failBuild(db: DB, standbyId: number, log: (line: string) => void, deps: StandbyDeps | undefined, removeVolume: boolean, why: string): Promise<void> {
  const s = await load(db, standbyId).catch(() => null);
  if (s) {
    await removeBuilt(db, s, log, deps, removeVolume).catch((err: unknown) => warn(standbyId, 'could not remove a failed standby', err));
    if (broughtBack(s)) await keepPreviousVolumeAgain(db, s).catch((err: unknown) => warn(standbyId, 'could not give the previous volume back to the promotion', err));
  }
  await set(db, standbyId, { status: 'failed', error: why }).catch(() => undefined);
}

/** What the row of a build that stopped says — a restart of the panel, a build no process owns — by whether it was bringing the previous volume back. */
const stoppedBuildError = (rewind: boolean, lead: string): string =>
  rewind ? `${lead} the previous volume is kept, and may be unusable: delete it (finalize), or bring it back again.` : `${lead} create the standby again.`;

/** The lag of standby `s`: its replayed LSN, its distance to the primary's, and whether it streamed at this measure. An unreachable primary leaves the distance unknown, never zero. */
async function lagOf(d: Database, s: Pick<DatabaseStandby, 'containerName'>, deps: StandbyDeps): Promise<{ replayLsn: string | null; lagBytes: number | null; measuredAt: Date; streaming: boolean }> {
  const state = await deps.state(s.containerName, userOf(d));
  let lagBytes: number | null = null;
  if (state?.replayLsn) {
    const replayed = lsnBytes(state.replayLsn);
    const primary = await deps.primaryLsn(d).then(lsnBytes, () => null);
    if (replayed !== null && primary !== null) lagBytes = Math.max(0, primary - replayed);
  }
  return { replayLsn: state?.replayLsn ?? null, lagBytes, measuredAt: new Date(), streaming: streamingNow(state) };
}

const STANDBY_DOWN = 'The standby\u2019s container is not running. Remove the standby and create it again.';

/** When a standby last had its try at streaming (in memory): a start that does not take is not repeated every pass. */
const streamingTried = new Map<number, number>();
const STREAMING_RETRY_MS = 10 * 60_000;

/** When a promotion left without its base backup was last taken up again (in memory): a base backup that fails is not repeated every pass. */
const settleTried = new Map<number, number>();
const SETTLE_RETRY_MS = 10 * 60_000;

/**
 * A standby that is ready without streaming — built before a host could, or
 * on a node whose agent was too old then — is started again with it once its
 * host can: under the database's locks, a clean start of the same volume. At
 * most every ten minutes for one standby, so a start that does not take is
 * not repeated on every pass.
 */
async function startStreamingIfPossible(d: Database, s: DatabaseStandby, hands: StandbyDeps, log: (line: string) => void): Promise<void> {
  const last = streamingTried.get(s.id);
  const now = hands.now();
  if (last !== undefined && now - last < STREAMING_RETRY_MS) return;
  streamingTried.set(s.id, now);
  if (!(await hands.allowStreaming(d, log))) return;
  log(`Standby ${s.containerName} is started again, streaming from the primary.`);
  await hands.maintenance(d, log, async () => {
    await hands.startStandby(d, s.id, log, true, s.volumeName);
    await hands.waitReady(s.containerName);
  });
}

/** The scheduler's pass over one ready standby: its lag (and whether it streams), a start with streaming if it lacks one and its host can, whether it answers at all, and — for one whose row says the database's writes wait for it — the database told so while it streams, and told not to while it does not. */
export async function measureStandby(db: DB, s: DatabaseStandby, deps?: StandbyDeps, log: (line: string) => void = () => undefined): Promise<void> {
  const d = await loadDatabase(db, s.databaseId);
  const hands = deps ?? (await standbyDepsFor(db, d));
  const facts = await hands.containerFacts(s.containerName);
  if (!facts || facts.status !== 'running') {
    if (s.error !== STANDBY_DOWN) await set(db, s.id, { error: STANDBY_DOWN, lagBytes: null, streaming: false });
    // A standby that is down streams nothing: the primary's commits must not wait for it (synchronous replication).
    if (s.synchronous) await keepSynchronous(hands, d, false, log);
    return;
  }
  const lag = await lagOf(d, s, hands);
  await set(db, s.id, { ...lag, ...(s.error ? { error: null } : {}) });
  // Only a command without `primary_conninfo` is looked at because a standby that streams and fell back to the archive catches up by itself (measured).
  if (!facts.streaming) await startStreamingIfPossible(d, s, hands, log);
  // Synchronous replication: the primary's commits wait for this standby while it streams, and for none while it does not (asked what it holds, and told only when it differs).
  // The row is read again: the switch may have been turned since this pass read it. One that is off is asked after the look at the primary (releaseLeftSynchronous).
  if (s.synchronous) await keepSynchronous(hands, d, lag.streaming && (await load(db, s.id)).synchronous, log);
}

/** Remove a standby that is ready: its container and its volume. The archive's base backup stays. */
export async function removeStandby(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.');
    throw conflict('This database has no standby to remove.');
  }
  // A standby of a Redis or Valkey database has its own journal.
  if (isReplicaEngine(d.engine)) return removeCacheStandby(db, d, actor, log, deps as unknown as CacheStandbyDeps | undefined);
  const hands = deps ?? (await standbyDepsFor(db, hostView(d)));
  // Synchronous replication: the primary must not wait for a standby that goes. Asked what it holds, whatever the row says (a setting left behind goes too). A primary
  // that does not answer while the row says it waits refuses the removal: its volume keeps the setting, and a volume started again must not wait for a standby that is no more.
  if (s.synchronous && (await hands.syncState(hostView(d)).catch(() => null)) === null) {
    throw refuse(409, 'standby_sync_primary', 'The database does not answer, and its commits wait for the standby (synchronous replication). Start the database first: the standby is let go before it is removed.');
  }
  await keepSynchronous(hands, hostView(d), false, log);
  await hands.stopStandby(s.containerName, log);
  if (await hands.volumeExists(s.volumeName)) await hands.removeVolume(s.volumeName, log);
  await set(db, s.id, { status: 'removed' });
  resetWatch(s.id);
  void audit(db, actor, 'database.standby_remove', d.name, { databaseId: d.id, standbyId: s.id });
}

/**
 * Set the automatic failover of the database's standby: whether it is armed,
 * and its waits (lib/standbyJournal.ts, the automatic failover; the same for a standby of every engine). A standby
 * being built can be armed, so that it is watched from the moment it is
 * ready. A wait that is shortened while a failover is waiting brings it
 * forward to the next look; one that is lengthened pushes it back.
 *
 * `synchronous` (synchronous replication, the same for every engine): a
 * standby that is ready has its database answer for the change before the row
 * has it, and is told at once; the measure of the pass tells the database
 * again whenever it differs from the row. A standby being built is told when
 * it is ready and streams. A change of it needs the hands of the standby's
 * engine and host (`deps`, else the database's own), and `log` says what the
 * database was told.
 */
export async function configureFailover(db: DB, d: Database, actor: number | null, patch: FailoverPatch, log?: (line: string) => void, deps?: StandbyDeps): Promise<DatabaseStandby> {
  const s = await liveStandby(db, d.id);
  if (!s) throw conflict('This database has no standby.');
  if (s.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.');
  const settings = failoverSettings(patch, s);
  const waitsGiven = patch.goneAfterMs !== undefined || patch.silentAfterMs !== undefined || patch.pauseAfter !== undefined;
  // The database answers for synchronous replication before the row changes (lib/standbyJournal.ts `SyncHands`): the hands of this standby's engine and host.
  let sync: SyncHands | null = null;
  if (patch.synchronous !== undefined && s.status === 'ready') {
    const row = hostView(d);
    if (isReplicaEngine(d.engine)) sync = await cacheHandsFor(db, row, deps as unknown as CacheStandbyDeps | undefined);
    else {
      const hands = deps ?? (await standbyDepsFor(db, row));
      // The statements are the streaming release's: a node's agent too old to stream is too old for it.
      if (patch.synchronous && !(await hands.canStream(row))) throw refuse(409, 'standby_agent_sync', `The node's agent is too old for synchronous replication; it needs ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
      sync = hands;
    }
    if ((await sync.syncState(row).catch(() => null)) === null) {
      throw refuse(409, 'standby_sync_primary', `The database does not answer, so its writes cannot be made to ${patch.synchronous ? 'wait for' : 'stop waiting for'} the standby now. Start it first.`);
    }
  }
  await set(db, s.id, { ...settings, ...(patch.autoFailover === undefined ? {} : { autoFailover: patch.autoFailover }), ...(patch.synchronous === undefined ? {} : { synchronous: patch.synchronous }) });
  if (patch.autoFailover === false) resetWatch(s.id);
  const waits = { databaseId: d.id, standbyId: s.id, ...settings };
  if (patch.synchronous !== undefined) {
    const on = patch.synchronous;
    void audit(db, actor, 'database.standby_sync', `${d.name}: synchronous replication ${on ? 'on' : 'off'}`, { databaseId: d.id, standbyId: s.id, on });
  }
  if (patch.autoFailover !== undefined) {
    const on = patch.autoFailover;
    void audit(db, actor, 'database.standby_auto_failover', `${d.name}: ${on ? 'armed' : 'disarmed'}`, { databaseId: d.id, standbyId: s.id, on, ...(waitsGiven ? waits : {}) });
  } else if (waitsGiven) {
    void audit(db, actor, 'database.standby_failover_settings', `${d.name}: gone ${settings.goneAfterMs / 1000} s, silent ${settings.silentAfterMs / 1000} s, paused after ${settings.pauseAfter}`, waits);
  }
  // Told at once, while the standby streams (one that does not is not waited for; the measure of the pass sets it again when it does).
  if (sync && patch.synchronous !== undefined) await keepSynchronous(sync, hostView(d), patch.synchronous && (await sync.standbyStreams(hostView(d), s.containerName)), log ?? (() => undefined));
  return load(db, s.id);
}

/** Arm or disarm the automatic failover, leaving its waits as they are. */
export const setAutoFailover = (db: DB, d: Database, actor: number | null, on: boolean): Promise<DatabaseStandby> => configureFailover(db, d, actor, { autoFailover: on });

/**
 * Bring the previous volume of the database back as its standby: the one its
 * newest promotion left and that is still kept, rewound to the database as
 * it is now (engine/standbySpec.ts `STANDBY_REWIND_SCRIPT`). What that volume
 * holds that the database never saw is lost; no copy of the data directory is
 * made, and no room for one is needed. The build runs in the background.
 */
export const rewindStandby = (db: DB, d: Database, actor: number | null, log: (line: string) => void, deps?: StandbyDeps): Promise<DatabaseStandby> =>
  createStandby(db, d, actor, log, deps, { rewind: true });

/** Delete the volume the database ran on before its newest promotion. Nothing leads back to it after this. */
export async function finalizeStandby(db: DB, d: Database, actor: number | null, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  // Whatever became of the standbys built since: a standby built again after a failover must not keep the old volume here for good.
  // A standby of a Redis or Valkey database has its own journal.
  if (isReplicaEngine(d.engine)) return finalizeCacheStandby(db, d, actor, log, deps as unknown as CacheStandbyDeps | undefined);
  const s = (await newestKeptPromotion(db, d.id)) ?? (await newestPromotion(db, d.id));
  if (!s) throw conflict('There is no promoted standby to finalize.');
  // The volume the row names, whichever column keeps it.
  if (!s.previousVolume || hostView(d).volumeName === s.previousVolume) throw conflict('There is no previous volume to delete: it was deleted, or brought back as a standby.');
  const hands = deps ?? (await standbyDepsFor(db, hostView(d)));
  if (await hands.volumeExists(s.previousVolume)) await hands.removeVolume(s.previousVolume, log);
  await set(db, s.id, { status: 'finalized', finalizedAt: new Date() });
  void audit(db, actor, 'database.standby_finalize', `${d.name}: deleted ${s.previousVolume}`, { databaseId: d.id, standbyId: s.id });
}

// ── promote ────────────────────────────────────────────────────────────────

/**
 * Admit a promotion. `planned`: the primary must answer, and the handover
 * loses nothing. `unplanned`: the primary must not answer, and what it had
 * not archived is missing; `automatic` is the automatic failover (N12): what
 * the watcher saw of the primary, and the moment's state of its container is
 * not asked (a container that keeps restarting reads `running` now and then).
 * The rest runs in the background.
 */
export async function promoteStandby(
  db: DB,
  d: Database,
  input: { handover: 'planned' | 'unplanned'; automatic?: string },
  actor: number | null,
  log: (line: string) => void,
  deps?: StandbyDeps,
): Promise<DatabaseStandby> {
  // A standby of a Redis or Valkey database has its own journal.
  if (isReplicaEngine(d.engine)) return promoteCacheStandby(db, d, { handover: input.handover, automatic: input.automatic }, actor, log, deps as unknown as CacheStandbyDeps | undefined);
  const row = hostView(d);
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is already running.');
    throw conflict('This database has no standby to promote.');
  }
  await assertNoRunningUpgrade(db, d.id);
  const hands = deps ?? (await standbyDepsFor(db, row));
  const running = await hands.containerRunning(row.containerName!);
  if (input.handover === 'planned' && !running) {
    throw refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not archived (up to a minute of commits) will be missing, and its volume keeps it.');
  }
  if (input.handover === 'unplanned' && !input.automatic && running) {
    throw refuse(409, 'standby_primary_running', 'The primary still answers. A promotion without the handover would lose what it has not archived: stop the database first, or promote with the handover.');
  }
  const admitted = await db
    .update(databaseStandbys)
    .set({ status: 'promoting', phase: 'catchup', handover: input.handover, ...(input.automatic ? { failoverReason: input.automatic } : {}), error: null })
    .where(and(eq(databaseStandbys.id, s.id), eq(databaseStandbys.status, 'ready')))
    .returning({ id: databaseStandbys.id });
  if (!admitted.length) throw conflict('The standby is not ready.');
  resetWatch(s.id);
  void audit(db, actor, input.automatic ? 'database.standby_failover' : 'database.standby_promote', `${d.name}: ${input.automatic ? `automatic failover: ${input.automatic}` : `${input.handover} handover`}`, {
    databaseId: d.id,
    standbyId: s.id,
  });
  void resumePromotion(db, s.id, log, hands);
  return load(db, s.id);
}

/** Run {@link finishPromotion} unless this process already runs it. A failure is logged and left to the next pass. */
export function resumePromotion(db: DB, standbyId: number, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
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
 * pass continues. Once the database serves again the row is `promoted`, in the
 * phase `backup` until {@link settlePromotion} is done: a run that finds it so
 * continues there, and never starts the database again.
 */
export async function finishPromotion(db: DB, standbyId: number, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  const first = await loadDatabase(db, (await load(db, standbyId)).databaseId);
  const hands = deps ?? (await standbyDepsFor(db, first));
  await hands.maintenance(first, log, async () => {
    const s = await load(db, standbyId);
    let d = await loadDatabase(db, s.databaseId);
    const user = userOf(d);
    const phase = s.phase as StandbyPhase | null;
    const step = (name: StandbyPhase) => set(db, standbyId, { phase: name });
    const planned = s.handover === 'planned';
    if (s.status !== 'promoting') {
      // Read under the locks: a promotion finalized or done while this run waited for them is not touched.
      if (s.status === 'promoted' && s.phase === 'backup') await settlePromotion(db, d, s, log, hands);
      return;
    }

    if (d.volumeName !== s.volumeName) {
      if (planned && (phase === null || phase === 'catchup' || phase === 'drain')) {
        // Nothing irreversible until the primary is removed: a failure here undoes the handover.
        let failed: unknown = null;
        try {
          if (!(await hands.containerRunning(d.containerName!))) throw new Error('The primary does not answer.');
          await step('catchup');
          await hands.setReadOnly(d, true);
          // Synchronous replication: nothing is waited for from here — the switch's own commit would be, and the standby is about to be the primary.
          if (s.synchronous) await hands.setSynchronous(d, false);
          const switchAt = await hands.switchWal(d);
          await step('drain');
          await waitReplay(hands, s.containerName, user, switchAt, CATCHUP_TIMEOUT_MS, 'the standby did not replay up to the WAL switch');
        } catch (err) {
          failed = err;
        }
        if (failed !== null) {
          // A standby that is out of recovery was promoted already (a run that was cut after its
          // `pg_promote()`): the handover is behind it, and the switch goes on.
          if ((await hands.state(s.containerName, user))?.inRecovery === false) log(`The standby was promoted already; continuing with the switch (${message(failed)})`);
          else {
            await abandonPromotion(db, standbyId, log, hands, message(failed));
            return;
          }
        }
      }
      await step('stop-primary');
      log(`Stopping the primary ${d.containerName}: its volume is never written again …`);
      await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
      await hands.removePrimary(d, log);
      if (planned) {
        // The clean stop archived the last segment; the standby replays it before it is promoted.
        const last = (await hands.inventory(d)).segments.at(-1);
        if (last) await waitReplay(hands, s.containerName, user, lsnOfSegment(last.ordinal), DRAIN_TIMEOUT_MS, 'the standby did not replay the end of the archive');
      } else {
        // The primary died. What it had archived is applied before the standby becomes the database:
        // the standby polls the archive every 5 s, so its last segment may still be waiting for the standby.
        await step('drain');
        await drainAfterDeath(db, d, s, user, log, hands);
      }
      await step('promote');
      const state = await hands.state(s.containerName, user);
      if (!state) throw new Error('The standby does not answer; it cannot be promoted.');
      // Already out of recovery: a run that was cut after its `pg_promote()` continues here.
      if (state.inRecovery) {
        await hands.promote(s.containerName, user);
        await waitFor(hands, async () => (await hands.state(s.containerName, user))?.inRecovery === false, PROMOTE_TIMEOUT_MS, 'the standby did not leave recovery');
      }
      log(`${s.containerName} was promoted`);
      await step('switch');
      // One transaction: the row's volume (in the column its host keeps) and archive, and which volume it left.
      const archive = pitrArchiveOf(d);
      await db.transaction(async (tx) => {
        await tx.update(databases).set({ ...volumeSet(d, s.volumeName), ...(archive ? { pitrArchiveVolume: archive } : {}) }).where(eq(databases.id, d.id));
        await tx.update(databaseStandbys).set({ previousVolume: d.volumeName }).where(eq(databaseStandbys.id, standbyId));
      });
      d = await loadDatabase(db, d.id);
    }

    await step('start');
    // The volume runs under one name only: the promoted container goes before the primary's name comes back.
    await hands.stopStandby(s.containerName, log);
    await hands.start(d, log);
    await hands.waitReady(d.containerName!);
    if (!(await hands.probe(d))) throw new Error('The promoted database did not accept the stored credentials.');
    await hands.resetRestoreSetting(d);
    // Nor does the new primary keep `synchronous_standby_names`: a base backup copies the data directory with the file the primary kept it in, and a primary waits for no standby until a standby of its own streams (the measure of the pass sets it).
    // A host that cannot stream has no statement for it, and never had a standby that was waited for.
    if (await hands.canStream(d)) await hands.setSynchronous(d, false);
    await hands.attachBridges(d, await attachedSlugs(db, d.id), log);
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    await set(db, standbyId, { status: 'promoted', promotedAt: new Date(), phase: 'backup', lagBytes: null, replayLsn: null, streaming: false, error: null });
    await settlePromotion(db, d, s, log, hands);
  });
}

/**
 * The end of a promotion, once the database serves on the promoted volume: a
 * base backup on the new timeline and, for a standby that was armed, a new one
 * built from it. The caller holds the database's locks. A failure leaves the
 * row in the phase `backup`, and the pass takes it up again.
 */
async function settlePromotion(db: DB, d: Database, s: DatabaseStandby, log: (line: string) => void, hands: StandbyDeps): Promise<void> {
  log('Taking a base backup on the new timeline …');
  const label = await hands.baseBackup(d, log);
  await db.update(databases).set({ pitrBaseBackupAt: new Date() }).where(eq(databases.id, d.id));
  await set(db, s.id, { phase: null, error: null });
  log(`Promotion done: base backup ${label} on the new timeline; the previous volume ${s.previousVolume ?? d.volumeName} is kept until finalized.`);
  void audit(db, null, 'database.standby_promoted', `${d.name}: now on ${s.volumeName}`, { databaseId: d.id, standbyId: s.id, baseBackup: label });
  // An armed standby means the database is to keep one: a new standby is built from the base backup just taken, and armed.
  // Its build queues on the lock this promotion holds, and starts once the promotion is done.
  if (s.autoFailover) await rebuildAfterPromotion(db, await loadDatabase(db, d.id), s, label, log, hands);
}

/**
 * The scheduler's pass over a promotion left without its base backup (it
 * failed, or the panel was restarted during it): taken up again at once, then
 * every ten minutes, for a day. Not after that — the daily base backup of the
 * point-in-time recovery has been taken since, and nobody expects a standby to
 * appear — nor once another promotion is the newest, or recovery is off.
 */
async function resumeSettle(db: DB, s: DatabaseStandby, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  if (promotionsRunning.has(s.id)) return;
  const d = await loadDatabase(db, s.databaseId);
  const hands = deps ?? (await standbyDepsFor(db, d));
  const now = hands.now();
  if (!d.pitrEnabled || now - (s.promotedAt?.getTime() ?? 0) > DAY_MS || (await newestPromotion(db, d.id))?.id !== s.id) {
    await set(db, s.id, { phase: null });
    settleTried.delete(s.id);
    return;
  }
  const last = settleTried.get(s.id);
  if (d.status !== 'running' || (last !== undefined && now - last < SETTLE_RETRY_MS)) return;
  settleTried.set(s.id, now);
  void resumePromotion(db, s.id, log, hands);
}

/**
 * After the promotion of an armed standby: a new standby, built from the
 * base backup the promotion took on the new timeline and armed. After three
 * automatic failovers of the database in twenty-four hours it is built and
 * left unarmed. A refusal (no room for a copy, say) is logged and audited;
 * the Doctor says that the database has no standby.
 */
async function rebuildAfterPromotion(db: DB, d: Database, s: DatabaseStandby, label: string, log: (line: string) => void, deps: StandbyDeps): Promise<void> {
  const automatic = await db
    .select({ id: databaseStandbys.id })
    .from(databaseStandbys)
    .where(and(eq(databaseStandbys.databaseId, d.id), isNotNull(databaseStandbys.failoverReason), gt(databaseStandbys.promotedAt, new Date(deps.now() - DAY_MS))));
  // The waits are the promoted standby's: they were set for the database, not for one standby.
  const paused = automatic.length >= s.pauseAfter;
  log(paused ? `The database failed over by itself ${automatic.length} times in 24 hours: a standby is built again and left unarmed.` : 'The standby was armed: one is built again, and armed.');
  try {
    await createStandby(db, d, null, log, deps, {
      autoFailover: !paused,
      synchronous: s.synchronous === true,
      fromBaseBackup: label,
      settings: { goneAfterMs: s.goneAfterMs, silentAfterMs: s.silentAfterMs, pauseAfter: s.pauseAfter },
      ...(paused ? { note: `The automatic failover is paused: this database failed over by itself ${automatic.length} times in 24 hours. Arm the standby again by hand once the cause is found.` } : {}),
    });
  } catch (err) {
    log(`No standby could be built again: ${message(err)}`);
    void audit(db, null, 'database.standby_rebuild_refused', `${d.name}: ${message(err)}`, { databaseId: d.id });
  }
}

/**
 * A promotion without the handover: wait until the standby replayed the end
 * of the archive, read from the standby's own container (the primary's cannot
 * be asked). Not for good: the primary is gone and the database is down, so a
 * standby that does not reach the end in time is promoted with what it has.
 */
async function drainAfterDeath(db: DB, d: Database, s: DatabaseStandby, user: string, log: (line: string) => void, deps: StandbyDeps): Promise<void> {
  // Nothing to wait for from a standby that is out of recovery already (a run cut after its `pg_promote()`);
  // one that does not answer is the next step's to say (it cannot be promoted).
  if (!(await deps.state(s.containerName, user))?.inRecovery) return;
  let why: string | null = null;
  try {
    const last = (await deps.inventory(d, s.containerName)).segments.at(-1);
    if (last) await waitReplay(deps, s.containerName, user, lsnOfSegment(last.ordinal), DRAIN_TIMEOUT_MS, 'the standby did not replay the end of the archive');
  } catch (err) {
    why = message(err);
  }
  if (why !== null) {
    log(`The standby is promoted without reaching the end of the archive: ${why}.`);
    // Said on the row until the promotion is done, so that the pass and the page show it.
    await set(db, s.id, { error: `The standby was promoted without reaching the end of the archive: ${why}.` }).catch(() => undefined);
  }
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
    await set(db, standbyId, { status: 'ready', phase: null, lagBytes: null, streaming: false, error: note });
    return;
  }
  // No standby to keep: what was built goes, so that nothing lingers beside the next one.
  let left = 'was removed';
  await (async () => {
    await deps.stopStandby(s.containerName, log);
    if (await deps.volumeExists(s.volumeName)) await deps.removeVolume(s.volumeName, log);
  })().catch((err: unknown) => { left = `could not be removed: ${message(err)}`; });
  await set(db, standbyId, { status: 'failed', phase: null, lagBytes: null, streaming: false, error: `${note}; the standby ${left}` });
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

// ── automatic failover ─────────────────────────────────────────────────────


/**
 * The scheduler's pass over an armed standby: one look at its primary, and a
 * promotion without the handover once it has been gone for two minutes or
 * silent for ten. What the panel cannot judge, or must not touch, is left
 * alone and the watch starts again.
 */
async function watchForFailover(db: DB, s: DatabaseStandby, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  const d = await loadDatabase(db, s.databaseId);
  const hands = deps ?? (await standbyDepsFor(db, d));
  // Only a database the row says runs is kept up: one stopped or failed by hand is left as it is.
  if (d.status !== 'running') {
    resetWatch(s.id);
    return;
  }
  try {
    await assertNoRunningUpgrade(db, d.id);
  } catch {
    // An upgrade stops and starts the database on purpose.
    resetWatch(s.id);
    return;
  }
  if ((await lookAtPrimary(db, d, s, log, { ...hands, primaryAnswers: async (row) => (await hands.primaryLsn(row)).trim() !== '' })).since === null) return;
  const plan = failoverPlan(s);
  if (!plan || hands.now() < plan.at.getTime()) return;
  // The standby has to be able to take over; one that is down is the Doctor's to say (standby_down).
  if (!(await hands.state(s.containerName, userOf(d)))?.inRecovery) return;
  log(`Automatic failover of "${d.name}": ${plan.reason}; the standby is promoted without the handover.`);
  await promoteStandby(db, d, { handover: 'unplanned', automatic: `The primary did not answer: ${plan.reason}.` }, null, log, hands);
}

// ── after a restart, and the pass of the scheduler ────────────────────────

/**
 * At boot. Nothing this process started can be running: a standby that was
 * being built is removed and marked failed; a promotion that was running is
 * continued (not awaited: Docker may be slow to answer at boot).
 */
export async function recoverInterruptedStandbys(db: DB, log: (line: string) => void, deps?: StandbyDeps): Promise<number> {
  // Nothing of the previous process is trusted about a primary that does not answer: the automatic failover's two minutes start again. Nor is a try at streaming remembered: this process may be the newer one.
  resetWatches();
  streamingTried.clear();
  settleTried.clear();
  const rows = await db.select().from(databaseStandbys).where(inArray(databaseStandbys.status, [...LIVE_STATUSES]));
  let swept = 0;
  for (const s of rows) {
    // A standby of a Redis or Valkey database has its own journal: what the previous process left of it is dealt with there.
    if (isReplicaEngine(await engineOf(db, s.databaseId))) {
      await recoverCacheStandby(db, s, log, deps as unknown as CacheStandbyDeps | undefined);
      if (s.status === 'building') swept++;
      continue;
    }
    if (s.status === 'building') {
      // A volume that was being brought back stays, the kept previous volume again, wherever the rewind stopped (failBuild).
      await failBuild(db, s.id, log, deps, true, stoppedBuildError(broughtBack(s), 'Interrupted by a restart of the panel;')).catch((err: unknown) => log(`Could not remove the standby being built: ${message(err)}`));
      swept++;
    } else if (s.status === 'promoting') {
      void resumePromotion(db, s.id, log, deps);
    }
  }
  if (swept) void audit(db, null, 'database.standby_failure', `${swept} standby build(s) interrupted by a panel restart were marked failed`);
  return swept;
}

/**
 * The scheduler's pass: the lag of every ready standby (and whether it
 * streams, with a start again for one that lacks it where its host can; and,
 * for an armed one, a look at its primary), a promotion left `promoting` by a failure (it
 * continues) or without its base backup ({@link resumeSettle}), and a build that belongs to no process any more. Each standby
 * is cared for where it is: the hands are chosen for its database's host.
 *
 * A promotion is started here, not awaited: it takes minutes (its catch-up,
 * the base backup on the new timeline), and it must not hold back this pass,
 * and with it every other standby's lag and failover.
 */
export async function standbyTick(db: DB, log: (line: string) => void, deps?: StandbyDeps): Promise<void> {
  const rows = await db.select().from(databaseStandbys)
    .where(or(inArray(databaseStandbys.status, [...LIVE_STATUSES]), and(eq(databaseStandbys.status, 'promoted'), eq(databaseStandbys.phase, 'backup'))));
  for (const s of rows) {
    // A standby of a Redis or Valkey database has its own journal.
    if (isReplicaEngine(await engineOf(db, s.databaseId))) {
      await cacheStandbyTick(db, s, log, deps as unknown as CacheStandbyDeps | undefined);
      continue;
    }
    // This standby's hands, chosen once for its database's host.
    let chosen: StandbyDeps | undefined;
    const hands = async (): Promise<StandbyDeps> => (chosen ??= deps ?? (await standbyDepsFor(db, await loadDatabase(db, s.databaseId))));
    if (s.status === 'ready') {
      await measureStandby(db, s, await hands(), log).catch((err: unknown) => warn(s.id, 'could not measure a standby', err));
      if (s.autoFailover) await watchForFailover(db, s, log, await hands()).catch((err: unknown) => warn(s.id, 'automatic failover: the look at the primary failed', err));
      await releaseLeftSynchronous(db, s.id, await hands(), log).catch((err: unknown) => warn(s.id, 'could not take back a synchronous setting', err));
    } else if (s.status === 'promoted') {
      await resumeSettle(db, s, log, deps).catch((err: unknown) => warn(s.id, 'could not take up a promotion again', err));
    } else if (s.status === 'promoting') {
      void resumePromotion(db, s.id, log, await hands());
    } else if (s.status === 'building' && !buildsRunning.has(s.id) && (await hands()).now() - s.updatedAt.getTime() > STALE_BUILD_MS) {
      // A volume that was being brought back stays too (failBuild): no process owns this build, but the volume is the database's.
      await failBuild(db, s.id, log, await hands(), true, stoppedBuildError(broughtBack(s), 'The build stopped;')).catch((err: unknown) => log(`Could not remove a stale standby build: ${message(err)}`));
    }
  }
}

/** Finished standbys older than `maxAgeMs` leave the journal (their volumes are long gone). */
export async function pruneFinishedStandbys(db: DB, maxAgeMs = 180 * 24 * 60 * 60_000, now = Date.now()): Promise<number> {
  const gone = await db
    .delete(databaseStandbys)
    .where(and(inArray(databaseStandbys.status, ['failed', 'finalized', 'removed']), lt(databaseStandbys.updatedAt, new Date(now - maxAgeMs))))
    .returning({ id: databaseStandbys.id });
  // An id can be used again once its row is gone: what was seen under it must not reach the next standby.
  for (const g of gone) {
    resetWatch(g.id);
    streamingTried.delete(g.id);
    settleTried.delete(g.id);
  }
  return gone.length;
}

export { standbyContainerName, standbyVolumeName };
