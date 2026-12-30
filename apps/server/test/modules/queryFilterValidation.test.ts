import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { describe, expect, it } from 'vitest';
import { createDb, databases, environments, projects, services, users, workspaces } from '@ninedeploy/db';
import { encrypt } from '../../src/lib/crypto.js';
import { databasesRoutes } from '../../src/modules/databases.js';
import { servicesRoutes } from '../../src/modules/services.js';
import { asUser, buildTestApp } from '../helpers.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));

describe('query filter id validation (real SQLite)', () => {
  it('F2309: GET /databases?projectId= rejects malformed values', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true });
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    const [proj] = await db.insert(projects).values({ name: 'P', slug: 'p', workspaceId: ws!.id }).returning();
    await db.insert(databases).values({
      name: 'pg1',
      slug: 'pg1',
      engine: 'postgres',
      status: 'running',
      port: 5432,
      passwordEncrypted: encrypt('secret'),
      ownerUserId: 1,
      projectId: proj!.id,
    });
    const app = await buildTestApp({ db });
    await app.register(databasesRoutes);
    for (const bad of ['abc', `${proj!.id}abc`, '0', '-1', '1.5']) {
      expect((await app.inject({ method: 'GET', url: `/?projectId=${encodeURIComponent(bad)}`, headers: asUser() })).statusCode, `projectId=${bad}`).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: `/?projectId=${proj!.id}`, headers: asUser() })).json()).toHaveLength(1);
    await app.close();
  });

  it('F2310: GET /services?environmentId= rejects malformed values', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true });
    const [ws] = await db.insert(workspaces).values({ name: 'WS', slug: 'ws', ownerId: 1 }).returning();
    const [env] = await db.insert(environments).values({ name: 'prod', slug: 'prod', workspaceId: ws!.id }).returning();
    await db.insert(services).values({
      name: 'web',
      slug: 'web',
      type: 'docker',
      image: 'nginx:1',
      port: 80,
      ownerUserId: 1,
      environmentId: env!.id,
    });
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    for (const bad of ['abc', `${env!.id}abc`, '0', '-1', '1.5']) {
      expect((await app.inject({ method: 'GET', url: `/?environmentId=${encodeURIComponent(bad)}`, headers: asUser() })).statusCode, `environmentId=${bad}`).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: `/?environmentId=${env!.id}`, headers: asUser() })).json()).toHaveLength(1);
    await app.close();
  });
});
