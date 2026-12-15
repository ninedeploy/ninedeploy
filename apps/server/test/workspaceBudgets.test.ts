/**
 * N17 — a workspace's CPU and memory budgets on a real migrated SQLite. The
 * rule is SQL and a race for the last of a budget is decided inside the
 * statement that writes the change, so a fake would only test the test: every
 * case here runs on the engine the panel uses.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, serviceWorkspaces, services, users, workspaces, type DB } from '@ninedeploy/db';
import { HttpError } from '../src/lib/errors.js';
import {
  assertServiceChargeRoom,
  assertServiceWorkspaceRoom,
  budgetCounts,
  chargeChangeGuard,
  readWorkspaceLimits,
  serviceCharge,
  serviceChargeFitsSeats,
  serviceFitsWorkspace,
} from '../src/lib/workspaceLimits.js';
import { replaceServiceTags } from '../src/modules/serviceTags.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

let db: DB;
let close: () => void;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-workspace-budgets-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  await created.ready;
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
});

afterAll(() => {
  try {
    close();
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the file a moment longer */
  }
});

let n = 0;
/** A user who owns a fresh workspace with the given limits and budgets. */
async function world(limits: { maxCpuMilli?: number; maxMemoryMb?: number; maxServices?: number } = {}) {
  const id = ++n;
  const [user] = await db.insert(users).values({ email: `u${id}@x.test`, name: 'u', passwordHash: 'x' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: `Ws ${id}`, slug: `ws-${id}`, ownerId: user!.id, ...limits }).returning();
  return ws!;
}

type ServiceRow = typeof services.$inferSelect;
/** A Docker service with no limit declared unless given; replicas 1 unless given. */
async function service(over: Partial<typeof services.$inferInsert> = {}): Promise<ServiceRow> {
  const slug = `svc-${++n}`;
  return (await db.insert(services).values({ name: slug, slug, type: 'docker', ...over }).returning())[0]!;
}
const join = (serviceId: number, ...workspaceIds: number[]) => replaceServiceTags(db, serviceId, [], workspaceIds, []);
const seats = async (workspaceId: number) =>
  (await db.select({ serviceId: serviceWorkspaces.serviceId }).from(serviceWorkspaces).where(eq(serviceWorkspaces.workspaceId, workspaceId))).length;
/** Whether the join fragment lets `serviceId` into `workspaceId`. */
const fits = async (serviceId: number, workspaceId: number) =>
  (await db.select({ id: services.id }).from(services).where(and(eq(services.id, serviceId), serviceFitsWorkspace(serviceId, workspaceId)))).length === 1;

const isRefusal = (message: string | RegExp) => (err: unknown) =>
  err instanceof HttpError && err.statusCode === 409 && err.code === 'workspace_limit_reached' &&
  (typeof message === 'string' ? err.message === message : message.test(err.message));

describe('what a service holds', () => {
  it('is its declared limits times the most containers it can run at once', () => {
    expect(serviceCharge({ type: 'docker', isEphemeralPreview: false, cpuLimitMilli: 500, memLimitMb: 256, replicas: 3 })).toEqual({ cpuMilli: 1500, memMb: 768 });
    // The autoscaler's ceiling is a capacity: the budget sees what it may grow to.
    expect(serviceCharge({ type: 'docker', isEphemeralPreview: false, cpuLimitMilli: 500, memLimitMb: 256, replicas: 1, autoscale: { minReplicas: 1, maxReplicas: 4, metric: 'cpu', target: 60, scaleUpSeconds: 60, scaleDownSeconds: 300 } }))
      .toEqual({ cpuMilli: 2000, memMb: 1024 });
    expect(serviceCharge({ type: 'docker', isEphemeralPreview: false, cpuLimitMilli: 500, memLimitMb: 0, replicas: 1, runtimeReplicas: 2 })).toEqual({ cpuMilli: 1000, memMb: 0 });
    // Without a limit nothing is held — and nothing a budget can count.
    expect(serviceCharge({ type: 'docker', isEphemeralPreview: false, cpuLimitMilli: 0, memLimitMb: 0, replicas: 5 })).toEqual({ cpuMilli: 0, memMb: 0 });
  });

  it('is nothing for a service no budget counts', () => {
    const limits = { cpuLimitMilli: 900, memLimitMb: 900, replicas: 2 };
    expect(budgetCounts({ type: 'compose', isEphemeralPreview: false })).toBe(false);
    expect(budgetCounts({ type: 'pm2', isEphemeralPreview: false })).toBe(false);
    expect(budgetCounts({ type: 'docker', isEphemeralPreview: true })).toBe(false);
    for (const type of ['compose', 'pm2', 'docker'] as const) {
      expect(serviceCharge({ type, isEphemeralPreview: type === 'docker', ...limits })).toEqual({ cpuMilli: 0, memMb: 0 });
    }
    expect(budgetCounts({ type: 'docker', isEphemeralPreview: false })).toBe(true);
  });
});

describe('joining a workspace', () => {
  it('a workspace without a budget takes any service, and a compose stack joins a budgeted one freely', async () => {
    const free = await world();
    await join((await service()).id, free.id);
    const budgeted = await world({ maxCpuMilli: 1000, maxMemoryMb: 512 });
    await join((await service({ type: 'compose' })).id, budgeted.id);
    await join((await service({ type: 'pm2' })).id, budgeted.id);
    await join((await service({ isEphemeralPreview: true })).id, budgeted.id);
    expect(await seats(budgeted.id)).toBe(3);
    expect(await readWorkspaceLimits(db, budgeted.id)).toMatchObject({ maxCpuMilli: 1000, cpuMilli: 0, cpuUndeclared: 0, maxMemoryMb: 512, memoryMb: 0, memoryUndeclared: 0 });
  });

  it('a service that fits joins, and the limits card shows what it holds', async () => {
    const ws = await world({ maxCpuMilli: 4000, maxMemoryMb: 2048 });
    const svc = await service({ cpuLimitMilli: 1000, memLimitMb: 512, replicas: 2 });
    await assertServiceWorkspaceRoom(db, [ws.id], { charge: { next: serviceCharge(svc), counted: true } });
    await join(svc.id, ws.id);
    expect(await seats(ws.id)).toBe(1);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ cpuMilli: 2000, cpuUndeclared: 0, memoryMb: 1024, memoryUndeclared: 0 });
  });

  it('is refused before any row is made when the service has no room, and the message has the figures', async () => {
    const ws = await world({ maxCpuMilli: 4000 });
    await join((await service({ cpuLimitMilli: 3000 })).id, ws.id);
    const next = await service({ cpuLimitMilli: 500, replicas: 3 });
    await expect(assertServiceWorkspaceRoom(db, [ws.id], { charge: { next: serviceCharge(next), counted: true } })).rejects.toSatisfy(
      isRefusal(
        `Workspace "${ws.name}" has no room for this in its CPU budget: the budget is 4 CPU, its services hold 3 CPU, and the service would hold 1.5 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.`,
      ),
    );
    expect(await seats(ws.id)).toBe(1);
    // Memory in GB and MB alike; a hint follows the answer.
    const mem = await world({ maxMemoryMb: 1536 });
    await join((await service({ memLimitMb: 1000 })).id, mem.id);
    const big = await service({ memLimitMb: 1000 });
    await expect(
      assertServiceChargeRoom(db, { serviceId: null, workspaceIds: [mem.id], current: null, next: serviceCharge(big), counted: true, hint: 'The hint.' }),
    ).rejects.toSatisfy(
      isRefusal(
        `Workspace "${mem.name}" has no room for this in its memory budget: the budget is 1.5 GB, its services hold 1000 MB, and the service would hold 1000 MB. Lower a limit, remove a service, or ask an operator to raise the budget. The hint.`,
      ),
    );
  });

  it('is refused while the service declares no limit for a budget the workspace has', async () => {
    const cpu = await world({ maxCpuMilli: 4000 });
    const undeclared = await service({ memLimitMb: 512 });
    await expect(assertServiceWorkspaceRoom(db, [cpu.id], { charge: { next: serviceCharge(undeclared), counted: true } })).rejects.toSatisfy(
      isRefusal(`Workspace "${cpu.name}" has a CPU budget: a Docker service declares a CPU limit to join it — its limit times its replicas is charged. Set one on the service first, or ask an operator to remove the budget.`),
    );
    // A memory budget alone does not ask for a CPU limit.
    const mem = await world({ maxMemoryMb: 2048 });
    await assertServiceWorkspaceRoom(db, [mem.id], { charge: { next: serviceCharge(undeclared), counted: true } });
    await join(undeclared.id, mem.id);
    expect(await readWorkspaceLimits(db, mem.id)).toMatchObject({ maxCpuMilli: 0, cpuUndeclared: 1, maxMemoryMb: 2048, memoryMb: 512, memoryUndeclared: 0 });
  });

  it('is refused while another service of the workspace declares no limit — the budget was set on a workspace that held one', async () => {
    const ws = await world();
    await join((await service()).id, ws.id);
    await join((await service()).id, ws.id);
    await db.update(workspaces).set({ maxCpuMilli: 4000 }).where(eq(workspaces.id, ws.id));
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ maxCpuMilli: 4000, cpuMilli: 0, cpuUndeclared: 2 });
    const next = await service({ cpuLimitMilli: 500 });
    await expect(assertServiceWorkspaceRoom(db, [ws.id], { charge: { next: serviceCharge(next), counted: true } })).rejects.toSatisfy(
      isRefusal(/^Workspace "Ws \d+" is over its CPU budget: 2 of its services declare no CPU limit\. Declare limits on them first; what they declare must fit the budget\.$/),
    );
    await join((await service({ type: 'compose' })).id, ws.id);
    await join((await service({ isEphemeralPreview: true })).id, ws.id);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ cpuUndeclared: 2 });
  });

  it('the INSERT refuses on its own and the answer names the workspace; a multi-workspace tag is one statement', async () => {
    const full = await world({ maxCpuMilli: 1000 });
    const free = await world();
    const [a, b, c] = [await service({ cpuLimitMilli: 1000 }), await service({ cpuLimitMilli: 1000 }), await service({ cpuLimitMilli: 1000 })];
    await join(a.id, full.id);
    // No caller ran the check first: the seat write itself refuses.
    await expect(join(b.id, full.id)).rejects.toSatisfy(
      isRefusal(
        `Workspace "${full.name}" has no room for this in its CPU budget: the budget is 1 CPU, its services hold 1 CPU, and the service would hold 1 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.`,
      ),
    );
    expect(await seats(full.id)).toBe(1);
    await expect(join(c.id, free.id, full.id)).rejects.toBeInstanceOf(HttpError);
    expect(await seats(free.id)).toBe(0);
    const cSeats = await db.select().from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, c.id));
    expect(cSeats).toHaveLength(0);
    // The service-limit refusal is named the same way.
    const counted = await world({ maxServices: 1 });
    await join((await service({ cpuLimitMilli: 100 })).id, counted.id);
    await expect(join((await service({ cpuLimitMilli: 100 })).id, counted.id)).rejects.toSatisfy(
      isRefusal(`Workspace "${counted.name}" is at its service limit (1 of 1). Remove a service from it, or ask an operator to raise the limit.`),
    );
  });

  it('two services racing for the last of a budget: exactly one gets in', async () => {
    const ws = await world({ maxCpuMilli: 1000 });
    const [a, b, c] = [await service({ cpuLimitMilli: 1000 }), await service({ cpuLimitMilli: 1000 }), await service({ cpuLimitMilli: 1000 })];
    const outcome = await Promise.allSettled([join(a.id, ws.id), join(b.id, ws.id), join(c.id, ws.id)]);
    expect(outcome.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    for (const o of outcome) if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(HttpError);
    expect(await seats(ws.id)).toBe(1);
  });

  it('the fragment answers for a row: no budget, fits, and does not', async () => {
    const free = await world();
    const tight = await world({ maxCpuMilli: 1000 });
    const svc = await service({ cpuLimitMilli: 1000 });
    expect(await fits(svc.id, free.id)).toBe(true);
    expect(await fits(svc.id, tight.id)).toBe(true);
    await join(svc.id, tight.id);
    expect(await fits((await service({ cpuLimitMilli: 1 })).id, tight.id)).toBe(false);
    expect(await fits((await service()).id, tight.id)).toBe(false);
    expect(await fits((await service({ type: 'compose' })).id, tight.id)).toBe(true);
  });
});

describe('changing a service', () => {
  /** The guard, then the UPDATE that carries it — what a route does. Whether the row was written. */
  async function change(svc: ServiceRow, patch: Partial<typeof services.$inferInsert>): Promise<boolean> {
    const guard = await chargeChangeGuard(db, svc, serviceCharge({ ...svc, ...patch }));
    const written = await db.update(services).set(patch).where(guard ? and(eq(services.id, svc.id), guard) : eq(services.id, svc.id)).returning({ id: services.id });
    return written.length === 1;
  }

  it('a change that lowers or keeps a charge needs no room', async () => {
    const ws = await world();
    const svc = await service({ cpuLimitMilli: 1000 });
    const bare = await service();
    await join(svc.id, ws.id);
    await join(bare.id, ws.id);
    // The operator set the budget afterwards, under what the workspace holds.
    await db.update(workspaces).set({ maxCpuMilli: 1000 }).where(eq(workspaces.id, ws.id));
    expect(await chargeChangeGuard(db, svc, { cpuMilli: 1000, memMb: 0 })).toBeUndefined();
    expect(await change(svc, { cpuLimitMilli: 400 })).toBe(true);
    // A limit declared where there was none only lowers what the service could take.
    expect(await chargeChangeGuard(db, bare, { cpuMilli: 300, memMb: 0 })).toBeUndefined();
    // Outside every workspace a service is charged to none.
    const outside = await service({ cpuLimitMilli: 900 });
    expect(await chargeChangeGuard(db, outside, { cpuMilli: 5000, memMb: 5000 })).toBeUndefined();
  });

  it('raising a charge needs room in every workspace the service is in', async () => {
    const roomy = await world({ maxCpuMilli: 4000 });
    const tight = await world({ maxCpuMilli: 1000 });
    const svc = await service({ cpuLimitMilli: 500 });
    await join(svc.id, roomy.id, tight.id);
    expect(await change(svc, { replicas: 2 })).toBe(true);
    expect(await readWorkspaceLimits(db, tight.id)).toMatchObject({ cpuMilli: 1000 });
    const raised = { ...svc, replicas: 2 };
    await expect(change(raised, { replicas: 3 })).rejects.toSatisfy(
      isRefusal(
        `Workspace "${tight.name}" has no room for this in its CPU budget: the budget is 1 CPU, the rest of its services hold 0 CPU, and the service would hold 1.5 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.`,
      ),
    );
    expect((await db.select().from(services).where(eq(services.id, svc.id)))[0]!.replicas).toBe(2);
  });

  it('clearing a limit is refused in a budgeted workspace: without one the service could take anything', async () => {
    const ws = await world({ maxMemoryMb: 2048 });
    const svc = await service({ memLimitMb: 512 });
    await join(svc.id, ws.id);
    await expect(change(svc, { memLimitMb: 0 })).rejects.toSatisfy(
      isRefusal(`Workspace "${ws.name}" has a memory budget, so a service in it keeps its memory limit: without one it could take anything. Lower the limit instead, or ask an operator to remove the budget.`),
    );
    expect((await db.select().from(services).where(eq(services.id, svc.id)))[0]!.memLimitMb).toBe(512);
    // The same workspace without a budget does not care.
    await db.update(workspaces).set({ maxMemoryMb: 0 }).where(eq(workspaces.id, ws.id));
    expect(await change(svc, { memLimitMb: 0 })).toBe(true);
  });

  it('one budget judged leaves the other alone, and the statement refuses on the fragment alone', async () => {
    const ws = await world();
    const svc = await service({ cpuLimitMilli: 1500, memLimitMb: 512 });
    await join(svc.id, ws.id);
    // The operator lowered the CPU budget under what the service holds.
    await db.update(workspaces).set({ maxCpuMilli: 1000, maxMemoryMb: 1024 }).where(eq(workspaces.id, ws.id));
    // Memory alone rises and fits: the CPU budget, already over, is not judged, and the guarded statement writes.
    const memory = await chargeChangeGuard(db, svc, { cpuMilli: 1500, memMb: 1024 });
    expect(memory).toBeDefined();
    expect(await db.update(services).set({ memLimitMb: 1024 }).where(and(eq(services.id, svc.id), memory!)).returning({ id: services.id })).toHaveLength(1);
    // CPU alone rises: judged, and refused.
    const grown = { ...svc, memLimitMb: 1024 };
    await expect(chargeChangeGuard(db, grown, { cpuMilli: 2000, memMb: 1024 })).rejects.toSatisfy(
      isRefusal(/has no room for this in its CPU budget: the budget is 1 CPU, the rest of its services hold 0 CPU, and the service would hold 2 CPU\. /),
    );
    // A budget lowered between the check and the statement: the fragment alone refuses the write.
    const guard = await chargeChangeGuard(db, { ...grown, memLimitMb: 512 }, { cpuMilli: 1500, memMb: 1024 });
    await db.update(workspaces).set({ maxMemoryMb: 512 }).where(eq(workspaces.id, ws.id));
    expect(await db.update(services).set({ memLimitMb: 1024 }).where(and(eq(services.id, svc.id), guard!)).returning({ id: services.id })).toHaveLength(0);
  });

  it('a service no budget counts is never held, in a budgeted workspace', async () => {
    const ws = await world({ maxCpuMilli: 1000, maxMemoryMb: 1000 });
    const stack = { ...(await service({ type: 'compose' })), cpuLimitMilli: 0, memLimitMb: 0 };
    await join(stack.id, ws.id);
    expect(await chargeChangeGuard(db, stack, { cpuMilli: 0, memMb: 0 })).toBeUndefined();
    expect(await seats(ws.id)).toBe(1);
    // The seats fragment of a service outside every workspace is TRUE.
    const outside = await service({ cpuLimitMilli: 9000 });
    const [row] = await db.select({ id: services.id }).from(services).where(and(eq(services.id, outside.id), serviceChargeFitsSeats(outside.id, { cpuMilli: 9000, memMb: 0 }, { cpu: false, mem: false })));
    expect(row).toBeDefined();
  });
});
