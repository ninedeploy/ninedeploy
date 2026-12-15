import { and, eq, gt, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { projects, serviceWorkspaces, workspaces, type DB } from '@ninedeploy/db';
import type { WorkspaceDefaultLimits, WorkspaceLimits } from '@ninedeploy/schemas';
import { HttpError } from './errors.js';
import { getSettingJson, setSettingJson } from './settings.js';

/**
 * N17: a workspace's limits — the services and databases it holds, and how
 * many of its deploys run at once. An instance operator sets them
 * (`PATCH /v1/workspaces/:id/limits`); `0` is no limit and the default, so an
 * upgrade changes nothing. They hold for every caller, operators included: a
 * workspace never holds more than its limit unless an operator lowers the
 * limit under what it holds, and then nothing new is admitted there.
 *
 * What is counted is what the workspace can see:
 *   • services — the services tagged into it (`service_workspaces`);
 *   • databases — the databases filed in its projects;
 *   • deploys — the `building` / `deploying` deploys of its services.
 * An ephemeral PR preview, and the database copies made for one, are copies
 * of resources already counted, capped by their parent's preview limit: they
 * are neither counted nor refused. A resource outside every workspace (an
 * untagged service, a database with no project) is charged to no workspace.
 *
 * Each count rule is written twice on purpose. `assert*Room` answers BEFORE a
 * row is made and names the workspace; the `*Fits*` fragments repeat the rule
 * inside the INSERT or UPDATE that takes the resource, where SQLite's single
 * writer makes it binding when two requests race for the last slot.
 */

export const WORKSPACE_LIMIT_CODE = 'workspace_limit_reached';

/**
 * A workspace named in a count is an id or an SQL expression. A column comes
 * as raw SQL, never as drizzle's column object: drizzle renders a bare column
 * of a table the statement does not join unqualified ("id"), which is
 * ambiguous inside these joins.
 */
const WORKSPACE_ID = sql`workspaces.id`;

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

/**
 * TRUE while service `serviceId` may join workspace `workspaceId`: the
 * workspace has no service limit, the service is an ephemeral preview, or a
 * slot is free. The service's own seat is left out of the count, so tagging a
 * service where it already is never needs room.
 */
export const serviceFitsWorkspace = (serviceId: number | SQLWrapper, workspaceId: number | SQLWrapper): SQL =>
  sql`(coalesce((select w.max_services from workspaces as w where w.id = ${workspaceId}), 0) = 0
    or (select s.is_ephemeral_preview from services as s where s.id = ${serviceId}) = 1
    or (select count(*) from service_workspaces as member
      join services as s on s.id = member.service_id
      where member.workspace_id = ${workspaceId} and s.is_ephemeral_preview = 0 and member.service_id <> ${serviceId})
      < (select w.max_services from workspaces as w where w.id = ${workspaceId}))`;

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

/** Throws 409 `workspace_limit_reached` when one of `workspaceIds` has no room for a service. Call it before the service row exists. */
export async function assertServiceWorkspaceRoom(db: Pick<DB, 'select'>,workspaceIds: number[], opts: { hint?: string } = {}): Promise<void> {
  const hold = await serviceLimitHold(db, workspaceIds);
  if (hold) throw reached(hold, 'service', opts.hint);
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

/** `GET /v1/workspaces/:id/limits`: the limits and what the workspace holds now. Null for no such workspace. */
export async function readWorkspaceLimits(db: Pick<DB, 'select'>,workspaceId: number): Promise<WorkspaceLimits | null> {
  const rows = await db
    .select({
      maxServices: workspaces.maxServices,
      maxDatabases: workspaces.maxDatabases,
      maxConcurrentDeploys: workspaces.maxConcurrentDeploys,
      services: serviceCount(WORKSPACE_ID),
      databases: databaseCount(WORKSPACE_ID),
      deploys: runningDeployCount(WORKSPACE_ID),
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
    services: Number(row.services),
    databases: Number(row.databases),
    deploys: Number(row.deploys),
  };
};

// ── the default for a workspace made later ─────────────────────────────────

const DEFAULT_LIMITS_KEY = 'workspace_default_limits';
const COUNT_MAX = 1_000_000;
const DEPLOYS_MAX = 64;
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
  };
}
