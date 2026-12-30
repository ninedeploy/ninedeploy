import { z } from '@oxog/vld';

// ── A standby of a PostgreSQL database (N12) ──────────────────────────────
// Request and response shapes for `/v1/databases/:id/standby`. A standby is a
// second copy of the database beside it, replaying its WAL archive and
// streaming from the primary where its host can; an operator promotes it by
// hand, or arms it to take over by itself when the primary does not come
// back. Server side: apps/server/src/lib/databaseStandby.ts.

export const databaseStandbyStatus = z.enum(['building', 'ready', 'promoting', 'promoted', 'finalized', 'failed', 'removed']);
export type DatabaseStandbyStatus = z.infer<typeof databaseStandbyStatus>;

/** A journal row, as the panel shows it. */
export const databaseStandby = z.object({
  id: z.number().int(),
  databaseId: z.number().int(),
  status: databaseStandbyStatus,
  /** Where a building or a promoting standby is; null otherwise. */
  phase: z.string().nullable(),
  containerName: z.string(),
  volumeName: z.string(),
  /** The base backup of the archive the standby was built from; empty for a standby that is the previous volume brought back (its `volumeName` is that volume's then), and for a standby of a Redis or Valkey database (nothing is copied for it). */
  baseBackup: z.string(),
  /** After a promotion: the volume the database ran on before. Kept until finalized, or until it is brought back as the standby again (POST /v1/databases/:id/standby/rewind); never started again as this database while it is kept. */
  previousVolume: z.string().nullable(),
  /** The standby's replayed position (a WAL location for PostgreSQL, the replication offset for Redis and Valkey), and its distance to the primary's in bytes, as last measured. */
  replayLsn: z.string().nullable(),
  lagBytes: z.number().int().nullable(),
  measuredAt: z.string().nullable(),
  /**
   * Whether the standby was receiving from the primary at the last measure:
   * then a change is on it within a second. For PostgreSQL, false while it
   * replays the archive alone, about a minute behind (on a node whose agent is
   * too old to stream, which the status says, or until a connection that fell
   * back is made again). For Redis and Valkey, false while the link to the
   * primary is down: it connects again by itself.
   */
  streaming: z.boolean(),
  /** How the primary was left at the promotion. */
  handover: z.enum(['planned', 'unplanned']).nullable(),
  /** The panel promotes the standby by itself when the primary does not come back; off until an admin arms it. */
  autoFailover: z.boolean(),
  /** Synchronous replication: the database's writes wait for this standby. For PostgreSQL a commit returns once the standby flushed it; for Redis and Valkey the database refuses writes while the standby is away. */
  synchronous: z.boolean(),
  /** The automatic failover's waits: a primary gone this long hands the database to the standby, and one whose container only does not answer this long. */
  goneAfterSeconds: z.number().int(),
  silentAfterSeconds: z.number().int(),
  /** After this many automatic failovers of the database in 24 hours the standby built again is left unarmed. */
  pauseAfter: z.number().int(),
  /** Set when the panel promoted the standby itself: what it saw of the primary. Null for a promotion by hand. */
  failoverReason: z.string().nullable(),
  /** A fixed message; never PostgreSQL's own log lines. */
  error: z.string().nullable(),
  createdAt: z.string(),
  readyAt: z.string().nullable(),
  promotedAt: z.string().nullable(),
  finalizedAt: z.string().nullable(),
});
export type DatabaseStandbyInfo = z.infer<typeof databaseStandby>;

const refusal = z.object({ code: z.string(), message: z.string() });

/** An armed standby whose primary is gone or silent: when that was first seen, when the standby is promoted unless the primary comes back, and what Docker said of its container. */
export const standbyFailoverPlan = z.object({ since: z.string(), at: z.string(), reason: z.string() });
export type StandbyFailoverPlan = z.infer<typeof standbyFailoverPlan>;

/** The volume the database ran on before its newest promotion, while it is kept (until finalize). */
export const standbyKeptVolume = z.object({
  /** The promotion that kept it. */
  standbyId: z.number().int(),
  volumeName: z.string(),
  promotedAt: z.string().nullable(),
  /** The panel promoted the standby itself (the automatic failover). */
  automatic: z.boolean(),
});
export type StandbyKeptVolume = z.infer<typeof standbyKeptVolume>;

/** GET /v1/databases/:id/standby. */
export const standbyStatus = z.object({
  databaseId: z.number().int(),
  /**
   * The engine of the database the standby is a replica of. The rest reads by
   * it: PostgreSQL's replays a WAL archive and streams; Redis and Valkey
   * replicate by themselves, and their standby is promoted by hand or takes over by the
   * automatic failover, the replica promoted where it stands.
   */
  engine: z.enum(['postgres', 'redis', 'valkey']),
  /** The newest standby, whatever became of it; null when there was none. */
  standby: databaseStandby.nullable(),
  /** Why no standby can be created now (null: one can). */
  refusal: refusal.nullable(),
  /** Why the standby cannot be promoted with the handover now (null: it can). */
  promoteRefusal: refusal.nullable(),
  /** Of an armed standby whose primary does not answer: the failover in waiting. Null while the primary answers, until the first look after a restart of the panel. */
  failover: standbyFailoverPlan.nullable(),
  /** The volume the database ran on before its newest promotion, while it is kept: whatever became of the standbys built since. Null when nothing is kept. */
  previous: standbyKeptVolume.nullable(),
  /** Of a ready standby that does not stream because its node's agent is too old: why, and what makes it stream. Null otherwise, and always for a standby of a Redis or Valkey database. */
  streamingRefusal: refusal.nullable(),
  /**
   * Why the kept previous volume cannot be brought back as the standby now
   * (POST /v1/databases/:id/standby/rewind): a standby that is live, a
   * database that is not running, an upgrade in progress, or a node whose
   * agent is too old for it. Null when it can, and when nothing is kept.
   */
  rewindRefusal: refusal.nullable(),
});
export type StandbyStatus = z.infer<typeof standbyStatus>;

/** The automatic failover's waits, as an admin may set them: seconds (one look of the panel is 30 seconds), and a number of failovers. */
export const standbyWaits = z.object({
  /** A primary that is gone (its container not running, gone, or restarting again and again) this long hands the database to the standby. Two minutes by default. */
  goneAfterSeconds: z.number().int().min(30).max(86_400).optional(),
  /** A primary whose container runs without answering this long does too: it may still be recovering after a crash, or hung. Ten minutes by default, and never less than the other wait. */
  silentAfterSeconds: z.number().int().min(30).max(86_400).optional(),
  /** After this many automatic failovers of the database in 24 hours the standby built again is left unarmed. Three by default. */
  pauseAfter: z.number().int().min(1).max(100).optional(),
});
export type StandbyWaits = z.infer<typeof standbyWaits>;

/** POST /v1/databases/:id/standby. `autoFailover` arms the standby for the automatic failover; it is watched from the moment it is ready. `synchronous` makes the database's writes wait for the standby once it streams. The waits are the standby's from then on. */
export const databaseStandbyCreate = standbyWaits.extend({ autoFailover: z.boolean().default(false), synchronous: z.boolean().default(false) }).strict();
export type DatabaseStandbyCreate = z.infer<typeof databaseStandbyCreate>;

/**
 * PUT /v1/databases/:id/standby: whether the database's standby is armed for the automatic failover, and its waits; at least one of them.
 * A wait that is not given stays as it is. The standby built again after a failover is given the same waits.
 */
export const databaseStandbyAutoFailover = standbyWaits
  .extend({ autoFailover: z.boolean().optional(), synchronous: z.boolean().optional() })
  .strict()
  .refine((o) => Object.values(o).some((v) => v !== undefined), 'Give at least one of autoFailover, synchronous, goneAfterSeconds, silentAfterSeconds and pauseAfter.')
  .refine(
    (o) => o.goneAfterSeconds === undefined || o.silentAfterSeconds === undefined || o.silentAfterSeconds >= o.goneAfterSeconds,
    'The wait for a primary that only does not answer must not be shorter than the wait for a gone one.',
  );
export type DatabaseStandbyAutoFailover = z.infer<typeof databaseStandbyAutoFailover>;

/** The waits in milliseconds, as the journal keeps them. */
export const standbyWaitsMs = standbyWaits.transform((w) => ({
  ...(w.goneAfterSeconds === undefined ? {} : { goneAfterMs: w.goneAfterSeconds * 1000 }),
  ...(w.silentAfterSeconds === undefined ? {} : { silentAfterMs: w.silentAfterSeconds * 1000 }),
  ...(w.pauseAfter === undefined ? {} : { pauseAfter: w.pauseAfter }),
}));

/**
 * POST /v1/databases/:id/standby/promote. `planned` (the default): the primary
 * answers, is made read-only, and nothing committed is lost. `unplanned`: the
 * primary does not answer, and what it had not archived (up to a minute of
 * commits) is missing.
 */
export const databaseStandbyPromote = z.object({ handover: z.enum(['planned', 'unplanned']).default('planned') }).strict();
export type DatabaseStandbyPromote = z.infer<typeof databaseStandbyPromote>;
