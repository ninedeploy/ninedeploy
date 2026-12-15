/**
 * N17 — a workspace's usage and its CSV, on a real migrated SQLite: the
 * figures are the operator's report cut to the workspace's services, the cost
 * is an operator's, and the routes answer a seat, an operator, and nobody else.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  deployments,
  metrics,
  type DB,
  runMigrations,
  serviceWorkspaces,
  services as servicesTable,
  users,
  workspaceMembers,
  workspaces as workspacesTable,
} from '@ninedeploy/db';
import type { WorkspaceUsage } from '@ninedeploy/schemas';
import { workspaceRoutes } from '../src/modules/workspaces.js';
import { buildUsageReport, saveUsageCosts } from '../src/lib/usageReport.js';
import { buildWorkspaceUsage, workspaceUsageCsv } from '../src/lib/workspaceUsage.js';
import { asUser, buildTestApp } from './helpers.js';

const h = vi.hoisted(() => ({ retention: 1 }));
vi.mock('../src/lib/observabilitySettings.js', () => ({ readObservabilitySettings: async () => ({ retentionDays: h.retention }) }));
vi.mock('../src/lib/trafficAnalytics.js', () => ({ trafficAnalyticsEnabled: async () => false }));
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/config.js', () => ({
  config: {
    wildcardDomain: '',
    isProd: false,
    publicUrl: 'http://localhost:3000',
    paths: { dataDir: '/tmp', masterKeyFile: '/tmp/master.key' },
    jwt: { secret: 'x', accessTtl: '15m', refreshTtl: '7d' },
  },
}));

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
const OPERATOR = asUser({ id: 1, isOperator: true });
const OWNER = asUser({ id: 2, isOperator: false });
const VIEWER = asUser({ id: 3, isOperator: false });
const OUTSIDER = asUser({ id: 4, isOperator: false });
/** The routes read the real clock, so the samples are placed relative to it. */
const NOW = new Date();
const MIN = 60_000;
const DAY = 86_400_000;

let db: DB;
let client: { close: () => void } | undefined;

/** Two workspaces: `api` in Acme, `worker` shared by both, `edge` and two idle services in Acme only. */
async function seed(): Promise<void> {
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x' },
    { id: 2, email: 'owner@example.com', passwordHash: 'x' },
    { id: 3, email: 'viewer@example.com', passwordHash: 'x' },
    { id: 4, email: 'outsider@example.com', passwordHash: 'x' },
  ]);
  await db.insert(workspacesTable).values([
    { id: 1, name: 'Acme', slug: 'acme', ownerId: 2 },
    { id: 2, name: 'Globex', slug: 'globex', ownerId: 2 },
  ]);
  await db.insert(workspaceMembers).values([
    { workspaceId: 1, userId: 2, role: 'owner' },
    { workspaceId: 1, userId: 3, role: 'viewer' },
    { workspaceId: 2, userId: 2, role: 'owner' },
  ]);
  await db.insert(servicesTable).values([
    { id: 5, name: 'api', slug: 'api', type: 'docker', ownerUserId: 2 },
    { id: 6, name: 'worker', slug: 'worker', type: 'docker', ownerUserId: 2 },
    { id: 7, name: 'edge', slug: 'edge', type: 'docker', ownerUserId: 2 },
    { id: 8, name: 'zzz', slug: 'zzz', type: 'docker', ownerUserId: 2 },
    { id: 9, name: 'aaa', slug: 'aaa', type: 'docker', ownerUserId: 2 },
  ] as never);
  await db.insert(serviceWorkspaces).values([
    { serviceId: 5, workspaceId: 1 },
    { serviceId: 6, workspaceId: 2 },
    { serviceId: 6, workspaceId: 1 },
    { serviceId: 8, workspaceId: 1 },
    { serviceId: 9, workspaceId: 1 },
  ]);
  // One core for an hour, two, and four.
  for (const [serviceId, cpu] of [[5, 10_000], [6, 20_000], [7, 40_000]] as const) {
    await db.insert(metrics).values(
      Array.from({ length: 120 }, (_, i) => ({ serviceId, kind: 'cpu', value: cpu, ts: new Date(NOW.getTime() - 10 * MIN - i * 30_000) })),
    );
  }
  const deploy = (serviceId: number, agoMs: number, status = 'succeeded') => ({ serviceId, status, createdAt: new Date(NOW.getTime() - agoMs) });
  await db.insert(deployments).values([
    deploy(5, MIN),
    deploy(5, 2 * MIN, 'failed'),
    deploy(5, 3 * DAY), // before a one-day window
    deploy(6, MIN),
    deploy(7, MIN),
    deploy(7, 2 * MIN),
    deploy(7, 3 * MIN),
  ]);
}

beforeEach(async () => {
  h.retention = 1;
  await seed();
});
afterEach(() => {
  vi.clearAllMocks();
  client?.close();
  client = undefined;
});

describe('workspace usage', () => {
  it('holds the operator’s report’s figures for the workspace’s services, with the deploys started in the window', async () => {
    const report = await buildUsageReport(db, 1, NOW);
    const usage = (await buildWorkspaceUsage(db, 1, 1, NOW, { costs: false }))!;
    // By CPU, then by name; a service in no workspace (edge) is in none of the rows.
    expect(usage.services).toEqual([
      { serviceId: 6, name: 'worker', deploys: 1, cpuCoreHours: 2, memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null },
      { serviceId: 5, name: 'api', deploys: 2, cpuCoreHours: 1, memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null },
      { serviceId: 9, name: 'aaa', deploys: 0, cpuCoreHours: 0, memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null },
      { serviceId: 8, name: 'zzz', deploys: 0, cpuCoreHours: 0, memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null },
    ]);
    expect(usage.totals).toEqual({ cpuCoreHours: 3, memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null });
    expect(usage).toMatchObject({
      workspaceId: 1,
      name: 'Acme',
      slug: 'acme',
      from: new Date(NOW.getTime() - DAY).toISOString(),
      to: NOW.toISOString(),
      days: 1,
      currency: null,
      historyDays: 1,
      trafficAnalytics: false,
    });
    // The operator's report holds the same for the workspace.
    expect(report.workspaces.find((w) => w.id === 1)).toMatchObject({ name: 'Acme', services: 4, cpuCoreHours: 3 });
  });

  it('counts a shared service in each of its workspaces', async () => {
    const globex = (await buildWorkspaceUsage(db, 2, 1, NOW, { costs: false }))!;
    expect(globex.services.map((s) => [s.name, s.cpuCoreHours, s.deploys])).toEqual([['worker', 2, 1]]);
    expect(globex.totals.cpuCoreHours).toBe(2);
  });

  it('gives the cost, and the currency, to an operator only', async () => {
    await saveUsageCosts(db, { currency: 'EUR', servers: [{ serverId: null, monthlyCost: 730 }] });
    const operator = (await buildWorkspaceUsage(db, 1, 1, NOW, { costs: true }))!;
    // 730 a month is 24 a day, by CPU share: worker 2/7, api 1/7.
    expect(operator.currency).toBe('EUR');
    expect(operator.services.map((s) => s.cost)).toEqual([6.86, 3.43, 0, 0]);
    expect(operator.totals.cost).toBe(10.29);
    const member = (await buildWorkspaceUsage(db, 1, 1, NOW, { costs: false }))!;
    expect(member.currency).toBeNull();
    expect(member.services.every((s) => s.cost === null)).toBe(true);
    expect(member.totals.cost).toBeNull();
  });

  it('is null for no such workspace', async () => {
    expect(await buildWorkspaceUsage(db, 99, 1, NOW, { costs: false })).toBeNull();
  });
});

const zero = { memoryGbHours: 0, diskGbHours: 0, egressGb: 0, requests: 0, cost: null };
const report: WorkspaceUsage = {
  workspaceId: 1,
  name: 'Acme',
  slug: 'acme',
  from: new Date(NOW.getTime() - 30 * DAY).toISOString(),
  to: NOW.toISOString(),
  days: 30,
  currency: null,
  historyDays: 30,
  trafficAnalytics: true,
  services: [
    { serviceId: 5, name: 'api', deploys: 2, cpuCoreHours: 1.5, ...zero, requests: 1200 },
    { serviceId: 6, name: 'x,y "q"\nline', deploys: 1, cpuCoreHours: 0.25, ...zero },
    { serviceId: 7, name: '=SUM(A1:A2)', deploys: 0, cpuCoreHours: 0, ...zero },
    { serviceId: 8, name: '-2', deploys: 0, cpuCoreHours: 0, ...zero },
  ],
  totals: { cpuCoreHours: 1.75, ...zero, requests: 1200 },
};
const MEMBER_CSV = [
  '\uFEFFservice_id,service_name,deploys,cpu_core_hours,memory_gb_hours,disk_gb_hours,egress_gb,requests',
  '5,api,2,1.5,0,0,0,1200',
  '6,"x,y ""q""\nline",1,0.25,0,0,0,0',
  "7,'=SUM(A1:A2),0,0,0,0,0,0",
  "8,'-2,0,0,0,0,0,0",
  ',Total,3,1.75,0,0,0,1200',
  '',
].join('\r\n');

describe('workspace usage CSV', () => {
  it('quotes a cell that needs it, stops a spreadsheet formula, and carries no cost for a member', () => {
    expect(workspaceUsageCsv(report)).toBe(MEMBER_CSV);
  });

  it('adds the cost column for an operator, empty where no cost is set', () => {
    const operator: WorkspaceUsage = {
      ...report,
      currency: 'EUR',
      services: report.services.map((s, i) => ({ ...s, cost: [9, null, 0, 1.5][i] ?? null })),
      totals: { ...report.totals, cost: 10.5 },
    };
    const lines = workspaceUsageCsv(operator).split('\r\n');
    expect(lines[0]).toBe(`${MEMBER_CSV.split('\r\n')[0]},cost`);
    expect(lines.slice(1, 5).map((l) => l.slice(l.lastIndexOf(',')))).toEqual([',9', ',', ',0', ',1.5']);
    expect(lines[5]?.endsWith(',Total,3,1.75,0,0,0,1200,10.5')).toBe(true);
    // A workspace with no services is a header and a zero total.
    const empty = workspaceUsageCsv({ ...report, services: [], totals: { cpuCoreHours: 0, ...zero } });
    expect(empty.split('\r\n').slice(1)).toEqual([',Total,0,0,0,0,0,0', '']);
  });
});

describe('routes', () => {
  async function app() {
    const built = await buildTestApp({ db });
    await built.register(workspaceRoutes, { prefix: '/workspaces' });
    return built;
  }

  it('answers any seat and an operator; a stranger gets the same 404 as a missing row', async () => {
    const server = await app();
    for (const who of [OWNER, VIEWER, OPERATOR]) {
      const res = await server.inject({ url: '/workspaces/1/usage', headers: who });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ workspaceId: 1, days: 30, services: expect.any(Array) });
    }
    // The cost is the instance's: a seat reads usage without it, an operator with it.
    expect((await server.inject({ url: '/workspaces/1/usage', headers: OWNER })).json()).toMatchObject({ currency: null, services: [{ cost: null }, { cost: null }, { cost: null }, { cost: null }] });
    expect((await server.inject({ url: '/workspaces/1/usage?days=7', headers: OPERATOR })).json()).toMatchObject({ days: 7, currency: 'USD' });
    for (const [who, url] of [
      [OUTSIDER, '/workspaces/1/usage'],
      [OWNER, '/workspaces/99/usage'],
      [OPERATOR, '/workspaces/99/usage'],
      [OUTSIDER, '/workspaces/1/usage/download'],
    ] as const) {
      expect((await server.inject({ url, headers: who })).statusCode, url).toBe(404);
    }
    await server.close();
  });

  it('refuses a window outside 1–90 days', async () => {
    const server = await app();
    for (const days of [0, 91, 'soon']) {
      expect((await server.inject({ url: `/workspaces/1/usage?days=${days}`, headers: OWNER })).statusCode).toBe(400);
      expect((await server.inject({ url: `/workspaces/1/usage/download?days=${days}`, headers: OWNER })).statusCode).toBe(400);
    }
    await server.close();
  });

  it('sends the CSV as a file, with the cost column for an operator only', async () => {
    const server = await app();
    const member = await server.inject({ url: '/workspaces/1/usage/download?days=7', headers: VIEWER });
    expect(member.statusCode, member.body).toBe(200);
    expect(member.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(member.headers['content-disposition']).toBe('attachment; filename="workspace-acme-usage-7d.csv"');
    expect(member.body.split('\r\n')[0]).toBe('\uFEFFservice_id,service_name,deploys,cpu_core_hours,memory_gb_hours,disk_gb_hours,egress_gb,requests');
    expect(member.body.split('\r\n')[1]).toBe('6,worker,1,2,0,0,0,0');
    expect(member.body.split('\r\n').at(-2)).toBe(',Total,4,3,0,0,0,0');
    const operator = await server.inject({ url: '/workspaces/1/usage/download', headers: OPERATOR });
    expect(operator.headers['content-disposition']).toBe('attachment; filename="workspace-acme-usage-30d.csv"');
    expect(operator.body.split('\r\n')[0]?.endsWith(',requests,cost')).toBe(true);
    // No server has a cost set: the column is there, and empty.
    expect(operator.body.split('\r\n')[1]).toBe('6,worker,1,2,0,0,0,0,');
    await server.close();
  });

  it('reads the same rows the JSON route does', async () => {
    const server = await app();
    await db.delete(metrics).where(eq(metrics.serviceId, 6));
    const json = (await server.inject({ url: '/workspaces/1/usage?days=1', headers: OWNER })).json();
    const csv = (await server.inject({ url: '/workspaces/1/usage/download?days=1', headers: OWNER })).body;
    // Only the two deploys inside the day; the one three days old is not.
    expect(csv.split('\r\n')[1]).toBe('5,api,2,1,0,0,0,0');
    expect(json.services[0]).toMatchObject({ serviceId: 5, deploys: 2, cpuCoreHours: 1 });
    await server.close();
  });
});
