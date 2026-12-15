import { and, eq, gte, sql } from 'drizzle-orm';
import { deployments, serviceWorkspaces, workspaces, type DB } from '@ninedeploy/db';
import type { UsageFigures, WorkspaceUsage, WorkspaceUsageServiceRow } from '@ninedeploy/schemas';
import { addInto, collectUsage, rounded, zero } from './usageReport.js';

/**
 * N17: what one workspace used. An agency that runs its customers in
 * workspaces reads it for a statement and bills by the CSV; a member reads
 * what their own workspace used.
 *
 * The figures are the operator's `/v1/usage` cut down to the services tagged
 * into the workspace — lib/usageReport.ts collects them once for both, so the
 * two never disagree. What holds for that report holds here: a service in two
 * workspaces is in both, so workspace totals do not add up to the instance's;
 * a window longer than the resource history under-counts CPU and memory;
 * bandwidth and requests are zero without traffic analytics.
 *
 * The cost is the instance's — what the operator pays for its servers — and
 * not the workspace's: it is filled in for an instance operator only.
 */

/** By CPU, then by name — the order of the operator's report. */
const BY_CPU = (a: WorkspaceUsageServiceRow, b: WorkspaceUsageServiceRow) => b.cpuCoreHours - a.cpuCoreHours || a.name.localeCompare(b.name);

/** What workspace `workspaceId` used in the window ending `now`; null for no such workspace. */
export async function buildWorkspaceUsage(
  db: DB,
  workspaceId: number,
  days: number,
  now = new Date(),
  opts: { costs: boolean },
): Promise<WorkspaceUsage | null> {
  const [workspace] = await db.select({ name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) return null;
  const collected = await collectUsage(db, days, now);
  const started = await db
    .select({ serviceId: deployments.serviceId, deploys: sql<number>`count(*)` })
    .from(deployments)
    .innerJoin(serviceWorkspaces, eq(serviceWorkspaces.serviceId, deployments.serviceId))
    .where(and(eq(serviceWorkspaces.workspaceId, workspaceId), gte(deployments.createdAt, collected.from)))
    .groupBy(deployments.serviceId);
  const deploys = new Map(started.map((r) => [r.serviceId, Number(r.deploys)]));
  const members = new Set(collected.workspaceLinks.filter((l) => l.id === workspaceId).map((l) => l.serviceId));

  const priced = (f: UsageFigures): UsageFigures => (opts.costs ? f : { ...f, cost: null });
  const services = collected.serviceRows
    .filter((s) => members.has(s.id))
    .map((s) => ({
      serviceId: s.id,
      name: s.name,
      deploys: deploys.get(s.id) ?? 0,
      ...rounded(priced(collected.figures.get(s.id) ?? zero())),
    }))
    .sort(BY_CPU);
  const totals = zero();
  for (const s of services) addInto(totals, s);

  return {
    workspaceId,
    name: workspace.name,
    slug: workspace.slug,
    from: collected.from.toISOString(),
    to: collected.to.toISOString(),
    days,
    currency: opts.costs ? collected.costs.currency : null,
    historyDays: collected.historyDays,
    trafficAnalytics: collected.trafficAnalytics,
    services,
    totals: rounded(totals),
  };
}

const COLUMNS = ['service_id', 'service_name', 'deploys', 'cpu_core_hours', 'memory_gb_hours', 'disk_gb_hours', 'egress_gb', 'requests'];

/** A spreadsheet runs a cell that opens with one of these as a formula; an apostrophe in front keeps it text. */
const FORMULA_OPENERS = /^[=+\-@\t\r]/;

/** One CSV cell (RFC 4180): quoted when it holds a comma, a quote or a line break. */
const cell = (value: string): string => {
  const text = FORMULA_OPENERS.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * The report as CSV: one row per service, then a `Total` row whose
 * `service_id` is empty. The file opens with a UTF-8 byte order mark, so a
 * spreadsheet reads names outside ASCII. The `cost` column — in the currency
 * of the report — is there for an instance operator only, and empty where the
 * service's server has no cost set.
 */
export function workspaceUsageCsv(usage: WorkspaceUsage): string {
  const costs = usage.currency !== null;
  const line = (id: string, name: string, row: Pick<WorkspaceUsageServiceRow, 'deploys'> & UsageFigures) =>
    [id, cell(name), row.deploys, row.cpuCoreHours, row.memoryGbHours, row.diskGbHours, row.egressGb, row.requests, ...(costs ? [row.cost ?? ''] : [])].join(',');
  const totalDeploys = usage.services.reduce((sum, s) => sum + s.deploys, 0);
  return [
    `\uFEFF${[...COLUMNS, ...(costs ? ['cost'] : [])].join(',')}`,
    ...usage.services.map((s) => line(String(s.serviceId), s.name, s)),
    line('', 'Total', { ...usage.totals, deploys: totalDeploys }),
  ].join('\r\n').concat('\r\n');
}
