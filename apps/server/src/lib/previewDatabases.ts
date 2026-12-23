import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { backups, type Database, databaseAttachments, databases, type DB, type Service, services } from '@ninedeploy/db';
import type { MultiNodeCapability } from '@ninedeploy/schemas';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { config } from '../config.js';
import {
  defaultPort,
  ENGINES,
  probeDatabaseCredentials,
  removeVolume,
  restoreDatabase,
  startDatabase,
  stopDatabase,
} from '../engine/database.js';
import { assertNodeCapability } from './agentCapabilities.js';
import { databaseRuntime } from './databaseRuntime.js';
import { HttpError } from './errors.js';
import { fetchRemoteBackup } from './backupRemote.js';
import { encrypt, randomToken } from './crypto.js';
import { slugifyWithSuffix } from './slug.js';

/**
 * 0.16.12: a database copy per PR preview.
 *
 * A parent service with `previewDatabaseCopy` on gives each of its PR
 * previews its own copy of every database attached to the parent. The copy
 * is made on the preview's first deploy (engine/pipeline.ts, before the
 * environment is assembled), from the parent database's latest completed
 * backup, or from a live dump when there is none. It is attached to the
 * preview under the parent's variable name, so `DATABASE_URL` points at the
 * copy and the preview never touches production data. The preview's
 * pre-deploy hook or its start command runs its migrations as usual.
 *
 * Copies are marked (`preview_copy_of`, `preview_service_id`), left out of
 * the daily built-in backups, removed with the preview
 * (lib/webhookDispatch.ts destroyPreviewService), and swept by housekeeping
 * once their preview is gone some other way.
 *
 * Engines: postgres (its dump holds only the `app` database, owned by the
 * same user on both sides), the redis family (an RDB file carries no
 * credentials), mysql and mariadb, and mongo (N13). The backup of mysql and
 * mariadb is the server whole, and the rows of its accounts land in a copy's
 * grant tables and take effect at the copy's next start (measured on
 * mysql:9.7 and mariadb:12.3). So their copy never comes from the backup: a
 * dump of the application database alone is taken at that moment, and the
 * copy keeps the credentials of its own first start. MongoDB keeps every
 * account of every database in `admin`, and a fresh copy restored from the
 * backup the usual way takes production's root password at once and stops
 * taking its own (measured on mongo:8.0 and mongo:7.0); its tools cannot
 * leave a database out of a dump, so a mongo copy comes from the backup as a
 * postgres one does and is restored with the server's own databases left out
 * (RESTORE_WITHOUT_SERVER; lib/databaseCommands.ts `RestoreScope`): every
 * database the application made is on the copy, whatever it named them, and
 * no account and no open session.
 *
 * Databases on a node (N13, the third slice): the copy is made on the panel
 * host, where previews run, from a dump the node's agent streams to the panel
 * (`db.dump`: the file the panel's backups are made of, encrypted at rest
 * here), or from the node database's latest completed backup as for the panel
 * host's. A MySQL or MariaDB copy needs the application database alone, which
 * the agent dumps only with `scope: 'application'` (capability
 * `db.dump.scope`, agent 0.22.0 or newer): with an older agent the database is
 * left out, and the deploy log names the agent.
 */

export const PREVIEW_COPY_ENGINES = new Set(['postgres', 'redis', 'valkey', 'keydb', 'dragonfly', 'mysql', 'mariadb', 'mongo']);

/**
 * The copied engines whose backup is the server whole, accounts included:
 * their copy is made from a dump of the application database taken at the
 * moment, never from the backup (lib/databaseCommands.ts `DumpScope`).
 */
export const BACKUP_CARRIES_ACCOUNTS = new Set(['mysql', 'mariadb']);

/**
 * The copied engines restored with the server's own databases left out
 * (lib/databaseCommands.ts `RestoreScope`): mongo, whose backup carries every
 * account of every database in `admin` and the open sessions in `config`. The
 * other engines' restore covers the whole dump.
 */
export const RESTORE_WITHOUT_SERVER = new Set(['mongo']);

export interface PreviewDatabaseDeps {
  start: (d: Database, log: (line: string) => void) => Promise<void>;
  /** Whether the database accepts its own credentials (waits while it starts). */
  ready: (d: Database) => Promise<boolean>;
  /** A dump of the parent database: the panel host's engine, or the node's agent (`db.dump`) for a database on a node. */
  dump: (db: DB, d: Database, file: string, log: (line: string) => void) => Promise<void>;
  /** A dump of the application database alone (a copy whose backup would carry the server's accounts); on a node it needs the agent's `db.dump.scope`. */
  dumpApplication: (db: DB, d: Database, file: string, log: (line: string) => void) => Promise<void>;
  /** Why a database on a node cannot be copied by its node's agent (null when it can, and for the panel host's). */
  nodeRefusal: (db: DB, d: Database) => Promise<string | null>;
  /** `withoutServer`: the restore leaves the server's own databases out (`RESTORE_WITHOUT_SERVER`). */
  restore: (d: Database, file: string, log: (line: string) => void, withoutServer?: boolean) => Promise<void>;
  fetchRemote: (db: DB, backup: typeof backups.$inferSelect, file: string) => Promise<string>;
  stop: (d: Database, log: (line: string) => void) => Promise<void>;
  removeVolume: (name: string, log: (line: string) => void) => Promise<void>;
}

// Wrappers, not references: the engine functions are read when called, so a
// module that imports this one loads where the engine is mocked.
export const previewDatabaseDeps: PreviewDatabaseDeps = {
  start: (d, log) => startDatabase(d, log),
  ready: (d) => probeDatabaseCredentials(d, 45, 2_000),
  dump: (db, d, file, log) => databaseRuntime(db, d).backup(file, log),
  dumpApplication: (db, d, file, log) => databaseRuntime(db, d).backup(file, log, { applicationOnly: true }),
  nodeRefusal: (db, d) => previewNodeRefusal(db, d),
  restore: (d, file, log, withoutServer) => (withoutServer ? restoreDatabase(d, file, log, { withoutServer: true }) : restoreDatabase(d, file, log)),
  fetchRemote: (db, b, file) => fetchRemoteBackup(db, b, file),
  stop: (d, log) => stopDatabase(d, log),
  removeVolume: (name, log) => removeVolume(name, log),
};

/** Why `d` is not copied for a preview by what it is (its engine and its state), or null when it is; a node's agent is {@link previewNodeRefusal}. */
export function previewCopyRefusal(d: Pick<Database, 'engine' | 'status'>): string | null {
  if (!PREVIEW_COPY_ENGINES.has(d.engine)) return `${d.engine} copies are not supported yet (postgres, the redis family, mysql, mariadb and mongodb are)`;
  if (d.status !== 'running') return 'it is not running';
  return null;
}

/**
 * N13: why a database on a node is not copied by its node's agent, or null
 * (and for the panel host's databases, always). The copy is made on the panel
 * host from what the agent streams, so the node needs `db.manage` and
 * `stream`; a MySQL or MariaDB database is copied from its application
 * database alone, which an agent dumps only with `db.dump.scope` (0.22.0).
 * The message is the capability refusal's own, so it names the agent and the
 * version to update to.
 */
export async function previewNodeRefusal(db: DB, d: Pick<Database, 'engine' | 'serverId'>): Promise<string | null> {
  if (d.serverId == null) return null;
  const caps: MultiNodeCapability[] = ['db.manage', 'stream'];
  if (BACKUP_CARRIES_ACCOUNTS.has(d.engine)) caps.push('db.dump.scope');
  try {
    await assertNodeCapability(db, d.serverId, { cap: caps, feature: `copy its ${d.engine} database for a pull request preview`, sealedRequired: true });
    return null;
  } catch (err) {
    if (err instanceof HttpError) return err.message;
    throw err;
  }
}

/** Remove one copy: its container, volume, backups and row (its attachment goes with the row). */
async function removeCopy(db: DB, copy: Database, deps: PreviewDatabaseDeps, log: (line: string) => void): Promise<void> {
  await deps.stop(copy, log).catch((err: unknown) => log(`preview database: stopping ${copy.containerName} failed (${err instanceof Error ? err.message : String(err)})`));
  if (copy.volumeName) {
    await deps.removeVolume(copy.volumeName, log).catch((err: unknown) => log(`preview database: removing ${copy.volumeName} failed (${err instanceof Error ? err.message : String(err)})`));
  }
  for (const b of await db.select().from(backups).where(eq(backups.databaseId, copy.id))) {
    rmSync(b.path, { force: true });
  }
  await db.delete(databases).where(eq(databases.id, copy.id));
}

/**
 * Give `preview` its copies of the parent's databases. A no-op for a
 * service that is not a preview, a parent with the setting off, and copies
 * made already (a later deploy of the same PR keeps its data). Throws when
 * a copy cannot be made: the preview would otherwise boot without its data
 * or, worse, be pointed at something else.
 */
export async function ensurePreviewDatabaseCopies(
  db: DB,
  preview: Service,
  log: (line: string) => void,
  deps: PreviewDatabaseDeps = previewDatabaseDeps,
): Promise<number> {
  if (!preview.isEphemeralPreview || preview.previewParentServiceId == null) return 0;
  const parent = await db.query.services.findFirst({ where: eq(services.id, preview.previewParentServiceId) });
  if (!parent?.previewDatabaseCopy) return 0;
  // 0.16.14: a copy holds production data; a fork's code never gets one.
  if (preview.previewFromFork) {
    log('Preview database: no copies for a pull request from a fork (a copy holds production data)');
    return 0;
  }
  const attached = await db
    .select({ alias: databaseAttachments.envAlias, d: databases })
    .from(databaseAttachments)
    .innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
    .where(eq(databaseAttachments.serviceId, parent.id));
  let made = 0;
  for (const { alias, d } of attached) {
    const existing = await db.query.databases.findFirst({ where: and(eq(databases.previewCopyOf, d.id), eq(databases.previewServiceId, preview.id)) });
    // One cut before its data was there (a restart of the panel) is no copy: it goes, and is made again.
    const cut = existing != null && existing.initializedAt == null && (existing.status === 'creating' || existing.status === 'error');
    if (cut) {
      log(`Preview database: ${existing.name} was never finished; it is made again`);
      await removeCopy(db, existing, deps, log);
    } else if (existing) {
      await db.insert(databaseAttachments).values({ serviceId: preview.id, databaseId: existing.id, envAlias: alias }).onConflictDoNothing();
      continue;
    }
    const refusal = previewCopyRefusal(d) ?? (await deps.nodeRefusal(db, d));
    if (refusal) {
      log(`Preview database: ${d.name} is not copied (${refusal}); the preview gets no ${alias}`);
      continue;
    }
    const cfg = ENGINES[d.engine]!;
    const slug = slugifyWithSuffix(d.slug, `pr${preview.prNumber ?? preview.id}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, '')}`);
    const [copy] = await db
      .insert(databases)
      .values({
        projectId: d.projectId,
        // The preview's owner: the pipeline admits an attachment only when its owner holds admin on the database.
        ownerUserId: preview.ownerUserId ?? d.ownerUserId,
        name: `${d.name} · PR #${preview.prNumber ?? '?'}`,
        slug,
        engine: d.engine,
        version: d.version,
        status: 'creating',
        containerName: `nd-db-${slug}`,
        volumeName: `nd-db-${slug}-data`,
        username: cfg.username() ?? null,
        passwordEncrypted: encrypt(randomToken(18)),
        dbName: cfg.dbName() ?? null,
        extensions: d.extensions ?? [],
        cpuShares: d.cpuShares,
        cpuLimitMilli: d.cpuLimitMilli,
        memLimitMb: d.memLimitMb,
        previewCopyOf: d.id,
        previewServiceId: preview.id,
      })
      .returning();
    const temp: string[] = [];
    try {
      log(`Preview database: copying ${d.name} to ${copy!.name} …`);
      await deps.start(copy!, log);
      if (!(await deps.ready(copy!))) throw new Error(`${copy!.containerName} did not start accepting connections`);
      const accountsInBackup = BACKUP_CARRIES_ACCOUNTS.has(d.engine);
      const onNode = d.serverId == null ? '' : ` on node #${d.serverId}`;
      // A backup of these engines is the server whole, its accounts among it: never the source of a copy (the module's header).
      const latest = accountsInBackup ? undefined : await db.query.backups.findFirst({
        where: and(eq(backups.databaseId, d.id), eq(backups.status, 'completed')),
        orderBy: [desc(backups.createdAt), desc(backups.id)],
      });
      let file: string;
      let source: string;
      if (latest && existsSync(latest.path)) {
        file = latest.path;
        source = `backup #${latest.id} of ${latest.createdAt?.toISOString() ?? 'an unknown time'}`;
      } else if (latest?.remoteKey) {
        file = path.join(config.paths.backupsDir, `preview-copy-${randomUUID()}.dump`);
        temp.push(file);
        await deps.fetchRemote(db, latest, file);
        source = `backup #${latest.id} of ${latest.createdAt?.toISOString() ?? 'an unknown time'} (from remote storage)`;
      } else if (accountsInBackup) {
        file = path.join(config.paths.backupsDir, `preview-copy-${randomUUID()}.dump`);
        temp.push(file);
        log(`Preview database: ${d.name}: its backup would carry the server's accounts into the copy, so the copy comes from a dump of its application database taken now${onNode}`);
        await deps.dumpApplication(db, d, file, log);
        source = `a dump of the application database taken now${onNode} (the backup holds the server\u2019s accounts)`;
      } else {
        file = path.join(config.paths.backupsDir, `preview-copy-${randomUUID()}.dump`);
        temp.push(file);
        log(`Preview database: ${d.name} has no backup yet; taking a dump of it now`);
        await deps.dump(db, d, file, log);
        source = `a dump taken now${onNode}`;
      }
      // mongo: the backup carries every account in `admin` and the open sessions in `config`; the restore leaves the server's own databases out.
      const withoutServer = RESTORE_WITHOUT_SERVER.has(d.engine);
      await deps.restore(copy!, file, log, withoutServer);
      if (!(await deps.ready(copy!))) throw new Error(`${copy!.containerName} does not accept its credentials after the restore`);
      await db
        .update(databases)
        .set({ status: 'running', internalHost: copy!.containerName, internalPort: defaultPort(d.engine), initializedAt: new Date() })
        .where(eq(databases.id, copy!.id));
      await db.insert(databaseAttachments).values({ serviceId: preview.id, databaseId: copy!.id, envAlias: alias });
      log(`Preview database: ${d.name} copied to ${copy!.name} from ${source}${withoutServer ? '; the server\u2019s accounts and open sessions are left out' : ''}; the preview's ${alias} points at the copy`);
      made++;
    } catch (err) {
      await removeCopy(db, copy!, deps, log);
      throw new Error(`Could not copy database ${d.name} for the preview: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      for (const f of temp) rmSync(f, { force: true });
    }
  }
  return made;
}

/** Remove the copies of a preview that is being destroyed. Best-effort per copy; returns how many went. */
export async function removePreviewDatabaseCopies(
  db: DB,
  previewId: number,
  log: (line: string) => void,
  deps: PreviewDatabaseDeps = previewDatabaseDeps,
): Promise<number> {
  const copies = await db.select().from(databases).where(eq(databases.previewServiceId, previewId));
  for (const copy of copies) await removeCopy(db, copy, deps, log);
  return copies.length;
}

/** Housekeeping: remove copies whose preview no longer exists (its parent was deleted, or the row went another way). */
export async function sweepOrphanPreviewCopies(
  db: DB,
  log: (line: string) => void,
  deps: PreviewDatabaseDeps = previewDatabaseDeps,
): Promise<number> {
  const orphans = await db.select().from(databases).where(and(isNotNull(databases.previewCopyOf), isNull(databases.previewServiceId)));
  for (const copy of orphans) await removeCopy(db, copy, deps, log);
  return orphans.length;
}

/** The daily built-in backup leaves preview copies out: they are disposable and would keep 7 dumps each. */
export const isPreviewCopy = (d: Pick<Database, 'previewCopyOf' | 'previewServiceId'>): boolean => d.previewCopyOf != null || d.previewServiceId != null;
