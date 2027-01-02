import { existsSync, unlinkSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { audit } from '../lib/audit.js';
import { backups, databaseAttachments, databases, type DB, pitrRecoveries, projects, servers, serviceTargets, users, type Database } from '@ninedeploy/db';
import { deleteOwnedSettings } from '../lib/ownedSettings.js';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { createAttachment, createDatabase, createEmptyDatabase, setLimits, DATABASE_STUDIO_ENGINES } from '@ninedeploy/schemas';
import {
  adoptRetainedVolume,
  volumeExists,
  connectionString,
  defaultPort,
  defaultVersionTag,
  ENGINES,
  needsVolumeAdoption,
  startDatabase,
  startDatabaseStudio,
  stopDatabase,
  stopDatabaseStudio,
} from '../engine/database.js';
import { decrypt, encrypt, randomToken } from '../lib/crypto.js';
import { disablePgbouncer } from '../lib/pgbouncer.js';
import {
  getPublicAccessRow,
  publicAccessSummaries,
  removePublicAccessSidecar,
  publicHostFor,
  removeNodePublicAccess,
} from '../lib/publicDatabaseAccess.js';
import { capture } from '../lib/exec.js';
import { serviceBridgeName } from '../lib/serviceBridge.js';
import { deleteRemoteBackupForRetention } from '../lib/backupRemote.js';
import {
  assertServiceRole,
  assertProjectRole,
  assertDatabaseRole,
  isWorkspaceMember,
  loadDatabaseForUser,
  loadServiceForUser,
  visibleDatabaseIds,
} from '../lib/resourceAccess.js';
import { studioCookieEpoch, studioCookieName, studioCookieSetHeader, studioProxyPathFor } from './studioProxy.js';
import { badRequest, conflict, forbidden, HttpError, isUniqueViolation, notFound, parseId as num, unauthorized, unprocessable } from '../lib/errors.js';
import { aliasFor } from '../lib/databaseAlias.js';
import {
  assertDatabaseChargeRoom,
  databaseCharge,
  databaseChargeChangeGuard,
  databaseRoom,
  isDatabaseLimitRefusal,
  racedDatabaseBudget,
  withinDatabaseCharge,
  withinDatabaseLimit,
  workspaceRequired,
  workspaceRequiredError,
} from '../lib/workspaceLimits.js';
import { slugify } from '../lib/slug.js';
import { authCredentialOf } from '../lib/authCredential.js';
// ── 0.16 T6 node databases ──
import { databaseLog } from '../lib/databaseFailure.js';
import { databaseRuntime, isNodeDatabase } from '../lib/databaseRuntime.js';
import { nodeAgentInfo } from '../lib/agentCapabilities.js';
import { assertNodeAgentKnowsEngine, assertNodeDatabaseCapable, nodeDatabaseRuntime, nodeReachability } from '../lib/nodeDatabase.js';
import { nodeVolumeExists } from '../lib/nodeVolumes.js';
import { withNodeDatabaseLifecycle } from '../lib/nodeDatabaseLifecycle.js';
import { nodeStudioState, clearNodeStudioForMutation, startNodeStudioForDatabase, stopNodeStudioForDatabase } from '../lib/nodeStudio.js';
import { attachmentHostMismatch, fanoutDatabaseHostRefusal } from '../lib/remoteDatabaseRefusal.js';
import { assertNoRunningUpgrade } from '../lib/databaseUpgrade.js';
import { settleNamedVersion } from '../lib/databaseVersion.js';
import { assertNotStandbyName } from '../lib/standbyJournal.js';
import { assertNoStandbyPromotion, discardStandby, liveStandby, releaseSynchronousStandby } from '../lib/databaseStandby.js';
// ── end 0.16 T6 ──

/** Docker volume names only: prevents `existingVolume` from becoming a bind
 *  mount operand (`/etc`, `/:/x`) in `docker run -v <name>:<path>`. */
const DOCKER_VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** N17: the INSERT's own check lost the race to another create, or to a limit or budget set in the same instant (the caller's check names the workspace). */
function refuseRacedDatabaseLimit(err: unknown): never {
  if (isDatabaseLimitRefusal(err)) throw racedDatabaseBudget();
  // The slug is unique across panel and node rows (databases_slug_idx), but the
  // volume-clash check above cannot see a node row (its volume_name is NULL) or
  // one that adopted a differently named volume, so the constraint is the
  // backstop: translate it into the same refusal the node and reuse paths give,
  // instead of surfacing the raw constraint as a 500 (services.ts does the same
  // for services.slug). Any other insert failure keeps failing loudly.
  if (isUniqueViolation(err, /UNIQUE constraint failed: databases\.slug/)) {
    throw badRequest('A different database already uses this name');
  }
  throw err;
}

/**
 * Per-volume creation lock. The volume-clash check and the row insert are
 * separated by awaits: two concurrent creates with the same `existingVolume`
 * could both pass the check and both mount one data directory — the loser's
 * re-key would leave the winner's stored credentials unable to reach the
 * volume at all. SQLite serializes the WRITES, not the check-then-act window;
 * this in-process chain closes it. The panel runs as a single Node process,
 * so a module-level chain is a complete guard.
 */
const volumeClaims = new Map<string, Promise<unknown>>();

async function serializeOnVolume<T>(volumeName: string, fn: () => Promise<T>): Promise<T> {
  const prev = volumeClaims.get(volumeName) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  volumeClaims.set(volumeName, next);
  try {
    return await next;
  } finally {
    if (volumeClaims.get(volumeName) === next) volumeClaims.delete(volumeName);
  }
}

function serialize(
  d: Database & {
    attachments?: Array<{
      service?: { id: number; name: string; slug: string } | null;
    }>;
  },
  opts: {
    isAdmin: boolean;
    publicAccess?: { enabled: boolean; port: number } | null;
    /** 0.16 T6: the node a database runs on (name, last reachability), keyed by server id. */
    nodes?: ReadonlyMap<number, { name: string; reachable: boolean | null }>;
  } = { isAdmin: true },
) {
  const cfg = ENGINES[d.engine];
  const attachedServices =
    d.attachments
      ?.map((a) => (a.service ? { id: a.service.id, name: a.service.name, slug: a.service.slug } : null))
      .filter((s): s is { id: number; name: string; slug: string } => s != null) ?? [];

  return {
    id: d.id,
    projectId: d.projectId,
    name: d.name,
    slug: d.slug,
    engine: d.engine,
    version: d.version,
    // N12: a version named by hand, until the server has run on it.
    versionNamedAt: d.versionNamedAt ? d.versionNamedAt.toISOString() : null,
    status: d.status,
    host: d.internalHost,
    port: d.internalPort,
    username: cfg?.username() ?? null,
    database: cfg?.dbName() ?? null,
    // The password-embedded URI is admin-only; members reveal credentials via
    // the dedicated /credentials endpoint (also admin-gated).
    connectionString: opts.isAdmin && d.status === 'running' ? connectionString(d) : null,
    // 0.16 T6: a node row keeps NULL local names (the rollback marker); the
    // field keeps its meaning — the container (volume) the database runs under.
    containerName: d.containerName ?? d.nodeContainerName ?? null,
    volumeName: d.volumeName ?? d.nodeVolumeName ?? null,
    cpuShares: d.cpuShares,
    cpuLimitMilli: d.cpuLimitMilli,
    memLimitMb: d.memLimitMb,
    webGuiEnabled: Boolean(d.webGuiEnabled),
    webGuiPort: d.webGuiPort,
    nodeStudioState: nodeStudioState(d),
    extensions: d.extensions,
    attachedServices,
    // 0.14 (M7): `{ enabled, port }` when public access was ever configured.
    publicAccess: opts.publicAccess ?? null,
    // ── 0.16 T6 node databases (additive) ── null for a panel-host database.
    serverId: d.serverId ?? null,
    serverName: d.serverId == null ? null : (opts.nodes?.get(d.serverId)?.name ?? null),
    reachable: d.serverId == null ? null : (opts.nodes?.get(d.serverId)?.reachable ?? null),
    // ── end 0.16 T6 ──
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

// ── 0.16 T6 node databases ──
/** The nodes of `rows` (name, last reachability from plugins/nodeDatabases.ts); empty for panel rows. */
async function nodesOf(db: DB, rows: ReadonlyArray<{ serverId?: number | null }>): Promise<Map<number, { name: string; reachable: boolean | null }>> {
  const ids = [...new Set(rows.map((r) => r.serverId).filter((id): id is number => id != null))];
  const out = new Map<number, { name: string; reachable: boolean | null }>();
  for (const id of ids) {
    const row = await db.query.servers.findFirst({ where: eq(servers.id, id) });
    out.set(id, { name: row?.name ?? `#${id}`, reachable: nodeReachability(id)?.reachable ?? null });
  }
  return out;
}

/** Serialize node database mutations with Studio preparation and reload after
 * admission. Local database operations keep their existing runtime path. */
async function mutateDatabase<T>(db: DB, target: Database, action: (d: Database) => Promise<T>): Promise<T> {
  // O2: stop, start, restart, limits and delete would race the upgrade's own
  // stop/dump/switch and could bring the old cluster back onto the network.
  await assertNoRunningUpgrade(db, target.id);
  // N12: the same, for a promotion of the database's standby.
  await assertNoStandbyPromotion(db, target.id);
  if (!isNodeDatabase(target)) return action(target);
  return withNodeDatabaseLifecycle(target.id, async () => {
    const d = await db.query.databases.findFirst({ where: eq(databases.id, target.id) });
    if (!d) throw notFound('Database not found');
    if (d.serverId !== target.serverId || d.slug !== target.slug || d.engine !== target.engine) throw conflict('The database target changed; refresh the page');
    return action(d);
  });
}
function studioLaunchPath(d: Database): string {
  const base = studioProxyPathFor(d.id);
  if (!['postgres', 'mysql', 'mariadb'].includes(d.engine)) return base;
  const cfg = ENGINES[d.engine];
  const query = new URLSearchParams({
    [d.engine === 'postgres' ? 'pgsql' : 'server']: isNodeDatabase(d) ? `nd-db-${d.slug}` : d.internalHost ?? d.containerName ?? `nd-db-${d.slug}`,
    username: cfg?.username() ?? '', db: cfg?.dbName() ?? '',
  });
  return `${base}?${query}`;
}
// ── end 0.16 T6 ──

/** Managed database CRUD. Mounted under /databases. */
export const databasesRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/', async (req) => {
    // Optional project scoping for the global project switcher (?projectId=).
    const rawProjectId = (req.query as { projectId?: string }).projectId;
    const scoped = rawProjectId !== undefined && rawProjectId !== '' ? num(rawProjectId, 'Invalid projectId') : null;
    const isAdminUser = req.user?.isOperator === true;
    // Members see only databases they own or that live in one of their
    // workspaces' projects; `null` means unrestricted (admin).
    const visible = await visibleDatabaseIds(app.db, req.user!);
    if (visible !== null && visible.length === 0) return [];
    const rows = await app.db.query.databases.findMany({
      orderBy: (d, { desc }) => [desc(d.id)],
      with: {
        attachments: {
          with: {
            service: true,
          },
        },
      },
      ...(scoped != null && { where: (d, { eq }) => eq(d.projectId, scoped) }),
    });
    const scopedRows = visible === null ? rows : rows.filter((d) => visible.includes(d.id));
    const publicAccess = await publicAccessSummaries(app.db, scopedRows.map((d) => d.id));
    const nodes = await nodesOf(app.db, scopedRows);
    return scopedRows.map((d) =>
      serialize(d, { isAdmin: isAdminUser, publicAccess: publicAccess.get(d.id) ?? null, nodes }),
    );
  });

  const provisionDatabase = async (req: FastifyRequest, input: ReturnType<typeof createDatabase.parse>, requireFreshVolume = false) => {
    // Placing a database in someone else's project would hand them a resource
    // they cannot see and the creator cannot be held to.
    if (input.projectId != null) {
      const project = await app.db.query.projects.findFirst({ where: eq(projects.id, input.projectId) });
      if (!project) throw badRequest('Project not found');
      // Creating a database (and provisioning its volume + credentials) is a
      // write on the project: `member` floor, so a viewer stays read-only.
      // 0.15 (DESIGN §4.1): a seat in the project's workspace is required —
      // guests (grants, no seat) create no databases, as they create no
      // services — and a project grant may then raise that seat
      // (`assertProjectRole`). A guest gets the refusal any non-member gets.
      if (project.workspaceId != null) {
        if (!req.user!.isOperator && !(await isWorkspaceMember(app.db, project.workspaceId, req.user!))) {
          throw forbidden('Insufficient role for this workspace');
        }
        await assertProjectRole(app.db, project, req.user!, 'member');
      } else if (!req.user!.isOperator) throw badRequest('Project not found');
    } else if (!req.user!.isOperator && (await workspaceRequired(app.db))) {
      // N17: a database with no project belongs to no workspace, so no limit
      // counts it. Where the instance requires a workspace, it has a project;
      // an operator is not bound.
      throw workspaceRequiredError('database');
    }
    const slug = slugify(input.name);
    await assertNotStandbyName(app.db, slug);
    const cfg = ENGINES[input.engine];
    if (!cfg) throw badRequest(`Unknown engine: ${input.engine}`);
    const password = randomToken(18);
    const containerName = `nd-db-${slug}`;
    // An attacker-chosen `existingVolume` reaches `docker run -v <name>:<path>`
    // verbatim; anything with a `:` or leading `/` would become a HOST bind
    // mount. Accept managed docker volume names only.
    const existingVolume = input.existingVolume?.trim();
    if (existingVolume && !DOCKER_VOLUME_NAME.test(existingVolume)) {
      throw badRequest('existingVolume must be a docker volume name (letters, digits, dot, dash, underscore)');
    }
    const volumeName = existingVolume || `nd-db-${slug}-data`;
    const pgvector = input.extensions?.includes('pgvector') && input.engine === 'postgres';
    // A row never stays without a version: the default it would follow moves
    // with releases, and a moved default upgrades the data in place.
    // An empty or blank version is no version (it, too, would follow the default).
    const asked = input.version?.trim() || null;
    const version = pgvector ? 'vector' : (asked ?? defaultVersionTag(input.engine));
    // A retry that names no version resumes whatever the row was pinned to.
    const sameVersion = (existingVersion: string | null) => existingVersion === version || (asked == null && !pgvector);

    // ── 0.16 T6 node databases (design §5.2, §5.7) ──
    // `serverId` places the database on a node, fixed for its life. The row
    // keeps container_name / volume_name NULL — the marker 0.15 refuses to act
    // on after a rollback (§5.8) — and its real names in node_*.
    if (input.serverId != null) {
      const serverId = input.serverId;
      if (!req.user!.isOperator) {
        throw new HttpError(403, 'node_placement_operator_only', 'Placing a database on a node is operator-only: a node is an instance resource.');
      }
      if (existingVolume) {
        throw unprocessable(
          'A database on a node never adopts an existing volume: omit existingVolume and a fresh volume is created on the node.',
          'node_volume_adoption_refused',
        );
      }
      const node = await app.db.query.servers.findFirst({ where: eq(servers.id, serverId) });
      if (!node) throw notFound(`Server #${serverId} not found`);
      if (node.status !== 'online') {
        throw new HttpError(409, 'server_not_online', `Node "${node.name}" is ${node.status}; a database can be placed only on an online node.`);
      }
      // 422 node_agent_outdated (after `agent.ping` only) for an agent that cannot host databases.
      await assertNodeDatabaseCapable(app.db, serverId);
      // 0.15.6: keydb / dragonfly need an agent that knows the engine (the ping above refreshed its version).
      assertNodeAgentKnowsEngine(input.engine, nodeAgentInfo(node)?.version ?? null, node.name);
      const existing = await app.db.query.databases.findFirst({ where: eq(databases.slug, slug) });
      let row: Database;
      if (existing) {
        // The Hub retry resumes the caller's own row on the same node.
        const sameRequest =
          input.reuseExisting === true &&
          existing.ownerUserId === req.user!.id &&
          existing.engine === input.engine &&
          existing.projectId === (input.projectId ?? null) &&
          sameVersion(existing.version) &&
          existing.serverId === serverId;
        if (!sameRequest) throw badRequest('A different database already uses this name');
        row = existing;
      } else {
        const nodeVolume = `nd-db-${slug}-data`;
        if (await nodeVolumeExists(app.db, serverId, nodeVolume)) {
          throw new HttpError(
            409,
            'node_volume_exists',
            `Volume ${nodeVolume} already exists on node "${node.name}"; a database on a node never adopts a retained volume. Remove it on the node, or pick another name.`,
          );
        }
        // N17: the project's workspace must have room for one more database —
        // in its count, and in its CPU and memory budgets for the limits the
        // request declares. Asked before the row exists; where the workspace
        // has a limit or a budget, the INSERT repeats the rule.
        const charge = { cpuMilli: input.cpuLimitMilli ?? 0, memMb: input.memLimitMb ?? 0 };
        const guarded = await databaseRoom(app.db, input.projectId ?? null);
        await assertDatabaseChargeRoom(app.db, { projectId: input.projectId ?? null, next: charge });
        const guardedInsert = guarded || charge.cpuMilli > 0 || charge.memMb > 0;
        const [created] = await app.db
          .insert(databases)
          .values({
            projectId: input.projectId ?? null,
            ownerUserId: req.user!.id,
            name: input.name,
            slug: guardedInsert ? withinDatabaseCharge(input.projectId ?? null, guarded ? withinDatabaseLimit(input.projectId ?? null, slug) : slug, charge) : slug,
            engine: input.engine,
            version,
            status: 'creating',
            containerName: null,
            volumeName: null,
            serverId,
            nodeContainerName: containerName,
            nodeVolumeName: nodeVolume,
            username: cfg.username() ?? null,
            passwordEncrypted: encrypt(password),
            dbName: cfg.dbName() ?? null,
            extensions: input.extensions ?? [],
            webGuiEnabled: false,
            cpuLimitMilli: input.cpuLimitMilli ?? 0,
            memLimitMb: input.memLimitMb ?? 0,
          })
          .returning()
          .catch(refuseRacedDatabaseLimit);
        if (!created) throw badRequest('Could not create database');
        row = created;
      }
      const runtime = nodeDatabaseRuntime(app.db, row);
      const said = databaseLog(app.log.child({ serverId }));
      try {
        if (needsVolumeAdoption(row)) await runtime.adoptRetainedVolume(said.log);
        await runtime.start(said.log);
        await app.db
          .update(databases)
          .set({ status: 'running', internalHost: containerName, internalPort: defaultPort(input.engine), initializedAt: row.initializedAt ?? new Date() })
          .where(eq(databases.id, row.id));
      } catch (err) {
        await app.db.update(databases).set({ status: 'error' }).where(eq(databases.id, row.id));
        throw said.failed('Failed to start database', err);
      }
      const placed = await app.db.query.databases.findFirst({
        where: eq(databases.id, row.id),
        with: { attachments: { with: { service: true } } },
      });
      void audit(app.db, req.user!.id, existing ? 'database.reuse' : 'database.create', input.name, { serverId });
      if (!existing) {
        app.kernel?.events.emit('database.created', { databaseId: row.id, projectId: row.projectId ?? 0, name: row.name, engine: row.engine });
      }
      return serialize(placed!, { isAdmin: req.user?.isOperator === true, nodes: await nodesOf(app.db, [placed!]) });
    }
    // ── end 0.16 T6 ──

    // A volume name can only belong to one database row: two rows mounting the
    // same data directory would fight over the engine's lock and (worse) a new
    // row would re-key the other database's credentials out from under it.
    // Check + insert run under the per-volume lock: awaits between them would
    // otherwise let two concurrent creates both pass the check.
    const claimed = await serializeOnVolume(volumeName, async () => {
      // A deleted database's volume is deliberately retained, and adoption
      // re-keys its credentials onto the NEW row, whose owner can then read
      // everything (r096). Below operator nobody can prove whose data an
      // unclaimed volume is (same rule as serviceVolumes.ts), so:
      //  • `existingVolume` (naming any volume) is operator-only;
      //  • a default name that already exists on the host is operator-only
      //    (checked below, for a NEW claim only).
      if (!req.user!.isOperator && existingVolume) {
        throw forbidden('Adopting an existing volume is operator-only — ask an operator to attach it');
      }

      // F136: the retry resumes the caller's OWN row, which already holds this
      // default volume — so it must run before the new-claim guards below, or
      // the caller's own claim makes every retry collide with itself.
      if (input.reuseExisting) {
        const existing = await app.db.query.databases.findFirst({ where: eq(databases.slug, slug) });
        if (existing) {
          const sameRequest =
            existing.ownerUserId === req.user!.id &&
            existing.engine === input.engine &&
            existing.projectId === (input.projectId ?? null) &&
            sameVersion(existing.version) &&
            // 0.16 T6: a node row is never resumed by a panel-host request.
            existing.serverId == null;
          if (!sameRequest) throw badRequest('A different database already uses this name');
          // O2: a retry must not start the container an upgrade stopped on purpose.
          await assertNoRunningUpgrade(app.db, existing.id);

          const said = databaseLog(app.log);
          try {
            // A reused row whose adoption never completed (failed first attempt
            // left it 'error' with a NULL marker) must not boot the retained
            // volume's stale credentials — same gate the fresh-create path runs.
            if (needsVolumeAdoption(existing)) {
              await adoptRetainedVolume(existing, said.log);
            }
            await startDatabase(existing, said.log);
            const resumed = {
              ...existing,
              status: 'running' as const,
              internalHost: existing.containerName,
              internalPort: defaultPort(existing.engine),
            };
            await app.db
              .update(databases)
              .set({
                status: resumed.status,
                internalHost: resumed.internalHost,
                internalPort: resumed.internalPort,
                initializedAt: existing.initializedAt ?? new Date(),
              })
              .where(eq(databases.id, existing.id));
            void audit(app.db, req.user!.id, 'database.reuse', existing.name);
            const publicAccess = (await publicAccessSummaries(app.db, [existing.id])).get(existing.id) ?? null;
            return {
              kind: 'reused' as const,
              payload: serialize(resumed, { isAdmin: req.user?.isOperator === true, publicAccess }),
            };
          } catch (err) {
            await app.db.update(databases).set({ status: 'error' }).where(eq(databases.id, existing.id));
            throw said.failed('Failed to start database', err);
          }
        }
      }

      const [volumeClash] = await app.db.select().from(databases).where(eq(databases.volumeName, volumeName));
      if (volumeClash) throw badRequest(`Volume "${volumeName}" already belongs to database "${volumeClash.name}"`);

      // No row claims this volume — but it may still hold someone's data.
      if ((requireFreshVolume || !req.user!.isOperator) && (await volumeExists(volumeName))) {
        if (requireFreshVolume) throw new HttpError(409, 'fresh_volume_required', `A retained volume "${volumeName}" already exists for this name`);
        throw forbidden(
          `A retained volume "${volumeName}" already exists for this name — pick another name, or ask an operator to adopt it`,
        );
      }

      // N17: the project's workspace must have room for one more database —
      // in its count, and in its CPU and memory budgets for the limits the
      // request declares. Asked before the row exists; where the workspace
      // has a limit or a budget, the INSERT repeats the rule and its NULL
      // makes the NOT NULL constraint refuse a loser of a race.
      const charge = { cpuMilli: input.cpuLimitMilli ?? 0, memMb: input.memLimitMb ?? 0 };
      const guarded = await databaseRoom(app.db, input.projectId ?? null);
      await assertDatabaseChargeRoom(app.db, { projectId: input.projectId ?? null, next: charge });
      const guardedInsert = guarded || charge.cpuMilli > 0 || charge.memMb > 0;
      const [created] = await app.db
        .insert(databases)
        .values({
          projectId: input.projectId ?? null,
          // Stamped so the creator keeps access even for a project-less database.
          ownerUserId: req.user!.id,
          name: input.name,
          slug: guardedInsert ? withinDatabaseCharge(input.projectId ?? null, guarded ? withinDatabaseLimit(input.projectId ?? null, slug) : slug, charge) : slug,
          engine: input.engine,
          version,
          status: 'creating',
          containerName,
          volumeName,
          username: cfg.username() ?? null,
          passwordEncrypted: encrypt(password),
          dbName: cfg.dbName() ?? null,
          extensions: input.extensions ?? [],
          webGuiEnabled: input.webGuiEnabled ?? false,
          cpuLimitMilli: input.cpuLimitMilli ?? 0,
          memLimitMb: input.memLimitMb ?? 0,
        })
        .returning()
        .catch(refuseRacedDatabaseLimit);
      if (!created) throw badRequest('Could not create database');
      return { kind: 'created' as const, created };
    });
    if (claimed.kind === 'reused') return claimed.payload;
    const created = claimed.created;
    const said = databaseLog(app.log);

    try {
      // The fresh row's password is what apps will receive; a retained volume
      // under this name holds credentials from the database that created it.
      // Re-key (postgres) or refuse loudly (engines without a re-key) so a
      // remount never boots a server the credentials cannot reach.
      const log = said.log;
      if (requireFreshVolume) {
        await startDatabase(created, log, { requireFreshVolume: true });
      } else {
        if (needsVolumeAdoption(created)) await adoptRetainedVolume(created, log);
        await startDatabase(created, log);
      }
      await app.db
        .update(databases)
        .set({ status: 'running', internalHost: containerName, internalPort: defaultPort(input.engine), initializedAt: new Date() })
        .where(eq(databases.id, created.id));
    } catch (err) {
      await app.db.update(databases).set({ status: 'error' }).where(eq(databases.id, created.id));
      throw said.failed('Failed to start database', err);
    }

    const updated = await app.db.query.databases.findFirst({
      where: eq(databases.id, created.id),
      with: { attachments: { with: { service: true } } },
    });
    void audit(app.db, req.user!.id, 'database.create', input.name);
    app.kernel?.events.emit('database.created', {
      databaseId: created.id,
      // The column is nullable (unlinked legacy rows); the event contract wants a number.
      projectId: created.projectId ?? 0,
      name: created.name,
      engine: created.engine,
    });
    return serialize(updated!, { isAdmin: req.user?.isOperator === true });
  };

  app.post('/', (req) => provisionDatabase(req, createDatabase.parse(req.body)));
  app.post('/empty', { preHandler: app.requireOperator }, (req) => provisionDatabase(req, createEmptyDatabase.parse(req.body), true));

  app.get('/:id', async (req) => {
    const id = num((req.params as { id: string }).id);
    await loadDatabaseForUser(app.db, id, req.user!);
    const d = await app.db.query.databases.findFirst({
      where: eq(databases.id, id),
      with: { attachments: { with: { service: true } } },
    });
    if (!d) throw notFound('Database not found');
    const publicAccess = (await publicAccessSummaries(app.db, [d.id])).get(d.id) ?? null;
    return serialize(d, { isAdmin: req.user?.isOperator === true, publicAccess, nodes: await nodesOf(app.db, [d]) });
  });

  // Start Web Studio (Adminer / Redis Commander GUI) for this database.
  // Studio binds a HOST port serving a database GUI, so it stays operator-only
  // even for a workspace admin: publishing on the host is a host-wide resource
  // (same reasoning as lib/hostPort.ts). The port is LOOPBACK-bound (the
  // container is only ever reached through this panel, never directly), and
  // the response hands back a same-origin proxy path plus an HttpOnly,
  // path-scoped cookie so the embedded GUI rides the panel's own auth.
  app.post('/:id/studio', { preHandler: [app.requireAdmin] }, async (req, reply) => {
    const id = num((req.params as { id: string }).id);
    const d = await loadDatabaseForUser(app.db, id, req.user!);
    if (!(DATABASE_STUDIO_ENGINES as readonly string[]).includes(d.engine)) throw unprocessable('Web Studio is not available for this database engine', 'studio_engine_unsupported');
    const bodyPort = (req.body as { port?: number } | undefined)?.port;
    if (bodyPort !== undefined && (!Number.isInteger(bodyPort) || bodyPort < 1024 || bodyPort > 65535)) {
      throw badRequest('port must be an integer between 1024 and 65535');
    }
    const port = bodyPort ?? (d.webGuiPort || (18000 + (d.id % 1000)));
    // r560: the studio cookie is bound to this operator's tokenVersion — load
    // it before starting anything (logout / deactivation then end the cookie).
    const me = await app.db.query.users.findFirst({ where: eq(users.id, req.user!.id) });
    if (!me) throw unauthorized();
    if (isNodeDatabase(d)) {
      if (bodyPort !== undefined) throw badRequest('A node Studio uses its private database network and has no host port');
      const abort = new AbortController();
      const disconnected = () => { if (!reply.raw.writableFinished) abort.abort(); };
      req.raw.once('aborted', disconnected); reply.raw.once('close', disconnected);
      try { await startNodeStudioForDatabase(app.db, id, abort.signal); }
      finally { req.raw.off('aborted', disconnected); reply.raw.off('close', disconnected); }
      void audit(app.db, req.user!.id, 'database.studio.start', d.name + ' on node #' + d.serverId);
      reply.header('set-cookie', studioCookieSetHeader(id, me, req.protocol === 'https', undefined, await studioCookieEpoch(app.db), authCredentialOf(req.user!)));
      return { ok: true, port: null, url: studioLaunchPath(d), serverId: d.serverId };
    }
    await startDatabaseStudio(d, port, (line) => app.log.info({ component: 'database-studio' }, line));
    await app.db.update(databases).set({ webGuiEnabled: true, webGuiPort: port }).where(eq(databases.id, d.id));
    void audit(app.db, req.user!.id, 'database.studio.start', `${d.name} on :${port}`);
    reply.header('set-cookie', studioCookieSetHeader(id, me, req.protocol === 'https', undefined, await studioCookieEpoch(app.db), authCredentialOf(req.user!)));
    return { ok: true, port, url: studioLaunchPath(d) };
  });

  // Stop Web Studio for this database
  app.delete('/:id/studio', { preHandler: [app.requireAdmin] }, async (req, reply) => {
    const id = num((req.params as { id: string }).id);
    const d = await loadDatabaseForUser(app.db, id, req.user!);
    if (isNodeDatabase(d)) await stopNodeStudioForDatabase(app.db, id);
    else {
      await stopDatabaseStudio(d, (line) => app.log.info({ component: 'database-studio' }, line));
      await app.db.update(databases).set({ webGuiEnabled: false }).where(eq(databases.id, d.id));
    }
    void audit(app.db, req.user!.id, 'database.studio.stop', d.name);
    reply.header('set-cookie', `${studioCookieName(id)}=; Path=/v1/databases/${id}/studio-proxy/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  app.delete('/:id', async (req) => {
    const id = num((req.params as { id: string }).id);
    // Destroying a database is irreversible — resolve access before reading it.
    const target = await loadDatabaseForUser(app.db, id, req.user!);
    await assertDatabaseRole(app.db, target, req.user!, 'admin');
    return mutateDatabase(app.db, target, async () => {
      const d = await app.db.query.databases.findFirst({
        where: eq(databases.id, id),
        with: {
          attachments: {
            with: { service: true },
          },
        },
      });
      if (!d) throw notFound('Database not found');

      const force = (req.query as { force?: string }).force === 'true';

      // A recovery is being replayed into this row: the replay, and what it made
      // on a node, are found again only through it (lib/pitr.ts
      // sweepNodePitrRecoveries). With force it goes all the same: a node that
      // never comes back must not keep the record for good.
      const [replaying] = await app.db.select({ id: pitrRecoveries.id }).from(pitrRecoveries).where(
        and(eq(pitrRecoveries.databaseId, d.id), eq(pitrRecoveries.status, 'running')),
      );
      if (replaying && !force) {
        throw new HttpError(409, 'database_pitr_running', 'A point-in-time recovery into this database has not ended yet. Wait for it to finish, or pass ?force=true to delete the record and leave what the recovery made on the host.');
      }

      const attachedServices =
        d.attachments
          ?.map((a) => (a.service ? { id: a.service.id, name: a.service.name, slug: a.service.slug } : null))
          .filter((s): s is { id: number; name: string; slug: string } => s != null) ?? [];

      // Guard against breaking connected services
      if (attachedServices.length > 0 && !force) {
        const names = attachedServices.map((s) => s.name).join(', ');
        throw badRequest(
          `Cannot delete database "${d.name}": It is locked and actively in use by ${attachedServices.length} service(s) (${names}). Detach these services first or pass ?force=true to override.`,
        );
      }

      // r237: `database:before_delete` was declared as the plugin veto point and
      // never called. A handler returning `allowOrAbort: false` stops the delete
      // before anything is torn down.
      const hooks = app.kernel?.hooks;
      if (hooks?.hasListeners('database:before_delete')) {
        const { attachments: _attachments, ...row } = d;
        const verdict = await hooks.call('database:before_delete', { database: row, allowOrAbort: true });
        if (verdict.allowOrAbort === false) {
          throw conflict(`Deleting database "${d.name}" was refused by a plugin${verdict.reason ? `: ${verdict.reason}` : ''}`);
        }
      }

      const dbLog = (line: string) => app.log.info({ component: 'database' }, line);
      // ── 0.16 T6 node databases (design §5.4 "Delete") ──
      // The container and its bridge go on the node; the volume (the data) only
      // with ?purgeVolume=true. Studio is confirmed removed on that same node;
      // no local helper cleanup is attempted. An unreachable
      // node keeps the row (502) unless ?force=true, which deletes the record
      // and says what was left running on the node.
      let orphanedOnNode: string | null = null;
      if (isNodeDatabase(d)) {
        const runtime = nodeDatabaseRuntime(app.db, d);
        try { await clearNodeStudioForMutation(app.db, d); }
        catch {
          if (!force) throw new HttpError(502, 'node_studio_cleanup_unconfirmed', 'The node Studio could not be removed; the database record and data were retained. Retry, or pass ?force=true to delete the record and leave the Studio on the node.');
          orphanedOnNode = 'Studio nd-node-studio-' + d.id + ' may still run on node #' + d.serverId + '; confirm and remove that managed helper on the node.';
        }
        // ROADMAP item 10: the public-access proxy publishes a port of the node;
        // left behind, it would serve a later database that reuses the slug.
        try { await removeNodePublicAccess(app.db, d); }
        catch {
          if (!force) throw new HttpError(502, 'node_public_access_cleanup_unconfirmed', 'The node could not confirm removing the public access proxy; the database record and data were retained. Retry when the node is back, or pass ?force=true to delete the record and leave the proxy on the node.');
          const proxy = `nd-dbpub-${d.slug}`;
          orphanedOnNode = (orphanedOnNode ? orphanedOnNode + ' ' : '') + `The public access proxy ${proxy} may still publish a port on node #${d.serverId}: remove it there with docker rm -f ${proxy}.`;
        }
        // The PgBouncer sidecar holds the database password; it goes with the database.
        try { await disablePgbouncer(app.db, d, dbLog); }
        catch {
          if (!force) throw new HttpError(502, 'node_pgbouncer_cleanup_unconfirmed', 'The node could not confirm removing the PgBouncer sidecar; the database record and data were retained. Retry when the node is back, or pass ?force=true to delete the record and leave the sidecar on the node.');
          const sidecar = `nd-pgb-${d.slug}`;
          orphanedOnNode = (orphanedOnNode ? orphanedOnNode + ' ' : '') + `The PgBouncer sidecar ${sidecar} may still run on node #${d.serverId}: remove it there with docker rm -f ${sidecar}.`;
        }
        // N12: a standby is a copy, not a backup. On a node too its container and its volume go with the database, before anything else is removed there.
        const nodeStandby = await liveStandby(app.db, d.id);
        if (nodeStandby) {
          // N12: synchronous replication is lifted while the database still answers there: its volume keeps the setting, and a volume started again must not wait for a standby that is gone with the database. With force, what could not be lifted is left as it is.
          if (force) await releaseSynchronousStandby(app.db, d, dbLog).catch(() => undefined);
          else await releaseSynchronousStandby(app.db, d, dbLog);
          try { await discardStandby(app.db, d, nodeStandby, dbLog); }
          catch {
            if (!force) throw new HttpError(502, 'node_standby_cleanup_unconfirmed', 'The node could not confirm removing the standby; the database record and data were retained. Retry when the node is back, or pass ?force=true to delete the record and leave the standby on the node.');
            orphanedOnNode = (orphanedOnNode ? orphanedOnNode + ' ' : '') + `The standby ${nodeStandby.containerName} (volume ${nodeStandby.volumeName}) may still run on node #${d.serverId}: remove it there.`;
          }
        }
        try {
          await runtime.remove({ purgeVolume: (req.query as { purgeVolume?: string }).purgeVolume === 'true' }, dbLog);
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          if (!force) {
            throw new HttpError(
              502,
              'node_unreachable',
              `Could not remove database "${d.name}" from node #${d.serverId}: ${why}. Retry when the node is back, or pass ?force=true to delete the record and leave ${runtime.container} and ${runtime.volume} on the node.`,
            );
          }
          orphanedOnNode = (orphanedOnNode ? orphanedOnNode + ' ' : '') + `${runtime.container} (volume ${runtime.volume}, network ${runtime.network}) may still run on node #${d.serverId}: remove it there with docker rm -f ${runtime.container}.`;
        }
      } else {
        // N12: synchronous replication is lifted while the database still answers: its volume keeps the setting, and a retained volume started again must not wait for a standby that is gone with the database.
        await releaseSynchronousStandby(app.db, d, dbLog);
        await stopDatabase(d, dbLog);
        // N12: a standby is a copy, not a backup: its container and its volume
        // go with the database. The volume a promoted standby brought is the
        // database's own, and stays like any data volume.
        const standby = await liveStandby(app.db, d.id);
        // One Docker would not remove does not keep the database from going: it is an orphan, and said.
        if (standby) await discardStandby(app.db, d, standby, dbLog).catch((err: unknown) => req.log.warn({ err }, 'failed to remove the standby of a deleted database'));
        // r183: the sidecars go with it. Only `nd-db-<slug>` used to be removed:
        // the studio (which holds the credentials) and PgBouncer kept running
        // with the old password, and a later database reusing the slug found
        // `nd-studio-<slug>` "already running" and inherited the stale one.
        await stopDatabaseStudio(d, dbLog);
        await disablePgbouncer(app.db, d, dbLog).catch((err: unknown) =>
          req.log.warn({ err }, 'failed to remove the PgBouncer sidecar after database delete'),
        );
        // 0.14 (M6): the public-access proxy goes before the row transaction (the
        // FK cascade then drops its row). It never throws; a leftover container
        // is an orphan the watchdog removes.
        await removePublicAccessSidecar(app.db, d, dbLog);
      }
      // ── end 0.16 T6 ──
      // Capture the dump paths BEFORE the transaction deletes the rows.
      const backupRows = await app.db.query.backups.findMany({ where: eq(backups.databaseId, d.id) });
      // Atomic row removal (attachments + backups + the database itself commit
      // together) — a mid-delete failure must never leave live rows pointing at
      // already-destroyed artifacts. The volume is intentionally kept = retained.
      await app.db.transaction(async (tx) => {
        await tx.delete(databaseAttachments).where(eq(databaseAttachments.databaseId, d.id));
        await tx.delete(backups).where(eq(backups.databaseId, d.id));
        // Forced past a recovery that had not ended: nothing could end it once this row is gone.
        await tx.update(pitrRecoveries).set({ status: 'failed', error: 'The database was deleted before the recovery ended.', completedAt: new Date() })
          .where(and(eq(pitrRecoveries.databaseId, d.id), eq(pitrRecoveries.status, 'running')));
        await tx.delete(databases).where(eq(databases.id, d.id));
      });
      // S2: its settings rows (backup replica copy log). The sweep catches a miss.
      await deleteOwnedSettings(app.db, 'database', d.id).catch((err: unknown) => req.log.warn({ err, databaseId: d.id }, 'could not remove the database settings rows'));
      // Post-commit best-effort cleanup: unlink the dump files (dumps contain DB
      // credentials, plaintext once decrypted). Files are not transactional — a
      // failure here leaves an orphaned dump, which is logged, not silent.
      for (const b of backupRows) {
        try {
          if (existsSync(b.path)) unlinkSync(b.path);
        } catch (err) {
          req.log.warn({ err, path: b.path }, 'failed to unlink backup file after database delete');
        }
        // r646: the off-site copy goes too. Only the local dump used to be
        // removed, so every remote object of a deleted database stayed in the
        // bucket forever with no row left to find (or prune) it by. Resolved
        // against the destination the row RECORDS — never the active one, which
        // may be another bucket. Best-effort: the rows are already gone.
        if (b.remoteKey) {
          try {
            const outcome = await deleteRemoteBackupForRetention(app.db, b);
            if (outcome === 'unknown-destination') {
              req.log.warn({ remoteKey: b.remoteKey }, 'remote backup of a deleted database left in place: its destination is unknown');
            }
          } catch (err) {
            req.log.warn({ err, remoteKey: b.remoteKey }, 'failed to delete remote backup after database delete');
          }
        }
      }
      void audit(app.db, req.user!.id, 'database.delete', d.name);
      app.kernel?.events.emit('database.deleted', {
        databaseId: d.id,
        name: d.name,
        volumeRetained: !(isNodeDatabase(d) && (req.query as { purgeVolume?: string }).purgeVolume === 'true' && orphanedOnNode === null),
      });
      return orphanedOnNode ? { ok: true, note: orphanedOnNode } : { ok: true };
    });
  });

  // Resource limits — recreates the container if running so they take effect.
  app.patch('/:id/limits', async (req) => {
    const target = await loadDatabaseForUser(app.db, num((req.params as { id: string }).id), req.user!);
    await assertDatabaseRole(app.db, target, req.user!, 'member');
    return mutateDatabase(app.db, target, async (d) => {
      const input = setLimits.parse(req.body);
      const updateData: { cpuShares?: number; cpuLimitMilli?: number; memLimitMb?: number } = {};
      if (input.cpuShares !== undefined) {
        updateData.cpuShares = input.cpuShares ? Math.max(0, input.cpuShares) : 0;
      }
      if (input.cpuLimitMilli !== undefined) {
        updateData.cpuLimitMilli = input.cpuLimitMilli ? Math.max(0, input.cpuLimitMilli) : 0;
      }
      if (input.memLimitMb !== undefined) {
        updateData.memLimitMb = input.memLimitMb ? Math.max(0, input.memLimitMb) : 0;
      }
      if (Object.keys(updateData).length === 0) {
        return { cpuShares: d.cpuShares, cpuLimitMilli: d.cpuLimitMilli, memLimitMb: d.memLimitMb };
      }
      if (isNodeDatabase(d) && d.status === 'running') await clearNodeStudioForMutation(app.db, d);
      // N17: a change is judged only on what it raises — a limit kept or
      // lowered fits, and so does one declared where there was none. The
      // UPDATE carries the rule, so a budget set in the same instant binds.
      const next = databaseCharge({ ...d, ...updateData });
      const chargeGuard = await databaseChargeChangeGuard(app.db, { id: d.id, projectId: d.projectId, ...databaseCharge(d) }, next);
      const [updated] = await app.db
        .update(databases)
        .set(updateData)
        .where(chargeGuard ? and(eq(databases.id, d.id), chargeGuard) : eq(databases.id, d.id))
        .returning();
      if (!updated && chargeGuard) {
        throw new HttpError(
          409,
          'workspace_limit_reached',
          'A workspace this database is filed in received a CPU or memory budget just now and has no room for this. Try again, or ask an operator to raise the budget.',
        );
      }
      if (updated) {
        void audit(app.db, req.user!.id, 'database.limits', `${updated.name}: cpu=${updated.cpuShares} cpus=${updated.cpuLimitMilli / 1000} mem=${updated.memLimitMb}MB`);
      }
      if (updated && updated.status === 'running') {
        // 0.16 T6: through the runtime (the engine functions on the panel host, the agent on a node).
        const runtime = databaseRuntime(app.db, updated);
        const said = databaseLog(app.log);
        await runtime.stop(() => undefined);
        try {
          await runtime.start(said.log);
        } catch (err) {
          // A failed restart must not leave the row claiming `running` with no
          // container — every attached service's healthcheck would then fail
          // against a database the panel insists is up.
          await app.db.update(databases).set({ status: 'error' }).where(eq(databases.id, d.id));
          throw said.failed('The limits are saved, but the database did not start again', err);
        }
      }
      return { cpuShares: updated!.cpuShares, cpuLimitMilli: updated!.cpuLimitMilli, memLimitMb: updated!.memLimitMb };
    });
  });

  app.post('/:id/restart', async (req) => {
    const id = num((req.params as { id: string }).id);
    const target = await loadDatabaseForUser(app.db, id, req.user!);
    await assertDatabaseRole(app.db, target, req.user!, 'member');
    return mutateDatabase(app.db, target, async (d) => {
      // A stopped database has no container to restart: Docker's refusal came back as a 500.
      if (d.status === 'stopped') throw conflict(`${d.name} is stopped. Start it instead.`);
      if (isNodeDatabase(d)) await clearNodeStudioForMutation(app.db, d);
      const said = databaseLog(app.log);
      try {
        await databaseRuntime(app.db, d).restart(said.log);
      } catch (err) {
        // One that never started has no container to restart.
        throw said.failed(`${d.name} could not be restarted`, err, d.status === 'error' ? 'Start it instead.' : undefined);
      }
      await app.db.update(databases).set({ status: 'running' }).where(eq(databases.id, d.id));
      void audit(app.db, req.user!.id, 'database.restart', d.name);
      return { ok: true };
    });
  });

  app.post('/:id/stop', async (req) => {
    const id = num((req.params as { id: string }).id);
    const target = await loadDatabaseForUser(app.db, id, req.user!);
    await assertDatabaseRole(app.db, target, req.user!, 'member');
    return mutateDatabase(app.db, target, async (d) => {
      if (isNodeDatabase(d)) await clearNodeStudioForMutation(app.db, d);
      const said = databaseLog(app.log);
      await databaseRuntime(app.db, d).stop(said.log).catch((err: unknown) => { throw said.failed(`${d.name} could not be stopped`, err); });
      await app.db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, d.id));
      void audit(app.db, req.user!.id, 'database.stop', d.name);
      app.kernel?.events.emit('database.stopped', {
        databaseId: d.id,
      });
      return { ok: true };
    });
  });

  app.post('/:id/start', async (req) => {
    const id = num((req.params as { id: string }).id);
    const target = await loadDatabaseForUser(app.db, id, req.user!);
    await assertDatabaseRole(app.db, target, req.user!, 'member');
    return mutateDatabase(app.db, target, async (d) => {
      if (isNodeDatabase(d)) await clearNodeStudioForMutation(app.db, d);
      // A row can sit in 'error' with a NULL marker (failed first attempt) —
      // starting it must clear the same retained-volume gate as a create/retry.
      const runtime = databaseRuntime(app.db, d);
      const said = databaseLog(app.log);
      try {
        if (needsVolumeAdoption(d)) await runtime.adoptRetainedVolume(said.log);
        await runtime.start(said.log);
      } catch (err) {
        throw said.failed('Failed to start database', err);
      }
      // N12: a release that was named, not read, is tried: one the server does
      // not stay up in is undone here (the container removed, the name still
      // open) and the start is refused with the reason.
      if (d.versionNamedAt != null) {
        await settleNamedVersion(app.db, d, (line) => runtime.stop(line), (line) => app.log.info({ component: 'database' }, line));
      }
      await app.db
        .update(databases)
        .set({ status: 'running', initializedAt: d.initializedAt ?? new Date() })
        .where(eq(databases.id, d.id));
      void audit(app.db, req.user!.id, 'database.start', d.name);
      app.kernel?.events.emit('database.started', {
        databaseId: d.id,
      });
      return { ok: true };
    });
  });

  app.get('/:id/logs', async (req) => {
    const id = num((req.params as { id: string }).id);
    const d = await loadDatabaseForUser(app.db, id, req.user!);
    // r218: clamped. Any viewer could ask for `?lines=1e9` (or a negative /
    // fractional value docker rejects) and have `docker logs` fill the
    // capture buffer.
    const requested = Math.trunc(Number((req.query as { lines?: string }).lines));
    const lines = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 5000) : 100;
    const logs = await databaseRuntime(app.db, d).logs(lines);
    return { logs };
  });

  // Credential reveal (password + full URI) — audited.
  //
  // This was instance-operator-only, which is stricter than the published
  // permission matrix and made the workspace model useless for teams: a
  // workspace admin could not read the password of their OWN database. It is
  // now `admin` on the database (operators still qualify, since they resolve as
  // `owner` everywhere) — a `member` or `viewer` still cannot.
  app.get('/:id/credentials', async (req) => {
    const id = num((req.params as { id: string }).id);
    const d = await loadDatabaseForUser(app.db, id, req.user!);
    await assertDatabaseRole(app.db, d, req.user!, 'admin');
    const cfg = ENGINES[d.engine];
    const password = d.passwordEncrypted ? decrypt(d.passwordEncrypted) : '';
    const connStr = connectionString(d);
    void audit(app.db, req.user!.id, 'database.credentials.reveal', d.name);
    return {
      engine: d.engine,
      username: cfg?.username() ?? d.username,
      password,
      database: cfg?.dbName() ?? d.dbName,
      internalHost: d.internalHost,
      internalPort: d.internalPort,
      connectionString: connStr,
      // 0.14 (M7): the URI through the public-access proxy, while it is enabled.
      publicConnectionString: await publicConnectionString(app.db, d, password),
    };
  });
};

/**
 * 0.14 (M7): the connection URI through the public-access sidecar, or null
 * while public access is off. Postgres in terminate mode gets
 * `?sslmode=require` (Traefik's default certificate cannot pass verify-full
 * unless an uploaded certificate covers the host); redis/valkey get the TLS
 * scheme and mongo `tls=true`. Never throws: the credentials reveal must not
 * fail because the public-access table is unreadable.
 */
async function publicConnectionString(db: Parameters<typeof getPublicAccessRow>[0], d: Database, password: string) {
  try {
    const row = await getPublicAccessRow(db, d.id);
    const cfg = ENGINES[d.engine];
    if (!row?.enabled || !cfg) return null;
    const host = await publicHostFor(db, d, row.tlsHostname);
    if (!host) return null;
    const uri = cfg.connectionString(host, row.publicPort, cfg.username() ?? '', password, cfg.dbName());
    if (row.tlsMode !== 'terminate') return uri;
    if (d.engine === 'postgres') return `${uri}?sslmode=require`;
    if (d.engine === 'redis' || d.engine === 'keydb' || d.engine === 'dragonfly') return uri.replace(/^redis:\/\//, 'rediss://');
    if (d.engine === 'valkey') return uri.replace(/^valkey:\/\//, 'valkeys://');
    if (d.engine === 'mongo') return `${uri}/?tls=true`;
    return uri;
  } catch {
    return null;
  }
}

// ── Service ↔ database attachments ────────────────────────────────────────
// The default alias of an engine is lib/databaseAlias.ts (shared with the instance file, N14).

/** Attachment management. Mounted under /services. */
export const attachmentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/:id/attachments', async (req) => {
    const id = num((req.params as { id: string }).id);
    await loadServiceForUser(app.db, id, req.user!);
    const rows = await app.db.query.databaseAttachments.findMany({ where: eq(databaseAttachments.serviceId, id) });
    const out = [];
    for (const a of rows) {
      const d = await app.db.query.databases.findFirst({ where: eq(databases.id, a.databaseId) });
      out.push({ id: a.id, databaseId: a.databaseId, envAlias: a.envAlias, database: d ? { name: d.name, engine: d.engine, status: d.status } : null });
    }
    return out;
  });

  app.post('/:id/attachments', async (req) => {
    const id = num((req.params as { id: string }).id);
    // Validates databaseId (positive int) and the env alias charset — an alias
    // like `MY ALIAS` would otherwise be injected verbatim into the service's
    // runtime env and break `docker run --env-file` at deploy time.
    const input = createAttachment.parse(req.body ?? {});
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // Write route → `member` floor (docs/WORKSPACES_RBAC.md): a viewer is
    // read-only. Attaching injects the database's decrypted connection string
    // into the service's runtime env at deploy time.
    await assertServiceRole(app.db, svc, req.user!, 'member');
    // BOTH sides need an access decision. Checking only the service let a
    // member attach ANY database id to a service they own — the deploy
    // pipeline then injects that database's decrypted password and connection
    // string into their container env (engine/pipeline.ts), handing them full
    // read/write access to another tenant's data.
    const d = await loadDatabaseForUser(app.db, input.databaseId, req.user!);
    // Visibility alone is not enough: the attachment ships the database's
    // ADMIN-only password into the service env (the /credentials route sits at
    // `admin` for exactly this reason), so attaching demands the same tier —
    // a viewer-or-member seat on the database's workspace is not consent to
    // hand its password to a container.
    await assertDatabaseRole(app.db, d, req.user!, 'admin');
    // ── 0.16 T6 node databases (design §5.5, O2) ── same host only: a
    // database's hostname resolves only where it runs (both NULL = the panel
    // host, every 0.15 attachment). Fan-out targets would run the service on
    // other nodes, which never reach a node database.
    const hostRefusal =
      (await attachmentHostMismatch(app.db, svc, d)) ??
      (d.serverId != null
        ? await fanoutDatabaseHostRefusal(app.db, { ...svc, id }, (await app.db.query.serviceTargets.findMany({ where: eq(serviceTargets.serviceId, id) })).map((t) => t.serverId), d)
        : null);
    if (hostRefusal) throw hostRefusal;
    // ── end 0.16 T6 ──
    const envAlias = input.envAlias ?? aliasFor(d.engine);
    if (input.reuseExisting) {
      const existing = await app.db.query.databaseAttachments.findFirst({
        where: and(eq(databaseAttachments.serviceId, id), eq(databaseAttachments.databaseId, input.databaseId)),
      });
      if (existing) return { id: existing.id, databaseId: existing.databaseId, envAlias: existing.envAlias };
    }
    // F138: the deploy pipeline injects `env[envAlias] = connectionString(d)`
    // per attachment, last row wins — a second database under an alias the
    // service already uses (the per-engine default, e.g. DATABASE_URL) would
    // silently repoint the app at the newer database on its next deploy.
    const aliasOwner = await app.db.query.databaseAttachments.findFirst({
      where: and(eq(databaseAttachments.serviceId, id), eq(databaseAttachments.envAlias, envAlias)),
    });
    if (aliasOwner && aliasOwner.databaseId !== input.databaseId) {
      throw conflict(`${envAlias} is already injected by another attached database — choose a different env alias`);
    }
    const [a] = await app.db
      .insert(databaseAttachments)
      .values({ serviceId: id, databaseId: input.databaseId, envAlias })
      .returning()
      .catch((err: unknown) => {
        // F137: drizzle wraps the driver error (DrizzleQueryError, "Failed
        // query: …"); the SQLite UNIQUE text lives on `cause`.
        const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
        if ([err, cause].some((e) => e instanceof Error && /UNIQUE constraint/.test(e.message))) {
          return [] as typeof databaseAttachments.$inferSelect[];
        }
        throw err;
      });
    if (!a) throw badRequest('Already attached');
    void audit(app.db, req.user!.id, 'database.attach', `${d.name} → ${svc.name}`);
    return { id: a.id, databaseId: input.databaseId, envAlias };
  });

  app.delete('/:id/attachments/:attId', async (req) => {
    const id = num((req.params as { id: string }).id);
    const attId = num((req.params as { attId: string }).attId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // Detaching breaks the runtime env of a (possibly shared) service — a
    // write, not a read.
    await assertServiceRole(app.db, svc, req.user!, 'member');
    const deleted = await app.db
      .delete(databaseAttachments)
      .where(and(eq(databaseAttachments.id, attId), eq(databaseAttachments.serviceId, id)))
      .returning({ id: databaseAttachments.id, databaseId: databaseAttachments.databaseId });
    if (deleted.length === 0) throw notFound('Attachment not found');
    // F890: the attachment is what put the database on the service's bridge
    // (attachDatabaseToServiceBridges) — take it off, or the network path
    // outlives the attachment, and (with no row left for F843's delete-time
    // disconnect) the service, reaching whoever takes the slug next.
    // Best-effort, like F843: the row is gone either way.
    const detached = await app.db.query.databases
      .findFirst({ where: eq(databases.id, deleted[0]!.databaseId), columns: { containerName: true, serverId: true, slug: true, nodeContainerName: true } })
      .catch(() => undefined);
    // ── 0.16 T6 node databases (O7) ── the service's container leaves the database's bridge on the node.
    if (detached?.serverId != null && svc.runtimeId && svc.serverId === detached.serverId) {
      await nodeDatabaseRuntime(app.db, { ...(detached as Database), id: deleted[0]!.databaseId }).disconnect(svc.runtimeId);
    }
    // ── end 0.16 T6 ──
    if (detached?.containerName) {
      const container = detached.containerName;
      await capture('docker', ['network', 'disconnect', serviceBridgeName(svc.slug), container]).catch((err: unknown) =>
        req.log.warn({ err, container }, 'could not disconnect database from the service bridge'),
      );
    }
    void audit(app.db, req.user!.id, 'database.detach', `${svc.name}#${attId}`);
    return { ok: true };
  });
};
