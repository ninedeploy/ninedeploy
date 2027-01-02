/**
 * N12: the part of a standby's journal that is the same for every engine —
 * its row, its statuses, what the page shows of a row, why none can be
 * created, and the watch of an armed standby's primary (the automatic
 * failover), which is the same for every engine. A leaf: the journals (lib/databaseStandby.ts for PostgreSQL,
 * lib/cacheStandby.ts for Redis and Valkey) and what they hand out to the
 * rest of the server import it, and it imports neither.
 */
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { databaseAttachments, databases, databaseStandbys, services, type Database, type DatabaseStandby, type DB } from '@ninedeploy/db';
import type { DatabaseStandbyInfo } from '@ninedeploy/schemas';
import { conflict, HttpError } from './errors.js';
import { audit } from './audit.js';
import { hostView } from './databaseUpgradeNames.js';
import { isReplicaEngine } from '../engine/redisStandby.js';

export const LIVE_STATUSES = ['building', 'ready', 'promoting'] as const;

export const refuse = (status: 409 | 422, code: string, message: string): HttpError => new HttpError(status, code, message);
export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ── rows ───────────────────────────────────────────────────────────────────

export async function load(db: DB, standbyId: number): Promise<DatabaseStandby> {
  const row = await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, standbyId) });
  if (!row) throw conflict('The standby is gone.');
  return row;
}

/** A database row as the journals read it: a node's names where they expect them (lib/databaseUpgradeNames.ts `hostView`). Never written back in this shape. */
export async function loadDatabase(db: DB, id: number): Promise<Database> {
  const row = await db.query.databases.findFirst({ where: eq(databases.id, id) });
  if (!row) throw conflict('The database is gone.');
  return hostView(row);
}

export async function set(db: DB, standbyId: number, values: Partial<typeof databaseStandbys.$inferInsert>): Promise<void> {
  await db.update(databaseStandbys).set(values).where(eq(databaseStandbys.id, standbyId));
}

/** The standby of a database that is live (being built, ready or promoting), or null. */
export async function liveStandby(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: and(eq(databaseStandbys.databaseId, databaseId), inArray(databaseStandbys.status, [...LIVE_STATUSES])) })) ?? null;
}

/**
 * A database named `<x>-standby` and the standby of `<x>` have one container
 * name, and whichever starts later removes the other by it. The name is
 * derived on a node's agent too, so it stays; no new database may take one,
 * whoever asks and whether or not there is a standby now. One from before this
 * rule keeps its name, and no standby is built over it.
 */
export async function assertNotStandbyName(db: DB, slug: string): Promise<void> {
  if (!slug.endsWith('-standby') || (await db.query.databases.findFirst({ where: eq(databases.slug, slug) }))) return;
  throw new HttpError(422, 'database_name_reserved', 'A name that ends in "standby" is kept for the standbys of databases; pick another name.');
}
export async function assertStandbyNameFree(db: DB, slug: string): Promise<void> {
  if (await db.query.databases.findFirst({ where: eq(databases.slug, `${slug}-standby`) })) throw new HttpError(409, 'standby_name_taken', 'A database on this panel already runs under the name the standby of this one would take, so none can be built.');
}

export const asRefusal = (e: HttpError): { code: string; message: string } => ({ code: e.code ?? 'conflict', message: e.message });
/** A failure as the page shows it: the server's own refusal, or a conflict that says what went wrong. */
export const refusalOf = (err: unknown): HttpError => (err instanceof HttpError ? err : conflict(message(err)));

/** The newest standby row of a database, whatever its status: what the page shows. */
export async function newestStandby(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.databaseId, databaseId), orderBy: [desc(databaseStandbys.id)] })) ?? null;
}

/** The newest promotion of a database (a row still `promoted`, so not finalized), whatever became of the standbys built since. */
export async function newestPromotion(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: and(eq(databaseStandbys.databaseId, databaseId), eq(databaseStandbys.status, 'promoted')), orderBy: [desc(databaseStandbys.id)] })) ?? null;
}

/** The newest promotion whose previous volume is still kept: once that of the newest one is brought back or deleted, an older one is next. Null when none is kept. */
export async function newestKeptPromotion(db: DB, databaseId: number): Promise<DatabaseStandby | null> {
  return (await db.query.databaseStandbys.findFirst({ where: and(eq(databaseStandbys.databaseId, databaseId), eq(databaseStandbys.status, 'promoted'), isNotNull(databaseStandbys.previousVolume)), orderBy: [desc(databaseStandbys.id)] })) ?? null;
}

/** The volume the database ran on before the newest promotion that still keeps one. */
export interface KeptVolume {
  standbyId: number;
  volumeName: string;
  promotedAt: Date | null;
  /** The panel promoted the standby itself (the automatic failover). */
  automatic: boolean;
}

export async function keptVolume(db: DB, d: Pick<Database, 'id' | 'slug' | 'volumeName' | 'nodeVolumeName'>): Promise<KeptVolume | null> {
  const s = await newestKeptPromotion(db, d.id);
  // The volume the row names, whichever column keeps it.
  const current = d.volumeName ?? d.nodeVolumeName ?? `nd-db-${d.slug}-data`;
  if (!s?.previousVolume || s.previousVolume === current) return null;
  return { standbyId: s.id, volumeName: s.previousVolume, promotedAt: s.promotedAt, automatic: !!s.failoverReason };
}

/** Why a standby cannot be created for `d`, as a refusal; null when it can. PostgreSQL needs point-in-time recovery; Redis and Valkey replicate by themselves, on the panel host or on their node. (A node's agent is asked by the journal's hands, `assertHost`.) */
export function standbyRefusal(d: Database): HttpError | null {
  const row = hostView(d);
  if (d.engine !== 'postgres' && !isReplicaEngine(d.engine)) return refuse(422, 'standby_engine', 'A standby is offered for PostgreSQL, Redis and Valkey databases.');
  if (d.previewCopyOf != null || d.previewServiceId != null) {
    return refuse(409, 'standby_preview', d.engine === 'postgres' ? "A preview's database copy does not archive its WAL, so it has nothing to replay." : "A preview's database copy keeps no standby.");
  }
  if (d.engine === 'postgres') {
    if (!d.pitrEnabled) return refuse(409, 'standby_pitr', 'Turn on point-in-time recovery first: the standby replays the database\u2019s WAL archive.');
  }
  if (!row.containerName || !row.volumeName) return refuse(409, 'standby_unmanaged', 'This database has no container or volume.');
  return null;
}

/** A standby row as the API shows it: the waits in seconds, and none of the journal's own columns. */
export function standbyInfo(s: DatabaseStandby): DatabaseStandbyInfo {
  const { goneAfterMs, silentAfterMs, ...row } = s;
  // The dates become strings on the wire, as the type says.
  return { ...row, goneAfterSeconds: goneAfterMs / 1000, silentAfterSeconds: silentAfterMs / 1000 } as unknown as DatabaseStandbyInfo;
}

/** The slugs of the services attached to a database: whose bridges a promoted volume must be put on. */
export const attachedSlugs = async (db: DB, databaseId: number): Promise<string[]> => {
  const rows = await db
    .select({ slug: services.slug })
    .from(databaseAttachments)
    .innerJoin(services, eq(services.id, databaseAttachments.serviceId))
    .where(eq(databaseAttachments.databaseId, databaseId));
  return rows.map((r) => r.slug);
};

// ── synchronous replication ─────────────────────────────────────────────────

/**
 * Synchronous replication (N12, opt-in per standby): with `synchronous` on
 * its row, the database's writes wait for the standby while the standby
 * streams. A PostgreSQL commit returns once the standby flushed it (about
 * three milliseconds more; measured on postgres:18.7); a Redis or Valkey
 * database refuses a write while its replica is away or more than ten seconds
 * behind (measured on redis 8.8.4 and valkey 9.1.4). A standby that does not
 * stream is not waited for: the measure of the pass tells the database so
 * within one pass, and tells it again when the standby streams. Measured too:
 * a PostgreSQL commit waits for ever while no standby is connected, and
 * `statement_timeout` does not cut the wait; the setting survives a restart
 * of the primary, where the one of Redis and Valkey is forgotten by one.
 */
export interface SyncHands {
  /** Whether the database's writes wait for a standby now; null while it does not answer. */
  syncState(d: Database): Promise<boolean | null>;
  /** Make the database's writes wait for a standby, or for none; a database that does not answer throws. */
  setSynchronous(d: Database, on: boolean): Promise<void>;
  /** Whether standby `container` streams from the database now (its link is up). */
  standbyStreams(d: Database, container: string): Promise<boolean>;
}

/**
 * Make the database agree with `want`: asked what it holds, and told when it
 * differs. Answers whether it agrees; false when it does not answer — nothing
 * is told then, and the next measure asks again.
 */
export async function keepSynchronous(hands: SyncHands, d: Database, want: boolean, log: (line: string) => void): Promise<boolean> {
  const holds = await hands.syncState(d).catch(() => null);
  if (holds === null) return false;
  if (holds === want) return true;
  await hands.setSynchronous(d, want);
  log(want ? `The writes of "${d.name}" wait for its standby from now on (synchronous replication).` : `The writes of "${d.name}" no longer wait for its standby.`);
  return true;
}

/**
 * Take back what a cut left in the database of a standby whose switch is off.
 * Run after the look at the primary, and never on one that look found silent:
 * a hung server lets the ask wait out the command's whole time, and that time
 * is the failover's.
 */
export async function releaseLeftSynchronous(db: DB, standbyId: number, hands: SyncHands, log: (line: string) => void): Promise<void> {
  if (watches.get(standbyId)?.since != null) return;
  const s = await load(db, standbyId);
  if (s.status !== 'ready' || s.synchronous) return;
  await keepSynchronous(hands, await loadDatabase(db, s.databaseId), false, log);
}

// ── the automatic failover: the waits, and the watch of a primary ──────────

/** How long a primary must be gone (its container not running, gone, or restarting again and again) before an armed standby takes over, until an admin sets another wait. */
export const FAILOVER_GRACE_MS = 2 * 60_000;
/** As long for a primary whose container runs and does not answer, until an admin sets another wait: it may still be recovering after a crash, or hung. */
export const SILENT_GRACE_MS = 10 * 60_000;
/** A container the restart policy started again this many times since its server last answered is not coming back by itself. */
const RESTARTS_OF_A_CRASH_LOOP = 2;
/** What Docker calls a container that does not run its process. `paused` is not among them: a paused primary is alive, only silent. */
const NOT_RUNNING = new Set(['created', 'restarting', 'removing', 'exited', 'dead']);
/** What Docker calls a container that was stopped and stays so: the panel starts it again itself (the restart policy does not after a stop by hand). */
const STOPPED = new Set(['created', 'exited', 'dead']);
/** After this many automatic failovers of one database in a day the standby built again is left unarmed, until an admin sets another number. */
export const FAILOVERS_A_DAY = 3;
export const DAY_MS = 24 * 60 * 60_000;
const MIN_WAIT_MS = 30_000;
const MAX_WAIT_MS = 24 * 60 * 60_000;
const MIN_PAUSE_AFTER = 1;
const MAX_PAUSE_AFTER = 100;

/** The automatic failover's waits, as a standby row keeps them. */
export interface FailoverSettings {
  goneAfterMs: number;
  silentAfterMs: number;
  pauseAfter: number;
}

/** What an admin may set: the waits, whether the standby is armed, and whether the database's writes wait for it (synchronous replication). */
export type FailoverPatch = Partial<FailoverSettings> & { autoFailover?: boolean; synchronous?: boolean };

/**
 * The waits to write for a standby: the ones given, the row's ones for the
 * rest, and the defaults for a new row. A primary that only does not answer
 * is never given less time than a gone one: it may still be recovering.
 */
export function failoverSettings(given: Partial<FailoverSettings> = {}, current: Partial<FailoverSettings> = {}): FailoverSettings {
  const wait = (name: 'goneAfterMs' | 'silentAfterMs', label: string, fallback: number): number => {
    const ms = given[name] ?? current[name] ?? fallback;
    if (!Number.isInteger(ms) || ms < MIN_WAIT_MS || ms > MAX_WAIT_MS) {
      throw refuse(422, 'standby_wait', `The wait for a primary that is ${label} must be from 30 seconds to 24 hours.`);
    }
    return ms;
  };
  const pauseAfter = given.pauseAfter ?? current.pauseAfter ?? FAILOVERS_A_DAY;
  if (!Number.isInteger(pauseAfter) || pauseAfter < MIN_PAUSE_AFTER || pauseAfter > MAX_PAUSE_AFTER) {
    throw refuse(422, 'standby_pause_after', `The number of automatic failovers a day after which the standby built again is left unarmed must be from ${MIN_PAUSE_AFTER} to ${MAX_PAUSE_AFTER}.`);
  }
  const settings: FailoverSettings = { goneAfterMs: wait('goneAfterMs', 'gone', FAILOVER_GRACE_MS), silentAfterMs: wait('silentAfterMs', 'only silent', SILENT_GRACE_MS), pauseAfter };
  if (settings.silentAfterMs < settings.goneAfterMs) {
    throw refuse(422, 'standby_wait', 'The wait for a primary that only does not answer must not be shorter than the wait for a gone one.');
  }
  return settings;
}

/** What one look made of the primary of an armed standby. */
export type PrimarySeen = 'up' | 'unjudged' | 'gone' | 'silent';

/** An armed standby whose primary is gone or silent: since when, and when the standby is promoted unless the primary comes back. */
export interface FailoverPlan {
  since: Date;
  at: Date;
  /** What Docker said of the primary's container (a fixed message). */
  reason: string;
}

/** What the watch asks Docker of a container. */
export interface WatchedContainer {
  status: string;
  restartCount: number;
  startedAt: string;
}

/**
 * What the watch of an armed standby's primary needs done. Each journal
 * brings its own: how a primary of its engine is asked, and the database's
 * locks and start.
 */
export interface WatchHands {
  /** Whether the primary answers now; false when it does not, whatever the reason. */
  primaryAnswers(d: Database): Promise<boolean>;
  /** What Docker says of a container; null when it is gone. It throws when Docker itself does not answer. */
  containerFacts(container: string): Promise<WatchedContainer | null>;
  /** The database's operation locks, held while it is started again. */
  maintenance<T>(d: Database, log: (line: string) => void, op: () => Promise<T>): Promise<T>;
  start(d: Database, log: (line: string) => void): Promise<void>;
  now(): number;
}

/**
 * What has been seen of the primary of each armed standby. In memory on
 * purpose (docs/RESTART_STATE.md): a restart of the panel starts the
 * observation again, so a primary that is only recovering after the host came
 * back is never failed over from on what was seen before.
 */
interface Watch {
  /** When this run of looks began that found the primary gone or silent; null while it answers. */
  since: number | null;
  /** Its container at the previous look: another start time means a start since then. */
  last: WatchedContainer | null;
  /** Starts since the primary last answered (the policy's; a start by hand counts once). */
  restarts: number;
  /** The panel started the primary again in this run: once is enough. */
  restarted: boolean;
  seen: 'gone' | 'silent' | null;
  reason: string;
}

const watches = new Map<number, Watch>();

/** Forget what was seen of a standby's primary: it was disarmed, removed or promoted, or a wait no longer counts. */
export const resetWatch = (standbyId: number): void => {
  watches.delete(standbyId);
};

/** Nothing is trusted from a previous process: at boot. */
export const resetWatches = (): void => {
  watches.clear();
};

/** What the page shows of a failover in waiting: null while the primary answers, and until the first look after a restart. */
export function failoverPlan(s: Pick<DatabaseStandby, 'id' | 'goneAfterMs' | 'silentAfterMs'>): FailoverPlan | null {
  const w = watches.get(s.id);
  if (!w?.since || !w.seen) return null;
  // The row's waits as they are now: one shortened while a failover is waiting brings it forward.
  return { since: new Date(w.since), at: new Date(w.since + (w.seen === 'gone' ? s.goneAfterMs : s.silentAfterMs)), reason: w.reason };
}

/**
 * One look at the primary of an armed standby, the same for every engine. It
 * answers: the watch starts again. It does not: what Docker says of its
 * container decides whether it is gone or only silent, and since when. A
 * container that was stopped is started again, once in a run: the restart
 * policy does not after a stop by hand (`docker kill`, `docker stop`), and a
 * primary that comes back loses nothing. Docker itself not answering ends the
 * watch: nothing is known.
 *
 * Measured on the images (PostgreSQL 18 on November 28, Redis 8.8 on December
 * 1, 2026): a server that cannot start again reads `running` now and then
 * between its restarts, so its status alone cannot tell a crash loop; the
 * restart count reaches two within half a second.
 */
export async function lookAtPrimary(
  db: DB,
  d: Database,
  s: Pick<DatabaseStandby, 'id'>,
  log: (line: string) => void,
  hands: WatchHands,
): Promise<{ seen: PrimarySeen; since: number | null }> {
  const w: Watch = watches.get(s.id) ?? { since: null, last: null, restarts: 0, restarted: false, seen: null, reason: '' };
  watches.set(s.id, w);
  let answered = false;
  try {
    answered = await hands.primaryAnswers(d);
  } catch {
    /* it does not answer */
  }
  if (watches.get(s.id) !== w) return { seen: 'unjudged', since: null };
  let facts: WatchedContainer | null;
  try {
    facts = await hands.containerFacts(d.containerName!);
  } catch {
    if (watches.get(s.id) === w) resetWatch(s.id);
    return { seen: 'unjudged', since: null };
  }
  if (watches.get(s.id) !== w) return { seen: 'unjudged', since: null };
  if (answered) {
    watches.set(s.id, { since: null, last: facts, restarts: 0, restarted: false, seen: null, reason: '' });
    return { seen: 'up', since: null };
  }
  if (w.last && facts && facts.startedAt !== w.last.startedAt) {
    // Started again since the last look. A count that went down is a start by hand: the count is reset then.
    w.restarts += facts.restartCount >= w.last.restartCount ? facts.restartCount - w.last.restartCount : 1;
  }
  w.last = facts;
  w.since ??= hands.now();
  // Stopped or gone (removed by hand, or with a daemon that lost it): the row says the database runs, and its volume is there.
  if ((!facts || STOPPED.has(facts.status)) && !w.restarted) {
    w.restarted = true;
    log(`The primary ${d.containerName} of "${d.name}" does not answer and its container is ${facts ? facts.status : 'gone'}: it is started again, its standby being armed.`);
    try {
      // Under the database's locks: a backup, a restore or a change of point-in-time recovery that is busy with it is not raced.
      let restarted = false;
      await hands.maintenance(d, log, async () => {
        if (watches.get(s.id) !== w) return;
        await hands.start(d, log);
        restarted = true;
      });
      if (restarted) void audit(db, null, 'database.standby_primary_restart', d.name, { databaseId: d.id, standbyId: s.id, state: facts ? facts.status : 'gone' });
    } catch (err) {
      log(`The primary was not started again: ${message(err)}.`);
    }
    if (watches.get(s.id) !== w) return { seen: 'unjudged', since: null };
  }
  const gone = !facts || NOT_RUNNING.has(facts.status) || w.restarts >= RESTARTS_OF_A_CRASH_LOOP;
  w.seen = gone ? 'gone' : 'silent';
  w.reason = !facts
    ? 'its container is gone'
    : NOT_RUNNING.has(facts.status)
      ? `its container is ${facts.status}`
      : gone
        ? `its container restarted ${w.restarts} times since it last answered`
        : w.restarts
          ? 'it was started again and does not answer'
          : 'it does not answer';
  return { seen: w.seen, since: w.since };
}
