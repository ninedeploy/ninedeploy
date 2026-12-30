import { z } from '@oxog/vld';

// ── Per-database backup policy (0.12) ──────────────────────────────────────
/** Bounds for both retention counts. At least one dump is always kept, so a
 *  policy can never prune a database's last good backup. */
export const BACKUP_RETAIN_MIN = 1;
export const BACKUP_RETAIN_MAX = 365;
/** What a database WITHOUT a policy gets: the built-in schedule. */
export const DEFAULT_BACKUP_RETAIN_COUNT = 7;

const retain = z.number().int().min(BACKUP_RETAIN_MIN).max(BACKUP_RETAIN_MAX);

/**
 * PUT /v1/databases/:id/backup-policy — the whole policy (PUT replaces).
 * The cron expression is validated with croner (5-part) at the route, the
 * same rule scheduled jobs use; the schema package has no cron dependency.
 */
export const backupPolicyInput = z
  .object({
    enabled: z.boolean().default(true),
    cron: z.string().trim().min(1).max(120),
    retainCount: retain,
    /** Remote copies kept; null/omitted = the remote copies of the newest `retainCount` dumps. */
    retainRemoteCount: retain.nullable().optional().transform((v) => v ?? null),
    /** A `backup_destinations` id; null/omitted = the active destination. */
    destinationId: z.number().int().positive().nullable().optional().transform((v) => v ?? null),
    /** true = keep this database's scheduled dumps on the panel host only. */
    localOnly: z.boolean().optional().transform((v) => v ?? false),
  })
  .refine((p) => !(p.localOnly && p.destinationId != null), {
    message: 'localOnly and destinationId are mutually exclusive',
    path: ['destinationId'],
  })
  .refine((p) => !(p.localOnly && p.retainRemoteCount != null), {
    message: 'retainRemoteCount has no effect on a local-only policy',
    path: ['retainRemoteCount'],
  });
export type BackupPolicyInput = z.input<typeof backupPolicyInput>;

/** GET/PUT response. `configured: false` = no policy row: the built-in
 *  schedule (daily, 7 kept, active destination) applies and `cron` is null. */
export const backupPolicy = z.object({
  databaseId: z.number().int(),
  configured: z.boolean(),
  enabled: z.boolean(),
  cron: z.string().nullable(),
  retainCount: z.number().int(),
  retainRemoteCount: z.number().int().nullable(),
  destinationId: z.number().int().nullable(),
  localOnly: z.boolean(),
  /** Next scheduled run for a configured, enabled policy (ISO); null otherwise. */
  nextRunAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type BackupPolicy = z.infer<typeof backupPolicy>;

// ── Backup replica destinations (G3.3) ────────────────────────────────────
/** At most this many replica destinations per database. */
export const BACKUP_REPLICAS_MAX = 3;

export const backupReplica = z
  .object({
    destinationId: z.number().int().positive(),
    /** Copies kept at this destination, newest first. */
    retainCount: retain,
  })
  .strict();
export type BackupReplica = z.infer<typeof backupReplica>;

/** PUT /v1/databases/:id/backup-replicas — the whole list (PUT replaces; [] turns replicas off). */
export const backupReplicasInput = z
  .object({ replicas: z.array(backupReplica).max(BACKUP_REPLICAS_MAX) })
  .strict()
  .refine((v) => new Set(v.replicas.map((r) => r.destinationId)).size === v.replicas.length, {
    message: 'Each destination may appear once',
    path: ['replicas'],
  });
export type BackupReplicasInput = z.infer<typeof backupReplicasInput>;

export interface BackupReplicaView extends BackupReplica {
  /** Copies held there now, and the newest one. */
  copies: number;
  lastCopyAt: string | null;
  /** The last upload or prune error, until the next success. */
  lastError: string | null;
}

export interface BackupReplicasView {
  databaseId: number;
  replicas: BackupReplicaView[];
}
