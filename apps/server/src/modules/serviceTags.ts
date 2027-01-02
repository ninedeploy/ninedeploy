import { and, eq, gt, inArray, notInArray, or, sql } from 'drizzle-orm';
import {
  labels,
  projects,
  serviceLabels,
  serviceProjects,
  serviceWorkspaces,
  workspaces,
  type DB,
} from '@ninedeploy/db';
import type { FastifyPluginAsync } from 'fastify';
import { setServiceTags, type ServiceTags, type WorkspaceRole } from '@ninedeploy/schemas';
import { audit } from '../lib/audit.js';
import { assertServiceRole, loadServiceForUser, roleAtLeast } from '../lib/resourceAccess.js';
import { forbidden, parseId } from '../lib/errors.js';
import {
  assertServiceWorkspaceRoom,
  budgetCounts,
  isServiceSeatLimitRefusal,
  racedLimit,
  seatRefusal,
  serviceCharge,
  serviceFitsWorkspace,
  workspaceRequired,
  workspaceRequiredError,
} from '../lib/workspaceLimits.js';
import { visibleLabelIds } from './labels.js';
import { visibleProjectIds } from './projects.js';
import { visibleWorkspaceIds } from './workspaces.js';

/**
 * Service tag endpoints.
 *
 * Two distinct concerns:
 *   1. `PUT /v1/services/:id/tags` — set the full project / workspace / label
 *      membership of a service in a single round-trip. Idempotent: a missing
 *      id set is the same as an empty array (the dimension is cleared).
 *   2. `GET /v1/services/:id/tags` — read the current membership with the
 *      resolved names so the UI can render chip labels.
 *
 * Authorization: reading needs any seat on the service. Writing needs `admin`
 * or higher on it (`assertServiceRole`) AND every target
 * project/workspace/label must be one the caller belongs to (or operator).
 * This keeps a member from re-homing their service into another tenant's
 * workspace, and keeps a `viewer` from re-homing it at all.
 */
export const serviceTagRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/:id/tags', async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const user = req.user!;
    // Throws 404 (not 403) when the service is not visible — same as the rest
    // of /v1/services so the surface is consistent.
    await loadServiceForUser(app.db, id, user);
    return getServiceTags(app.db, id);
  });

  app.put('/:id/tags', async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const user = req.user!;
    const input = setServiceTags.parse(req.body);
    const svc = await loadServiceForUser(app.db, id, user);
    // Re-homing a service between workspaces changes who can reach it at all,
    // so it sits above ordinary configuration writes: `admin`+ on the service.
    await assertServiceRole(app.db, svc, user, 'admin');

    // Validate every target id is one the caller is allowed to assign.
    // Operators skip these checks.
    const current = await getServiceTags(app.db, id);
    // N17: every workspace the service is newly tagged into needs room for it
    // — a slot, and room in its CPU and memory budgets for what the service
    // holds. Answered before anything is written; `replaceServiceTags` repeats
    // the rules when the seats are written.
    const added = input.workspaceIds.filter((w) => !current.workspaces.some((seat) => seat.id === w));
    await assertServiceWorkspaceRoom(app.db, added, { charge: { serviceId: id, next: serviceCharge(svc), counted: budgetCounts(svc) } });
    let workspaceIds = input.workspaceIds;
    let projectIds = input.projectIds;
    let labelIds = input.labelIds;
    if (!user.isOperator) {
      // r156: links the caller cannot manage are NOT theirs to remove. A
      // service shared into workspaces A and B let an admin of A evict B's
      // whole team by PUTting [A]. Such links now survive every PUT, and
      // resending them unchanged is not an "add" that needs visibility —
      // which also stops the UI's full-set round-trip from 403ing.
      const currentWs = current.workspaces.map((w) => w.id);
      const adminWs = new Set(
        (await app.db.query.workspaceMembers.findMany({ where: (m, { eq: eqOp }) => eqOp(m.userId, user.id) }))
          .filter((m) => roleAtLeast(m.role as WorkspaceRole, 'admin'))
          .map((m) => m.workspaceId),
      );
      const addedWs = [...new Set(input.workspaceIds.filter((w) => !currentWs.includes(w)))];
      const allowedWorkspaces = await visibleWorkspaceIds(app.db, user, addedWs);
      if (allowedWorkspaces.length !== addedWs.length) {
        throw forbidden('One or more target workspaces are not visible to you');
      }
      workspaceIds = [...new Set([...input.workspaceIds, ...currentWs.filter((w) => !adminWs.has(w))])];

      // `member` floor: tagging makes the pipeline decrypt the project's shared
      // env into this service — a viewer seat must not unlock that (r095).
      const currentProjects = current.projects.map((p) => p.id);
      const addedProjects = [...new Set(input.projectIds.filter((p) => !currentProjects.includes(p)))];
      const allowedProjects = await visibleProjectIds(app.db, user, addedProjects, 'member');
      if (allowedProjects.length !== addedProjects.length) {
        throw forbidden('One or more target projects are not visible to you');
      }
      const manageableProjects = new Set(await visibleProjectIds(app.db, user, currentProjects, 'admin'));
      projectIds = [...new Set([...input.projectIds, ...currentProjects.filter((p) => !manageableProjects.has(p))])];
      // r285: the same r156 rule for labels. Labels are workspace-scoped, so
      // an admin of workspace A PUTting `labelIds: []` stripped workspace B's
      // labels off a shared service. Labels the caller cannot see survive;
      // only newly added ones need visibility (so the UI's full-set
      // round-trip of B's labels no longer 403s either).
      const currentLabels = current.labels.map((l) => l.id);
      const addedLabels = [...new Set(input.labelIds.filter((l) => !currentLabels.includes(l)))];
      const allowedLabels = await visibleLabelIds(app.db, user, addedLabels);
      if (allowedLabels.length !== addedLabels.length) {
        throw forbidden('One or more target labels are not visible to you');
      }
      const manageableLabels = new Set(await visibleLabelIds(app.db, user, currentLabels));
      labelIds = [...new Set([...input.labelIds, ...currentLabels.filter((l) => !manageableLabels.has(l))])];
      // N17: where the instance requires a service to belong to a workspace,
      // this change may not leave it in none — judged on what will be
      // written, after the seats the caller cannot manage were kept.
      if (workspaceIds.length === 0 && (await workspaceRequired(app.db))) {
        throw workspaceRequiredError('service.left');
      }
    }

    await replaceServiceTags(app.db, id, projectIds, workspaceIds, labelIds);
    void audit(app.db, user.id, 'service.tags', `service #${id}`);
    return getServiceTags(app.db, id);
  });
};

/**
 * Read a service's full tag set, returning the resolved project / workspace /
 * label rows so the UI doesn't have to perform N lookups.
 */
export async function getServiceTags(db: DB, serviceId: number): Promise<ServiceTags> {
  const [projLinks, wsLinks, labelLinks] = await Promise.all([
    db
      .select({
        id: projects.id,
        name: projects.name,
        slug: projects.slug,
      })
      .from(serviceProjects)
      .innerJoin(projects, eq(projects.id, serviceProjects.projectId))
      .where(eq(serviceProjects.serviceId, serviceId)),
    db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        slug: workspaces.slug,
      })
      .from(serviceWorkspaces)
      .innerJoin(workspaces, eq(workspaces.id, serviceWorkspaces.workspaceId))
      .where(eq(serviceWorkspaces.serviceId, serviceId)),
    db
      .select({
        id: labels.id,
        name: labels.name,
        color: labels.color,
      })
      .from(serviceLabels)
      .innerJoin(labels, eq(labels.id, serviceLabels.labelId))
      .where(eq(serviceLabels.serviceId, serviceId)),
  ]);
  return {
    serviceId,
    projects: projLinks,
    workspaces: wsLinks,
    labels: labelLinks,
  };
}

/**
 * Replace the service's project/workspace/label memberships in a single
 * transaction. The `incoming` lists are the desired end state; rows that
 * should disappear are deleted, rows that should appear are inserted.
 *
 * `serviceProjects`, `serviceWorkspaces`, and `serviceLabels` all use a
 * composite primary key on (serviceId, *) so a duplicate insert is a no-op
 * upsert: we DELETE rows not in the new set first, then INSERT the new rows.
 */
export async function replaceServiceTags(
  db: DB,
  serviceId: number,
  projectIds: number[],
  workspaceIds: number[],
  labelIds: number[],
): Promise<void> {
  await db.transaction(async (tx) => {
    // Projects: clear, then add. Unique on (serviceId, projectId).
    await tx.delete(serviceProjects).where(
      and(eq(serviceProjects.serviceId, serviceId), notInArray(serviceProjects.projectId, projectIds)),
    );
    if (projectIds.length > 0) {
      await tx
        .insert(serviceProjects)
        .values(projectIds.map((projectId) => ({ serviceId, projectId })))
        .onConflictDoNothing();
    }

    // Workspaces
    await tx.delete(serviceWorkspaces).where(
      and(eq(serviceWorkspaces.serviceId, serviceId), notInArray(serviceWorkspaces.workspaceId, workspaceIds)),
    );
    if (workspaceIds.length > 0) {
      // N17: a workspace at its service limit takes no new member, and one
      // with a CPU or memory budget takes none that does not fit it. Only the
      // target workspaces that have a limit or a budget are read — after the
      // DELETE above, so this transaction holds the database's write lock —
      // and the rule is then part of the INSERT: `service_id` is NULL when
      // the workspace is full, its NOT NULL constraint refuses the
      // statement, and the transaction with it. Two services joining one
      // last slot cannot both pass. (The filter is repeated in JavaScript: a
      // test double answers a SELECT without its WHERE clause.)
      const withLimit = await tx
        .select({ id: workspaces.id, maxServices: workspaces.maxServices, maxCpuMilli: workspaces.maxCpuMilli, maxMemoryMb: workspaces.maxMemoryMb })
        .from(workspaces)
        .where(
          and(
            inArray(workspaces.id, workspaceIds),
            or(gt(workspaces.maxServices, 0), gt(workspaces.maxCpuMilli, 0), gt(workspaces.maxMemoryMb, 0)),
          ),
        );
      const limited = new Set(withLimit.filter((w) => w.maxServices > 0 || w.maxCpuMilli > 0 || w.maxMemoryMb > 0).map((w) => w.id));
      await tx
        .insert(serviceWorkspaces)
        .values(
          workspaceIds.map((workspaceId) => ({
            serviceId: limited.has(workspaceId)
              ? sql`case when ${serviceFitsWorkspace(serviceId, workspaceId)} then ${serviceId} else null end`
              : serviceId,
            workspaceId,
          })),
        )
        .onConflictDoNothing()
        .catch(async (err: unknown) => {
          if (!isServiceSeatLimitRefusal(err)) throw err;
          // The service's row exists by now: read once more which workspace
          // refused, and name it. When none does — the limit moved again —
          // the answer stays the generic one.
          await seatRefusal(db, serviceId, workspaceIds);
          throw racedLimit('service');
        });
    }

    // Labels
    await tx.delete(serviceLabels).where(
      and(eq(serviceLabels.serviceId, serviceId), notInArray(serviceLabels.labelId, labelIds)),
    );
    if (labelIds.length > 0) {
      await tx
        .insert(serviceLabels)
        .values(labelIds.map((labelId) => ({ serviceId, labelId })))
        .onConflictDoNothing();
    }
  });
}

/**
 * Apply the default tag set for a freshly-created service: every workspace the
 * caller holds a seat in, no projects, no labels.
 *
 * r152: operators used to get EVERY workspace on the instance. Registration
 * gives each user an `owner` seat in a personal workspace, so an operator's
 * service became `owner`-editable by every account — which could swap its
 * image, read its secrets or delete it. Operators already see everything via
 * `serviceRole`; tagging stays limited to their own seats like anyone else.
 */
export async function applyDefaultTags(
  db: DB,
  user: { id: number; isOperator: boolean },
  serviceId: number,
): Promise<void> {
  const workspaceIds = await defaultWorkspaceIdsForUser(db, user);
  await replaceServiceTags(db, serviceId, [], workspaceIds, []);
}

/** The workspaces a new resource is tagged into by default: the caller's own seats. */
export async function defaultWorkspaceIdsForUser(db: DB, user: { id: number }): Promise<number[]> {
  const ms = await db.query.workspaceMembers.findMany({
    where: (m, { eq: eqOp }) => eqOp(m.userId, user.id),
  });
  return ms.map((m) => m.workspaceId);
}
