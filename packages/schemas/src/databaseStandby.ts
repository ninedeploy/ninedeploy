import { z } from 'zod';

// ── A standby of a PostgreSQL database (N12) ──────────────────────────────
// Request and response shapes for `/v1/databases/:id/standby`. A standby is a
// second copy of the database on the panel host, replaying its WAL archive;
// an operator promotes it by hand, or arms it to take over by itself when the
// primary does not come back. Server side:
// apps/server/src/lib/databaseStandby.ts.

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
  /** The base backup of the archive the standby was built from. */
  baseBackup: z.string(),
  /** After a promotion: the volume the database ran on before. Kept until finalized; never started again as this database. */
  previousVolume: z.string().nullable(),
  /** The standby's replayed LSN, and its distance to the primary in bytes, as last measured. */
  replayLsn: z.string().nullable(),
  lagBytes: z.number().int().nullable(),
  measuredAt: z.string().nullable(),
  /** How the primary was left at the promotion. */
  handover: z.enum(['planned', 'unplanned']).nullable(),
  /** The panel promotes the standby by itself when the primary does not come back; off until an admin arms it. */
  autoFailover: z.boolean(),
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
  /** The newest standby, whatever became of it; null when there was none. */
  standby: databaseStandby.nullable(),
  /** Why no standby can be created now (null: one can). */
  refusal: refusal.nullable(),
  /** Why the standby cannot be promoted with the handover now (null: it can). */
  promoteRefusal: refusal.nullable(),
  /** Of an armed standby whose primary does not answer: the failover in waiting. Null while the primary answers, and until the first look after a restart of the panel. */
  failover: standbyFailoverPlan.nullable(),
  /** The volume the database ran on before its newest promotion, while it is kept: whatever became of the standbys built since. Null when nothing is kept. */
  previous: standbyKeptVolume.nullable(),
});
export type StandbyStatus = z.infer<typeof standbyStatus>;

/** POST /v1/databases/:id/standby. `autoFailover` arms the standby for the automatic failover; it is watched from the moment it is ready. */
export const databaseStandbyCreate = z.object({ autoFailover: z.boolean().default(false) }).strict();
export type DatabaseStandbyCreate = z.infer<typeof databaseStandbyCreate>;

/** PUT /v1/databases/:id/standby: arm or disarm the automatic failover of the database's standby. */
export const databaseStandbyAutoFailover = z.object({ autoFailover: z.boolean() }).strict();
export type DatabaseStandbyAutoFailover = z.infer<typeof databaseStandbyAutoFailover>;

/**
 * POST /v1/databases/:id/standby/promote. `planned` (the default): the primary
 * answers, is made read-only, and nothing committed is lost. `unplanned`: the
 * primary does not answer, and what it had not archived (up to a minute of
 * commits) is missing.
 */
export const databaseStandbyPromote = z.object({ handover: z.enum(['planned', 'unplanned']).default('planned') }).strict();
export type DatabaseStandbyPromote = z.infer<typeof databaseStandbyPromote>;
