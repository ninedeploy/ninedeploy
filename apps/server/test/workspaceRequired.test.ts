/**
 * N17 — `requireWorkspace`: a resource outside every workspace is charged to
 * none, so an operator may require that there be none. On a real migrated
 * SQLite: the switch (who reads and sets it, what a row written before it
 * means), the refusals a caller who is not an operator meets while it is on —
 * a service named into no workspace, a clone of one in none, a change that
 * would leave one in none, a database with no project — and that an operator
 * is not bound. And, switch or not: a service named into a project and no
 * workspace takes the caller's workspaces, as the create schema documents —
 * the panel's wizard names a project and no workspaces.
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
  serviceProjects,
  serviceWorkspaces,
  services as servicesTable,
  users,
  workspaceMembers,
  workspaces as workspacesTable,
} from '@ninedeploy/db';
import { databasesRoutes } from '../src/modules/databases.js';
import { servicesRoutes } from '../src/modules/services.js';
import { serviceTagRoutes } from '../src/modules/serviceTags.js';
import { templateRoutes } from '../src/modules/templates.js';
import { workspaceRoutes } from '../src/modules/workspaces.js';
import { readWorkspaceDefaultLimits, WORKSPACE_REQUIRED_CODE } from '../src/lib/workspaceLimits.js';
import { setSettingJson } from '../src/lib/settings.js';
import { asUser, buildTestApp } from './helpers.js';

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
/** An owner of "Acme" and "Free". */
const OWNER = asUser({ id: 2, isOperator: false });
/** Signed in, a seat in no workspace. */
const SEATLESS = asUser({ id: 4, isOperator: false });

const NAMED_NONE = 'This instance requires a service to belong to a workspace. Name the workspaces it belongs to (tagWorkspaceIds).';
const LEFT_NONE =
  'This instance requires a service to belong to a workspace, and this change would leave it in none. Keep one of its workspaces, or name one it belongs to (workspaceIds).';
const CLONE_NONE = 'This instance requires a service to belong to a workspace, and "loose" is in none. File it in one first, then clone it.';
const LOOSE_DATABASE = 'This instance requires a database to belong to a project, so that a workspace counts it. Give it a project (projectId).';

let db: DB;
let client: { close: () => void } | undefined;

/** Two workspaces the owner holds a seat in, a project in each, a service in "Acme" and one in no workspace. */
async function seed() {
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x' },
    { id: 2, email: 'owner@example.com', passwordHash: 'x' },
    { id: 4, email: 'seatless@example.com', passwordHash: 'x' },
  ]);
  await db.insert(workspacesTable).values([
    { id: 1, name: 'Acme', slug: 'acme', ownerId: 2 },
    { id: 2, name: 'Free', slug: 'free', ownerId: 2 },
  ]);
  await db.insert(workspaceMembers).values([
    { workspaceId: 1, userId: 2, role: 'owner' },
    { workspaceId: 2, userId: 2, role: 'owner' },
  ]);
  await db.insert(projects).values([
    { id: 1, name: 'acme-app', slug: 'acme-app', workspaceId: 1 },
    { id: 2, name: 'free-app', slug: 'free-app', workspaceId: 2 },
  ]);
  await db.insert(servicesTable).values([
    { id: 5, name: 'web', slug: 'web', type: 'docker', ownerUserId: 2 },
    { id: 7, name: 'loose', slug: 'loose', type: 'docker', ownerUserId: 2 },
  ] as never);
  await db.insert(serviceWorkspaces).values({ serviceId: 5, workspaceId: 1 });
}

/** Every route these tests call, on one app. */
async function app() {
  const built = await buildTestApp({ db });
  await built.register(workspaceRoutes, { prefix: '/workspaces' });
  await built.register(servicesRoutes, { prefix: '/services' });
  await built.register(serviceTagRoutes, { prefix: '/services' });
  await built.register(databasesRoutes, { prefix: '/databases' });
  await built.register(templateRoutes);
  return built;
}

const requireWorkspace = async (value: boolean) => {
  const res = await (await app()).inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload: { requireWorkspace: value } });
  expect(res.statusCode).toBe(200);
};

const create = { name: 'My App', type: 'docker', image: 'nginx:alpine', port: 80 };
/** The ids of the workspaces a service is tagged into. */
const seatsOf = async (serviceId: number) =>
  (await db.select({ workspaceId: serviceWorkspaces.workspaceId }).from(serviceWorkspaces).where(eq(serviceWorkspaces.serviceId, serviceId))).map(
    (row) => row.workspaceId,
  );
const serviceCount = async () => (await db.select({ id: servicesTable.id }).from(servicesTable)).length;
const created = async (res: { statusCode: number; json: () => { id: number } }) => {
  expect(res.statusCode).toBe(200);
  return res.json().id;
};

afterEach(async () => {
  vi.clearAllMocks();
  client?.close();
  client = undefined;
});

describe('the switch', () => {
  it('is off until an operator turns it on; a patch of limits alone keeps it; the audit carries what changed', async () => {
    await seed();
    const server = await app();
    const read = async (who: ReturnType<typeof asUser>) => (await server.inject({ method: 'GET', url: '/workspaces/default-limits', headers: who })).json();
    // Anyone signed in reads it, seat or not.
    for (const who of [OWNER, SEATLESS, OPERATOR]) {
      expect(await read(who)).toMatchObject({ maxServices: 0, requireWorkspace: false });
    }
    for (const who of [OWNER, SEATLESS]) {
      const refused = await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: who, payload: { requireWorkspace: true } });
      expect(refused.statusCode).toBe(403);
    }
    const on = await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload: { requireWorkspace: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ maxServices: 0, requireWorkspace: true });
    expect(auditMocks.audit).toHaveBeenLastCalledWith(db, 1, 'workspace.default_limits.set', 'new workspaces', {
      before: { maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0, requireWorkspace: false },
      after: { requireWorkspace: true },
    });
    // A new workspace's limits and the switch share one row: setting the former leaves the latter.
    const limits = await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload: { maxServices: 5 } });
    expect(limits.json()).toMatchObject({ maxServices: 5, requireWorkspace: true });
    expect(await read(OWNER)).toMatchObject({ maxServices: 5, requireWorkspace: true });
  });

  it('refuses an empty patch and a value that is not a boolean', async () => {
    await seed();
    const server = await app();
    for (const payload of [{}, { requireWorkspace: 'yes' }, { requireWorkspace: 1 }, { requireWorkspace: null }]) {
      const res = await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload });
      expect(res.statusCode).toBe(400);
    }
    expect(auditMocks.audit).not.toHaveBeenCalled();
  });

  it('a row written before the flag, or holding another value for it, is off', async () => {
    await seed();
    expect(await readWorkspaceDefaultLimits(db)).toMatchObject({ requireWorkspace: false });
    await setSettingJson(db, 'workspace_default_limits', { maxServices: 3 });
    expect(await readWorkspaceDefaultLimits(db)).toMatchObject({ maxServices: 3, requireWorkspace: false });
    for (const stored of ['true', 1, 'yes']) {
      await setSettingJson(db, 'workspace_default_limits', { requireWorkspace: stored });
      expect(await readWorkspaceDefaultLimits(db)).toMatchObject({ requireWorkspace: false });
    }
  });
});

describe('while it is off', () => {
  it('a member may still make a service in no workspace and a database in no project: an upgrade changes nothing', async () => {
    await seed();
    const server = await app();
    const service = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagWorkspaceIds: [] } });
    expect(await seatsOf(await created(service))).toEqual([]);
    const loose = await server.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'loose-db', engine: 'postgres' } });
    expect(loose.statusCode).toBe(200);
    expect(await db.select().from(databasesTable)).toHaveLength(1);
  });
});

describe('while it is on', () => {
  it('a member who names no workspace for a service is refused before its row exists, and names one to create it', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagWorkspaceIds: [] } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: WORKSPACE_REQUIRED_CODE, message: NAMED_NONE });
    expect(await serviceCount()).toBe(2);
    // Labels alone leave the workspaces to the default: the caller's own.
    const labelled = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, name: 'Labelled', tagLabelIds: [] } });
    expect(await seatsOf(await created(labelled))).toEqual([1, 2]);
    const named = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagWorkspaceIds: [1] } });
    expect(await seatsOf(await created(named))).toEqual([1]);
  });

  it('a caller in no workspace is refused a create before the switch is asked', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const res = await server.inject({ method: 'POST', url: '/services', headers: SEATLESS, payload: create });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ code: 'forbidden', message: 'Creating a service requires the "member" role in a workspace' });
    expect(await serviceCount()).toBe(2);
  });

  it('an operator is not bound: a service in no workspace, a database in no project', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const service = await server.inject({ method: 'POST', url: '/services', headers: OPERATOR, payload: { ...create, tagWorkspaceIds: [] } });
    expect(await seatsOf(await created(service))).toEqual([]);
    const loose = await server.inject({ method: 'POST', url: '/databases', headers: OPERATOR, payload: { name: 'loose-db', engine: 'postgres' } });
    expect(loose.statusCode).toBe(200);
  });

  it('a database with no project is refused before its row exists and nothing is started; a project makes it', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'loose-db', engine: 'postgres' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: WORKSPACE_REQUIRED_CODE, message: LOOSE_DATABASE });
    expect(await db.select().from(databasesTable)).toHaveLength(0);
    expect(engineMocks.startDatabase).not.toHaveBeenCalled();
    const filed = await server.inject({ method: 'POST', url: '/databases', headers: OWNER, payload: { name: 'filed-db', engine: 'postgres', projectId: 1 } });
    expect(filed.statusCode).toBe(200);
    expect(await db.select().from(databasesTable)).toHaveLength(1);
  });

  it('a change that would leave a service in no workspace is refused and writes nothing; an operator may make it', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'PUT', url: '/services/5/tags', headers: OWNER, payload: { workspaceIds: [], projectIds: [], labelIds: [] } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: WORKSPACE_REQUIRED_CODE, message: LEFT_NONE });
    expect(await seatsOf(5)).toEqual([1]);
    // Moving it is not leaving it: another workspace may replace the first.
    const moved = await server.inject({ method: 'PUT', url: '/services/5/tags', headers: OWNER, payload: { workspaceIds: [2], projectIds: [], labelIds: [] } });
    expect(moved.statusCode).toBe(200);
    expect(await seatsOf(5)).toEqual([2]);
    const freed = await server.inject({ method: 'PUT', url: '/services/5/tags', headers: OPERATOR, payload: { workspaceIds: [], projectIds: [], labelIds: [] } });
    expect(freed.statusCode).toBe(200);
    expect(await seatsOf(5)).toEqual([]);
  });

  it('a service in no workspace is not cloned; an operator clones it', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'POST', url: '/services/7/clone', headers: OWNER, payload: { name: 'loose-copy' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: WORKSPACE_REQUIRED_CODE, message: CLONE_NONE });
    expect(await serviceCount()).toBe(2);
    const cloned = await server.inject({ method: 'POST', url: '/services/7/clone', headers: OPERATOR, payload: { name: 'loose-copy' } });
    expect(cloned.statusCode).toBe(200);
    expect(await serviceCount()).toBe(3);
  });

  it('turned off, the member creates in no workspace again', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagWorkspaceIds: [] } });
    expect(refused.statusCode).toBe(403);
    await requireWorkspace(false);
    const allowed = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagWorkspaceIds: [] } });
    expect(await seatsOf(await created(allowed))).toEqual([]);
  });
});

describe('a template that makes a database', () => {
  const wordPress =
    'This instance requires a database to belong to a project, and template "WordPress" makes one. Name a project for the service (projectId).';
  /** The service rows a template made, with the projects they are filed in. */
  const templateServices = async () =>
    db
      .select({ id: servicesTable.id, templateId: servicesTable.templateId, projectId: serviceProjects.projectId })
      .from(servicesTable)
      .leftJoin(serviceProjects, eq(serviceProjects.serviceId, servicesTable.id))
      .where(eq(servicesTable.templateId, 'wordpress'));

  it('is refused to a member with no project while the switch is on, before its row exists', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const refused = await server.inject({ method: 'POST', url: '/wordpress/prepare', headers: OWNER, payload: { name: 'blog' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: WORKSPACE_REQUIRED_CODE, message: wordPress });
    expect(await templateServices()).toEqual([]);
    // A template that makes no database is not asked.
    const plain = await server.inject({ method: 'POST', url: '/excalidraw/prepare', headers: OWNER, payload: { name: 'board' } });
    expect(plain.statusCode, plain.body).toBe(200);
  });

  it('goes through with a project named, and the service is filed in it', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const res = await server.inject({ method: 'POST', url: '/wordpress/prepare', headers: OWNER, payload: { name: 'blog', projectId: 1 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(await templateServices()).toEqual([{ id: expect.any(Number), templateId: 'wordpress', projectId: 1 }]);
  });

  it('is not asked of an operator, nor while the switch is off', async () => {
    await seed();
    await requireWorkspace(true);
    const server = await app();
    const asOperator = await server.inject({ method: 'POST', url: '/wordpress/prepare', headers: OPERATOR, payload: { name: 'ops-blog' } });
    expect(asOperator.statusCode, asOperator.body).toBe(200);
    await requireWorkspace(false);
    const off = await server.inject({ method: 'POST', url: '/wordpress/prepare', headers: OWNER, payload: { name: 'blog' } });
    expect(off.statusCode, off.body).toBe(200);
    expect(await templateServices()).toHaveLength(2);
  });
});

describe('the workspaces a created service is given', () => {
  for (const required of [false, true]) {
    it(`a project named and no workspace: the caller's workspaces (requireWorkspace ${required})`, async () => {
      await seed();
      await requireWorkspace(required);
      const server = await app();
      // The panel's wizard's request: a project, no workspaces.
      const wizard = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagProjectIds: [1] } });
      expect(await seatsOf(await created(wizard))).toEqual([1, 2]);
      const tags = await server.inject({ method: 'GET', url: `/services/${wizard.json().id}/tags`, headers: OWNER });
      expect(tags.json().projects.map((p: { id: number }) => p.id)).toEqual([1]);
      // A workspace named wins over the default.
      const named = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, name: 'Named', tagProjectIds: [1], tagWorkspaceIds: [2] } });
      expect(await seatsOf(await created(named))).toEqual([2]);
    });
  }

  it('a full default workspace refuses a project-named create too, and the message offers the way out', async () => {
    await seed();
    await db.update(workspacesTable).set({ maxServices: 1 }).where(eq(workspacesTable.id, 1));
    const server = await app();
    const res = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagProjectIds: [2] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'workspace_limit_reached' });
    expect(res.json().error.message).toBe(
      'Workspace "Acme" is at its service limit (1 of 1). Remove a service from it, or ask an operator to raise the limit. To create it elsewhere, name the workspaces it belongs to (tagWorkspaceIds).',
    );
    expect(await serviceCount()).toBe(2);
    // The way out: the project's own workspace, named.
    const elsewhere = await server.inject({ method: 'POST', url: '/services', headers: OWNER, payload: { ...create, tagProjectIds: [2], tagWorkspaceIds: [2] } });
    expect(await seatsOf(await created(elsewhere))).toEqual([2]);
  });
});
