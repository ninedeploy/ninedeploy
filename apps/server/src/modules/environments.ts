import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from '@oxog/vld';
import { environments, services } from '@ninedeploy/db';
import { audit } from '../lib/audit.js';
import { assertWorkspaceRole, environmentVisibility, isWorkspaceMember } from '../lib/resourceAccess.js';
import { badRequest, isUniqueViolation, notFound, parseId } from '../lib/errors.js';

/**
 * Environments — named deployment lanes (production / staging / development)
 * inside a workspace. Services opt in via `services.environment_id`; the
 * promote flow builds on this grouping.
 *
 * RBAC mirrors projects and labels: reads need any seat in the workspace,
 * writes need `member`, deletion needs `admin` (detaching every service in
 * a lane is a structural change). 0.16.13: the `protected` and
 * `requireApproval` switches need `admin` too (lib/protectedLanes.ts).
 */

// F641: trim BEFORE min(1) — the routes store the trimmed name, so a
// whitespace-only name used to pass validation and land as "".
const environmentCreate = z.object({
  workspaceId: z.number().int().positive(),
  name: z.string().trim().min(1).max(80),
});

const environmentPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  protected: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
});

function serialize(row: typeof environments.$inferSelect, serviceCount: number) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    slug: row.slug,
    serviceCount,
    protected: row.protected,
    requireApproval: row.requireApproval,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * r361: a lane in a workspace the caller holds no seat in answers the same 404
 * as a missing id (the loader convention in lib/resourceAccess.ts) — a 403
 * confirmed another tenant's lane existed. A seat below the required role
 * still gets 403: that caller can already list the lane.
 */
async function assertEnvironmentRole(
  db: Parameters<typeof assertWorkspaceRole>[0],
  workspaceId: number,
  user: Parameters<typeof assertWorkspaceRole>[2],
  required: 'member' | 'admin',
): Promise<void> {
  if (!user.isOperator && !(await isWorkspaceMember(db, workspaceId, user))) {
    throw notFound('Environment not found');
  }
  await assertWorkspaceRole(db, workspaceId, user, required);
}

export const environmentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  // List environments (with live service counts) across the caller's
  // workspaces, plus (0.15) those an access grant names. Operators see the
  // whole instance.
  app.get('/', async (req) => {
    const user = req.user!;
    const scope = await environmentVisibility(app.db, user);
    const all = await app.db.query.environments.findMany({ orderBy: [asc(environments.name)] });
    const visible =
      scope === null
        ? all
        : all.filter((e) => (e.workspaceId != null && scope.workspaceIds.has(e.workspaceId)) || scope.environmentIds.has(e.id));
    const counts = new Map<number, number>();
    for (const s of await app.db.select({ id: services.id, environmentId: services.environmentId }).from(services)) {
      if (s.environmentId != null) counts.set(s.environmentId, (counts.get(s.environmentId) ?? 0) + 1);
    }
    return visible.map((e) => serialize(e, counts.get(e.id) ?? 0));
  });

  // Create an environment in a workspace (member floor — a viewer seat
  // stays read-only).
  app.post('/', async (req) => {
    const input = environmentCreate.parse(req.body);
    const user = req.user!;
    await assertWorkspaceRole(app.db, input.workspaceId, user, 'member');
    const slug =
      input.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'env';
    let row: typeof environments.$inferSelect | undefined;
    try {
      [row] = await app.db
        .insert(environments)
        .values({ workspaceId: input.workspaceId, name: input.name.trim(), slug })
        .returning();
    } catch (err) {
      // The (workspace_id, name) unique index is the race backstop for
      // concurrent creates — translate it into the same clean response the
      // pre-check would produce. SQLite names columns with dots in the
      // constraint message, not the JS field names.
      if (isUniqueViolation(err, /UNIQUE constraint failed: environments\.(workspace_id|name)/i)) {
        throw badRequest('An environment with this name already exists in the workspace');
      }
      throw err;
    }
    if (!row) throw badRequest('Could not create environment');
    void audit(app.db, user.id, 'environment.create', `${row.name} (ws ${input.workspaceId})`);
    return serialize(row, 0);
  });

  // Rename an environment (member floor on its workspace). 0.16.13: turning
  // `protected` or `requireApproval` on or off needs `admin` — a member could
  // otherwise lift the very gate that keeps the lane's secrets from them.
  app.patch('/:id', async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const input = environmentPatch.parse(req.body);
    const user = req.user!;
    const row = await app.db.query.environments.findFirst({ where: eq(environments.id, id) });
    if (!row) throw notFound('Environment not found');
    const switches = input.protected !== undefined || input.requireApproval !== undefined;
    await assertEnvironmentRole(app.db, row.workspaceId, user, switches ? 'admin' : 'member');
    let updated: typeof environments.$inferSelect | undefined;
    try {
      [updated] = await app.db
        .update(environments)
        .set({
          ...(input.name != null ? { name: input.name.trim() } : {}),
          ...(input.protected !== undefined ? { protected: input.protected } : {}),
          ...(input.requireApproval !== undefined ? { requireApproval: input.requireApproval } : {}),
          updatedAt: new Date(),
        })
        .where(eq(environments.id, id))
        .returning();
    } catch (err) {
      // F640: a rename onto a taken name hits the same (workspace_id, name)
      // unique index as create — answer the same 400, not a raw 500.
      if (isUniqueViolation(err, /UNIQUE constraint failed: environments\.(workspace_id|name)/i)) {
        throw badRequest('An environment with this name already exists in the workspace');
      }
      throw err;
    }
    if (!updated) throw badRequest('Could not update environment');
    void audit(app.db, user.id, 'environment.update', updated.name);
    if (input.protected !== undefined && input.protected !== row.protected) {
      void audit(app.db, user.id, input.protected ? 'environment.protect' : 'environment.unprotect', updated.name);
    }
    if (input.requireApproval !== undefined && input.requireApproval !== row.requireApproval) {
      void audit(
        app.db,
        user.id,
        input.requireApproval ? 'environment.approval_on' : 'environment.approval_off',
        updated.name,
      );
    }
    // F642: report the lane's live service count, as the list route does.
    const members = await app.db
      .select({ id: services.id })
      .from(services)
      .where(eq(services.environmentId, id));
    return serialize(updated, members.length);
  });

  // Delete an environment. Services in the lane survive, detached
  // (environment_id SET NULL) — deleting a lane must never delete apps.
  app.delete('/:id', async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const user = req.user!;
    const row = await app.db.query.environments.findFirst({ where: eq(environments.id, id) });
    if (!row) throw notFound('Environment not found');
    await assertEnvironmentRole(app.db, row.workspaceId, user, 'admin');
    await app.db.delete(environments).where(eq(environments.id, id));
    void audit(app.db, user.id, 'environment.delete', row.name);
    return { ok: true };
  });
};
