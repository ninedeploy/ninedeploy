import { z } from 'zod';

// ── A standby of a PostgreSQL database (N12) ──────────────────────────────
// Request and response shapes for `/v1/databases/:id/standby`. A standby is a
// second copy of the database on the panel host, replaying its WAL archive;
// an operator promotes it by hand. Server side:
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
  /** A fixed message; never PostgreSQL's own log lines. */
  error: z.string().nullable(),
  createdAt: z.string(),
  readyAt: z.string().nullable(),
  promotedAt: z.string().nullable(),
  finalizedAt: z.string().nullable(),
});
export type DatabaseStandbyInfo = z.infer<typeof databaseStandby>;

const refusal = z.object({ code: z.string(), message: z.string() });

/** GET /v1/databases/:id/standby. */
export const standbyStatus = z.object({
  databaseId: z.number().int(),
  /** The newest standby, whatever became of it; null when there was none. */
  standby: databaseStandby.nullable(),
  /** Why no standby can be created now (null: one can). */
  refusal: refusal.nullable(),
  /** Why the standby cannot be promoted with the handover now (null: it can). */
  promoteRefusal: refusal.nullable(),
});
export type StandbyStatus = z.infer<typeof standbyStatus>;

/**
 * POST /v1/databases/:id/standby/promote. `planned` (the default): the primary
 * answers, is made read-only, and nothing committed is lost. `unplanned`: the
 * primary does not answer, and what it had not archived (up to a minute of
 * commits) is missing.
 */
export const databaseStandbyPromote = z.object({ handover: z.enum(['planned', 'unplanned']).default('planned') }).strict();
export type DatabaseStandbyPromote = z.infer<typeof databaseStandbyPromote>;
