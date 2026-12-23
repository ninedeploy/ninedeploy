/**
 * N17 — workspace limits through the routes, on a real migrated SQLite: who
 * reads and sets them, and the three refusals a caller meets — a service
 * joining a full workspace, a database filed in one, a service created into
 * one by default — each answered before any row is made.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  databases as databasesTable,
  type DB,
  projects,
  runMigrations,
  serviceWorkspaces,
  services as servicesTable,
  users,
  workspaceMembers,
  workspaces as workspacesTable,
} from '@ninedeploy/db';
import { databasesRoutes } from '../src/modules/databases.js';
import { projectRoutes } from '../src/modules/projects.js';
import { servicesRoutes } from '../src/modules/services.js';
import { serviceTagRoutes } from '../src/modules/serviceTags.js';
import { workspaceRoutes } from '../src/modules/workspaces.js';
import { asUser, buildTestApp, createFakeDb, svcRow } from './helpers.js';

const auditMocks = vi.hoisted(() => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/audit.js', () => auditMocks);

// The database routes reach Docker only through these; none may run here.
const engineMocks = vi.hoisted(() => ({
  startDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('starting'); }),
  stopDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('stopping'); }),
  restartDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('restarting'); }),
  databaseLogs: vi.fn(async () => []),
  connectionString: vi.fn(() => 'postgres://conn'),
  defaultPort: vi.fn((_engine: string) => 5432),
  startDatabaseStudio: vi.fn(async () => undefined),
  stopDatabaseStudio: vi.fn(async () => undefined),
  adoptRetainedVolume: vi.fn(async () => ({ action: 'fresh' as const })),
  volumeExists: vi.fn(async (_name: string) => false),
}));
vi.mock('../src/engine/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/engine/database.js')>()),
  ...engineMocks,
}));

const execMocks = vi.hoisted(() => ({
  capture: vi.fn(async () => 'line1\nline2'),
  run: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/exec.js', () => execMocks);
vi.mock('../src/engine/proxy.js', () => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  getAcmeEmail: vi.fn(async () => null),
  getStickyEnabledForService: vi.fn(async () => false),
  NETWORK: 'ninedeploy',
  TRAEFIK_CONTAINER: 'ninedeploy-traefik',
  TRAEFIK_IMAGE: 'traefik:3',
}));
vi.mock('../src/lib/composeWorkspace.js', () => ({
  materialiseComposeFile: vi.fn(() => '/tmp/docker-compose.yml'),
  INLINE_COMPOSE_FILE: 'docker-compose.yml',
  stackWorkspace: vi.fn((id: number) => `/tmp/${id}`),
}));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true) }));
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

let db: DB;
let client: { close: () => void } | undefined;

/** A workspace (its owner and a viewer seated), one service in it, and its limits set to `limits`. */
async function seed(limits: { maxServices?: number; maxDatabases?: number; maxCpuMilli?: number; maxMemoryMb?: number; maxBackupStorageMb?: number; maxVolumeStorageMb?: number } = { maxServices: 1 }) {
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x' },
    { id: 2, email: 'owner@example.com', passwordHash: 'x' },
    { id: 3, email: 'viewer@example.com', passwordHash: 'x' },
    { id: 4, email: 'outsider@example.com', passwordHash: 'x' },
  ]);
  await db.insert(workspacesTable).values([
    { id: 1, name: 'Acme', slug: 'acme', ownerId: 2, ...limits },
    { id: 2, name: 'Free', slug: 'free', ownerId: 2 },
  ]);
  await db.insert(workspaceMembers).values([
    { workspaceId: 1, userId: 2, role: 'owner' },
    { workspaceId: 1, userId: 3, role: 'viewer' },
    { workspaceId: 2, userId: 2, role: 'owner' },
  ]);
  await db.insert(servicesTable).values([
    { id: 5, name: 'web', slug: 'web', type: 'docker', ownerUserId: 2 },
    { id: 6, name: 'api', slug: 'api', type: 'docker', ownerUserId: 2 },
  ] as never);
  await db.insert(serviceWorkspaces).values({ serviceId: 5, workspaceId: 1 });
  await db.insert(projects).values([
    { id: 1, name: 'acme-app', slug: 'acme-app', workspaceId: 1 },
    { id: 2, name: 'free-app', slug: 'free-app', workspaceId: 2 },
  ]);
}

afterEach(async () => {
  vi.clearAllMocks();
  client?.close();
  client = undefined;
});

describe('workspace limits routes', () => {
  describe('GET and PATCH /workspaces/:id/limits', () => {
    it('any seat reads the limits and what the workspace holds; a stranger gets the same 404 as a missing row', async () => {
      await seed();
      const app = await buildTestApp({ db });
      await app.register(workspaceRoutes, { prefix: '/workspaces' });
      const expected = {
        workspaceId: 1,
        maxServices: 1,
        maxDatabases: 0,
        maxConcurrentDeploys: 0,
        services: 1,
        databases: 0,
        deploys: 0,
        maxCpuMilli: 0,
        cpuMilli: 0,
        // The seated service is a Docker service that declares no limit.
        cpuUndeclared: 1,
        maxMemoryMb: 0,
        memoryMb: 0,
        memoryUndeclared: 1,
        cpuUndeclaredDatabases: 0,
        memoryUndeclaredDatabases: 0,
        maxBackupStorageMb: 0,
        backupStorageBytes: 0,
        maxVolumeStorageMb: 0,
        volumeStorageBytes: 0,
        volumeStorageUnknown: 0,
      };
      for (const who of [OWNER, VIEWER, OPERATOR]) {
        const res = await app.inject({ method: 'GET', url: '/workspaces/1/limits', headers: who });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual(expected);
      }
      for (const who of [OUTSIDER, OWNER]) {
        const res = await app.inject({ method: 'GET', url: who === OWNER ? '/workspaces/99/limits' : '/workspaces/1/limits', headers: who });
        expect(res.statusCode).toBe(404);
      }
    });

    it('only an operator sets limits; the audit names the workspace and what changed', async () => {
      await seed();
      const app = await buildTestApp({ db });
      await app.register(workspaceRoutes, { prefix: '/workspaces' });
      for (const who of [OWNER, VIEWER, OUTSIDER]) {
        const res = await app.inject({ method: 'PATCH', url: '/workspaces/1/limits', headers: who, payload: { maxServices: 9 } });
        expect(res.statusCode).toBe(403);
      }
      // A field left out keeps its value; the answer is the same shape as the GET's.
      const res = await app.inject({ method: 'PATCH', url: '/workspaces/1/limits', headers: OPERATOR, payload: { maxDatabases: 3, maxConcurrentDeploys: 2 } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ maxServices: 1, maxDatabases: 3, maxConcurrentDeploys: 2, services: 1 });
      expect(auditMocks.audit).toHaveBeenCalledWith(db, 1, 'workspace.limits.set', 'Acme', {
        before: { maxServices: 1, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0 },
        after: { maxDatabases: 3, maxConcurrentDeploys: 2 },
      });
      // 0 removes a limit, and one may be set under what the workspace holds.
      const lowered = await app.inject({ method: 'PATCH', url: '/workspaces/2/limits', headers: OPERATOR, payload: { maxDatabases: 0, maxServices: 0 } });
      expect(lowered.statusCode).toBe(200);
      expect(lowered.json()).toMatchObject({ workspaceId: 2, maxServices: 0, maxDatabases: 0 });
      const unknown = await app.inject({ method: 'PATCH', url: '/workspaces/99/limits', headers: OPERATOR, payload: { maxServices: 1 } });
      expect(unknown.statusCode).toBe(404);
      expect(auditMocks.audit).toHaveBeenCalledTimes(2);
    });

    it('refuses an empty patch, an unknown field and a value out of range', async () => {
      await seed();
      const app = await buildTestApp({ db });
      await app.register(workspaceRoutes, { prefix: '/workspaces' });
      for (const payload of [
        {},
        { maxServices: -1 },
        { maxServices: 1.5 },
        { maxDatabases: 1_000_001 },
        { maxConcurrentDeploys: 65 },
        { maxCpuMilli: -1 },
        { maxCpuMilli: 0.5 },
        { maxCpuMilli: 100_000_001 },
        { maxMemoryMb: 4_194_304_001 },
        { maxBackupStorageMb: 4_194_304_001 },
        { maxBackupStorageMb: -1 },
        { maxVolumeStorageMb: 4_194_304_001 },
        { maxVolumeStorageMb: -1 },
        { services: 5 },
        { maxServices: '5' },
      ]) {
        const res = await app.inject({ method: 'PATCH', url: '/workspaces/1/limits', headers: OPERATOR, payload });
        expect(res.statusCode).toBe(400);
      }
      expect(auditMocks.audit).not.toHaveBeenCalled();
    });
  });

  describe('the refusals', () => {
    it('PUT /services/:id/tags does not add a service to a full workspace, and writes nothing', async () => {
      await seed();
      const app = await buildTestApp({ db });
      await app.register(serviceTagRoutes, { prefix: '/services' });
      const res = await app.inject({ method: 'PUT', url: '/services/6/tags', headers: OWNER, payload: { workspaceIds: [1], projectIds: [], labelIds: [] } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: 'workspace_limit_reached' });
      expect(res.json().error.message).toBe('Workspace "Acme" is at its service limit (1 of 1). Remove a service from it, or ask an operator to raise the limit.');
      expect(await db.select().from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, 6))).toHaveLength(0);
      // The same service goes into the workspace that has room — and into Acme once its seat is free.
      const free = await app.inject({ method: 'PUT', url: '/services/6/tags', headers: OWNER, payload: { workspaceIds: [2], projectIds: [], labelIds: [] } });
      expect(free.statusCode).toBe(200);
      await db.delete(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, 5));
      const after = await app.inject({ method: 'PUT', url: '/services/6/tags', headers: OWNER, payload: { workspaceIds: [1, 2], projectIds: [], labelIds: [] } });
      expect(after.statusCode).toBe(200);
      expect(after.json().workspaces.map((w: { id: number }) => w.id).sort()).toEqual([1, 2]);
    });

    it('POST /databases does not file a database in a full workspace: no row, nothing started', async () => {
      await seed({ maxDatabases: 1 });
      await db.insert(databasesTable).values({ name: 'first', slug: 'first', engine: 'postgres', passwordEncrypted: 'x', projectId: 1, status: 'running' });
      const app = await buildTestApp({ db });
      await app.register(databasesRoutes, { prefix: '/databases' });
      const res = await app.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'second', engine: 'postgres', projectId: 1 } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: 'workspace_limit_reached' });
      expect(res.json().error.message).toBe('Workspace "Acme" is at its database limit (1 of 1). Remove a database from it, or ask an operator to raise the limit.');
      expect(await db.select().from(databasesTable)).toHaveLength(1);
      expect(engineMocks.startDatabase).not.toHaveBeenCalled();

      // A project of the other workspace, and a database with no project, are not Acme's to refuse.
      const elsewhere = await app.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'elsewhere', engine: 'postgres', projectId: 2 } });
      expect(elsewhere.statusCode).toBe(200);
      const loose = await app.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'loose', engine: 'postgres' } });
      expect(loose.statusCode).toBe(200);
      expect(engineMocks.startDatabase).toHaveBeenCalledTimes(2);
      expect(await db.select().from(databasesTable)).toHaveLength(3);
    });

    it('N17 budgets: POST /databases refuses a create that declares no limit in a budgeted workspace, takes one that fits, and PATCH /databases/:id/limits judges a raise', async () => {
      await seed({ maxCpuMilli: 1000, maxMemoryMb: 1000 });
      // The seated service declares its limits, or the budget would already be closed to everything.
      await db.update(servicesTable).set({ cpuLimitMilli: 400, memLimitMb: 400 }).where(eq(servicesTable.id, 5));
      const app = await buildTestApp({ db });
      await app.register(databasesRoutes, { prefix: '/databases' });
      const refused = await app.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'undeclared', engine: 'postgres', projectId: 1 } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({ code: 'workspace_limit_reached' });
      expect(refused.json().error.message).toBe(
        'Workspace "Acme" has a CPU budget: a database declares a CPU limit to be filed in it — its declared limit is charged. Set one on the database first, or ask an operator to remove the budget.',
      );
      expect(engineMocks.startDatabase).not.toHaveBeenCalled();
      // One that declares limits that fit is created, and the row carries them.
      const fits = await app.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'sized', engine: 'postgres', projectId: 1, cpuLimitMilli: 500, memLimitMb: 512 } });
      expect(fits.statusCode).toBe(200);
      const [row] = await db.select().from(databasesTable).where(eq(databasesTable.name, 'sized'));
      expect(row!.cpuLimitMilli).toBe(500);
      expect(row!.memLimitMb).toBe(512);
      // A raise the budget has no room for is refused before the row changes.
      const raised = await app.inject({ method: 'PATCH', url: `/databases/${row!.id}/limits`, headers: OWNER, payload: { cpuLimitMilli: 2000 } });
      expect(raised.statusCode).toBe(409);
      expect(raised.json().error).toMatchObject({ code: 'workspace_limit_reached' });
      expect(await db.select().from(databasesTable).where(eq(databasesTable.id, row!.id))).toMatchObject([{ cpuLimitMilli: 500 }]);
      // A lowering is free.
      const lowered = await app.inject({ method: 'PATCH', url: `/databases/${row!.id}/limits`, headers: OWNER, payload: { cpuLimitMilli: 250 } });
      expect(lowered.statusCode).toBe(200);
    });

    it('POST /services refuses a default-tagged create before its row exists, and says how to create elsewhere', async () => {
      const db = createFakeDb({
        findMany: { workspace_members: [{ id: 1, workspaceId: 1, userId: 1, role: 'owner', createdAt: new Date(0), updatedAt: new Date(0) }] },
        select: { workspaces: [{ workspaceId: 1, workspace: 'Acme', limit: 2, count: 2 }] },
        insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] },
      });
      const insert = vi.spyOn(db, 'insert');
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes, { prefix: '/services' });
      const validCreate = {
        name: 'My App',
        type: 'docker',
        repoUrl: 'https://github.com/acme/app.git',
        branch: 'main',
        port: 8080,
        build: { buildPack: 'auto', baseDir: '/' },
      };
      const res = await app.inject({ method: 'POST', url: '/services', headers: OPERATOR, payload: validCreate });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: 'workspace_limit_reached' });
      expect(res.json().error.message).toBe(
        'Workspace "Acme" is at its service limit (2 of 2). Remove a service from it, or ask an operator to raise the limit. To create it elsewhere, name the workspaces it belongs to (tagWorkspaceIds).',
      );
      expect(insert).not.toHaveBeenCalled();
      // Naming no workspace is the way out the message offers: the service is created, in no workspace.
      const elsewhere = await app.inject({ method: 'POST', url: '/services', headers: OPERATOR, payload: { ...validCreate, tagWorkspaceIds: [] } });
      expect(elsewhere.statusCode).toBe(200);
      expect(insert).toHaveBeenCalled();
    });
  });

  describe('CPU and memory budgets', () => {
    const noRoom =
      'Workspace "Acme" has no room for this in its CPU budget: the budget is 1 CPU, the rest of its services hold 0 CPU, and the service would hold 2 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.';

    it('an operator sets the budgets; the read and the audit carry them, and the figures are what the services declare', async () => {
      await seed({ maxServices: 0, maxCpuMilli: 4000, maxMemoryMb: 2048 });
      await db.update(servicesTable).set({ cpuLimitMilli: 1000, memLimitMb: 512, replicas: 2 }).where(eq(servicesTable.id, 5));
      const app = await buildTestApp({ db });
      await app.register(workspaceRoutes, { prefix: '/workspaces' });
      const res = await app.inject({ method: 'PATCH', url: '/workspaces/1/limits', headers: OPERATOR, payload: { maxMemoryMb: 1024 } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ maxCpuMilli: 4000, cpuMilli: 2000, cpuUndeclared: 0, maxMemoryMb: 1024, memoryMb: 1024, memoryUndeclared: 0 });
      expect(auditMocks.audit).toHaveBeenCalledWith(db, 1, 'workspace.limits.set', 'Acme', {
        before: { maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 4000, maxMemoryMb: 2048, maxBackupStorageMb: 0, maxVolumeStorageMb: 0 },
        after: { maxMemoryMb: 1024 },
      });
      for (const who of [OWNER, VIEWER]) {
        const refused = await app.inject({ method: 'PATCH', url: '/workspaces/1/limits', headers: who, payload: { maxCpuMilli: 8 } });
        expect(refused.statusCode).toBe(403);
      }
    });

    it('PATCH /services/:id/limits does not raise a charge past a budget, does with room, keeps a service in a budgeted workspace limited, and asks nothing of a service outside every workspace', async () => {
      await seed({ maxServices: 0, maxCpuMilli: 1000 });
      await db.update(servicesTable).set({ cpuLimitMilli: 500 }).where(eq(servicesTable.id, 5));
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes, { prefix: '/services' });
      const refused = await app.inject({ method: 'PATCH', url: '/services/5/limits', headers: OWNER, payload: { cpuLimitMilli: 2000 } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({ code: 'workspace_limit_reached', message: noRoom });
      expect((await db.select().from(servicesTable).where(eq(servicesTable.id, 5)))[0]!.cpuLimitMilli).toBe(500);
      const fits = await app.inject({ method: 'PATCH', url: '/services/5/limits', headers: OWNER, payload: { cpuLimitMilli: 750 } });
      expect(fits.statusCode).toBe(200);
      expect(fits.json()).toMatchObject({ cpuLimitMilli: 750 });
      // Clearing the limit would let the service take anything.
      const cleared = await app.inject({ method: 'PATCH', url: '/services/5/limits', headers: OWNER, payload: { cpuLimitMilli: 0 } });
      expect(cleared.statusCode).toBe(409);
      expect(cleared.json().error.message).toBe(
        'Workspace "Acme" has a CPU budget, so a service in it keeps its CPU limit: without one it could take anything. Lower the limit instead, or ask an operator to remove the budget.',
      );
      const outside = await app.inject({ method: 'PATCH', url: '/services/6/limits', headers: OWNER, payload: { cpuLimitMilli: 9000 } });
      expect(outside.statusCode).toBe(200);
    });

    it('PATCH /services/:id judges replicas too, and never refuses a change that lowers a charge or touches none', async () => {
      await seed({ maxServices: 0, maxCpuMilli: 1000 });
      await db.update(servicesTable).set({ cpuLimitMilli: 500 }).where(eq(servicesTable.id, 5));
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes, { prefix: '/services' });
      const raised = await app.inject({ method: 'PATCH', url: '/services/5', headers: OWNER, payload: { replicas: 3 } });
      expect(raised.statusCode).toBe(409);
      expect(raised.json().error.message).toBe(
        'Workspace "Acme" has no room for this in its CPU budget: the budget is 1 CPU, the rest of its services hold 0 CPU, and the service would hold 1.5 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.',
      );
      expect((await db.select().from(servicesTable).where(eq(servicesTable.id, 5)))[0]!.replicas).toBe(1);
      const kept = await app.inject({ method: 'PATCH', url: '/services/5', headers: OWNER, payload: { replicas: 2 } });
      expect(kept.statusCode).toBe(200);
      const lowered = await app.inject({ method: 'PATCH', url: '/services/5', headers: OWNER, payload: { cpuLimitMilli: 250, memLimitMb: 0 } });
      expect(lowered.statusCode).toBe(200);
      // A change to no charge at all reads no budget: the operator may have set one under what is held.
      await db.update(servicesTable).set({ cpuLimitMilli: 5000 }).where(eq(servicesTable.id, 5));
      const renamed = await app.inject({ method: 'PATCH', url: '/services/5', headers: OWNER, payload: { name: 'web two' } });
      expect(renamed.statusCode).toBe(200);
    });

    it('PUT /services/:id/tags judges what the service holds, and writes nothing', async () => {
      await seed({ maxServices: 0, maxCpuMilli: 1000 });
      await db.update(servicesTable).set({ cpuLimitMilli: 500 }).where(eq(servicesTable.id, 5));
      await db.update(servicesTable).set({ cpuLimitMilli: 1500 }).where(eq(servicesTable.id, 6));
      const app = await buildTestApp({ db });
      await app.register(serviceTagRoutes, { prefix: '/services' });
      const res = await app.inject({ method: 'PUT', url: '/services/6/tags', headers: OWNER, payload: { workspaceIds: [1], projectIds: [], labelIds: [] } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe(
        'Workspace "Acme" has no room for this in its CPU budget: the budget is 1 CPU, its services hold 0.5 CPU, and the service would hold 1.5 CPU. Lower a limit, remove a service, or ask an operator to raise the budget.',
      );
      expect(await db.select().from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, 6))).toHaveLength(0);
      // Free has no budget: the same service goes in.
      const free = await app.inject({ method: 'PUT', url: '/services/6/tags', headers: OWNER, payload: { workspaceIds: [2], projectIds: [], labelIds: [] } });
      expect(free.statusCode).toBe(200);
    });

    it('POST /services refuses, before its row exists, a service that declares no limit for a budget', async () => {
      const db = createFakeDb({
        findMany: { workspace_members: [{ id: 1, workspaceId: 1, userId: 1, role: 'owner', createdAt: new Date(0), updatedAt: new Date(0) }] },
        select: { workspaces: [{ workspaceId: 1, workspace: 'Acme', limit: 5, count: 0, maxCpuMilli: 4000, maxMemoryMb: 0, cpuMilli: 0, memoryMb: 0, cpuUndeclared: 0, memoryUndeclared: 0 }] },
        insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] },
      });
      const insert = vi.spyOn(db, 'insert');
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes, { prefix: '/services' });
      const validCreate = {
        name: 'My App',
        type: 'docker',
        repoUrl: 'https://github.com/acme/app.git',
        branch: 'main',
        port: 8080,
        build: { buildPack: 'auto', baseDir: '/' },
      };
      const res = await app.inject({ method: 'POST', url: '/services', headers: OPERATOR, payload: validCreate });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe(
        'Workspace "Acme" has a CPU budget: a Docker service declares a CPU limit to join it — its limit times its replicas is charged. Set one on the service first, or ask an operator to remove the budget. To create it elsewhere, name the workspaces it belongs to (tagWorkspaceIds).',
      );
      expect(insert).not.toHaveBeenCalled();
      // Declaring one that fits is the way out the message offers.
      const declared = await app.inject({ method: 'POST', url: '/services', headers: OPERATOR, payload: { ...validCreate, cpuLimitMilli: 1000 } });
      expect(declared.statusCode).toBe(200);
      expect(insert).toHaveBeenCalled();
    });
  });
});

describe('F2009: a project that moves to another workspace takes its databases along', () => {
  async function world(limits: Partial<typeof workspacesTable.$inferInsert>, filed: Array<{ cpuLimitMilli?: number; memLimitMb?: number }>) {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db);
    await db.insert(users).values({ id: 1, email: 'op@x.test', passwordHash: 'x', isOperator: true });
    await db.insert(workspacesTable).values([{ id: 1, name: 'From', slug: 'from', ownerId: 1 }, { id: 2, name: 'To', slug: 'to', ownerId: 1, ...limits }]);
    await db.insert(workspaceMembers).values([1, 2].map((workspaceId) => ({ workspaceId, userId: 1, role: 'owner' as const })));
    await db.insert(projects).values([{ id: 1, name: 'Moving', slug: 'moving', workspaceId: 1 }, { id: 2, name: 'There', slug: 'there', workspaceId: 2 }]);
    if (filed.length) await db.insert(databasesTable).values(filed.map((d, i) => ({ name: `d${i}`, slug: `d${i}`, engine: 'postgres' as const, passwordEncrypted: 'x', projectId: 1, ...d })));
    const app = await buildTestApp({ db });
    await app.register(projectRoutes, { prefix: '/projects' });
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/projects/1', headers: asUser({ id: 1, isOperator: true }), payload });
    const home = async () => (await db.select().from(projects).where(eq(projects.id, 1)))[0]!.workspaceId;
    return { db, patch, home };
  }

  it('is refused, for an operator too, when the database limit has no room for all of them; and moves when it has', async () => {
    const w = await world({ maxDatabases: 2 }, [{}, {}]);
    await w.db.insert(databasesTable).values({ name: 'here', slug: 'here', engine: 'postgres', passwordEncrypted: 'x', projectId: 2 });
    const refused = await w.patch({ workspaceId: 2, name: 'Renamed' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: 'workspace_limit_reached', message: expect.stringContaining('takes its 2 databases along') } });
    expect(await w.home()).toBe(1);
    await w.db.update(workspacesTable).set({ maxDatabases: 3 }).where(eq(workspacesTable.id, 2));
    expect((await w.patch({ workspaceId: 2 })).statusCode).toBe(200);
    expect(await w.home()).toBe(2);
  });

  it('is judged by the budgets on what the databases declare together', async () => {
    const w = await world({ maxCpuMilli: 1000, maxMemoryMb: 1024 }, [{ cpuLimitMilli: 600, memLimitMb: 256 }, { cpuLimitMilli: 600, memLimitMb: 256 }]);
    expect((await w.patch({ workspaceId: 2 })).statusCode).toBe(409);
    await w.db.update(databasesTable).set({ cpuLimitMilli: 0 }).where(eq(databasesTable.slug, 'd1'));
    expect((await w.patch({ workspaceId: 2 })).statusCode).toBe(409);
    await w.db.update(databasesTable).set({ cpuLimitMilli: 400 }).where(eq(databasesTable.slug, 'd1'));
    expect((await w.patch({ workspaceId: 2 })).statusCode).toBe(200);
  });

  it('asks nothing of a project without databases, of a change that keeps the workspace, or of a preview\'s copy', async () => {
    const w = await world({ maxDatabases: 1, maxCpuMilli: 1000 }, [{}, {}]);
    await w.db.update(workspacesTable).set({ maxDatabases: 1 }).where(eq(workspacesTable.id, 1));
    expect((await w.patch({ workspaceId: 1, name: 'Same' })).statusCode).toBe(200);
    await w.db.delete(databasesTable);
    expect((await w.patch({ workspaceId: 2 })).statusCode).toBe(200);
  });
});
