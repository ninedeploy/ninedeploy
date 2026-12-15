/**
 * N17 — workspace limits on a real migrated SQLite. The count rules are SQL
 * and the race for a last slot is decided inside the INSERT, so a fake would
 * only test the test: every case here runs on the engine the panel uses.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databases, createDb, deployments, primaryTransitions, projects, serviceWorkspaces, services, users, workspaces, type DB } from '@ninedeploy/db';
import { HttpError } from '../src/lib/errors.js';
import {
  assertDatabaseWorkspaceRoom,
  assertServiceWorkspaceRoom,
  databaseFitsProject,
  deployHold,
  deployHoldLine,
  isDatabaseLimitRefusal,
  isServiceSeatLimitRefusal,
  limitedWorkspaces,
  readWorkspaceLimits,
  serviceHasDeployRoom,
  workspaceSeats,
  withinDatabaseLimit,
} from '../src/lib/workspaceLimits.js';
import { replaceServiceTags } from '../src/modules/serviceTags.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

let db: DB;
let close: () => void;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-workspace-limits-'));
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
/** A user who owns a fresh workspace with the given limits. */
async function world(limits: { maxServices?: number; maxDatabases?: number; maxConcurrentDeploys?: number } = {}) {
  const id = ++n;
  const [user] = await db.insert(users).values({ email: `u${id}@x.test`, name: 'u', passwordHash: 'x' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: `Ws ${id}`, slug: `ws-${id}`, ownerId: user!.id, ...limits }).returning();
  return { user: user!, ws: ws! };
}

const service = async (over: { isEphemeralPreview?: boolean; previewParentServiceId?: number } = {}) => {
  const slug = `svc-${++n}`;
  return (await db.insert(services).values({ name: slug, slug, ...over }).returning())[0]!;
};
const database = async (over: { projectId?: number | null; previewCopyOf?: number | null; previewServiceId?: number | null } = {}) => {
  const slug = `db-${++n}`;
  return (await db.insert(databases).values({ name: slug, slug, engine: 'postgres', passwordEncrypted: 'x', ...over }).returning())[0]!;
};
const seats = async (workspaceId: number) =>
  (await db.select({ serviceId: serviceWorkspaces.serviceId }).from(serviceWorkspaces).where(eq(serviceWorkspaces.workspaceId, workspaceId))).length;
const hasRoom = async (serviceId: number) =>
  (await db.select({ id: services.id }).from(services).where(and(serviceHasDeployRoom(sql`services.id`), eq(services.id, serviceId)))).length === 1;

const isRefusal = (status: number, message: string | RegExp) => (err: unknown) =>
  err instanceof HttpError &&
  err.statusCode === status &&
  err.code === 'workspace_limit_reached' &&
  (typeof message === 'string' ? err.message === message : message.test(err.message));

describe('workspace service limit', () => {
  it('a workspace without a limit takes any number of services', async () => {
    const { ws } = await world();
    for (let i = 0; i < 3; i++) await replaceServiceTags(db, (await service()).id, [], [ws.id], []);
    await assertServiceWorkspaceRoom(db, [ws.id]);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ workspaceId: ws.id, maxServices: 0, services: 3 });
  });

  it('refuses the next service before any row is made and names the workspace', async () => {
    const { ws } = await world({ maxServices: 2 });
    for (let i = 0; i < 2; i++) await replaceServiceTags(db, (await service()).id, [], [ws.id], []);
    await expect(assertServiceWorkspaceRoom(db, [ws.id])).rejects.toSatisfy(
      isRefusal(409, `Workspace "${ws.name}" is at its service limit (2 of 2). Remove a service from it, or ask an operator to raise the limit.`),
    );
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ maxServices: 2, services: 2 });
  });

  it('the INSERT refuses on its own: no seat is written, and nothing of a multi-workspace tag either', async () => {
    const { ws } = await world({ maxServices: 1 });
    const { ws: other } = await world();
    const [a, b, c] = [await service(), await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id, other.id], []);
    // No caller ran the check first: the seat write itself refuses, and
    // names the workspace (the service's row exists by then).
    await expect(replaceServiceTags(db, b.id, [], [ws.id], [])).rejects.toSatisfy(
      isRefusal(409, `Workspace "${ws.name}" is at its service limit (1 of 1). Remove a service from it, or ask an operator to raise the limit.`),
    );
    expect(await seats(ws.id)).toBe(1);
    // The statement is one INSERT: a full workspace among the targets rolls back the whole transaction, the free workspace's seat with it.
    await expect(replaceServiceTags(db, c.id, [], [other.id, ws.id], [])).rejects.toBeInstanceOf(HttpError);
    expect(await seats(other.id)).toBe(1);
    const cSeats = await db.select().from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, c.id));
    expect(cSeats).toHaveLength(0);
  });

  it('two services racing for the last slot: exactly one gets it', async () => {
    const { ws } = await world({ maxServices: 1 });
    const [a, b, c] = [await service(), await service(), await service()];
    const outcome = await Promise.allSettled([
      replaceServiceTags(db, a.id, [], [ws.id], []),
      replaceServiceTags(db, b.id, [], [ws.id], []),
      replaceServiceTags(db, c.id, [], [ws.id], []),
    ]);
    expect(outcome.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    for (const o of outcome) {
      if (o.status === 'rejected') {
        expect(o.reason).toBeInstanceOf(HttpError);
        expect((o.reason as HttpError).statusCode).toBe(409);
      }
    }
    expect(await seats(ws.id)).toBe(1);
  });

  it('tagging a service where it already is needs no room', async () => {
    const { ws } = await world({ maxServices: 1 });
    const a = await service();
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    await expect(replaceServiceTags(db, a.id, [], [ws.id], [])).resolves.toBeUndefined();
    expect(await seats(ws.id)).toBe(1);
  });

  it('a service leaving frees its slot', async () => {
    const { ws } = await world({ maxServices: 1 });
    const [a, b] = [await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    await expect(replaceServiceTags(db, b.id, [], [ws.id], [])).rejects.toBeInstanceOf(HttpError);
    await replaceServiceTags(db, a.id, [], [], []);
    await expect(replaceServiceTags(db, b.id, [], [ws.id], [])).resolves.toBeUndefined();
  });

  it('an ephemeral PR preview joins a full workspace and is not counted', async () => {
    const { ws } = await world({ maxServices: 1 });
    const parent = await service();
    await replaceServiceTags(db, parent.id, [], [ws.id], []);
    const preview = await service({ isEphemeralPreview: true, previewParentServiceId: parent.id });
    await expect(replaceServiceTags(db, preview.id, [], [ws.id], [])).resolves.toBeUndefined();
    expect(await seats(ws.id)).toBe(2);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ services: 1 });
    // The kept kind — a preview that outlives its pull request — is a service like any other.
    await expect(replaceServiceTags(db, (await service({ previewParentServiceId: parent.id })).id, [], [ws.id], [])).rejects.toBeInstanceOf(HttpError);
  });

  it('names the first full workspace among several, and a hint when it is given', async () => {
    const free = await world();
    const { ws: full } = await world({ maxServices: 1 });
    await replaceServiceTags(db, (await service()).id, [], [full.id], []);
    await assertServiceWorkspaceRoom(db, [free.ws.id]);
    await expect(assertServiceWorkspaceRoom(db, [free.ws.id, full.id], { hint: 'Pick another workspace.' })).rejects.toSatisfy(
      isRefusal(409, `Workspace "${full.name}" is at its service limit (1 of 1). Remove a service from it, or ask an operator to raise the limit. Pick another workspace.`),
    );
  });

  it('recognises the INSERT refusal under drizzle wrapper', () => {
    const cause = new Error('NOT NULL constraint failed: service_workspaces.service_id');
    const wrapped = new Error('Failed query: insert into "service_workspaces"', { cause });
    expect(isServiceSeatLimitRefusal(wrapped)).toBe(true);
    expect(isServiceSeatLimitRefusal(cause)).toBe(true);
    expect(isServiceSeatLimitRefusal(new Error('FOREIGN KEY constraint failed'))).toBe(false);
    expect(isDatabaseLimitRefusal(new Error('NOT NULL constraint failed: databases.slug'))).toBe(true);
    expect(isDatabaseLimitRefusal(new Error('NOT NULL constraint failed: databases.name'))).toBe(false);
  });
});

describe('workspace database limit', () => {
  const project = async (workspaceId: number) => (await db.insert(projects).values({ name: `p-${++n}`, slug: `p-${++n}`, workspaceId }).returning())[0]!;

  it('a workspace without a limit files any number of databases', async () => {
    const { ws } = await world();
    const p = await project(ws.id);
    for (let i = 0; i < 3; i++) await database({ projectId: p.id });
    await assertDatabaseWorkspaceRoom(db, p.id);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ maxDatabases: 0, databases: 3 });
  });

  it('refuses the next database, before the row and again inside the INSERT', async () => {
    const { ws } = await world({ maxDatabases: 1 });
    const p = await project(ws.id);
    const first = await database({ projectId: p.id });
    await expect(assertDatabaseWorkspaceRoom(db, p.id)).rejects.toSatisfy(
      isRefusal(409, `Workspace "${ws.name}" is at its database limit (1 of 1). Remove a database from it, or ask an operator to raise the limit.`),
    );
    // The guarded INSERT, as the routes write it: the NULL slug is refused by the NOT NULL constraint.
    const slug = `db-${++n}`;
    const guarded = () =>
      db.insert(databases).values({ name: slug, slug: withinDatabaseLimit(p.id, slug), engine: 'postgres', passwordEncrypted: 'x', projectId: p.id }).returning();
    await expect(guarded()).rejects.toSatisfy(isDatabaseLimitRefusal);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ databases: 1 });
    // Removing the database frees the slot, and the same INSERT goes through.
    await db.delete(databases).where(eq(databases.id, first.id));
    await expect(guarded()).resolves.toHaveLength(1);
  });

  it('two creates racing for the last slot: exactly one row lands', async () => {
    const { ws } = await world({ maxDatabases: 1 });
    const p = await project(ws.id);
    const guarded = () => {
      const slug = `db-${++n}`;
      return db.insert(databases).values({ name: slug, slug: withinDatabaseLimit(p.id, slug), engine: 'postgres', passwordEncrypted: 'x', projectId: p.id }).returning();
    };
    const outcome = await Promise.allSettled([guarded(), guarded(), guarded()]);
    expect(outcome.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ databases: 1 });
  });

  it('a database with no project, or in a project of another workspace, is not this workspace’s to refuse', async () => {
    const { ws } = await world({ maxDatabases: 1 });
    const elsewhere = await project((await world()).ws.id);
    await database({ projectId: elsewhere.id });
    await assertDatabaseWorkspaceRoom(db, null);
    await assertDatabaseWorkspaceRoom(db, elsewhere.id);
    // A project that sits in no workspace at all.
    const loose = (await db.insert(projects).values({ name: 'loose', slug: `loose-${++n}` }).returning())[0]!;
    await assertDatabaseWorkspaceRoom(db, loose.id);
    const rows = await db.select({ fits: databaseFitsProject(loose.id) }).from(projects).where(eq(projects.id, loose.id));
    expect(rows[0]?.fits).toBe(1);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ databases: 0 });
  });

  it('the copies made for an ephemeral preview are neither counted nor stopped', async () => {
    const { ws } = await world({ maxDatabases: 1 });
    const p = await project(ws.id);
    await database({ projectId: p.id });
    await database({ projectId: p.id, previewCopyOf: 1, previewServiceId: (await service()).id });
    await expect(assertDatabaseWorkspaceRoom(db, p.id)).rejects.toSatisfy(isRefusal(409, /is at its database limit \(1 of 1\)/));
  });
});

describe('deploys running at once', () => {
  const deploy = async (serviceId: number, status: 'queued' | 'building' | 'deploying' | 'running' | 'success') =>
    (await db.insert(deployments).values({ serviceId, status }).returning())[0]!;
  const statusOf = async (id: number) => (await db.query.deployments.findFirst({ where: eq(deployments.id, id), columns: { status: true } }))?.status;

  it('counts the deploys that build or deploy, and only those', async () => {
    const { ws } = await world({ maxConcurrentDeploys: 2 });
    const a = await service();
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ maxConcurrentDeploys: 2, deploys: 0 });
    await deploy(a.id, 'queued');
    await deploy(a.id, 'success');
    await deploy(a.id, 'running');
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ deploys: 0 });
    const [building, deploying] = [await deploy(a.id, 'building'), await deploy(a.id, 'deploying')];
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ deploys: 2 });
    await db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, building.id));
    await db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, deploying.id));
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ deploys: 0 });
  });

  it('holds a deploy while the workspace runs its limit, and lets it go when one finishes', async () => {
    const { ws } = await world({ maxConcurrentDeploys: 1 });
    const [a, b] = [await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    await replaceServiceTags(db, b.id, [], [ws.id], []);
    expect(await hasRoom(a.id)).toBe(true);
    expect(await hasRoom(b.id)).toBe(true);
    const running = await deploy(a.id, 'building');
    expect(await hasRoom(b.id)).toBe(false);
    // The service whose deploy runs holds the slot: a second deploy of it would run beside the first.
    expect(await hasRoom(a.id)).toBe(false);
    await db.update(deployments).set({ status: 'success' }).where(eq(deployments.id, running.id));
    expect(await hasRoom(b.id)).toBe(true);
  });

  it('a deploy a restart left behind holds nothing, as in the worker’s own count', async () => {
    const { ws } = await world({ maxConcurrentDeploys: 1 });
    const [a, b] = [await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    await replaceServiceTags(db, b.id, [], [ws.id], []);
    const running = await deploy(a.id, 'deploying');
    expect(await hasRoom(b.id)).toBe(false);
    await db.insert(primaryTransitions).values({ serviceId: a.id, deploymentId: running.id, candidate: {} as never, interrupted: true });
    expect(await hasRoom(b.id)).toBe(true);
    expect(await readWorkspaceLimits(db, ws.id)).toMatchObject({ deploys: 0 });
  });

  it('a service in no workspace is never held; a service shared by two limited workspaces needs room in both', async () => {
    const loose = await service();
    await deploy(loose.id, 'building');
    expect(await hasRoom(loose.id)).toBe(true);

    const tight = await world({ maxConcurrentDeploys: 1 });
    const roomy = await world({ maxConcurrentDeploys: 5 });
    const [busy, shared] = [await service(), await service()];
    await replaceServiceTags(db, busy.id, [], [tight.ws.id], []);
    await replaceServiceTags(db, shared.id, [], [tight.ws.id, roomy.ws.id], []);
    await deploy(busy.id, 'building');
    expect(await hasRoom(shared.id)).toBe(false);
    await db.update(workspaces).set({ maxConcurrentDeploys: 0 }).where(eq(workspaces.id, tight.ws.id));
    expect(await hasRoom(shared.id)).toBe(true);
  });

  it('reads the limited workspaces, the seats among them and the line the deploy log gets', async () => {
    const { ws } = await world({ maxConcurrentDeploys: 2 });
    const unlimited = await world();
    const [a, b] = [await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id, unlimited.ws.id], []);
    await replaceServiceTags(db, b.id, [], [unlimited.ws.id], []);
    await deploy(a.id, 'building');
    await deploy(a.id, 'deploying');

    const limited = await limitedWorkspaces(db);
    // Earlier cases' workspaces are here too; these two are what this case is about.
    expect(limited.get(ws.id)).toMatchObject({ workspace: ws.name, limit: 2, running: 2 });
    expect(limited.has(unlimited.ws.id)).toBe(false);

    const seatsOf = await workspaceSeats(db, [ws.id]);
    expect(seatsOf.get(a.id)).toEqual([ws.id]);
    expect(seatsOf.has(b.id)).toBe(false);

    expect(deployHold(limited, [ws.id])).toMatchObject({ workspaceId: ws.id, running: 2 });
    expect(deployHold(limited, [unlimited.ws.id])).toBeNull();
    expect(deployHold(limited, [])).toBeNull();
    expect(deployHoldLine(limited.get(ws.id)!)).toBe(`⏸ Waiting: workspace "${ws.name}" is already running 2 deploys (its limit is 2)`);
    await db.update(deployments).set({ status: 'failed' }).where(eq(deployments.status, 'deploying'));
    const afterOne = await limitedWorkspaces(db);
    expect(deployHoldLine(afterOne.get(ws.id)!)).toBe(`⏸ Waiting: workspace "${ws.name}" is already running 1 deploy (its limit is 2)`);
    expect(deployHold(afterOne, [ws.id])).toBeNull();
  });

  it('the worker’s claim UPDATE carries the rule itself', async () => {
    const { ws } = await world({ maxConcurrentDeploys: 1 });
    const [a, b] = [await service(), await service()];
    await replaceServiceTags(db, a.id, [], [ws.id], []);
    await replaceServiceTags(db, b.id, [], [ws.id], []);
    await deploy(a.id, 'building');
    const waiting = await deploy(b.id, 'queued');
    // The claim as the worker writes it: queued → building, only while the service has deploy room.
    const claim = () =>
      db
        .update(deployments)
        .set({ status: 'building' })
        .where(and(eq(deployments.id, waiting.id), eq(deployments.status, 'queued'), serviceHasDeployRoom(sql`deployments.service_id`))) as Promise<{ rowsAffected?: number }>;
    expect((await claim()).rowsAffected).toBe(0);
    expect((await statusOf(waiting.id))).toBe('queued');
    await db.update(deployments).set({ status: 'success' }).where(eq(deployments.id, (await db.select().from(deployments).where(eq(deployments.serviceId, a.id)))[0]!.id));
    expect((await claim()).rowsAffected).toBe(1);
    expect(await statusOf(waiting.id)).toBe('building');
  });
});
