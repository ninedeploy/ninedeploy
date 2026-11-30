/**
 * N12: the part of a standby's journal that is the same for every engine —
 * its row, its statuses, what the page shows of a row, and why none can be
 * created. A leaf: the journals (lib/databaseStandby.ts for PostgreSQL,
 * lib/cacheStandby.ts for Redis and Valkey) and what they hand out to the
 * rest of the server import it, and it imports neither.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { databaseAttachments, databases, databaseStandbys, services, type Database, type DatabaseStandby, type DB } from '@ninedeploy/db';
import type { DatabaseStandbyInfo } from '@ninedeploy/schemas';
import { conflict, HttpError } from './errors.js';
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

/** The volume the database ran on before its newest promotion, while it is kept. */
export interface KeptVolume {
  standbyId: number;
  volumeName: string;
  promotedAt: Date | null;
  /** The panel promoted the standby itself (the automatic failover). */
  automatic: boolean;
}

export async function keptVolume(db: DB, d: Pick<Database, 'id' | 'slug' | 'volumeName' | 'nodeVolumeName'>): Promise<KeptVolume | null> {
  const s = await newestPromotion(db, d.id);
  // The volume the row names, whichever column keeps it.
  const current = d.volumeName ?? d.nodeVolumeName ?? `nd-db-${d.slug}-data`;
  if (!s?.previousVolume || s.previousVolume === current) return null;
  return { standbyId: s.id, volumeName: s.previousVolume, promotedAt: s.promotedAt, automatic: !!s.failoverReason };
}

/** Why a standby cannot be created for `d`, as a refusal; null when it can. PostgreSQL needs point-in-time recovery; Redis and Valkey replicate by themselves, on the panel host. */
export function standbyRefusal(d: Database): HttpError | null {
  const row = hostView(d);
  if (d.engine !== 'postgres' && !isReplicaEngine(d.engine)) return refuse(422, 'standby_engine', 'A standby is offered for PostgreSQL, Redis and Valkey databases.');
  if (d.previewCopyOf != null || d.previewServiceId != null) {
    return refuse(409, 'standby_preview', d.engine === 'postgres' ? "A preview's database copy does not archive its WAL, so it has nothing to replay." : "A preview's database copy keeps no standby.");
  }
  if (d.engine === 'postgres') {
    if (!d.pitrEnabled) return refuse(409, 'standby_pitr', 'Turn on point-in-time recovery first: the standby replays the database\u2019s WAL archive.');
  } else if (d.serverId != null) return refuse(409, 'standby_host', 'A standby of a Redis or Valkey database is built on the panel host for now.');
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
