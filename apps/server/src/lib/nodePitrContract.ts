/**
 * Shared, closed operands for node archive operations. No S3 credentials or
 * caller argv anywhere, and no passwords in `db.pitr`; `db.pitr.recover`
 * carries one, the new database's own, inside the sealed envelope.
 */
import { z } from '@oxog/vld';
import type { Database } from '@ninedeploy/db';
import { pitrArchiveVolume } from '../engine/pitrArchive.js';

export const NODE_PITR_CAPABILITY = 'db.pitr.archive' as const;
export const NODE_PITR_REPLY = 'ND-PITR ';
export const NODE_PITR_RECOVER_CAPABILITY = 'db.pitr.recover' as const;
export const NODE_PITR_RECOVER_FEATURE = 'recover a PostgreSQL database to a point in time on a node';
const singleLine = (value: string) => ![...value].some((c) => [0, 10, 13].includes(c.charCodeAt(0)));
const segment = z.string().regex(/^[0-9A-F]{24}$/);
/** A base backup's label, as the archive names it (`nd-20261128T110000000Z`). */
const label = z.string().regex(/^nd-[0-9TZ]{16,24}$/);
export const nodePitrIdentity = z.object({
  databaseId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  container: z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/),
  volume: z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/),
  /** A release of the official image, or the name of the pgvector one (engine/database.ts `ENGINES.postgres.image`). */
  version: z.string().max(64).regex(/^(?:\d+(?:\.\d+)*(?:-(?:alpine[0-9.]*|bookworm|bullseye|trixie))?|vector|pgvector)$/),
  username: z.string().min(1).max(100).refine(singleLine, 'Expected a single-line PostgreSQL identifier'),
  dbName: z.string().min(1).max(100).refine(singleLine, 'Expected a single-line PostgreSQL identifier'),
  /**
   * N12: the archive of a database that was promoted from a standby is not
   * `<volume>-wal` — it stays where its primary wrote it — so its row names
   * it. Sent only then: an agent older than N12 accepts no such field, and a
   * standby on a node needs the new one.
   */
  archive: z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/).optional(),
}).strict();
export type NodePitrIdentity = z.infer<typeof nodePitrIdentity>;
export const nodePitrRequest = z.object({
  database: nodePitrIdentity,
  action: z.enum(['prepare', 'verify', 'preflight', 'archiveExists', 'inventory', 'archiver', 'baseBackup', 'prune', 'removeArchive']),
  retentionDays: z.number().int().min(1).max(35).optional(),
  /** N12: the base backups a live standby still replays from. Retention keeps them, and the WAL after them. */
  keepBases: z.array(label).max(64).optional(),
}).strict()
  .refine((v) => v.action === 'prune' ? v.retentionDays !== undefined : v.retentionDays === undefined, 'retentionDays is required only for prune')
  .refine((v) => v.action === 'prune' || v.keepBases === undefined, 'keepBases is given only with prune');
/** O1: the new database a recovery writes, by its row: the agent binds the volume to it by these labels before anything touches the volume. */
const recoveryTarget = z.object({
  databaseId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  container: z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/),
  volume: z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/),
}).strict();
export type NodePitrRecoveryTarget = z.infer<typeof recoveryTarget>;
/**
 * `db.pitr.recover` (sealed only). `start` begins the replay in the agent and
 * answers at once; `status` says how it stands, with the log lines after
 * `after`; `discard` ends it and removes the new database's container and
 * volume, each only when its labels name that database. A replay takes as long as its WAL: no request waits for it.
 */
export const nodePitrRecoverRequest = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('start'),
    source: nodePitrIdentity,
    target: recoveryTarget,
    targetTime: z.string().datetime().nullable(),
    password: z.string().min(1).max(1024).refine(singleLine, 'Expected a single-line password'),
    memLimitMb: z.number().int().min(0).max(4_194_304),
    cpuLimitMilli: z.number().int().min(0).max(1_024_000),
  }).strict(),
  z.object({ action: z.literal('status'), target: recoveryTarget, after: z.number().int().min(0).max(1_000_000) }).strict(),
  z.object({ action: z.literal('discard'), target: recoveryTarget }).strict(),
]);
export const nodePitrExport = z.object({
  database: nodePitrIdentity,
  selection: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('checkpoint'), throughSegment: segment.optional() }).strict(),
    z.object({ kind: z.literal('wal'), names: z.array(segment).min(1).max(129), identityBase: z.string().regex(/^nd-[0-9TZ]{16,24}$/) }).strict(),
  ]),
}).strict();

/**
 * The archive volume a node database's row names: the one a promoted
 * standby's database keeps (`pitr_archive_volume`), else `<data volume>-wal`.
 * Every place on a node that mounts, inspects or removes the archive asks
 * here; deriving it from the data volume's name would miss a promoted one.
 */
export function nodeArchiveOf(d: Pick<Database, 'slug' | 'nodeVolumeName' | 'pitrArchiveVolume'>): string {
  return d.pitrArchiveVolume || pitrArchiveVolume(d.nodeVolumeName ?? `nd-db-${d.slug}-data`);
}

export function nodePitrTarget(d: Database): NodePitrIdentity {
  if (d.serverId == null || d.engine !== 'postgres') throw new Error('Not a node PostgreSQL database');
  return nodePitrIdentity.parse({
    databaseId: d.id, slug: d.slug, container: d.nodeContainerName ?? `nd-db-${d.slug}`, volume: d.nodeVolumeName ?? `nd-db-${d.slug}-data`, version: d.version ?? '18', username: d.username ?? 'nine', dbName: d.dbName ?? 'app',
    ...(d.pitrArchiveVolume ? { archive: nodeArchiveOf(d) } : {}),
  });
}
