/**
 * N17 — the limits every new workspace starts with, on a real migrated
 * SQLite: none until an operator sets them, set by an operator only, read by
 * anyone, and what both makers of a workspace — a member's POST and a first
 * sign-in's personal one — give the row, where the first slice's gate reads
 * them.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  type DB,
  runMigrations,
  serviceWorkspaces,
  services as servicesTable,
  settings,
  users,
  workspaces as workspacesTable,
} from '@ninedeploy/db';
import { audit } from '../src/lib/audit.js';
import { assertServiceWorkspaceRoom, defaultLimitColumns, readWorkspaceDefaultLimits, saveWorkspaceDefaultLimits, serviceCharge } from '../src/lib/workspaceLimits.js';
import { ensureDefaultWorkspace, workspaceRoutes } from '../src/modules/workspaces.js';
import { asUser, buildTestApp } from './helpers.js';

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
const MEMBER = asUser({ id: 2, isOperator: false });
const OUTSIDER = asUser({ id: 3, isOperator: false });
const none = { maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0 };
/** The default row: the limits, and the switch that rides on it. */
const noDefault = { ...none, requireWorkspace: false };
const KEY = 'workspace_default_limits';

let db: DB;
let client: { close: () => void } | undefined;

beforeEach(async () => {
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x' },
    { id: 2, email: 'member@example.com', passwordHash: 'x' },
    { id: 3, email: 'outsider@example.com', passwordHash: 'x' },
  ]);
});
afterEach(() => {
  vi.clearAllMocks();
  client?.close();
  client = undefined;
});

async function app() {
  const built = await buildTestApp({ db });
  await built.register(workspaceRoutes, { prefix: '/workspaces' });
  return built;
}

describe('the default for new workspaces', () => {
  it('is none until an operator sets it, and a stored value that does not parse is none', async () => {
    expect(await readWorkspaceDefaultLimits(db)).toEqual(noDefault);
    await db.insert(settings).values({ key: KEY, value: JSON.stringify({ maxServices: 'ten', maxDatabases: -1, maxConcurrentDeploys: 65, maxCpuMilli: -5, maxMemoryMb: 'lots' }) });
    expect(await readWorkspaceDefaultLimits(db)).toEqual(noDefault);
    await db.update(settings).set({ value: JSON.stringify({ maxServices: 5, maxDatabases: 2.5, maxCpuMilli: 4000 }) }).where(eq(settings.key, KEY));
    expect(await readWorkspaceDefaultLimits(db)).toEqual({ ...noDefault, maxServices: 5, maxCpuMilli: 4000 });
  });

  it('is read by anyone signed in and set by an operator only; a field left out keeps its value and 0 removes the limit', async () => {
    const server = await app();
    for (const who of [OPERATOR, MEMBER, OUTSIDER]) {
      expect((await server.inject({ url: '/workspaces/default-limits', headers: who })).json()).toEqual(noDefault);
    }
    expect((await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: MEMBER, payload: { maxServices: 5 } })).statusCode).toBe(403);
    expect((await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload: {} })).statusCode).toBe(400);
    const patch = (payload: object) => server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload });
    expect((await patch({ maxServices: 5, maxConcurrentDeploys: 2 })).json()).toEqual({ ...noDefault, maxServices: 5, maxConcurrentDeploys: 2 });
    expect((await patch({ maxDatabases: 3, maxCpuMilli: 4000 })).json()).toEqual({ ...noDefault, maxServices: 5, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 4000 });
    expect((await patch({ maxServices: 0, maxCpuMilli: 0 })).json()).toEqual({ ...noDefault, maxServices: 0, maxDatabases: 3, maxConcurrentDeploys: 2 });
    expect(audit).toHaveBeenLastCalledWith(db, 1, 'workspace.default_limits.set', 'new workspaces', {
      before: { maxServices: 5, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 4000, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0, requireWorkspace: false },
      after: { maxServices: 0, maxCpuMilli: 0 },
    });
    expect((await server.inject({ url: '/workspaces/default-limits', headers: OUTSIDER })).json()).toEqual({ ...noDefault, maxDatabases: 3, maxConcurrentDeploys: 2 });
    // `requireWorkspace` is not a new workspace's limit: it rides on the same
    // call and row, and is kept while limits alone are patched.
    expect((await patch({ requireWorkspace: true })).json()).toEqual({ ...noDefault, maxDatabases: 3, maxConcurrentDeploys: 2, requireWorkspace: true });
    expect(audit).toHaveBeenLastCalledWith(db, 1, 'workspace.default_limits.set', 'new workspaces', {
      before: { maxServices: 0, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0, requireWorkspace: false },
      after: { requireWorkspace: true },
    });
    expect(await readWorkspaceDefaultLimits(db)).toEqual({ ...noDefault, maxDatabases: 3, maxConcurrentDeploys: 2, requireWorkspace: true });
    expect((await patch({ maxServices: 2 })).json()).toEqual({ ...noDefault, maxServices: 2, maxDatabases: 3, maxConcurrentDeploys: 2, requireWorkspace: true });
    for (const payload of [{ requireWorkspace: 'true' }, { requireWorkspace: 1 }]) {
      expect((await patch(payload)).statusCode).toBe(400);
    }
    await server.close();
  });

  it('is what a workspace made afterwards starts with, and the gate reads it; a workspace that exists keeps none', async () => {
    const server = await app();
    await db.insert(workspacesTable).values({ id: 50, name: 'Old', slug: 'old', ownerId: 2 });
    expect(
      (await server.inject({ method: 'PATCH', url: '/workspaces/default-limits', headers: OPERATOR, payload: { maxServices: 1, maxDatabases: 2, maxConcurrentDeploys: 1, maxMemoryMb: 2048 } })).statusCode,
    ).toBe(200);
    const made = await server.inject({ method: 'POST', url: '/workspaces', headers: MEMBER, payload: { name: 'Fresh' } });
    expect(made.statusCode, made.body).toBe(200);
    const id = made.json().id as number;
    expect((await server.inject({ url: `/workspaces/${id}/limits`, headers: MEMBER })).json()).toMatchObject({
      workspaceId: id,
      maxServices: 1,
      maxDatabases: 2,
      maxConcurrentDeploys: 1,
      maxMemoryMb: 2048,
      services: 0,
    });
    expect((await server.inject({ url: '/workspaces/50/limits', headers: OPERATOR })).json()).toMatchObject(none);
    await server.close();

    // The check every route asks before a service joins reads the new workspace's limit — and its budget.
    await db.insert(servicesTable).values([
      { id: 60, name: 'one', slug: 'one', type: 'docker', ownerUserId: 2 },
      { id: 61, name: 'two', slug: 'two', type: 'docker', ownerUserId: 2 },
    ] as never);
    await expect(assertServiceWorkspaceRoom(db, [id])).resolves.toBeUndefined();
    // Its budget too, asked in the same check: service 61 declares no memory limit.
    const bare = (await db.select().from(servicesTable).where(eq(servicesTable.id, 61)))[0]!;
    await expect(assertServiceWorkspaceRoom(db, [id], { charge: { next: serviceCharge(bare), counted: true } })).rejects.toThrow(
      /has a memory budget: a Docker service declares a memory limit to join it/,
    );
    await db.insert(serviceWorkspaces).values({ serviceId: 60, workspaceId: id });
    await expect(assertServiceWorkspaceRoom(db, [id])).rejects.toThrow(/at its service limit \(1 of 1\)/);
    await expect(assertServiceWorkspaceRoom(db, [50])).resolves.toBeUndefined();
  });

  it('is what the personal workspace of a first sign-in starts with', async () => {
    await saveWorkspaceDefaultLimits(db, { maxServices: 4, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 4096, maxBackupStorageMb: 0, maxVolumeStorageMb: 2048, requireWorkspace: false });
    const made = await ensureDefaultWorkspace(db, { id: 3, name: 'Out', email: 'outsider@example.com' });
    expect(made).toMatchObject({ ownerId: 3, maxServices: 4, maxDatabases: 0, maxConcurrentDeploys: 0, maxMemoryMb: 4096 });
    // The second call finds it and makes nothing.
    expect((await ensureDefaultWorkspace(db, { id: 3, name: 'Out' })).id).toBe(made.id);
  });

  it('adds no limit column while the default is none', () => {
    expect(defaultLimitColumns(none)).toEqual({});
    expect(defaultLimitColumns({ ...none, maxServices: 3 })).toEqual({ maxServices: 3 });
    expect(defaultLimitColumns({ ...none, maxConcurrentDeploys: 2 })).toEqual({ maxConcurrentDeploys: 2 });
    expect(defaultLimitColumns({ ...none, maxCpuMilli: 4000, maxMemoryMb: 2048 })).toEqual({ maxCpuMilli: 4000, maxMemoryMb: 2048 });
    expect(defaultLimitColumns({ ...none, maxBackupStorageMb: 2048 })).toEqual({ maxBackupStorageMb: 2048 });
    expect(defaultLimitColumns({ ...none, maxVolumeStorageMb: 4096 })).toEqual({ maxVolumeStorageMb: 4096 });
  });
});
