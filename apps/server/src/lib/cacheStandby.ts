/**
 * N12: a standby replica of a Redis or Valkey database, and its promotion — the
 * journal. The row is a PostgreSQL standby's (`database_standbys`) and the
 * routes are the same (modules/databaseStandbys.ts, which chooses the journal
 * by the engine); what the two do not share is the engine's work, which is
 * engine/redisStandby.ts here and was measured there before it was designed.
 * lib/standbyJournal.ts holds what every standby's journal has in common.
 *
 * A standby is a second container of the database's image, a replica of the
 * database (`--replicaof`): it holds the whole dataset in memory too, answers
 * reads, refuses writes, and keeps an RDB of the dataset on a volume of its
 * own. A write is on it within a second. Nothing is copied to build it (the
 * server's first sync is), and nothing is archived: the previous volume of a
 * promotion is the old primary's volume with its last RDB.
 *
 * A promotion with the handover loses nothing the primary acknowledged: the
 * primary's writes are held (`CLIENT PAUSE … WRITE`; a held write is never
 * executed), the standby is waited for until it has everything the primary
 * has, and the primary is stopped inside the pause — its clean stop saves its
 * dataset. The standby is promoted where it stands (`REPLICAOF NO ONE`), made
 * to save its dataset, and its volume is started under the primary's name with
 * the primary's own command: a promotion cannot stay where the replica runs
 * (`CONFIG REWRITE` has no file to write on a server started from the command
 * line). Without the handover the primary does not answer, and what it had not
 * replicated is missing; its volume keeps its last RDB.
 *
 * A previous volume comes back as the standby as any volume would: started
 * with the replication arguments, the server resyncs it by itself (what it
 * alone had is lost, as after a rewind).
 *
 * Synchronous replication (opt-in per standby: `synchronous` on its row).
 * While the standby is linked, the database refuses a write (`min-replicas-to-write
 * 1`: refused while no replica is linked, or one more than ten seconds
 * behind). The measure of the pass asks what the database holds and tells it
 * only when it differs from the row and the link: a standby that is not
 * linked is not waited for, and a database that restarted — which forgets the
 * setting, as it lives in its memory alone — is told again within one pass.
 * A promotion needs nothing: the promoted volume starts under a new container.
 */
import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { databases, databaseStandbys, type Database, type DatabaseStandby, type DB } from '@ninedeploy/db';
import type { DatabaseStandbyInfo } from '@ninedeploy/schemas';
import { audit } from './audit.js';
import { conflict, type HttpError } from './errors.js';
import { createLogger } from './log.js';
import { assertNoRunningUpgrade } from './databaseUpgrade.js';
import { hostView, volumeSet } from './databaseUpgradeNames.js';
import { decrypt } from './crypto.js';
import { attachDatabaseToServiceBridges, probeDatabaseCredentials, removeVolume, startDatabase, volumeExists, withDatabaseMaintenance } from '../engine/database.js';
import {
  CATCHUP_TIMEOUT_MS, containerRunning, createReplicaVolume, LINK_TIMEOUT_MS, promoteReplica, primaryOffset, pauseWrites, persistDataset, removePrimaryContainer, replicaState, resumeWrites, replicaWrites, replicaWritesNow,
  startReplica, stopAndRemoveStandby, type ReplicaState,
} from '../engine/redisStandby.js';
import { standbyContainerName, standbyVolumeName } from '../engine/standbySpec.js';
import {
  assertStandbyNameFree,
  asRefusal, attachedSlugs, DAY_MS, type FailoverPlan, type FailoverSettings, failoverPlan, failoverSettings, type KeptVolume, keptVolume, keepSynchronous, LIVE_STATUSES, liveStandby, load, loadDatabase, lookAtPrimary, message,
  newestKeptPromotion, newestPromotion, newestStandby, refuse, refusalOf, releaseLeftSynchronous, resetWatch, set, standbyInfo, standbyRefusal, type WatchedContainer,
} from './standbyJournal.js';
// Docker's facts of a container (status, restart count, start time): the reader the PostgreSQL journal's watch uses.
import { containerFacts } from '../engine/postgresStandby.js';

/** The phases of a promotion from the primary's removal on: nothing is asked of the primary any more, and there is no way back but forward. */
const PAST_PRIMARY: ReadonlySet<string> = new Set(['stop-primary', 'promote', 'persist', 'switch']);

/** Where a building or a promoting standby of a Redis or Valkey database is: `rewind` while the previous volume is being brought back. */
export type CachePhase = 'start' | 'rewind' | 'pause' | 'catchup' | 'stop-primary' | 'promote' | 'persist' | 'switch';

/**
 * What the journal needs done. The defaults are the engine's functions
 * ({@link cacheStandbyDeps}); a test brings its own.
 */
export interface CacheStandbyDeps {
  containerRunning(container: string): Promise<boolean>;
  /** What a server says of its replication, or null while it does not answer. */
  replicaState(d: Database, container: string): Promise<ReplicaState | null>;
  /** The primary's replication offset; it throws while the primary does not answer. */
  primaryOffset(d: Database): Promise<number>;
  /** Whether the database's writes wait for a replica now (`min-replicas-to-write`); null while it does not answer. */
  syncState(d: Database): Promise<boolean | null>;
  /** Make the database's writes wait for a replica (`min-replicas-to-write 1`), or for none. */
  setSynchronous(d: Database, on: boolean): Promise<void>;
  /** Whether standby `container` is linked to the database now. */
  standbyStreams(d: Database, container: string): Promise<boolean>;
  /** Whether the primary of an armed standby answers now: the automatic failover's look. */
  primaryAnswers(d: Database): Promise<boolean>;
  /** What Docker says of a container, for the watch of an armed standby's primary: null when it is gone, a throw when Docker does not answer. */
  containerFacts(container: string): Promise<WatchedContainer | null>;
  /** Hold the primary's writes for the handover, and let them go again. */
  pauseWrites(d: Database): Promise<void>;
  resumeWrites(d: Database): Promise<void>;
  /** `REPLICAOF NO ONE`, and the dataset saved on the volume. */
  promote(d: Database, container: string): Promise<void>;
  persist(d: Database, container: string): Promise<void>;
  /** The database's operation locks, held across a build or a promotion. */
  maintenance<T>(d: Database, log: (line: string) => void, op: () => Promise<T>): Promise<T>;
  createVolume(d: Database, standbyId: number, log: (line: string) => void): Promise<void>;
  startReplica(d: Database, standbyId: number, volume: string, log: (line: string) => void): Promise<void>;
  stopStandby(container: string, log: (line: string) => void): Promise<void>;
  removePrimary(d: Database, log: (line: string) => void): Promise<void>;
  start(d: Database, log: (line: string) => void): Promise<void>;
  probe(d: Database): Promise<boolean>;
  attachBridges(d: Database, serviceSlugs: string[], log: (line: string) => void): Promise<void>;
  volumeExists(name: string): Promise<boolean>;
  /** A volume that is the standby's goes: the one its build made, or the previous volume of a promotion once it was brought back. */
  removeVolume(name: string, log: (line: string) => void): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** A node whose agent cannot build this standby says so (an agent too old, or one that cannot be reached): asked before a row is written, and for the page. */
  assertHost?(d: Database): Promise<void>;
}

/**
 * The journal's hands for `d`: the ones given, else the engine's own on the
 * panel host, else the node's (lib/nodeCacheStandby.ts) for a database that
 * lives on a node. Loaded as needed, as the PostgreSQL journal loads its own.
 */
export async function cacheHandsFor(db: DB, d: Pick<Database, 'serverId'>, deps?: CacheStandbyDeps): Promise<CacheStandbyDeps> {
  if (deps) return deps;
  if (d.serverId == null) return cacheStandbyDeps;
  const { nodeCacheStandbyDeps } = await import('./nodeCacheStandby.js');
  return nodeCacheStandbyDeps(db, d as Database);
}

const passwordOf = (d: Database): string => decrypt(d.passwordEncrypted);

/** The journal's hands on the panel host: the engine's functions. */
export const cacheStandbyDeps: CacheStandbyDeps = {
  containerRunning: (container) => containerRunning(container),
  replicaState: (d, container) => replicaState(d.engine, container, passwordOf(d)),
  primaryOffset: (d) => primaryOffset(d.engine, d.containerName!, passwordOf(d)),
  syncState: (d) => replicaWritesNow(d.engine, d.containerName!, passwordOf(d)),
  setSynchronous: (d, on) => replicaWrites(d.engine, d.containerName!, passwordOf(d), on),
  standbyStreams: async (d, container) => (await replicaState(d.engine, container, passwordOf(d)))?.linked === true,
  // The automatic failover's look: a primary whose INFO does not come within the command's time is one that does not answer.
  primaryAnswers: async (d) => {
    try {
      await primaryOffset(d.engine, d.containerName!, passwordOf(d));
      return true;
    } catch {
      return false;
    }
  },
  containerFacts: (container) => containerFacts(container),
  pauseWrites: (d) => pauseWrites(d.engine, d.containerName!, passwordOf(d)),
  resumeWrites: (d) => resumeWrites(d.engine, d.containerName!, passwordOf(d)),
  promote: (d, container) => promoteReplica(d.engine, container, passwordOf(d)),
  persist: (d, container) => persistDataset(d.engine, container, passwordOf(d)),
  maintenance: (d, log, op) => withDatabaseMaintenance(d, log, op),
  createVolume: (d, standbyId, log) => createReplicaVolume(d, standbyId, log),
  startReplica: (d, standbyId, volume, log) => startReplica(d, standbyId, volume, log),
  stopStandby: (container, log) => stopAndRemoveStandby(container, log),
  removePrimary: (d, log) => removePrimaryContainer(d, log),
  start: (d, log) => startDatabase(d, log),
  probe: (d) => probeDatabaseCredentials(d, 45, 2_000),
  attachBridges: (d, slugs, log) => attachDatabaseToServiceBridges(d, slugs, log),
  volumeExists: (name) => volumeExists(name),
  // Resolves only when the volume is gone, as on a node: Docker keeps one that a container still uses.
  removeVolume: async (name, log) => {
    await removeVolume(name, log);
    if (await volumeExists(name)) throw conflict(`Volume ${name} could not be removed: a container may still use it.`);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

const logger = createLogger('database-standby');
const warn = (standbyId: number, what: string, err: unknown): void => logger.warn(`standby #${standbyId}: ${what}: ${err instanceof Error ? err.message : String(err)}`);

const POLL_MS = 500;
/** A build no process owns any more (a restart of the panel leaves no marker): older than this, it is given up. */
const STALE_BUILD_MS = 30 * 60_000;
const STANDBY_DOWN = 'The standby\u2019s container is not running. Remove the standby and create it again.';
const NOT_A_REPLICA = 'The standby does not answer as a replica of the database any more. Remove the standby and create it again.';

const buildsRunning = new Set<number>();
const promotionsRunning = new Set<number>();

/** Whether `check` holds, polled every half a second until `timeoutMs` is over; then it is said what was waited for. */
async function waitUntil(hands: CacheStandbyDeps, check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = hands.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (hands.now() >= deadline) throw new Error(`Timed out: ${what}`);
    await hands.sleep(POLL_MS);
  }
}

/** The lag as the row keeps it: the replica's offset, its distance to the primary's, and whether the link is up. */
const lagOf = (state: ReplicaState) => ({ replayLsn: String(state.replicaOffset), lagBytes: Math.max(0, state.masterOffset - state.replicaOffset), measuredAt: new Date(), streaming: state.linked });

// ── the page ───────────────────────────────────────────────────────────────

/** What the page shows of a Redis or Valkey database's standby: the newest row, why none can be created, why one cannot be promoted with the handover, the volume a promotion left, and why that volume cannot be brought back when it cannot. The shape is a PostgreSQL standby's: the two fields that are PostgreSQL's alone are null. */
export async function cacheStandbyStatus(db: DB, given: Database, deps?: CacheStandbyDeps): Promise<{
  databaseId: number;
  engine: 'redis' | 'valkey';
  standby: DatabaseStandbyInfo | null;
  refusal: { code: string; message: string } | null;
  promoteRefusal: { code: string; message: string } | null;
  failover: FailoverPlan | null;
  previous: KeptVolume | null;
  streamingRefusal: null;
  rewindRefusal: { code: string; message: string } | null;
}> {
  // A node's row keeps its names elsewhere: read in the shape the journal reads (the PostgreSQL journal does the same).
  const d = hostView(given);
  const hands = await cacheHandsFor(db, d, deps);
  const standby = await newestStandby(db, d.id);
  const live = standby && (LIVE_STATUSES as readonly string[]).includes(standby.status) ? standby : null;
  let refusal = standbyRefusal(d);
  // A node's agent that cannot build this standby, or that cannot be reached, is a refusal too: said once for the page, as for a PostgreSQL standby.
  if (!refusal) {
    try {
      await hands.assertHost?.(d);
    } catch (err) {
      refusal = refusalOf(err);
    }
  }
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
  else {
    try {
      if (!(await hands.containerRunning(d.containerName!))) promoteRefusal = refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not replicated will be missing, and its volume keeps it.');
    } catch (err) {
      promoteRefusal = refusalOf(err);
    }
  }
  // The volume the database ran on before its newest promotion, while it is kept: why it cannot be brought back as the standby now, when it cannot.
  const previous = await keptVolume(db, d);
  let rewindRefusal: HttpError | null = null;
  if (previous) {
    if (refusal) rewindRefusal = refusal;
    else if (d.status !== 'running') rewindRefusal = refuse(409, 'standby_not_running', 'The database must be running: the previous volume is started as its replica.');
    else {
      try {
        await assertNoRunningUpgrade(db, d.id);
      } catch (err) {
        rewindRefusal = refusalOf(err);
      }
    }
  }
  return {
    databaseId: d.id,
    engine: d.engine as 'redis' | 'valkey',
    standby: standby ? standbyInfo(standby) : null,
    refusal: refusal ? asRefusal(refusal) : null,
    promoteRefusal: promoteRefusal ? asRefusal(promoteRefusal) : null,
    // A failover in waiting: while an armed standby's primary does not answer, and until the first look after a restart.
    failover: standby?.status === 'ready' && standby.autoFailover ? failoverPlan(standby) : null,
    previous,
    streamingRefusal: null,
    rewindRefusal: rewindRefusal ? asRefusal(rewindRefusal) : null,
  };
}

// ── build ──────────────────────────────────────────────────────────────────

/**
 * Admit a standby for `d`: the journal row is the admission (at most one live
 * standby per database, by a unique index). The build runs in the background.
 * With `rewind`, the standby is the previous volume of the database, the one
 * its newest promotion left and that is still kept — no other volume can be.
 */
export async function createCacheStandby(
  db: DB,
  given: Database,
  actor: number | null,
  log: (line: string) => void,
  deps?: CacheStandbyDeps,
  opts: { rewind?: boolean; autoFailover?: boolean; synchronous?: boolean; settings?: Partial<FailoverSettings>; note?: string } = {},
): Promise<DatabaseStandby> {
  await assertStandbyNameFree(db, given.slug);
  const d = hostView(given);
  const why = standbyRefusal(d);
  if (why) throw why;
  if (d.status !== 'running') throw refuse(409, 'standby_not_running', 'The database must be running to build a standby.');
  await assertNoRunningUpgrade(db, d.id);
  const settings = failoverSettings(opts.settings);
  const hands = await cacheHandsFor(db, d, deps);
  // A node whose agent cannot build this standby says so here, before a row is written.
  await hands.assertHost?.(d);
  let promotion: KeptVolume | null = null;
  if (opts.rewind) {
    promotion = await keptVolume(db, d);
    if (!promotion) throw refuse(409, 'standby_rewind_none', 'There is no previous volume to bring back: the database was not promoted, or that volume was deleted or brought back already.');
    if (!(await hands.volumeExists(promotion.volumeName))) throw refuse(409, 'standby_rewind_volume', `The previous volume ${promotion.volumeName} is no longer on its host.`);
  }
  const [inserted] = await db
    .insert(databaseStandbys)
    .values({
      databaseId: d.id, containerName: standbyContainerName(d.slug), volumeName: promotion?.volumeName ?? '', baseBackup: '', status: 'building',
      phase: promotion ? 'rewind' : 'start', autoFailover: opts.autoFailover === true, synchronous: opts.synchronous === true, ...settings, createdByUserId: actor,
    })
    .returning()
    .catch((err: unknown) => {
      const said = `${message(err)} ${message((err as { cause?: unknown }).cause)}`;
      if (/UNIQUE constraint failed/.test(said)) throw refuse(409, 'standby_exists', 'This database already has a standby: remove it first, or promote it.');
      throw err;
    });
  const standbyId = inserted!.id;
  if (promotion) {
    // The volume is the standby's from here: no longer the one kept until a finalize, which must not delete it under the standby.
    await set(db, promotion.standbyId, { previousVolume: null });
    void audit(db, actor, 'database.standby_rewind', `${d.name}: bringing back ${promotion.volumeName} as the standby`, { databaseId: d.id, standbyId, volume: promotion.volumeName });
  } else {
    // The volume is named once the id is known: unique per standby, so a retry never meets a leftover.
    await set(db, standbyId, { volumeName: standbyVolumeName(d.slug, standbyId) });
    void audit(db, actor, 'database.standby_create', d.name, { databaseId: d.id, standbyId, autoFailover: opts.autoFailover === true, synchronous: opts.synchronous === true });
  }
  void runCacheBuild(db, standbyId, log, deps, opts.note).catch((err: unknown) => warn(standbyId, 'standby build could not run', err));
  return load(db, standbyId);
}

/** Whether a building standby is the previous volume brought back: its build stays in the phase `rewind` until the standby is ready, and a failure or a cut leaves it there. */
const broughtBack = (s: Pick<DatabaseStandby, 'phase'>): boolean => s.phase === 'rewind';

/**
 * Give the newest promotion its kept volume back: a build that was bringing
 * that volume back as a standby failed or was cut, so the volume is the
 * previous one again.
 */
async function keepPreviousVolumeAgain(db: DB, s: Pick<DatabaseStandby, 'databaseId' | 'volumeName'>): Promise<void> {
  const promotion = await newestPromotion(db, s.databaseId);
  // The promotion's own volume is never its previous one.
  if (!promotion || promotion.volumeName === s.volumeName) return;
  await set(db, promotion.id, { previousVolume: s.volumeName });
}

/**
 * Build the standby: its volume (unless it is the previous volume brought
 * back), its container as a replica of the database, and the link waited for.
 * A failure removes the container and a volume the build made, and keeps a
 * volume that is the previous one, giving it back to the promotion.
 */
export async function runCacheBuild(db: DB, standbyId: number, log: (line: string) => void, deps?: CacheStandbyDeps, note?: string): Promise<void> {
  if (buildsRunning.has(standbyId)) return;
  buildsRunning.add(standbyId);
  let volumeCreated = false;
  try {
    const s = await load(db, standbyId);
    const d = await loadDatabase(db, s.databaseId);
    const hands = await cacheHandsFor(db, d, deps);
    const rewinding = broughtBack(s);
    await hands.maintenance(d, log, async () => {
      if (!rewinding) {
        if (await hands.volumeExists(s.volumeName)) throw new Error(`A volume named ${s.volumeName} already exists.`);
        await hands.createVolume(d, standbyId, log);
        volumeCreated = true;
      }
      await hands.startReplica(d, standbyId, s.volumeName, log);
      // The first sync: the primary sends its dataset, then the link is up.
      let state: ReplicaState | null = null;
      await waitUntil(
        hands,
        async () => {
          const seen = await hands.replicaState(d, s.containerName);
          if (!seen) return false;
          state = seen;
          return seen.role === 'slave' && seen.linked && !seen.syncing;
        },
        LINK_TIMEOUT_MS,
        'the standby did not link to the database',
      );
      // `note` is what the journal has to say of a standby built again (the pause of the automatic failover).
      await set(db, standbyId, { status: 'ready', phase: null, readyAt: new Date(), error: note ?? null, ...lagOf(state!) });
      log(`Standby ${s.containerName} is ready, a replica of the database${rewinding ? ` on its previous volume ${s.volumeName}` : ''}.`);
    });
  } catch (err) {
    await failCacheBuild(db, standbyId, log, deps, volumeCreated, `The standby was not built: ${message(err)}`);
    warn(standbyId, 'standby build failed', err);
  } finally {
    buildsRunning.delete(standbyId);
  }
}

/**
 * Mark standby `standbyId` failed with `why`, after a build that failed or was
 * cut: the container goes, and the volume when the build made it
 * (`removeOwnVolume`). A volume that is the previous volume of the database
 * stays and is the promotion's kept one again.
 */
async function failCacheBuild(db: DB, standbyId: number, log: (line: string) => void, deps: CacheStandbyDeps | undefined, removeOwnVolume: boolean, why: string): Promise<void> {
  const s = await load(db, standbyId).catch(() => null);
  if (s) {
    // What cannot be removed now (a node that is away) must not keep the row building: the next standby has a volume of its own.
    await (async () => {
      const hands = await cacheHandsFor(db, await loadDatabase(db, s.databaseId), deps);
      await hands.stopStandby(s.containerName, log);
      if (removeOwnVolume && !broughtBack(s) && s.volumeName && (await hands.volumeExists(s.volumeName))) await hands.removeVolume(s.volumeName, log);
    })().catch((err: unknown) => warn(standbyId, 'could not remove a failed standby', err));
    if (broughtBack(s)) await keepPreviousVolumeAgain(db, s).catch((err: unknown) => warn(standbyId, 'could not give the previous volume back to the promotion', err));
  }
  await set(db, standbyId, { status: 'failed', error: why }).catch(() => undefined);
}

/** The scheduler's look at a ready standby: its lag, and whether its link to the database is up — and, for one whose row says the database's writes wait for it, the database told so while the link is up (and told again after a restart, which forgets it), and told not to while the link is down. */
export async function measureCacheStandby(db: DB, s: DatabaseStandby, deps?: CacheStandbyDeps, log: (line: string) => void = () => undefined): Promise<void> {
  const d = await loadDatabase(db, s.databaseId);
  const hands = await cacheHandsFor(db, d, deps);
  if (!(await hands.containerRunning(s.containerName))) {
    if (s.error !== STANDBY_DOWN) await set(db, s.id, { error: STANDBY_DOWN, lagBytes: null, streaming: false });
    // A standby that is down is linked to nothing: the database must not refuse writes for it (synchronous replication).
    if (s.synchronous) await keepSynchronous(hands, d, false, log);
    return;
  }
  const state = await hands.replicaState(d, s.containerName);
  if (!state || state.role !== 'slave') {
    if (s.error !== NOT_A_REPLICA) await set(db, s.id, { error: NOT_A_REPLICA, lagBytes: null, streaming: false });
    if (s.synchronous) await keepSynchronous(hands, d, false, log);
    return;
  }
  await set(db, s.id, { ...lagOf(state), ...(s.error ? { error: null } : {}) });
  // Synchronous replication: asked what the database holds, and told only when it differs — so a database that restarted (and forgot the setting) is told again within one pass.
  // The row is read again: the switch may have been turned since this pass read it. One that is off is asked after the look at the primary (releaseLeftSynchronous).
  if (s.synchronous) await keepSynchronous(hands, d, state.linked && (await load(db, s.id)).synchronous, log);
}

// ── promote ────────────────────────────────────────────────────────────────

/**
 * Admit a promotion. `planned`: the primary answers, and the handover loses
 * nothing it acknowledged. `unplanned`: the primary must not answer, and what
 * it had not replicated is missing. The rest runs in the background.
 */
export async function promoteCacheStandby(
  db: DB,
  given: Database,
  input: { handover: 'planned' | 'unplanned'; automatic?: string },
  actor: number | null,
  log: (line: string) => void,
  deps?: CacheStandbyDeps,
): Promise<DatabaseStandby> {
  const d = hostView(given);
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is already running.');
    throw conflict('This database has no standby to promote.');
  }
  await assertNoRunningUpgrade(db, d.id);
  const hands = await cacheHandsFor(db, d, deps);
  const running = await hands.containerRunning(d.containerName!);
  if (input.handover === 'planned' && !running) {
    throw refuse(409, 'standby_primary_down', 'The primary does not answer. Promote without the handover to switch anyway; what the primary had not replicated will be missing, and its volume keeps it.');
  }
  // The automatic failover does not ask what the container reads at this moment: one that keeps restarting reads `running` now and then.
  if (input.handover === 'unplanned' && !input.automatic && running) {
    throw refuse(409, 'standby_primary_running', 'The primary still answers. A promotion without the handover would lose what it has not replicated: stop the database first, or promote with the handover.');
  }
  if (!(await hands.containerRunning(s.containerName))) throw refuse(409, 'standby_down', 'The standby\u2019s container is not running; it cannot be promoted. Start the standby again first.');
  const admitted = await db
    .update(databaseStandbys)
    .set({ status: 'promoting', phase: input.handover === 'planned' ? 'pause' : 'promote', handover: input.handover, ...(input.automatic ? { failoverReason: input.automatic } : {}), error: null })
    .where(and(eq(databaseStandbys.id, s.id), eq(databaseStandbys.status, 'ready')))
    .returning({ id: databaseStandbys.id });
  if (!admitted.length) throw conflict('The standby is not ready.');
  resetWatch(s.id);
  void audit(db, actor, input.automatic ? 'database.standby_failover' : 'database.standby_promote', `${d.name}: ${input.automatic ? `automatic failover: ${input.automatic}` : `${input.handover} handover`}`, {
    databaseId: d.id,
    standbyId: s.id,
  });
  void resumeCachePromotion(db, s.id, log, hands);
  return load(db, s.id);
}

/** Run {@link finishCachePromotion} unless this process already runs it. A failure is said on the row and left to the next pass. */
export function resumeCachePromotion(db: DB, standbyId: number, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  if (promotionsRunning.has(standbyId)) return Promise.resolve();
  promotionsRunning.add(standbyId);
  return finishCachePromotion(db, standbyId, log, deps)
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
 * the planned handover lets the primary's writes go and leaves the standby
 * ready; from the removal on (the phases of {@link PAST_PRIMARY}) nothing is
 * asked of the primary, a failure leaves the row `promoting`, and the next
 * pass continues.
 */
export async function finishCachePromotion(db: DB, standbyId: number, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  const first = await loadDatabase(db, (await load(db, standbyId)).databaseId);
  const hands = await cacheHandsFor(db, first, deps);
  await hands.maintenance(first, log, async () => {
    const s = await load(db, standbyId);
    // A pass that read the row before the promotion ended waited for the lock: there is nothing left to do.
    if (s.status !== 'promoting') return;
    let d = await loadDatabase(db, s.databaseId);
    const step = (phase: CachePhase) => set(db, standbyId, { phase });
    // The volume the database ran on before the switch, for the last line: read before the row moves.
    let left: string | null = null;
    const planned = s.handover === 'planned';
    // A run cut after the primary's removal finds no primary to hold or to answer: the row's phase says the handover is over, and the switch goes on.
    const pastPrimary = PAST_PRIMARY.has(s.phase ?? '');

    if (d.volumeName !== s.volumeName) {
      if (planned && !pastPrimary) {
        // Nothing irreversible until the primary is removed: a failure here lets its writes go.
        let failed: unknown = null;
        let held = false;
        try {
          if (!(await hands.containerRunning(d.containerName!))) throw new Error('The primary does not answer.');
          const before = await hands.replicaState(d, s.containerName);
          if (!before || before.role !== 'slave') throw new Error('The standby does not answer as a replica; it cannot be promoted with the handover.');
          await step('pause');
          // For longer than the stop of the primary can take: a held write is never executed, and the pause ends by itself if this process dies.
          // Held from the asking on: an answer that does not come says nothing of whether they are, and letting go what is not held changes nothing.
          held = true;
          await hands.pauseWrites(d);
          await step('catchup');
          await waitUntil(hands, async () => {
            const state = await hands.replicaState(d, s.containerName);
            if (!state?.linked || state.syncing) return false;
            return state.replicaOffset === state.masterOffset && state.masterOffset === (await hands.primaryOffset(d));
          }, CATCHUP_TIMEOUT_MS, 'the standby did not catch up with the primary');
        } catch (err) {
          failed = err;
        }
        if (failed !== null) {
          // A standby that is a master already was promoted by a run that was cut after its `REPLICAOF NO ONE`: the switch goes on.
          if ((await hands.replicaState(d, s.containerName).catch(() => null))?.role === 'master') log(`The standby was promoted already; continuing with the switch (${message(failed)})`);
          else {
            // Held by this run, or by a run that was cut while the row already waited for the catch-up: the primary's writes go whenever it still runs.
            await abandonCachePromotion(db, standbyId, held || s.phase === 'catchup', log, hands, message(failed));
            return;
          }
        }
      }
      await step('stop-primary');
      log(`Stopping the primary ${d.containerName}: its volume is never written again …`);
      await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
      await hands.removePrimary(d, log);
      await step('promote');
      const state = await hands.replicaState(d, s.containerName);
      if (!state) throw new Error('The standby does not answer; it cannot be promoted.');
      // A master already: a run that was cut after its `REPLICAOF NO ONE` continues here.
      if (state.role !== 'master') {
        await hands.promote(d, s.containerName);
        await waitUntil(hands, async () => (await hands.replicaState(d, s.containerName))?.role === 'master', 30_000, 'the standby did not become the primary');
      }
      log(`${s.containerName} was promoted`);
      // Its dataset on its volume before the container goes: what the volume starts from.
      await step('persist');
      await hands.persist(d, s.containerName);
      await step('switch');
      // The volume the database leaves, read before the row moves: the last line names it.
      left = d.volumeName;
      // One transaction: the row's volume (in the column its host keeps), and which volume it left.
      await db.transaction(async (tx) => {
        await tx.update(databases).set(volumeSet(d, s.volumeName)).where(eq(databases.id, d.id));
        await tx.update(databaseStandbys).set({ previousVolume: d.volumeName }).where(eq(databaseStandbys.id, standbyId));
      });
      d = await loadDatabase(db, d.id);
    }

    await step('start');
    // The volume runs under one name only: the promoted container goes before the primary's name comes back.
    await hands.stopStandby(s.containerName, log);
    await hands.start(d, log);
    if (!(await hands.probe(d))) throw new Error('The promoted database did not accept the stored credentials.');
    await hands.attachBridges(d, await attachedSlugs(db, d.id), log);
    await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
    await set(db, standbyId, { status: 'promoted', promotedAt: new Date(), phase: null, lagBytes: null, replayLsn: null, streaming: false, error: null });
    log(`Promotion done: the database runs on ${s.volumeName}; the previous volume ${left} is kept until finalized.`);
    void audit(db, null, 'database.standby_promoted', `${d.name}: now on ${s.volumeName}`, { databaseId: d.id, standbyId });
    // An armed standby means the database is to keep one: a new one is built, and armed. Its build queues on the lock this promotion holds, and starts once the promotion is done.
    if (s.autoFailover) await rebuildCacheAfterPromotion(db, await loadDatabase(db, d.id), s, log, hands);
  });
}

/**
 * A planned handover that failed before the primary was removed: the primary's
 * writes go again if they were held (`held`: by this run, or by one that was
 * cut while they were), and the standby is ready as before, with the reason on
 * its row.
 */
async function abandonCachePromotion(db: DB, standbyId: number, held: boolean, log: (line: string) => void, deps: CacheStandbyDeps, why: string): Promise<void> {
  const s = await load(db, standbyId);
  const d = await loadDatabase(db, s.databaseId);
  log(`The promotion is abandoned: ${why}`);
  if (held) await deps.resumeWrites(d).catch((err: unknown) => log(`Could not let the primary's writes go: ${message(err)}`));
  await db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
  const state = await deps.replicaState(d, s.containerName);
  const note = `${why} (the promotion was abandoned)`;
  if (state?.role === 'slave') {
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

/** Remove a standby that is ready: its container and its volume — the previous volume of a promotion, when the standby is that volume brought back. Nothing else is kept for these engines. */
export async function removeCacheStandby(db: DB, given: Database, actor: number | null, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  const d = hostView(given);
  const s = await liveStandby(db, d.id);
  if (!s || s.status !== 'ready') {
    if (s?.status === 'building') throw refuse(409, 'standby_building', 'The standby is still being built; wait until it is ready.');
    if (s?.status === 'promoting') throw refuse(409, 'database_standby_promoting', 'A promotion of the standby is running; wait until it is done.');
    throw conflict('This database has no standby to remove.');
  }
  const hands = await cacheHandsFor(db, d, deps);
  // Synchronous replication: the database must not refuse writes for a standby that goes. Asked what it holds, whatever the row says (a setting left behind goes too); one that does not answer forgets it when it stops.
  await keepSynchronous(hands, d, false, log);
  await hands.stopStandby(s.containerName, log);
  if (await hands.volumeExists(s.volumeName)) await hands.removeVolume(s.volumeName, log);
  await set(db, s.id, { status: 'removed' });
  resetWatch(s.id);
  void audit(db, actor, 'database.standby_remove', d.name, { databaseId: d.id, standbyId: s.id });
}

/** Delete the volume the database ran on before its newest promotion (the old primary's, with its last RDB). Nothing leads back to it after this. */
export async function finalizeCacheStandby(db: DB, given: Database, actor: number | null, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  const d = hostView(given);
  const s = (await newestKeptPromotion(db, d.id)) ?? (await newestPromotion(db, d.id));
  if (!s) throw conflict('There is no promoted standby to finalize.');
  if (!s.previousVolume || d.volumeName === s.previousVolume) throw conflict('There is no previous volume to delete: it was deleted, or brought back as a standby.');
  const hands = await cacheHandsFor(db, d, deps);
  if (await hands.volumeExists(s.previousVolume)) await hands.removeVolume(s.previousVolume, log);
  await set(db, s.id, { status: 'finalized', finalizedAt: new Date() });
  void audit(db, actor, 'database.standby_finalize', `${d.name}: deleted ${s.previousVolume}`, { databaseId: d.id, standbyId: s.id });
}

// ── after a restart, and the pass of the scheduler ────────────────────────

/**
 * At boot, a row of a Redis or Valkey database's standby that this process
 * left behind: a standby that was being built is removed and marked failed (a
 * volume that was being brought back stays), and a promotion that was running
 * is continued (not awaited: Docker may be slow to answer at boot).
 */
export async function recoverCacheStandby(db: DB, s: DatabaseStandby, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  if (s.status === 'building') {
    // The sweep counts it, and says so once for all.
    await failCacheBuild(db, s.id, log, deps, true, broughtBack(s) ? 'Interrupted by a restart of the panel; the previous volume is kept: bring it back again, or delete it (finalize).' : 'Interrupted by a restart of the panel; create the standby again.');
  } else if (s.status === 'promoting') {
    void resumeCachePromotion(db, s.id, log, deps);
  }
}

/** The scheduler's pass over one row of a Redis or Valkey database's standby: a ready one is measured, a promotion left `promoting` by a failure continues, and a build that belongs to no process any more is given up. */
/**
 * The scheduler's pass over an armed standby: one look at the database (the
 * leaf's watch, as for a PostgreSQL standby), and a promotion without the
 * handover once it has been gone for two minutes or silent for ten, until an
 * admin sets other waits. The replica is promoted where it stands: there is
 * nothing for it to receive any more. What the panel cannot judge, or must
 * not touch, is left alone and the watch starts again.
 */
async function watchCachePrimary(db: DB, s: DatabaseStandby, log: (line: string) => void, hands: CacheStandbyDeps): Promise<void> {
  const d = await loadDatabase(db, s.databaseId);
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
  if ((await lookAtPrimary(db, d, s, log, hands)).since === null) return;
  const plan = failoverPlan(s);
  if (!plan || hands.now() < plan.at.getTime()) return;
  // The standby has to be able to take over; one whose server does not answer is the Doctor's to say (standby_down).
  if (!(await hands.replicaState(d, s.containerName))) return;
  log(`Automatic failover of "${d.name}": ${plan.reason}; the standby is promoted without the handover.`);
  await promoteCacheStandby(db, d, { handover: 'unplanned', automatic: `The primary did not answer: ${plan.reason}.` }, null, log, hands);
}

/**
 * After the promotion of an armed standby: a new standby, a replica of the
 * database as it is now, armed. After three automatic failovers of the
 * database in twenty-four hours (as many as its row says) it is built and
 * left unarmed, with the reason on its row. A refusal is logged and audited;
 * the Doctor says that the database has no standby.
 */
async function rebuildCacheAfterPromotion(db: DB, d: Database, s: DatabaseStandby, log: (line: string) => void, deps: CacheStandbyDeps): Promise<void> {
  const automatic = await db
    .select({ id: databaseStandbys.id })
    .from(databaseStandbys)
    .where(and(eq(databaseStandbys.databaseId, d.id), isNotNull(databaseStandbys.failoverReason), gt(databaseStandbys.promotedAt, new Date(deps.now() - DAY_MS))));
  // The waits are the promoted standby's: they were set for the database, not for one standby.
  const paused = automatic.length >= s.pauseAfter;
  log(paused ? `The database failed over by itself ${automatic.length} times in 24 hours: a standby is built again and left unarmed.` : 'The standby was armed: one is built again, and armed.');
  try {
    await createCacheStandby(db, d, null, log, deps, {
      autoFailover: !paused,
      synchronous: s.synchronous === true,
      settings: { goneAfterMs: s.goneAfterMs, silentAfterMs: s.silentAfterMs, pauseAfter: s.pauseAfter },
      ...(paused ? { note: `The automatic failover is paused: this database failed over by itself ${automatic.length} times in 24 hours. Arm the standby again by hand once the cause is found.` } : {}),
    });
  } catch (err) {
    log(`No standby could be built again: ${message(err)}`);
    void audit(db, null, 'database.standby_rebuild_refused', `${d.name}: ${message(err)}`, { databaseId: d.id });
  }
}

export async function cacheStandbyTick(db: DB, s: DatabaseStandby, log: (line: string) => void, deps?: CacheStandbyDeps): Promise<void> {
  const hands = await cacheHandsFor(db, await loadDatabase(db, s.databaseId), deps);
  if (s.status === 'ready') {
    await measureCacheStandby(db, s, hands, log).catch((err: unknown) => warn(s.id, 'could not measure a standby', err));
    if (s.autoFailover) await watchCachePrimary(db, s, log, hands).catch((err: unknown) => warn(s.id, 'automatic failover: the look at the primary failed', err));
    await releaseLeftSynchronous(db, s.id, hands, log).catch((err: unknown) => warn(s.id, 'could not take back a synchronous setting', err));
  } else if (s.status === 'promoting') void resumeCachePromotion(db, s.id, log, hands);
  else if (s.status === 'building' && !buildsRunning.has(s.id) && hands.now() - s.updatedAt.getTime() > STALE_BUILD_MS) {
    await failCacheBuild(db, s.id, log, hands, true, broughtBack(s) ? 'The build stopped; the previous volume is kept: bring it back again, or delete it (finalize).' : 'The build stopped; create the standby again.').catch((err: unknown) => log(`Could not remove a stale standby build: ${message(err)}`));
  }
}
