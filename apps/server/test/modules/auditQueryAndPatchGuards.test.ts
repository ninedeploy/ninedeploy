import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { describe, expect, it, vi } from 'vitest';
import {
  backupDestinations,
  backups,
  createDb,
  databases,
  domains,
  projects,
  scheduledJobs,
  scimTokens,
  serviceProjects,
  services,
  users,
  workspaceMembers,
  workspaces,
} from '@ninedeploy/db';
import { sha256 } from '../../src/lib/crypto.js';
import { backupDestinationRoutes } from '../../src/modules/backupDestinations.js';
import { backupRoutes } from '../../src/modules/backups.js';
import { domainsRoutes } from '../../src/modules/domains.js';
import { jobRoutes } from '../../src/modules/jobs.js';
import { scimRoutes } from '../../src/modules/scim.js';
import { servicesRoutes } from '../../src/modules/services.js';
import { workspaceRoutes } from '../../src/modules/workspaces.js';
import { asUser, buildTestApp } from '../helpers.js';

vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const accessGrantsState = vi.hoisted(() => ({ onDelete: null as null | (() => Promise<void>) }));
vi.mock('../../src/lib/accessGrants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/accessGrants.js')>();
  return {
    ...actual,
    deleteGrantsForMember: vi.fn(async (...args: Parameters<typeof actual.deleteGrantsForMember>) => {
      if (accessGrantsState.onDelete) {
        const fn = accessGrantsState.onDelete;
        accessGrantsState.onDelete = null;
        await fn();
      }
      return actual.deleteGrantsForMember(...args);
    }),
  };
});

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('audit regression guards (real SQLite)', () => {
  it('F2312 & F2313: jobs empty/whitespace PATCH returns 200 and DELETE enforces atomic kind guard', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values([
      { id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true },
      { id: 2, email: 'mem@example.com', passwordHash: 'x', isOperator: false },
    ]);
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 2, role: 'member' });
    const [svc] = await db.insert(services).values({ name: 'web', slug: 'web', type: 'docker', image: 'nginx:1', port: 80, ownerUserId: 2 }).returning();
    const [job] = await db.insert(scheduledJobs).values({ serviceId: svc!.id, name: 'nightly', cron: '0 2 * * *', kind: 'deploy', enabled: true }).returning();
    const app = await buildTestApp({ db });
    await app.register(jobRoutes);

    expect((await app.inject({ method: 'PATCH', url: `/${svc!.id}/jobs/${job!.id}`, headers: asUser(), payload: { name: '   ' } })).statusCode).toBe(200);

    const [raceJob] = await db.insert(scheduledJobs).values({ serviceId: svc!.id, name: 'race', cron: '0 4 * * *', kind: 'deploy', enabled: true }).returning();
    const origFindFirst = db.query.scheduledJobs.findFirst.bind(db.query.scheduledJobs);
    let gated = true;
    const entered = deferred<void>();
    const release = deferred<void>();
    const spy = vi.spyOn(db.query.scheduledJobs, 'findFirst').mockImplementation((async (...args: unknown[]) => {
      const row = await origFindFirst(...(args as Parameters<typeof origFindFirst>));
      if (gated && row && row.id === raceJob!.id) {
        gated = false;
        entered.resolve();
        await release.promise;
      }
      return row;
    }) as typeof db.query.scheduledJobs.findFirst);
    const p = app.inject({ method: 'DELETE', url: `/${svc!.id}/jobs/${raceJob!.id}`, headers: { 'x-test-user': '2', 'x-test-role': 'member' } });
    await entered.promise;
    await db.update(scheduledJobs).set({ kind: 'backup' }).where(eq(scheduledJobs.id, raceJob!.id));
    release.resolve();
    const res = await p;
    spy.mockRestore();
    expect(res.statusCode).toBe(403);
    expect((await db.query.scheduledJobs.findFirst({ where: eq(scheduledJobs.id, raceJob!.id) }))?.kind).toBe('backup');
    await app.close();
  });

  it('F2317: DELETE /backups/:bid refuses deletion if status flips to running mid-delete', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true });
    const [d] = await db.insert(databases).values({ name: 'pg', slug: 'pg', engine: 'postgres', status: 'running', port: 5432, passwordEncrypted: 'x', ownerUserId: 1 }).returning();
    const [bk] = await db.insert(backups).values({ databaseId: d!.id, scope: 'manual', status: 'completed', path: '/tmp/none-reg.dump', sizeBytes: 10 }).returning();
    const app = await buildTestApp({ db });
    await app.register(backupRoutes);

    const origFindFirst = db.query.backups.findFirst.bind(db.query.backups);
    let gated = true;
    const entered = deferred<void>();
    const release = deferred<void>();
    const spy = vi.spyOn(db.query.backups, 'findFirst').mockImplementation((async (...args: unknown[]) => {
      const row = await origFindFirst(...(args as Parameters<typeof origFindFirst>));
      if (gated && row && row.id === bk!.id) {
        gated = false;
        entered.resolve();
        await release.promise;
      }
      return row;
    }) as typeof db.query.backups.findFirst);
    const p = app.inject({ method: 'DELETE', url: `/${bk!.id}`, headers: asUser() });
    await entered.promise;
    await db.update(backups).set({ status: 'running' }).where(eq(backups.id, bk!.id));
    release.resolve();
    const res = await p;
    spy.mockRestore();
    expect(res.statusCode).toBe(409);
    expect((await db.query.backups.findFirst({ where: eq(backups.id, bk!.id) }))?.status).toBe('running');
    await app.close();
  });

  it('F2318: PATCH /backup-destinations/:id handles empty and whitespace bodies', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [dest] = await db
      .insert(backupDestinations)
      .values({ name: 's3', endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'bkt', prefix: 'nd', accessKeyId: 'ak', secretKeyEncrypted: 'enc', active: true })
      .returning();
    const app = await buildTestApp({ db });
    await app.register(backupDestinationRoutes);
    expect((await app.inject({ method: 'PATCH', url: `/${dest!.id}`, headers: asUser(), payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `/${dest!.id}`, headers: asUser(), payload: { name: '   ' } })).statusCode).toBe(200);
    await app.close();
  });

  it('F2320, F2321, F2322, F2327: workspace ownership/member guards hold across non-member probes and concurrent transfers', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values([
      { id: 1, email: 'owner@example.com', passwordHash: 'x', isOperator: true },
      { id: 2, email: 'heir@example.com', passwordHash: 'x', isOperator: false },
      { id: 3, email: 'outsider@example.com', passwordHash: 'x', isOperator: false },
    ]);
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 1, role: 'owner' });
    const [heirSeat] = await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 2, role: 'admin' }).returning();
    const app = await buildTestApp({ db });
    await app.register(workspaceRoutes);

    const outsider = { 'x-test-user': '3', 'x-test-role': 'member' };
    const r1 = await app.inject({ method: 'DELETE', url: `/${ws!.id}/members/${heirSeat!.id}`, headers: outsider });
    const r2 = await app.inject({ method: 'DELETE', url: `/${ws!.id}/members/9999`, headers: outsider });
    expect(r1.json().error.message).toBe('Workspace not found');
    expect(r2.json().error.message).toBe('Workspace not found');

    accessGrantsState.onDelete = async () => {
      await db.update(workspaces).set({ ownerId: 2 }).where(eq(workspaces.id, ws!.id));
      await db.update(workspaceMembers).set({ role: 'owner' }).where(eq(workspaceMembers.id, heirSeat!.id));
    };
    const delRace = await app.inject({ method: 'DELETE', url: `/${ws!.id}/members/${heirSeat!.id}`, headers: { 'x-test-user': '1', 'x-test-role': 'admin' } });
    expect(delRace.statusCode).toBe(403);
    expect((await db.query.workspaceMembers.findFirst({ where: eq(workspaceMembers.id, heirSeat!.id) }))?.role).toBe('owner');

    // F2322
    const [ws2] = await db.insert(workspaces).values({ name: 'WS2', slug: 'ws2', ownerId: 1 }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws2!.id, userId: 1, role: 'owner' });
    const [heirSeat2] = await db.insert(workspaceMembers).values({ workspaceId: ws2!.id, userId: 2, role: 'admin' }).returning();
    const origFindFirst = db.query.workspaceMembers.findFirst.bind(db.query.workspaceMembers);
    let gated = true;
    const entered = deferred<void>();
    const release = deferred<void>();
    const spy = vi.spyOn(db.query.workspaceMembers, 'findFirst').mockImplementation((async (...args: unknown[]) => {
      const row = await origFindFirst(...(args as Parameters<typeof origFindFirst>));
      if (gated && row && row.id === heirSeat2!.id) {
        gated = false;
        entered.resolve();
        await release.promise;
      }
      return row;
    }) as typeof db.query.workspaceMembers.findFirst);
    const p = app.inject({ method: 'PATCH', url: `/${ws2!.id}/members/${heirSeat2!.id}`, headers: { 'x-test-user': '1', 'x-test-role': 'admin' }, payload: { role: 'viewer' } });
    await entered.promise;
    await db.update(workspaces).set({ ownerId: 2 }).where(eq(workspaces.id, ws2!.id));
    await db.update(workspaceMembers).set({ role: 'owner' }).where(eq(workspaceMembers.id, heirSeat2!.id));
    release.resolve();
    const patchRace = await p;
    spy.mockRestore();
    expect(patchRace.statusCode).toBe(403);
    expect((await db.query.workspaceMembers.findFirst({ where: eq(workspaceMembers.id, heirSeat2!.id) }))?.role).toBe('owner');

    // F2327
    const [ws3] = await db.insert(workspaces).values({ name: 'WS3', slug: 'ws3', ownerId: 2 }).returning();
    await db.insert(workspaceMembers).values([
      { workspaceId: ws3!.id, userId: 2, role: 'owner' },
      { workspaceId: ws3!.id, userId: 3, role: 'admin' },
    ]);
    const origTx = db.transaction.bind(db);
    let txGated = true;
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
      if (txGated) {
        txGated = false;
        await db.update(workspaces).set({ ownerId: 3 }).where(eq(workspaces.id, ws3!.id));
      }
      return origTx(...(args as Parameters<typeof origTx>));
    }) as typeof db.transaction);
    const wsDelRace = await app.inject({ method: 'DELETE', url: `/${ws3!.id}`, headers: { 'x-test-user': '2', 'x-test-role': 'member' } });
    txSpy.mockRestore();
    expect(wsDelRace.statusCode).toBe(403);
    expect((await db.query.workspaces.findFirst({ where: eq(workspaces.id, ws3!.id) }))?.ownerId).toBe(3);

    await app.close();
  });

  it('PATCH /:id/domains/:domainId with an empty body returns the domain instead of No values to set', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
    const [svc] = await db.insert(services).values({ name: 'web', slug: 'web', type: 'docker', image: 'nginx:1', port: 80, ownerUserId: 1 }).returning();
    const [domain] = await db.insert(domains).values({ serviceId: svc!.id, hostname: 'app.example.com', status: 'active' }).returning();
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const res = await app.inject({ method: 'PATCH', url: `/${svc!.id}/domains/${domain!.id}`, headers: asUser(), payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: domain!.id, hostname: 'app.example.com' });
    await app.close();
  });

  it('F2325: SCIM GET /Users rejects malformed startIndex values with 400', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'u1@example.com', passwordHash: 'x', isOperator: false });
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: 1, role: 'owner' });
    await db.insert(scimTokens).values({ workspaceId: ws!.id, name: 'tok', tokenHash: sha256('scim-secret'), prefix: 'scim' });
    const app = await buildTestApp({ db });
    await app.register(scimRoutes);
    const headers = { authorization: 'Bearer scim-secret' };
    for (const low of ['0', '-1']) { // RFC 7644 §3.4.2.4: below 1 means 1
      const res = await app.inject({ method: 'GET', url: `/Users?startIndex=${low}`, headers });
      expect(res.statusCode, low).toBe(200);
      expect(res.json(), low).toMatchObject({ startIndex: 1, itemsPerPage: 1 });
    }
    for (const bad of ['Infinity', '1.5', 'abc']) {
      expect((await app.inject({ method: 'GET', url: `/Users?startIndex=${encodeURIComponent(bad)}`, headers })).statusCode, bad).toBe(400);
    }
    await app.close();
  });

  it('F2326: GET /services rejects malformed tag filter ids', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true });
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    const [proj] = await db.insert(projects).values({ name: 'P', slug: 'p', workspaceId: ws!.id }).returning();
    const [svc] = await db.insert(services).values({ name: 'web', slug: 'web', type: 'docker', image: 'nginx:1', port: 80, ownerUserId: 1 }).returning();
    await db.insert(serviceProjects).values({ serviceId: svc!.id, projectId: proj!.id });
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    for (const key of ['tagProjectIds', 'tagWorkspaceIds', 'tagLabelIds'] as const) {
      expect((await app.inject({ method: 'GET', url: `/?${key}=abc`, headers: asUser() })).statusCode, key).toBe(400);
      expect((await app.inject({ method: 'GET', url: `/?${key}=${proj!.id},abc`, headers: asUser() })).statusCode, `${key},abc`).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: `/?tagProjectIds=${proj!.id}`, headers: asUser() })).json()).toHaveLength(1);
    await app.close();
  });
});
