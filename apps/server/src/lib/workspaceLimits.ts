import { and, desc, eq, gt, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { backups, databases, projects, serviceWorkspaces, services, workspaces, type DB, type Service } from '@ninedeploy/db';
import type { WorkspaceDefaultLimits, WorkspaceLimits } from '@ninedeploy/schemas';
import { MAX_REPLICAS } from '../engine/dockerNames.js';
import { HttpError } from './errors.js';
import { getSettingJson, setSettingJson } from './settings.js';
import { runtimeReplicaCounts } from './runtimeReplicaCounts.js';

/**
 * N17: a workspace's limits — the services and databases it holds, how many
 * of its deploys run at once, and the CPU and memory its services may hold.
 * An instance operator sets them (`PATCH /v1/workspaces/:id/limits`); `0` is
 * no limit and the default, so an upgrade changes nothing. They hold for
 * every caller, operators included: a workspace never holds more than its
 * limit unless an operator lowers the limit under what it holds, and then
 * nothing new is admitted there.
 *
 * What is counted is what the workspace can see:
 *   • services — the services tagged into it (`service_workspaces`);
 *   • databases — the databases filed in its projects;
 *   • deploys — the `building` / `deploying` deploys of its services;
 *   • CPU and memory — what each Docker service holds against a budget: its
 *     declared limit times the most containers it can run at once;
 *   • backup storage — what the completed backups of its databases occupy
 *     against a budget: their dumps, and the backups of their volumes. A
 *     backup is refused before it is taken, never deleted after.
 * An ephemeral PR preview, and the database copies made for one, are copies
 * of resources already counted, capped by their parent's preview limit: they
 * are neither counted nor refused. A resource outside every workspace (an
 * untagged service, a database with no project) is charged to no workspace —
 * so an operator can require that there be none (`workspaceRequired`).
 *
 * Each rule is written twice on purpose. `assert*Room` answers BEFORE a row
 * is made or changed and names the workspace; the `*Fits*` fragments repeat
 * the rule inside the INSERT or UPDATE that takes the resource, where
 * SQLite's single writer makes it binding when two requests race for the
 * last of a limit. The backup budget is the exception: one writer (the
 * scheduler, one backup of a database at a time) plus a manual route, so the
 * assert alone is the rule.
 */

export const WORKSPACE_LIMIT_CODE = 'workspace_limit_reached';

/**
 * A workspace named in a count is an id or an SQL expression. A column comes
 * as raw SQL, never as drizzle's column object: drizzle renders a bare column
 * of a table the statement does not join unqualified ("id"), which is
 * ambiguous inside these joins.
 */
const WORKSPACE_ID = sql`workspaces.id`;

/** Stands for "no service to leave out of a count": no service has this id. */
const EXCLUDE_NONE = -1;

/** Services counted against the workspace `workspace` names. */
const serviceCount = (workspace: number | SQLWrapper): SQL<number> =>
  sql`(select count(*) from service_workspaces as member
    join services as s on s.id = member.service_id
    where member.workspace_id = ${workspace} and s.is_ephemeral_preview = 0)`;

/** Databases counted against the workspace `workspace` names. */
const databaseCount = (workspace: number | SQLWrapper): SQL<number> =>
  sql`(select count(*) from databases as d
    join projects as p on p.id = d.project_id
    where p.workspace_id = ${workspace} and d.preview_copy_of is null)`;

/**
 * Deploys of the workspace's services that run now. A deploy a restart left
 * behind holds nothing while its recovery pends — the worker's own count of a
 * server's deploys skips the same rows.
 */
const runningDeployCount = (workspace: number | SQLWrapper): SQL<number> =>
  sql`(select count(*) from deployments as d
    join service_workspaces as member on member.service_id = d.service_id
    where member.workspace_id = ${workspace} and d.status in ('building', 'deploying')
      and not exists (select 1 from primary_transitions as t where t.deployment_id = d.id and t.interrupted = 1)
      and not exists (select 1 from swarm_transitions as t where t.deployment_id = d.id and t.interrupted = 1))`;

// ── CPU and memory budgets: the rule in SQL ────────────────────────────────

/** `serviceCharge`'s capacity, for a services row aliased `s`: the most containers it can run at once. (SQLite has no `least`; `min` with two arguments is its scalar form.) */
const CAPACITY = sql`min(${sql.raw(String(MAX_REPLICAS))}, max(1, s.replicas, coalesce(s.runtime_replicas, 0), coalesce(cast(json_extract(s.autoscale, '$.maxReplicas') as integer), 0)))`;
/** Services a budget counts, for a services row aliased `s`: Docker services that are not PR previews. */
const CHARGED = sql`s.type = 'docker' and s.is_ephemeral_preview = 0`;
/** For each budget, the services column whose declared limits it sums. */
const LIMIT_COLUMN = { cpu: 'cpu_limit_milli', mem: 'mem_limit_mb' } as const;
type Resource = keyof typeof LIMIT_COLUMN;

/** What the workspace's counted services hold against a budget, the service `exclude` left out of it. */
const serviceHeldSum = (workspace: number | SQLWrapper, exclude: number | SQLWrapper, resource: Resource): SQL<number> =>
  sql`(select coalesce(sum(s.${sql.raw(LIMIT_COLUMN[resource])} * ${CAPACITY}), 0) from service_workspaces as member
    join services as s on s.id = member.service_id
    where member.workspace_id = ${workspace} and member.service_id <> ${exclude} and ${CHARGED})`;

/** Databases a budget counts, for a databases row aliased `d`: filed in the workspace's projects, not a preview copy. */
const DB_CHARGED = sql`d.preview_copy_of is null`;

/** What the workspace's counted databases hold against a budget — each declared limit, one container — the database `exclude` left out of it. */
const databaseHeldSum = (workspace: number | SQLWrapper, exclude: number | SQLWrapper, resource: Resource): SQL<number> =>
  sql`(select coalesce(sum(d.${sql.raw(LIMIT_COLUMN[resource])}), 0) from databases as d
    join projects as p on p.id = d.project_id
    where p.workspace_id = ${workspace} and d.id <> ${exclude} and ${DB_CHARGED})`;

/** What the workspace's counted resources hold against a budget: its Docker services' charges, and its databases' declared limits. */
const heldSum = (kind: 'service' | 'database', workspace: number | SQLWrapper, exclude: number | SQLWrapper, resource: Resource): SQL<number> =>
  kind === 'service'
    ? sql`(${serviceHeldSum(workspace, exclude, resource)} + ${databaseHeldSum(workspace, EXCLUDE_NONE, resource)})`
    : sql`(${serviceHeldSum(workspace, EXCLUDE_NONE, resource)} + ${databaseHeldSum(workspace, exclude, resource)})`;

/** The workspace's counted resources that declare no limit for a budget — each could take anything. */
const undeclaredCount = (kind: 'service' | 'database', workspace: number | SQLWrapper, exclude: number | SQLWrapper, resource: Resource): SQL<number> =>
  kind === 'service'
    ? sql`(select count(*) from service_workspaces as member
      join services as s on s.id = member.service_id
      where member.workspace_id = ${workspace} and member.service_id <> ${exclude} and ${CHARGED}
        and s.${sql.raw(LIMIT_COLUMN[resource])} = 0)`
    : sql`(select count(*) from databases as d
      join projects as p on p.id = d.project_id
      where p.workspace_id = ${workspace} and d.id <> ${exclude} and ${DB_CHARGED}
        and d.${sql.raw(LIMIT_COLUMN[resource])} = 0)`;

/** What a service holds against a workspace's budgets. `0` is no limit declared. */
export interface ServiceCharge {
  cpuMilli: number;
  memMb: number;
}

/** The budgets a rule does not judge: the change it is written for did not raise them. */
export interface ChargeSkip {
  cpu: boolean;
  mem: boolean;
}

/** Whether a workspace budget counts a service: a Docker service that is not a PR preview. A compose stack and a PM2 service keep their limits where the panel cannot read them, so a budget leaves them alone. */
export const budgetCounts = (s: Pick<Service, 'type' | 'isEphemeralPreview'>): boolean => s.type === 'docker' && !s.isEphemeralPreview;

/**
 * The budget rule in SQL: TRUE while a resource holding `charge` fits the
 * workspace — its budgets are `budgetCpu` / `budgetMem`, and what the
 * workspace's services and databases hold leaves the joining one out
 * (`exclude`), so a change replaces its charge and a join adds one. A
 * resource in `skip` is not judged.
 *
 * With no limit declared a resource fits no budget: it could take anything.
 * Nor does it while another service or database of the workspace declares
 * none: the budget is already open. An operator who sets a budget on a
 * workspace that holds such resources sees them counted on the limits card,
 * and nothing joins or grows there until they declare limits that fit.
 */
const budgetRule = (args: {
  kind: 'service' | 'database';
  workspace: number | SQLWrapper;
  exclude: number | SQLWrapper;
  budgetCpu: SQLWrapper;
  budgetMem: SQLWrapper;
  charge: { cpuMilli: number | SQLWrapper; memMb: number | SQLWrapper };
  skip: ChargeSkip;
}): SQL => {
  const fits = (resource: Resource): SQL => {
    const need = resource === 'cpu' ? args.charge.cpuMilli : args.charge.memMb;
    const budget = resource === 'cpu' ? args.budgetCpu : args.budgetMem;
    if (args.skip[resource]) return sql`1 = 1`;
    return sql`(${budget} = 0 or (${need} > 0
      and ${undeclaredCount(args.kind, args.workspace, args.exclude, resource)} = 0
      and ${heldSum(args.kind, args.workspace, args.exclude, resource)} + ${need} <= ${budget}))`;
  };
  return sql`(${fits('cpu')} and ${fits('mem')})`;
};

/** What the service row `serviceId` holds, read in SQL — `serviceCharge` for a row the statement does not join. */
const rowCharge = (serviceId: number | SQLWrapper) => ({
  cpuMilli: sql`(select case when ${CHARGED} then s.cpu_limit_milli * ${CAPACITY} else 0 end from services as s where s.id = ${serviceId})`,
  memMb: sql`(select case when ${CHARGED} then s.mem_limit_mb * ${CAPACITY} else 0 end from services as s where s.id = ${serviceId})`,
});

/** The budget half of a join: TRUE while the service row fits the workspace's budgets in full. A service no budget counts always fits. */
const serviceChargeFitsWorkspace = (serviceId: number | SQLWrapper, workspaceId: number | SQLWrapper): SQL => {
  const counted = sql`(select ${CHARGED} from services as s where s.id = ${serviceId})`;
  return sql`(not ${counted} or ${budgetRule({
    kind: 'service',
    workspace: workspaceId,
    exclude: serviceId,
    budgetCpu: sql`(select w.max_cpu_milli from workspaces as w where w.id = ${workspaceId})`,
    budgetMem: sql`(select w.max_memory_mb from workspaces as w where w.id = ${workspaceId})`,
    charge: rowCharge(serviceId),
    skip: { cpu: false, mem: false },
  })})`;
};

/**
 * TRUE while every workspace the service is in has room for the charge
 * `charge` it is changed to — the rule inside the UPDATE that writes the
 * change. A resource in `skip` is not judged (`assertServiceChargeRoom`
 * answers which).
 */
export const serviceChargeFitsSeats = (serviceId: number, charge: ServiceCharge, skip: ChargeSkip): SQL =>
  sql`not exists (select 1 from service_workspaces as seat
    join workspaces as w on w.id = seat.workspace_id
    where seat.service_id = ${serviceId} and not ${budgetRule({
      kind: 'service',
      workspace: sql`w.id`,
      exclude: serviceId,
      budgetCpu: sql`w.max_cpu_milli`,
      budgetMem: sql`w.max_memory_mb`,
      charge,
      skip,
    })})`;

/**
 * TRUE while service `serviceId` may join workspace `workspaceId`: the
 * workspace has no service limit, the service is an ephemeral preview, or a
 * slot is free — and the service fits the workspace's CPU and memory budgets.
 * The service's own seat is left out of the count, so tagging a service
 * where it already is never needs room.
 */
export const serviceFitsWorkspace = (serviceId: number | SQLWrapper, workspaceId: number | SQLWrapper): SQL =>
  sql`(coalesce((select w.max_services from workspaces as w where w.id = ${workspaceId}), 0) = 0
    or (select s.is_ephemeral_preview from services as s where s.id = ${serviceId}) = 1
    or (select count(*) from service_workspaces as member
      join services as s on s.id = member.service_id
      where member.workspace_id = ${workspaceId} and s.is_ephemeral_preview = 0 and member.service_id <> ${serviceId})
      < (select w.max_services from workspaces as w where w.id = ${workspaceId}))
    and ${serviceChargeFitsWorkspace(serviceId, workspaceId)}`;

/**
 * `value` while a database may be filed in project `projectId` (NULL = no
 * project, no workspace), NULL otherwise: put in a NOT NULL column it makes
 * the INSERT fail, which `isLimitRefusal` recognises.
 */
export const withinDatabaseLimit = (projectId: number | null, value: string | SQLWrapper): SQL =>
  sql`case when ${databaseFitsProject(projectId)} then ${value} else null end`;

/** TRUE while a database may be filed in project `projectId`: it names no workspace, or the workspace has no database limit or a slot free. */
export const databaseFitsProject = (projectId: number | null | SQLWrapper): SQL => {
  const workspace = sql`(select p.workspace_id from projects as p where p.id = ${projectId})`;
  const limit = sql`(select w.max_databases from workspaces as w join projects as p on p.workspace_id = w.id where p.id = ${projectId})`;
  return sql`(${projectId} is null
    or (select p.workspace_id from projects as p where p.id = ${projectId}) is null
    or coalesce(${limit}, 0) = 0
    or ${databaseCount(workspace)} < ${limit})`;
};

/**
 * TRUE while a deploy of service `serviceId` may start: every limited
 * workspace the service is tagged into has a free deploy slot. A service
 * shared by two limited workspaces needs room in both. A column comes as raw
 * SQL (see WORKSPACE_ID).
 */
export const serviceHasDeployRoom = (serviceId: number | SQLWrapper): SQL =>
  sql`not exists (select 1 from service_workspaces as seat
    join workspaces as w on w.id = seat.workspace_id
    where seat.service_id = ${serviceId} and w.max_concurrent_deploys > 0
      and ${runningDeployCount(sql`seat.workspace_id`)} >= w.max_concurrent_deploys)`;

/** True when `err` or what it wraps says so: drizzle hands a driver error over as the `cause` of its own. */
const says = (err: unknown, pattern: RegExp): boolean => {
  for (let e = err; e instanceof Error; e = (e as { cause?: unknown }).cause) if (pattern.test(e.message)) return true;
  return false;
};

/** The NOT NULL failure a `withinDatabaseLimit` INSERT produces on `slug` when the workspace is full. */
export const isDatabaseLimitRefusal = (err: unknown): boolean => says(err, /NOT NULL constraint failed: databases\.slug/i);

/** The NOT NULL failure `replaceServiceTags`'s guarded INSERT produces when a workspace is full. */
export const isServiceSeatLimitRefusal = (err: unknown): boolean => says(err, /NOT NULL constraint failed: service_workspaces\.service_id/i);

// ── the answer before a row is made ─────────────────────────────────────────

export interface WorkspaceLimitHold {
  workspaceId: number;
  workspace: string;
  limit: number;
  /** What the workspace holds against `limit`. */
  count: number;
}

const full = (row: { count: number; limit: number }): boolean => Number(row.count) >= row.limit;

/**
 * The first of `workspaceIds` with no room for one more service, or null.
 * Only workspaces that have a limit are read; an empty list reads nothing.
 */
export async function serviceLimitHold(db: Pick<DB, 'select'>,workspaceIds: number[]): Promise<WorkspaceLimitHold | null> {
  const ids = [...new Set(workspaceIds)];
  if (ids.length === 0) return null;
  const rows = await db
    .select({ workspaceId: workspaces.id, workspace: workspaces.name, limit: workspaces.maxServices, count: serviceCount(WORKSPACE_ID) })
    .from(workspaces)
    .where(and(inArray(workspaces.id, ids), gt(workspaces.maxServices, 0)));
  const hit = rows.find(full);
  return hit ? { ...hit, count: Number(hit.count) } : null;
}

/** The limit of the project's workspace when it has a database limit (full or not); null for no project or no limit. */
async function databaseLimit(db: Pick<DB, 'select'>,projectId: number | null): Promise<WorkspaceLimitHold | null> {
  if (projectId == null) return null;
  const rows = await db
    .select({ workspaceId: workspaces.id, workspace: workspaces.name, limit: workspaces.maxDatabases, count: databaseCount(WORKSPACE_ID) })
    .from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(and(eq(projects.id, projectId), gt(workspaces.maxDatabases, 0)));
  const row = rows[0];
  // The `> 0` is repeated in JavaScript: a test double answers a SELECT without its WHERE clause.
  return row && row.limit > 0 ? { ...row, count: Number(row.count) } : null;
}

const reached = (hold: WorkspaceLimitHold, what: 'service' | 'database', hint?: string): HttpError =>
  new HttpError(
    409,
    WORKSPACE_LIMIT_CODE,
    `Workspace "${hold.workspace}" is at its ${what} limit (${hold.count} of ${hold.limit}). Remove a ${what} from it, or ask an operator to raise the limit.${hint ? ` ${hint}` : ''}`,
  );

/**
 * Throws 409 `workspace_limit_reached` when one of `workspaceIds` has no
 * room for a service. Call it before the service row exists. With `charge`
 * — what the service will hold, when its limits are already known — the
 * CPU and memory budgets are judged too (`assertServiceChargeRoom`).
 */
export async function assertServiceWorkspaceRoom(
  db: Pick<DB, 'select'>,
  workspaceIds: number[],
  opts: { hint?: string; charge?: { serviceId?: number; next: ServiceCharge; counted: boolean } } = {},
): Promise<void> {
  const hold = await serviceLimitHold(db, workspaceIds);
  if (hold) throw reached(hold, 'service', opts.hint);
  if (opts.charge) {
    await assertServiceChargeRoom(db, {
      serviceId: opts.charge.serviceId ?? null,
      workspaceIds,
      current: null,
      next: opts.charge.next,
      counted: opts.charge.counted,
      hint: opts.hint,
    });
  }
}

/**
 * Throws 409 `workspace_limit_reached` when the project's workspace has no
 * room for a database — call it before the row exists — and answers whether
 * that workspace has a database limit at all. Then, and only then, the INSERT
 * must carry the rule (`withinDatabaseLimit`); elsewhere the row is written as
 * it always was. Only a limit set in the same instant as the INSERT escapes
 * the rule inside the statement.
 */
export async function databaseRoom(db: Pick<DB, 'select'>,projectId: number | null): Promise<boolean> {
  const limit = await databaseLimit(db, projectId);
  if (limit && full(limit)) throw reached(limit, 'database');
  return limit !== null;
}

/** `databaseRoom` for a caller that writes no row itself. */
export async function assertDatabaseWorkspaceRoom(db: Pick<DB, 'select'>,projectId: number | null): Promise<void> {
  await databaseRoom(db, projectId);
}

/** The refusal when the limit lost the race inside the INSERT: the caller's own check names the workspace. */
export const racedLimit = (what: 'service' | 'database'): HttpError =>
  new HttpError(409, WORKSPACE_LIMIT_CODE, `A workspace this ${what} was headed for reached its ${what} limit. Try again, or ask an operator to raise the limit.`);

// ── databases in the CPU and memory budgets ────────────────────────────────

/** What a database holds against a budget: its declared limits, one container. `0` is no limit declared. */
export const databaseCharge = (row: { cpuLimitMilli: number | null; memLimitMb: number | null }): ServiceCharge => ({
  cpuMilli: row.cpuLimitMilli ?? 0,
  memMb: row.memLimitMb ?? 0,
});

/**
 * The budgets' rule for filing a database in `projectId`, answered before the
 * row exists. A direct create had the fields, so its rules are asked of it in
 * full: a database that declares no limit could take anything and fits no
 * budgeted workspace, and so does one whose limits have no room. A template
 * deploy's database and a PITR recovery are never asked — a side effect and a
 * recovery have no caller to declare limits through — but they are counted,
 * and one that declares nothing keeps the budget closed until its limits are
 * set (`PATCH /:id/limits`).
 */
export async function assertDatabaseChargeRoom(db: Pick<DB, 'select'>, room: { projectId: number | null; next: ServiceCharge; hint?: string }): Promise<void> {
  const row = await projectBudgetRow(db, room.projectId, EXCLUDE_NONE);
  if (!row) return;
  const refusal = budgetRefusal(row, room.next, { cpu: false, mem: false });
  if (refusal) throw budgetError(refusal, room.next, true, 'database', room.hint);
}

/** The budget rule for filing a database in `projectId`, in SQL: TRUE while its charge fits the project's workspace. No project, or no budget, fits. */
export const databaseBudgetFitsProject = (projectId: number | null | SQLWrapper, charge: ServiceCharge): SQL =>
  sql`(${projectId} is null
    or (select p.workspace_id from projects as p where p.id = ${projectId}) is null
    or ${budgetRule({
      kind: 'database',
      workspace: sql`(select p.workspace_id from projects as p where p.id = ${projectId})`,
      exclude: EXCLUDE_NONE,
      budgetCpu: sql`(select w.max_cpu_milli from workspaces as w join projects as p on p.workspace_id = w.id where p.id = ${projectId})`,
      budgetMem: sql`(select w.max_memory_mb from workspaces as w join projects as p on p.workspace_id = w.id where p.id = ${projectId})`,
      charge,
      skip: { cpu: false, mem: false },
    })})`;

/** `value` while a database holding `charge` may be filed in `projectId`; NULL otherwise, for the NOT NULL column the guarded INSERT fails on. */
export const withinDatabaseCharge = (projectId: number | null, value: string | SQLWrapper, charge: ServiceCharge): SQL =>
  sql`case when ${databaseBudgetFitsProject(projectId, charge)} then ${value} else null end`;

/** The refusal when a budget was set between a database create's check and its INSERT. */
export const racedDatabaseBudget = (): HttpError =>
  new HttpError(409, WORKSPACE_LIMIT_CODE, 'A workspace this database was headed for received a CPU or memory budget just now and has no room for it. Try again, or ask an operator to raise the budget.');

/** TRUE while the workspace of the database's project has room for the change to `charge` — the rule inside the UPDATE that writes `PATCH /databases/:id/limits`. */
export const databaseChargeFitsSeats = (databaseId: number, charge: ServiceCharge, skip: ChargeSkip): SQL =>
  sql`not exists (select 1 from projects as p
    join workspaces as w on w.id = p.workspace_id
    where p.id = (select d.project_id from databases as d where d.id = ${databaseId}) and not ${budgetRule({
      kind: 'database',
      workspace: sql`w.id`,
      exclude: databaseId,
      budgetCpu: sql`w.max_cpu_milli`,
      budgetMem: sql`w.max_memory_mb`,
      charge,
      skip,
    })})`;

/**
 * The budget rule for a change to a database that exists —
 * `PATCH /databases/:id/limits`. `current` is the row as it is and `next`
 * what the change leaves it holding. Throws 409 before anything is written
 * and answers the WHERE the UPDATE must carry (`undefined` when nothing it
 * writes raises a charge, or when the database is filed in no project).
 */
export async function databaseChargeChangeGuard(
  db: Pick<DB, 'select'>,
  current: { id: number; projectId: number | null } & ServiceCharge,
  next: ServiceCharge,
): Promise<SQL | undefined> {
  const skip = raised(current, next);
  if (current.projectId == null || (skip.cpu && skip.mem)) return undefined;
  const row = await projectBudgetRow(db, current.projectId, current.id);
  if (row) {
    const refusal = budgetRefusal(row, next, skip);
    if (refusal) throw budgetError(refusal, next, false, 'database');
  }
  return databaseChargeFitsSeats(current.id, next, skip);
}

// ── a project that moves to another workspace ──────────────────────────────

/** Over the counted databases of project `projectId`: the ones that change workspace with it. */
const movedSum = (projectId: number, what: SQL): SQL<number> =>
  sql`(select coalesce(sum(${what}), 0) from databases as d where d.project_id = ${projectId} and ${DB_CHARGED})`;

/**
 * The rule for `PATCH /projects/:id` with another workspace: a project takes
 * its databases along, so the workspace it moves to needs room for all of them
 * — in its database limit and in its CPU and memory budgets, judged as if they
 * were filed there one by one. Throws 409 before anything is written and
 * answers the WHERE the UPDATE must carry (`undefined` when no counted
 * database moves: then nothing the limits count changes).
 */
export async function projectMoveGuard(db: Pick<DB, 'select'>, projectId: number, workspaceId: number): Promise<SQL | undefined> {
  const [moved] = await db
    .select({
      count: movedSum(projectId, sql`1`),
      cpuMilli: movedSum(projectId, sql`d.cpu_limit_milli`),
      memMb: movedSum(projectId, sql`d.mem_limit_mb`),
      cpuUndeclared: movedSum(projectId, sql`d.cpu_limit_milli = 0`),
      memUndeclared: movedSum(projectId, sql`d.mem_limit_mb = 0`),
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  const count = Number(moved?.count ?? 0);
  if (!moved || !(count > 0)) return undefined;
  const [target] = await db
    .select({
      workspaceId: workspaces.id,
      workspace: workspaces.name,
      maxDatabases: workspaces.maxDatabases,
      count: databaseCount(WORKSPACE_ID),
      maxCpuMilli: workspaces.maxCpuMilli,
      maxMemoryMb: workspaces.maxMemoryMb,
      cpuMilli: heldSum('database', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryMb: heldSum('database', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      cpuUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      cpuUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!target) return undefined;
  const hint = `The project takes its ${count === 1 ? 'database' : `${count} databases`} along.`;
  if (target.maxDatabases > 0 && Number(target.count) + count > target.maxDatabases) {
    throw reached({ workspaceId, workspace: target.workspace, limit: target.maxDatabases, count: Number(target.count) }, 'database', hint);
  }
  // One that declares no limit leaves a budget open, whatever the others declare.
  const charge: ServiceCharge = {
    cpuMilli: Number(moved.cpuUndeclared) > 0 ? 0 : Number(moved.cpuMilli),
    memMb: Number(moved.memUndeclared) > 0 ? 0 : Number(moved.memMb),
  };
  const refusal = budgetRefusal(target, charge, { cpu: false, mem: false });
  if (refusal) throw budgetError(refusal, charge, true, 'database', hint);
  return sql`exists (select 1 from workspaces as w where w.id = ${workspaceId}
    and (w.max_databases = 0 or ${databaseCount(sql`w.id`)} + ${movedSum(projectId, sql`1`)} <= w.max_databases)
    and ${budgetRule({
      kind: 'database',
      workspace: sql`w.id`,
      exclude: EXCLUDE_NONE,
      budgetCpu: sql`w.max_cpu_milli`,
      budgetMem: sql`w.max_memory_mb`,
      charge,
      skip: { cpu: false, mem: false },
    })})`;
}

/**
 * The precise refusal after `replaceServiceTags`'s guarded INSERT failed:
 * the service's row exists by then, so the count rule and the budgets are
 * read once more and the answer names the workspace. Returns when neither
 * refuses — the limit moved again — and the caller answers with `racedLimit`.
 */
export async function seatRefusal(db: Pick<DB, 'select'>, serviceId: number, workspaceIds: number[], hint?: string): Promise<void> {
  const [row] = await db
    .select({ type: services.type, isEphemeralPreview: services.isEphemeralPreview, cpuLimitMilli: services.cpuLimitMilli, memLimitMb: services.memLimitMb, replicas: services.replicas, runtimeReplicas: services.runtimeReplicas, autoscale: services.autoscale })
    .from(services)
    .where(eq(services.id, serviceId));
  if (row) {
    await assertServiceWorkspaceRoom(db, workspaceIds, { hint, charge: { serviceId, next: serviceCharge(row), counted: budgetCounts(row) } });
  }
}

// ── CPU and memory budgets: the answer before a row is written ─────────────

type ChargeSource = Pick<Service, 'type' | 'isEphemeralPreview' | 'cpuLimitMilli' | 'memLimitMb'> &
  Partial<Pick<Service, 'replicas' | 'runtimeReplicas' | 'autoscale'>>;

/**
 * What a service holds: a Docker service's declared limit times its capacity,
 * the most containers it can run at once. The autoscaler's ceiling is in the
 * capacity, which is why the autoscaler needs no gate of its own. A service
 * no budget counts (`budgetCounts`) holds nothing.
 */
export function serviceCharge(s: ChargeSource): ServiceCharge {
  if (!budgetCounts(s)) return { cpuMilli: 0, memMb: 0 };
  const { capacity } = runtimeReplicaCounts({ replicas: s.replicas ?? 1, runtimeReplicas: s.runtimeReplicas, autoscale: s.autoscale });
  return { cpuMilli: (s.cpuLimitMilli ?? 0) * capacity, memMb: (s.memLimitMb ?? 0) * capacity };
}

/** A workspace with a budget and what it holds against it. */
interface BudgetRow {
  workspaceId: number;
  workspace: string;
  maxCpuMilli: number;
  maxMemoryMb: number;
  cpuMilli: number;
  memoryMb: number;
  cpuUndeclared: number;
  memoryUndeclared: number;
  cpuUndeclaredDatabases: number;
  memoryUndeclaredDatabases: number;
}

const RESOURCES: Resource[] = ['cpu', 'mem'];
/** For each budget: the columns of a `BudgetRow` — the budget, what is held, how many services declare no limit, how many databases. */
const FIGURES = {
  cpu: ['maxCpuMilli', 'cpuMilli', 'cpuUndeclared', 'cpuUndeclaredDatabases'],
  mem: ['maxMemoryMb', 'memoryMb', 'memoryUndeclared', 'memoryUndeclaredDatabases'],
} as const;
const needOf = (charge: ServiceCharge, resource: Resource): number => (resource === 'cpu' ? charge.cpuMilli : charge.memMb);

interface BudgetRefusal {
  resource: Resource;
  kind: 'undeclared' | 'others' | 'room';
  row: BudgetRow;
}

/** Why the resource does not fit `row` with `charge`, or null when it does. */
function budgetRefusal(row: BudgetRow, charge: ServiceCharge, skip: ChargeSkip): BudgetRefusal | null {
  for (const resource of RESOURCES) {
    if (skip[resource]) continue;
    const [budget, held, undeclared, undeclaredDatabases] = FIGURES[resource];
    // The `> 0` is repeated in JavaScript: a test double answers a SELECT without its WHERE clause.
    if (!(Number(row[budget]) > 0)) continue;
    const need = needOf(charge, resource);
    if (need <= 0) return { resource, kind: 'undeclared', row };
    if (Number(row[undeclared]) > 0 || Number(row[undeclaredDatabases]) > 0) return { resource, kind: 'others', row };
    if (Number(row[held]) + need > Number(row[budget])) return { resource, kind: 'room', row };
  }
  return null;
}

/** The one workspace of the project a database is filed in, when it has a budget; the budget row carries the database's own charge out of the held sums. */
async function projectBudgetRow(
  db: Pick<DB, 'select'>,
  projectId: number | null,
  excludeDatabase: number,
): Promise<BudgetRow | null> {
  if (projectId == null) return null;
  const rows = await db
    .select({
      workspaceId: workspaces.id,
      workspace: workspaces.name,
      maxCpuMilli: workspaces.maxCpuMilli,
      maxMemoryMb: workspaces.maxMemoryMb,
      cpuMilli: heldSum('database', WORKSPACE_ID, excludeDatabase, 'cpu'),
      memoryMb: heldSum('database', WORKSPACE_ID, excludeDatabase, 'mem'),
      cpuUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      cpuUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, excludeDatabase, 'cpu'),
      memoryUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, excludeDatabase, 'mem'),
    })
    .from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(and(eq(projects.id, projectId), or(gt(workspaces.maxCpuMilli, 0), gt(workspaces.maxMemoryMb, 0))));
  return rows[0] ?? null;
}

/** The first of `workspaceIds` with a budget the service does not fit; null when none is. An empty list reads nothing. */
async function firstBudgetRefusal(
  db: Pick<DB, 'select'>,
  workspaceIds: number[],
  exclude: number,
  charge: ServiceCharge,
  skip: ChargeSkip,
): Promise<BudgetRefusal | null> {
  const ids = [...new Set(workspaceIds)];
  if (ids.length === 0) return null;
  const rows = await db
    .select({
      workspaceId: workspaces.id,
      workspace: workspaces.name,
      maxCpuMilli: workspaces.maxCpuMilli,
      maxMemoryMb: workspaces.maxMemoryMb,
      cpuMilli: heldSum('service', WORKSPACE_ID, exclude, 'cpu'),
      memoryMb: heldSum('service', WORKSPACE_ID, exclude, 'mem'),
      cpuUndeclared: undeclaredCount('service', WORKSPACE_ID, exclude, 'cpu'),
      memoryUndeclared: undeclaredCount('service', WORKSPACE_ID, exclude, 'mem'),
      cpuUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
    })
    .from(workspaces)
    .where(and(inArray(workspaces.id, ids), or(gt(workspaces.maxCpuMilli, 0), gt(workspaces.maxMemoryMb, 0))));
  for (const row of rows) {
    const refusal = budgetRefusal(row, charge, skip);
    if (refusal) return refusal;
  }
  return null;
}

const RESOURCE_NAME = { cpu: 'CPU', mem: 'memory' } as const;
const LIMIT_NAME = { cpu: 'CPU limit', mem: 'memory limit' } as const;
const milliText = (milli: number): string => `${Math.round(milli) / 1000} CPU`;
const mbText = (mb: number): string => (mb >= 1024 ? `${Number((mb / 1024).toFixed(2))} GB` : `${mb} MB`);
const figureText = (resource: Resource, value: number): string => (resource === 'cpu' ? milliText(value) : mbText(value));

function budgetError(refusal: BudgetRefusal, charge: ServiceCharge, joining: boolean, what: 'service' | 'database', hint?: string): HttpError {
  const { row, resource, kind } = refusal;
  const name = RESOURCE_NAME[resource];
  const [budget, held, undeclared, undeclaredDatabases] = FIGURES[resource];
  const tail = hint ? ` ${hint}` : '';
  if (kind === 'undeclared') {
    return joining
      ? what === 'service'
        ? new HttpError(409, WORKSPACE_LIMIT_CODE, `Workspace "${row.workspace}" has a ${name} budget: a Docker service declares a ${LIMIT_NAME[resource]} to join it — its limit times its replicas is charged. Set one on the service first, or ask an operator to remove the budget.${tail}`)
        : new HttpError(409, WORKSPACE_LIMIT_CODE, `Workspace "${row.workspace}" has a ${name} budget: a database declares a ${LIMIT_NAME[resource]} to be filed in it — its declared limit is charged. Set one on the database first, or ask an operator to remove the budget.${tail}`)
      : new HttpError(409, WORKSPACE_LIMIT_CODE, `Workspace "${row.workspace}" has a ${name} budget, so a ${what} in it keeps its ${LIMIT_NAME[resource]}: without one it could take anything. Lower the limit instead, or ask an operator to remove the budget.${tail}`);
  }
  if (kind === 'others') {
    const services = Number(row[undeclared]);
    const databases = Number(row[undeclaredDatabases]);
    const who = [
      ...(services > 0 ? [services === 1 ? 'one of its services' : `${services} of its services`] : []),
      ...(databases > 0 ? [databases === 1 ? 'one of its databases' : `${databases} of its databases`] : []),
    ].join(' and ');
    const verb = services + databases === 1 ? 'declares' : 'declare';
    return new HttpError(
      409,
      WORKSPACE_LIMIT_CODE,
      `Workspace "${row.workspace}" is over its ${name} budget: ${who} ${verb} no ${LIMIT_NAME[resource]}. Declare limits on them first; what they declare must fit the budget.${tail}`,
    );
  }
  const holder = what === 'service' ? (joining ? 'its services hold' : 'the rest of its services hold') : joining ? 'its services and databases hold' : 'the rest of its services and databases hold';
  return new HttpError(
    409,
    WORKSPACE_LIMIT_CODE,
    `Workspace "${row.workspace}" has no room for this in its ${name} budget: the budget is ${figureText(resource, Number(row[budget]))}, ${holder} ${figureText(resource, Number(row[held]))}, and the ${what} would hold ${figureText(resource, needOf(charge, resource))}. Lower a limit, remove a ${what}, or ask an operator to raise the budget.${tail}`,
  );
}

/** What a change raises, per budget. No limit declared is the most a service can hold, so clearing a limit is a raise; declaring one where there was none is not. */
function raised(current: ServiceCharge | null, next: ServiceCharge): ChargeSkip {
  if (current === null) return { cpu: false, mem: false };
  const level = (held: number): number => (held > 0 ? held : Number.POSITIVE_INFINITY);
  return { cpu: !(level(next.cpuMilli) > level(current.cpuMilli)), mem: !(level(next.memMb) > level(current.memMb)) };
}

/** What is judged: the service (by id, or only by what it will hold), the workspaces, what it holds now and would hold instead. */
export interface ChargeRoom {
  /** The service's id once its row exists; null for one being made. */
  serviceId: number | null;
  /** The workspaces judged: a join names the ones it adds, a change the service's seats. */
  workspaceIds: number[];
  /** What the service holds now in each of them; null when it joins. */
  current: ServiceCharge | null;
  next: ServiceCharge;
  /** Whether a budget counts the service (`budgetCounts`). */
  counted: boolean;
  hint?: string;
}

/**
 * The budget rule for a service, answered before anything is written: throws
 * 409 `workspace_limit_reached` when a workspace has no room for what the
 * service would hold. A join is judged in full. A change is judged only on
 * what it raises: a limit kept or lowered fits, and so does one declared on a
 * service that had none — that only lowers what it could take. Answers the
 * budgets NOT judged, for `serviceChargeFitsSeats` to repeat the rule inside
 * the statement that writes the change.
 */
export async function assertServiceChargeRoom(db: Pick<DB, 'select'>, room: ChargeRoom): Promise<ChargeSkip> {
  const skip = raised(room.current, room.next);
  if (!room.counted || (skip.cpu && skip.mem)) return skip;
  const refusal = await firstBudgetRefusal(db, room.workspaceIds, room.serviceId ?? EXCLUDE_NONE, room.next, skip);
  if (refusal) throw budgetError(refusal, room.next, room.current === null, 'service', room.hint);
  return skip;
}

/** The workspaces a service is tagged into. */
async function seatsOf(db: Pick<DB, 'select'>, serviceId: number): Promise<number[]> {
  const rows = await db.select({ workspaceId: serviceWorkspaces.workspaceId }).from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, serviceId));
  // A test double answers a SELECT without its WHERE clause, with whatever rows it has.
  return rows.map((row) => row.workspaceId).filter((id): id is number => Number.isInteger(id));
}

/**
 * The rule for a change to a service that exists — its limits, its replicas,
 * its autoscale ceiling, its type. `current` is the row as it is and `next`
 * what the change leaves it holding. Throws 409 before anything is written
 * and answers the WHERE the UPDATE that writes the change must carry to be
 * binding (`undefined` when nothing it writes raises a charge, or when the
 * service is in no workspace). `counted` is judged on the type the service
 * has after the change.
 */
export async function chargeChangeGuard(
  db: Pick<DB, 'select'>,
  current: ChargeSource & { id: number },
  next: ServiceCharge,
  counted = budgetCounts(current),
): Promise<SQL | undefined> {
  // A service no budget counts after the change holds nothing: there is nothing to judge, and no charge for the statement to find room for.
  if (!counted) return undefined;
  const workspaceIds = await seatsOf(db, current.id);
  const skip = await assertServiceChargeRoom(db, {
    serviceId: current.id,
    workspaceIds,
    // One no budget counted before (a PM2 or compose service that becomes a Docker one) is judged in full, as a join.
    current: budgetCounts(current) ? serviceCharge(current) : null,
    next,
    counted,
  });
  return workspaceIds.length === 0 || (skip.cpu && skip.mem) ? undefined : serviceChargeFitsSeats(current.id, next, skip);
}

/** The refusal when a budget was set between the check and the statement: the check names the workspace. */
export const racedBudget = (): HttpError =>
  new HttpError(409, WORKSPACE_LIMIT_CODE, 'A workspace this service is in received a CPU or memory budget just now and has no room for this. Try again, or ask an operator to raise the budget.');

// ── backup storage budget ──────────────────────────────────────────────────

/**
 * Whether `volume` is a volume of the database `slug`: its main one, or one of
 * its derived ones (lib/inventory.ts reads the same names). The whole shape is
 * asked, not the prefix: `nd-db-shop-` also begins the volumes of a database
 * `shop-eu`, which may be another workspace's.
 */
const isDatabaseVolume = (volume: string | SQLWrapper, slug: string | SQLWrapper): SQL =>
  sql`(${volume} in ('nd-db-' || ${slug} || '-data', 'nd-db-' || ${slug} || '-data-wal')
    or ((${volume} glob 'nd-db-' || ${slug} || '-data-u[0-9]*' or ${volume} glob 'nd-db-' || ${slug} || '-data-sb[0-9]*')
      and ${volume} not glob 'nd-db-' || ${slug} || '-data-*-data*'))`;

/**
 * What the workspace's backups occupy, in bytes: the completed backups of its
 * databases — their dumps, and the backups of their volumes (the main volume,
 * a WAL archive, an upgrade's or a standby's copy: `isDatabaseVolume`). A
 * preview copy's backups are not
 * counted, as the copy itself is not. A backup whose resource the workspace
 * cannot see — a service volume, a resource outside every workspace — is
 * charged to none.
 */
const backupHeld = (workspace: number | SQLWrapper): SQL<number> =>
  sql`(select coalesce(sum(b.size_bytes), 0) from backups as b
    where b.status = 'completed' and exists (select 1 from databases as d
      join projects as p on p.id = d.project_id
      where p.workspace_id = ${workspace} and d.preview_copy_of is null
        and (b.database_id = d.id or b.volume_name in (d.volume_name, d.node_volume_name)
          or ${isDatabaseVolume(sql`b.volume_name`, sql`d.slug`)})))`;

// ── N17: the volume storage budget — soft ─────────────────────────────────
// What a workspace's services' volumes occupy is known only from the hourly
// disk samples (lib/diskUsage.ts): nothing can be refused on it honestly, so
// the budget is soft — the limits card shows the meter, and the Doctor says
// when a workspace is over. Compose stacks and PM2 services mount nothing the
// sampler measures, and databases' volumes are not sampled; the answer says
// how many sampled services have no fresh sample.

/** A disk sample stands for this long before the service's use counts as unknown again: one missed hourly sample is tolerated. */
export const VOLUME_SAMPLE_FRESH_SECONDS = 25 * 3600;

/** The newest disk sample of each service in the workspace, within the freshness window, summed in bytes. */
const volumeHeld = (workspace: number | SQLWrapper, cutoffSec: number): SQL<number> =>
  sql`(select coalesce(sum(m.value), 0) from metrics as m
    where m.kind = 'disk' and m.ts >= ${cutoffSec}
      and m.ts = (select max(m2.ts) from metrics as m2 where m2.service_id = m.service_id and m2.kind = 'disk')
      and m.service_id in (select sw.service_id from service_workspaces as sw where sw.workspace_id = ${workspace}))`;

/** Services in the workspace whose volumes are sampled but have no sample in the window: their use is unknown for now. */
const volumeUnknown = (workspace: number | SQLWrapper, cutoffSec: number): SQL<number> =>
  sql`(select count(*) from services as s
    where (s.volume_mount is not null or exists (select 1 from service_volume_attachments as a where a.service_id = s.id))
      and s.id in (select sw.service_id from service_workspaces as sw where sw.workspace_id = ${workspace})
      and not exists (select 1 from metrics as m where m.service_id = s.id and m.kind = 'disk' and m.ts >= ${cutoffSec}))`;

/** The database whose volume `name` is — the main volume, or one of its derived ones (a WAL archive, an upgrade's or a standby's copy): the rule `backupHeld` counts by. */
async function databaseIdOfVolume(db: Pick<DB, 'select'>, name: string): Promise<number | null> {
  const rows = await db
    .select({ id: databases.id })
    .from(databases)
    .where(or(eq(databases.volumeName, name), eq(databases.nodeVolumeName, name), isDatabaseVolume(name, databases.slug)))
    .limit(1);
  const id = rows[0]?.id;
  return typeof id === 'number' ? id : null;
}

/** The database's last completed backup — its dumps and its volumes' backups — as the estimate of the next one. 0 when there is none: a first backup is never refused for size. */
async function backupEstimateBytes(db: Pick<DB, 'select'>, databaseId: number): Promise<number> {
  const own = await db
    .select({ volumeName: databases.volumeName, slug: databases.slug })
    .from(databases)
    .where(eq(databases.id, databaseId))
    .limit(1);
  const volume = own[0];
  // A test double answers a SELECT by table, not by projection: without the slug the rule cannot be written, and no estimate is the safe answer.
  if (!volume || typeof volume.slug !== 'string') return 0;
  const ofThisDatabase = [eq(backups.databaseId, databaseId), isDatabaseVolume(backups.volumeName, volume.slug)];
  if (volume.volumeName != null) ofThisDatabase.splice(1, 0, eq(backups.volumeName, volume.volumeName));
  const rows = await db
    .select({ size: backups.sizeBytes })
    .from(backups)
    .where(and(eq(backups.status, 'completed'), or(...ofThisDatabase)))
    .orderBy(desc(backups.createdAt))
    .limit(1);
  // A test double answers a SELECT without its WHERE clause; its rows may not be numbers.
  const size = rows[0]?.size;
  return typeof size === 'number' && Number.isFinite(size) ? size : 0;
}

const MB_BYTES = 1024 * 1024;
/** MB with at most two decimals: a held sum is a byte total, and the message is for reading. */
const mbTextOf = (bytes: number): string => mbText(Math.round((bytes / MB_BYTES) * 100) / 100);

async function refuseWhenNoBackupRoom(db: Pick<DB, 'select'>, databaseId: number): Promise<void> {
  const rows = await db
    .select({ workspaceId: workspaces.id, workspace: workspaces.name, budgetMb: workspaces.maxBackupStorageMb, held: backupHeld(WORKSPACE_ID) })
    .from(workspaces)
    .innerJoin(projects, eq(projects.workspaceId, workspaces.id))
    .innerJoin(databases, eq(databases.projectId, projects.id))
    .where(and(eq(databases.id, databaseId), gt(workspaces.maxBackupStorageMb, 0)));
  const budgeted = rows.filter((row) => Number(row.budgetMb) > 0);
  if (budgeted.length === 0) return;
  const estimate = await backupEstimateBytes(db, databaseId);
  for (const row of budgeted) {
    const heldBytes = Number(row.held);
    if (heldBytes + estimate <= Number(row.budgetMb) * MB_BYTES) continue;
    throw new HttpError(
      409,
      WORKSPACE_LIMIT_CODE,
      `Workspace "${row.workspace}" has no room for this backup in its storage budget: the budget is ${mbText(Number(row.budgetMb))}, its backups hold ${mbTextOf(heldBytes)}, and the next one would be about ${mbTextOf(estimate)}. Delete a backup, shorten its retention, or ask an operator to raise the budget.`,
    );
  }
}

/**
 * N17: the workspace's backup storage budget, answered before a backup of the
 * database is taken. A refusal never deletes a backup already taken, and one
 * already taken stays even when it overshoots (the data grew between
 * backups): the next one is refused with the new total. The estimate is the
 * database's last completed backup, so a scheduled backup never spends
 * minutes on a dump the budget will refuse. Never asked of a safety copy an
 * upgrade or an import takes of a database it is changing — blocking a
 * safety copy on a budget would block the change itself.
 */
export async function assertBackupRoom(db: Pick<DB, 'select'>, databaseId: number): Promise<void> {
  await refuseWhenNoBackupRoom(db, databaseId);
}

/**
 * The same rule for a backup taken of a volume: only a database's volume is
 * counted (its main volume, or one of its derived ones), so only those are
 * judged. A service volume's backups are charged to no workspace — the
 * volume routes are instance-level, and an attached volume may serve
 * several workspaces at once.
 */
export async function assertVolumeBackupRoom(db: Pick<DB, 'select'>, volumeName: string): Promise<void> {
  const databaseId = await databaseIdOfVolume(db, volumeName);
  if (databaseId == null) return;
  await refuseWhenNoBackupRoom(db, databaseId);
}

// ── deploys running at once ─────────────────────────────────────────────────

export interface WorkspaceDeployHold {
  workspaceId: number;
  workspace: string;
  limit: number;
  /** Deploys of the workspace's services running now. */
  running: number;
}

/** Workspaces with a concurrent-deploy limit and their running deploys — one query, empty where no workspace is limited. */
export async function limitedWorkspaces(db: DB): Promise<Map<number, WorkspaceDeployHold>> {
  const rows = await db
    .select({ workspaceId: workspaces.id, workspace: workspaces.name, limit: workspaces.maxConcurrentDeploys, running: runningDeployCount(WORKSPACE_ID) })
    .from(workspaces)
    .where(gt(workspaces.maxConcurrentDeploys, 0));
  return new Map(rows.map((r) => [r.workspaceId, { ...r, running: Number(r.running) }]));
}

/** For each service tagged into one of `workspaceIds`, those workspaces (empty when none is named). */
export async function workspaceSeats(db: Pick<DB, 'select'>,workspaceIds: number[]): Promise<Map<number, number[]>> {
  const seats = new Map<number, number[]>();
  if (workspaceIds.length === 0) return seats;
  const rows = await db
    .select({ serviceId: serviceWorkspaces.serviceId, workspaceId: serviceWorkspaces.workspaceId })
    .from(serviceWorkspaces)
    .where(inArray(serviceWorkspaces.workspaceId, workspaceIds));
  for (const row of rows) seats.set(row.serviceId, [...(seats.get(row.serviceId) ?? []), row.workspaceId]);
  return seats;
}

/** The first of the service's workspaces with no free deploy slot, or null. */
export function deployHold(limited: Map<number, WorkspaceDeployHold>, seatsOf: number[]): WorkspaceDeployHold | null {
  for (const workspaceId of seatsOf) {
    const hold = limited.get(workspaceId);
    if (hold && hold.running >= hold.limit) return hold;
  }
  return null;
}

/** The deploy-log line for a deploy held by a workspace limit. */
export const deployHoldLine = (hold: WorkspaceDeployHold): string =>
  `⏸ Waiting: workspace "${hold.workspace}" is already running ${hold.running} ${hold.running === 1 ? 'deploy' : 'deploys'} (its limit is ${hold.limit})`;

// ── the read ────────────────────────────────────────────────────────────────

/** `GET /v1/workspaces/:id/limits`: the limits and what the workspace holds now — against the budgets, what its Docker services declare, and how many declare nothing. Null for no such workspace. */
export async function readWorkspaceLimits(db: Pick<DB, 'select'>,workspaceId: number, now = new Date()): Promise<WorkspaceLimits | null> {
  const cutoffSec = Math.floor(now.getTime() / 1000) - VOLUME_SAMPLE_FRESH_SECONDS;
  const rows = await db
    .select({
      maxServices: workspaces.maxServices,
      maxDatabases: workspaces.maxDatabases,
      maxConcurrentDeploys: workspaces.maxConcurrentDeploys,
      maxCpuMilli: workspaces.maxCpuMilli,
      maxMemoryMb: workspaces.maxMemoryMb,
      maxBackupStorageMb: workspaces.maxBackupStorageMb,
      maxVolumeStorageMb: workspaces.maxVolumeStorageMb,
      services: serviceCount(WORKSPACE_ID),
      databases: databaseCount(WORKSPACE_ID),
      deploys: runningDeployCount(WORKSPACE_ID),
      cpuMilli: heldSum('service', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryMb: heldSum('service', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      cpuUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclared: undeclaredCount('service', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      cpuUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'cpu'),
      memoryUndeclaredDatabases: undeclaredCount('database', WORKSPACE_ID, EXCLUDE_NONE, 'mem'),
      backupStorageBytes: backupHeld(WORKSPACE_ID),
      volumeStorageBytes: volumeHeld(WORKSPACE_ID, cutoffSec),
      volumeStorageUnknown: volumeUnknown(WORKSPACE_ID, cutoffSec),
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const row = rows[0];
  if (!row) return null;
  return {
    workspaceId,
    maxServices: row.maxServices,
    maxDatabases: row.maxDatabases,
    maxConcurrentDeploys: row.maxConcurrentDeploys,
    maxCpuMilli: row.maxCpuMilli,
    maxMemoryMb: row.maxMemoryMb,
    maxBackupStorageMb: row.maxBackupStorageMb,
    services: Number(row.services),
    databases: Number(row.databases),
    deploys: Number(row.deploys),
    cpuMilli: Number(row.cpuMilli),
    memoryMb: Number(row.memoryMb),
    cpuUndeclared: Number(row.cpuUndeclared),
    memoryUndeclared: Number(row.memoryUndeclared),
    cpuUndeclaredDatabases: Number(row.cpuUndeclaredDatabases),
    memoryUndeclaredDatabases: Number(row.memoryUndeclaredDatabases),
    backupStorageBytes: Number(row.backupStorageBytes),
    maxVolumeStorageMb: row.maxVolumeStorageMb,
    volumeStorageBytes: Number(row.volumeStorageBytes),
    volumeStorageUnknown: Number(row.volumeStorageUnknown),
  };
};

// ── the default for a workspace made later ─────────────────────────────────

const DEFAULT_LIMITS_KEY = 'workspace_default_limits';
const COUNT_MAX = 1_000_000;
const DEPLOYS_MAX = 64;
const CPU_BUDGET_MAX = 100_000_000;
const MEMORY_BUDGET_MAX = 4_194_304_000;
const count = (value: unknown, max: number): number => (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : 0);
/** The settings helpers are typed on the whole `DB` and use one part of it; a maker of a workspace holds that part (a transaction, or a `Pick`). */
const withSettings = <K extends 'query' | 'insert'>(part: Pick<DB, K>): DB => part as DB;

/**
 * The limits every workspace made afterwards starts with — `0` (none) until
 * an instance operator sets others (`PATCH /v1/workspaces/default-limits`).
 * They close the way around the limits that a new workspace was: a member
 * who can make one could always start over unlimited. One settings row, so
 * there is no migration; a stored value that does not parse is no limit.
 */
export async function readWorkspaceDefaultLimits(db: Pick<DB, 'query'>): Promise<WorkspaceDefaultLimits> {
  type Stored = Partial<Record<keyof WorkspaceDefaultLimits, unknown>>;
  const stored = (await getSettingJson<Stored>(withSettings(db), DEFAULT_LIMITS_KEY, null)) ?? {};
  return {
    maxServices: count(stored.maxServices, COUNT_MAX),
    maxDatabases: count(stored.maxDatabases, COUNT_MAX),
    maxConcurrentDeploys: count(stored.maxConcurrentDeploys, DEPLOYS_MAX),
    maxCpuMilli: count(stored.maxCpuMilli, CPU_BUDGET_MAX),
    maxMemoryMb: count(stored.maxMemoryMb, MEMORY_BUDGET_MAX),
    maxBackupStorageMb: count(stored.maxBackupStorageMb, MEMORY_BUDGET_MAX),
    maxVolumeStorageMb: count(stored.maxVolumeStorageMb, MEMORY_BUDGET_MAX),
    // Only a stored `true` requires: a row written before the flag is off.
    requireWorkspace: stored.requireWorkspace === true,
  };
}

export function saveWorkspaceDefaultLimits(db: Pick<DB, 'insert'>, limits: WorkspaceDefaultLimits): Promise<void> {
  return setSettingJson(withSettings(db), DEFAULT_LIMITS_KEY, limits);
}

/**
 * The limit columns a new workspace row is given. A limit that is none is
 * left out, so a row is made exactly as it was while no default is set.
 */
export function defaultLimitColumns(limits: WorkspaceDefaultLimits): Partial<WorkspaceDefaultLimits> {
  return {
    ...(limits.maxServices > 0 && { maxServices: limits.maxServices }),
    ...(limits.maxDatabases > 0 && { maxDatabases: limits.maxDatabases }),
    ...(limits.maxConcurrentDeploys > 0 && { maxConcurrentDeploys: limits.maxConcurrentDeploys }),
    ...(limits.maxCpuMilli > 0 && { maxCpuMilli: limits.maxCpuMilli }),
    ...(limits.maxMemoryMb > 0 && { maxMemoryMb: limits.maxMemoryMb }),
    ...(limits.maxBackupStorageMb > 0 && { maxBackupStorageMb: limits.maxBackupStorageMb }),
    ...(limits.maxVolumeStorageMb > 0 && { maxVolumeStorageMb: limits.maxVolumeStorageMb }),
  };
}

// ── outside every workspace ────────────────────────────────────────────────

export const WORKSPACE_REQUIRED_CODE = 'workspace_required';

/**
 * N17: whether this instance requires a resource to belong to a workspace —
 * `requireWorkspace`, set by an operator with the default limits. It closes
 * the way around every limit that a resource outside all of them was. Read
 * before the row is made; an operator who turns it on while a request is in
 * flight lets that one through.
 */
export async function workspaceRequired(db: Pick<DB, 'query'>): Promise<boolean> {
  return (await readWorkspaceDefaultLimits(db)).requireWorkspace;
}

type RequiredRefusal = 'service' | 'service.left' | 'service.clone' | 'database' | 'template.database';

// A caller who holds no seat in any workspace is refused a create before
// this is asked ("Creating a service requires the "member" role in a
// workspace"), so every message here names a way out that exists.
const REQUIRED_MESSAGES: Record<RequiredRefusal, (name: string) => string> = {
  service: () =>
    'This instance requires a service to belong to a workspace. Name the workspaces it belongs to (tagWorkspaceIds).',
  'service.left': () =>
    'This instance requires a service to belong to a workspace, and this change would leave it in none. Keep one of its workspaces, or name one it belongs to (workspaceIds).',
  'service.clone': (name) =>
    `This instance requires a service to belong to a workspace, and "${name}" is in none. File it in one first, then clone it.`,
  database: () =>
    'This instance requires a database to belong to a project, so that a workspace counts it. Give it a project (projectId).',
  'template.database': (name) =>
    `This instance requires a database to belong to a project, and template "${name}" makes one. Name a project for the service (projectId).`,
};

/**
 * The refusal (403 `workspace_required`) for a resource that would belong to
 * no workspace while the instance requires one. It is asked only of a caller
 * who is not an instance operator: an operator may make a resource outside
 * every workspace.
 */
export const workspaceRequiredError = (what: RequiredRefusal, name = ''): HttpError =>
  new HttpError(403, WORKSPACE_REQUIRED_CODE, REQUIRED_MESSAGES[what](name));
