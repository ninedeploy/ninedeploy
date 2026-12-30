import { randomUUID } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { audit } from '../lib/audit.js';
import path from 'node:path';
import { and, desc, eq, ne } from 'drizzle-orm';
import { backups, databases } from '@ninedeploy/db';
import type { FastifyPluginAsync } from 'fastify';
import { config } from '../config.js';
import { createBackupReadStream } from '../engine/database.js';
import { databaseRuntime, isNodeDatabase } from '../lib/databaseRuntime.js';
import { deleteRemoteBackup, deleteRemoteBackupForRetention, fetchRemoteBackup, uploadBackup } from '../lib/backupRemote.js';
import { findDrillById, listBackupDrills, runBackupDrill } from '../lib/backupDrill.js';
import { assertDatabaseRole, type AuthedUser, loadDatabaseForUser, visibleDatabaseIds } from '../lib/resourceAccess.js';
import { assertBackupRoom } from '../lib/workspaceLimits.js';
import { badRequest, conflict, forbidden, HttpError, notFound, parseId as num } from '../lib/errors.js';

function serialize(b: typeof backups.$inferSelect) {
  return {
    id: b.id,
    databaseId: b.databaseId,
    // Present on scope='volumes' rows so the Backups page can show WHICH
    // volume a snapshot belongs to (and tell the two scopes apart).
    scope: b.scope,
    volumeName: b.volumeName,
    status: b.status,
    sizeBytes: b.sizeBytes,
    // Volume-scope rows carry their snapshot name ('manual', 'schedule-…');
    // NULL for database rows, which are named by `databaseName`.
    label: b.scope === 'volumes' ? (b.label ?? null) : null,
    createdAt: b.createdAt.toISOString(),
  };
}

/**
 * Resolve a database the caller may see. Delegates to the shared access
 * choke-point rather than doing a bare id lookup: these routes expose the
 * existence, name, size and backup cadence of a tenant's database, so they
 * need the same decision every route in `modules/databases.ts` makes.
 */
async function getDb(app: Parameters<FastifyPluginAsync>[0], id: number, user: AuthedUser) {
  return loadDatabaseForUser(app.db, id, user);
}

/**
 * Gate the instance-wide backup routes (`/backups/:bid`), which address a
 * backup by its own id rather than through its database.
 *
 * These were `requireAdmin` with NO per-database check: correct while
 * "operator" was the only way to reach them, but the moment a workspace admin
 * can manage their own backups the ownership check has to exist, or one tenant
 * could delete or download another's dump by guessing an id.
 *
 * Volume-scope backups carry no `databaseId`, so there is no workspace to
 * derive a role from — those stay instance-operator-only.
 */
async function assertMayManageBackup(
  app: Parameters<FastifyPluginAsync>[0],
  row: { databaseId: number | null } | undefined,
  user: AuthedUser,
): Promise<void> {
  if (user.isOperator) return;
  // A missing row is reported as "not found" by the caller; refusing here would
  // turn a 404 into a 403 and leak which ids exist.
  if (!row) return;
  if (row.databaseId == null) throw forbidden('Operator access required for this backup');
  const d = await loadDatabaseForUser(app.db, row.databaseId, user);
  await assertDatabaseRole(app.db, d, user, 'admin');
}

/** Per-database storage + backup actions. Mounted under /databases. */
export const databaseBackupRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/:id/storage', async (req) => {
    const d = await getDb(app, num((req.params as { id: string }).id), req.user!);
    // 0.16 T6: the runtime dispatch (the engine function on the panel host, the agent on a node).
    return { sizeBytes: await databaseRuntime(app.db, d).size() };
  });

  app.get('/:id/backups', async (req) => {
    const id = num((req.params as { id: string }).id);
    await getDb(app, id, req.user!);
    const rows = await app.db.query.backups.findMany({ where: eq(backups.databaseId, id), orderBy: desc(backups.createdAt) });
    return rows.map(serialize);
  });

  // Creating a backup means acquiring a full plaintext dump of the database, so
  // it sits at `admin` on that database rather than at `member`. It used to be
  // instance-operator-only, which meant a workspace admin could not back up
  // their OWN database — stricter than the published permission matrix and not
  // usable by a team. Operators still qualify (they resolve as `owner`).
  app.post('/:id/backups', async (req) => {
    const id = num((req.params as { id: string }).id);
    const d = await getDb(app, id, req.user!);
    await assertDatabaseRole(app.db, d, req.user!, 'admin');
    // N17: a workspace's backup storage budget — refused before any row is
    // written, with the figures in the message. The safety copies an upgrade
    // or an import takes are never asked (they must not be blockable).
    await assertBackupRoom(app.db, id);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(config.paths.backupsDir, `${d.slug}-${ts}-${randomUUID()}.dump`);
    const log = (line: string) => app.log.info({ component: 'backup' }, line);

    // 0.16 T6: a node database's dump records the node it was taken on (backups.server_id; NULL = the panel host).
    const [row] = await app.db
      .insert(backups)
      .values({ databaseId: id, scope: 'db', status: 'running', path: file, ...(isNodeDatabase(d) ? { serverId: d.serverId } : {}) })
      .returning();
    try {
      log(`Backing up ${d.name} → ${path.basename(file)}`);
      await databaseRuntime(app.db, d).backup(file, log);
      const sizeBytes = existsSync(file) ? statSync(file).size : 0;
      await app.db.update(backups).set({ status: 'completed', sizeBytes }).where(eq(backups.id, row!.id));
      // Remote copy (best-effort — never fails the local backup).
      await uploadBackup(app.db, row!.id, file, log);
    } catch (err) {
      await app.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, row!.id));
      // 0.16 T6: a node's refusal keeps its status and code (422 node_agent_outdated, 502 node_unreachable).
      if (isNodeDatabase(d) && err instanceof HttpError) throw err;
      throw badRequest(`Backup failed: ${err instanceof Error ? err.message : err}`);
    }
    const updated = await app.db.query.backups.findFirst({ where: eq(backups.id, row!.id) });
    void audit(app.db, req.user!.id, 'backup.create', d.name);
    return serialize(updated!);
  });

  app.post('/:id/backups/:bid/restore', async (req) => {
    const id = num((req.params as { id: string }).id);
    const bid = num((req.params as { bid: string }).bid);
    const d = await getDb(app, id, req.user!);
    await assertDatabaseRole(app.db, d, req.user!, 'admin');
    const b = await app.db.query.backups.findFirst({ where: eq(backups.id, bid) });
    // Ownership: without this check a backup of database A could be restored
    // into database B (cross-database data corruption).
    if (!b || b.databaseId !== d.id) throw notFound('Backup not found');
    const log = (line: string) => app.log.info({ component: 'backup' }, line);
    // Remote-only backups are fetched to a local temp path first.
    let restorePath = b.path;
    const isRemoteTemp = !existsSync(b.path);
    if (isRemoteTemp) {
      if (!b.remoteKey) throw notFound('Backup not found');
      // r647: a unique name per request. Two concurrent restores of the same
      // backup shared `<file>.remote` BEFORE the operation lock: the second
      // fetch truncated the file the first restore was reading, and the first
      // restore's cleanup deleted the second's copy.
      restorePath = path.join(config.paths.backupsDir, `${path.basename(b.path)}.${randomUUID()}.remote`);
      log(`Fetching remote object ${b.remoteKey}`);
      await fetchRemoteBackup(app.db, b, restorePath);
    }
    try {
      log(`Restoring ${d.name} from ${path.basename(restorePath)}`);
      await databaseRuntime(app.db, d).restore(restorePath, log);
    } catch (err) {
      if (isNodeDatabase(d) && err instanceof HttpError) throw err;
      throw badRequest(`Restore failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      // The fetched temp copy is not tracked in the DB — always remove it.
      if (isRemoteTemp) {
        try {
          unlinkSync(restorePath);
        } catch {
          /* best-effort */
        }
      }
    }
    void audit(app.db, req.user!.id, 'backup.restore', path.basename(restorePath));
    return { ok: true };
  });

  // ── backup drill (G-17) ──────────────────────────────────────────────
  // Runs an engine-specific smoke check on a backup file
  // (pg_restore --list, redis-check-rdb, mysqldump header
  // parse, ...). The result lands on a `backup_drills` row
  // so the panel can show a history without re-running. The
  // route is intentionally NOT background: the validators
  // cap at a few seconds and the panel polls the result
  // row when the operator opens the detail view.
  app.post<{ Params: { id: string }; Body: { backupId?: number; restore?: unknown } }>(
    '/:id/backups/drill',
    async (req, reply) => {
      const id = num((req.params as { id: string }).id);
      const d = await getDb(app, id, req.user!);
      const body = (req.body ?? {}) as { backupId?: number; restore?: unknown };
      const restore = parseRestoreProbe(body.restore);
      // Member can read but the drill mutates state (creates
      // a backup_drills row) — gate at member so a viewer
      // cannot fill the table with no-ops. R3: a restore probe answers
      // yes/no about the backup's CONTENTS — repeated probes read it out — so
      // it needs the role that may download the backup (admin), not member.
      await assertDatabaseRole(app.db, d, req.user!, restore ? 'admin' : 'member');
      if (typeof body.backupId !== 'number' || !Number.isSafeInteger(body.backupId) || body.backupId <= 0) {
        throw badRequest('backupId is required');
      }
      // r693: decide ownership here, with the restore route's 404. The drill
      // runner's own check surfaced as a 400 "Backup <id> does not belong to
      // database <id>" — an existence oracle for every other tenant's backup
      // ids (a missing id read differently: "Backup <id> not found").
      const backup = await app.db.query.backups.findFirst({ where: eq(backups.id, body.backupId) });
      if (!backup || backup.databaseId !== d.id) throw notFound('Backup not found');
      if (restore) {
        // R3: a real restore takes minutes, past any client's request budget.
        // Answer 202 once the `running` row exists; clients poll
        // GET /:id/drills/:drillId. A panel restart mid-run leaves the row
        // `running` until the boot sweep marks it `unverifiable`.
        if (activeRestoreVerifications >= MAX_RESTORE_VERIFICATIONS) {
          throw new HttpError(409, 'restore_verification_busy', 'Another restore verification is running on this panel. Try again when it finishes.');
        }
        activeRestoreVerifications++;
        let admitted!: (drillId: number) => void;
        const admission = new Promise<number>((resolve) => { admitted = resolve; });
        const backupId = body.backupId;
        const running = runBackupDrill(app.db, d.id, backupId, restore, (drillId) => admitted(drillId));
        const release = () => { activeRestoreVerifications--; };
        void running.then(release, release);
        let drillId: number;
        try {
          drillId = await Promise.race([admission, running.then((r) => r.drillId)]);
        } catch (err) {
          throw badRequest(`Drill failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const actor = req.user!.id;
        void audit(app.db, actor, 'backup.drill', `${d.name}: backup=${backupId} restore verification started (drill #${drillId})`);
        void running.then(
          (result) => audit(app.db, actor, 'backup.drill', `${d.name}: backup=${backupId} status=${result.status} (restore verification, drill #${drillId})`),
          (err: unknown) => req.log.error({ err, drillId }, 'restore verification could not record its result'),
        );
        reply.code(202);
        return { ok: true, pending: true, drillId, status: 'running', durationMs: 0, details: null, error: null };
      }
      let result: Awaited<ReturnType<typeof runBackupDrill>>;
      try {
        result = await runBackupDrill(app.db, d.id, body.backupId);
      } catch (err) {
        throw badRequest(`Drill failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      void audit(
        app.db,
        req.user!.id,
        'backup.drill',
        `${d.name}: backup=${body.backupId} status=${result.status}`,
      );
      return {
        ok: true,
        drillId: result.drillId,
        status: result.status,
        durationMs: result.durationMs,
        details: result.details,
        error: result.error,
      };
    },
  );

  // History list. The panel renders the most recent run
  // first; a hard cap of 25 keeps the response small.
  app.get<{ Params: { id: string } }>('/:id/drills', async (req) => {
    const id = num((req.params as { id: string }).id);
    const d = await getDb(app, id, req.user!);
    return listBackupDrills(app.db, d.id, 25);
  });

  // R3: one drill — what a client polls while a restore verification runs.
  app.get<{ Params: { id: string; drillId: string } }>('/:id/drills/:drillId', async (req) => {
    const params = req.params as { id: string; drillId: string };
    const d = await getDb(app, num(params.id), req.user!);
    const drill = await findDrillById(app.db, num(params.drillId));
    // Another database's drill reads as missing: no cross-tenant id oracle.
    if (!drill || drill.databaseId !== d.id) throw notFound('Drill not found');
    return drill;
  });
};

/** R3: the restore helper reserves 1.5 GiB of memory and a CPU on the panel
 *  host — one verification at a time per panel process. */
const MAX_RESTORE_VERIFICATIONS = 1;
let activeRestoreVerifications = 0;

/** Optional `restore` body of the drill route. Bounds match the verifier's;
 *  the query and expected value are never persisted, logged or audited. */
function parseRestoreProbe(raw: unknown): { query: string; expected: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('restore must be an object with query and expected');
  const { query, expected, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw badRequest('restore accepts only query and expected');
  if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 16_384) {
    throw badRequest('restore.query must be a non-empty SQL query of at most 16384 bytes');
  }
  if (typeof expected !== 'string' || Buffer.byteLength(expected) > 16_384) {
    throw badRequest('restore.expected must be a string of at most 16384 bytes');
  }
  return { query, expected };
}

/** Global backup list + delete + download. Mounted under /backups. */
export const backupRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/', async (req) => {
    const rows = await app.db.query.backups.findMany({ orderBy: desc(backups.createdAt) });
    const dbs = await app.db.select().from(databases);
    const name = new Map(dbs.map((d) => [d.id, d.name]));
    // Members see only backups of databases they may access; `null` means
    // unrestricted (admin). The instance-wide list would otherwise disclose
    // every tenant's database names, backup sizes and schedule cadence.
    const visible = await visibleDatabaseIds(app.db, req.user!);
    const scoped = visible === null ? rows : rows.filter((b) => b.databaseId != null && visible.includes(b.databaseId));
    return scoped.map((b) => ({ ...serialize(b), databaseName: b.databaseId ? (name.get(b.databaseId) ?? null) : null }));
  });

  app.delete('/:bid', async (req) => {
    const bid = num((req.params as { bid: string }).bid);
    const b = await app.db.query.backups.findFirst({ where: eq(backups.id, bid) });
    await assertMayManageBackup(app, b, req.user!);
    // The dump is still being written: without its row nothing would point at the file (or the upload) it ends as.
    if (b?.status === 'running') throw conflict('This backup is still running; delete it once it has finished');
    // F844: the row is the only pointer to the off-site copy (r542 contract).
    // Delete it remotely first, against the destination the row records, and
    // keep the row (and the local dump) when that fails so a retry can finish.
    // Rows with no known destination keep the previous best-effort delete.
    if (b?.remoteKey) {
      const outcome = await deleteRemoteBackupForRetention(app.db, b).catch((err: unknown) => {
        // The S3 error body is logged, not returned: it can name the destination's access key.
        req.log.warn({ err, remoteKey: b.remoteKey }, 'remote backup delete failed; backup kept');
        throw new HttpError(502, 'remote_delete_failed', 'The off-site backup copy could not be deleted; the backup was kept. Try again later.');
      });
      if (outcome === 'unknown-destination') await deleteRemoteBackup(app.db, b);
    }
    if (b && existsSync(b.path)) unlinkSync(b.path);
    const [deleted] = await app.db
      .delete(backups)
      .where(and(eq(backups.id, bid), ne(backups.status, 'running')))
      .returning({ id: backups.id });
    if (!deleted && b) throw conflict('This backup is still running; delete it once it has finished');
    void audit(app.db, req.user!.id, 'backup.delete', `#${bid}`);
    return { ok: true };
  });

  // Downloading returns the decrypted plaintext dump.
  app.get('/:bid/download', async (req, reply) => {
    const bid = num((req.params as { bid: string }).bid);
    const b = await app.db.query.backups.findFirst({ where: eq(backups.id, bid) });
    await assertMayManageBackup(app, b, req.user!);
    if (!b || !existsSync(b.path)) throw notFound('Backup not found');
    // Dumps and volume snapshots alike are encrypted at rest: hand the user
    // the PLAINTEXT. A snapshot from before that is streamed as it is.
    return reply
      .type(b.scope === 'volumes' ? 'application/gzip' : 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${path.basename(b.path)}"`)
      .send(await createBackupReadStream(b.path));
  });
};
