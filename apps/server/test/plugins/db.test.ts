import { mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';

const tmp = path.join(os.tmpdir(), `ninedeploy-db-plugin-${process.pid}-${Date.now()}`);
mkdirSync(tmp, { recursive: true });

vi.stubEnv('NINEDEPLOY_DATA_DIR', tmp);
vi.stubEnv('NINEDEPLOY_DB_PATH', path.join(tmp, 'ninedeploy.db'));

const dbPlugin = (await import('../../src/plugins/db.js')).default;

afterAll(() => {
  vi.unstubAllEnvs();
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows SQLite file lock */
  }
});

// MUST run first: it pre-populates the database file a 0.10.35 install would
// have, and the first plugin registration is the "first boot after upgrade".
describe('db plugin — r510/r512/r710 upgrade seeding on first boot', () => {
  it('seeds the vault allowlist and the registry host bindings from current usage', async () => {
    const { createDb, runMigrations, envVars, serviceWorkspaces, services, sources, users, workspaceMembers, workspaces } =
      await import('@ninedeploy/db');
    const { config } = await import('../../src/config.js');
    const { encrypt } = await import('../../src/lib/crypto.js');
    const pre = createDb({ url: config.dbUrl });
    await pre.ready;
    await runMigrations(pre.db);
    const [member] = await pre.db.insert(users).values({ email: 'm@x', passwordHash: 'h' }).returning();
    const [src] = await pre.db
      .insert(sources)
      .values({ type: 'registry', name: 'ghcr', registryUsername: 'ci', tokenEncrypted: encrypt('pat') })
      .returning();
    // A GitHub Enterprise token under type github: only its service names the host.
    const [ghe] = await pre.db.insert(sources).values({ type: 'github', name: 'ghe', tokenEncrypted: encrypt('pat') }).returning();
    await pre.db.insert(services).values({ name: 'ghe-app', slug: 'ghe-app', ownerUserId: member!.id, repoUrl: 'https://ghe.example.com/a/b.git', sourceId: ghe!.id });
    const [svc] = await pre.db
      .insert(services)
      .values({ name: 'legacy', slug: 'legacy', ownerUserId: member!.id, image: 'ghcr.io/acme/legacy:1', sourceId: src!.id })
      .returning();
    await pre.db.insert(envVars).values({
      serviceId: svc!.id,
      scope: 'service',
      scopeKey: svc!.id,
      key: 'DB_PASSWORD',
      valueEncrypted: encrypt(['$', '{{doppler:DB_PASSWORD}}'].join('')),
    });
    // r710: a team service whose creator lost the seat to a pre-r695 SCIM removal.
    const [teamOwner] = await pre.db.insert(users).values({ email: 'o@x', passwordHash: 'h' }).returning();
    const [ws] = await pre.db.insert(workspaces).values({ name: 'Team', slug: 'team', ownerId: teamOwner!.id }).returning();
    await pre.db.insert(workspaceMembers).values({ workspaceId: ws!.id, userId: teamOwner!.id, role: 'owner' });
    const [orphan] = await pre.db.insert(services).values({ name: 'orphan', slug: 'orphan', ownerUserId: member!.id }).returning();
    await pre.db.insert(serviceWorkspaces).values({ serviceId: orphan!.id, workspaceId: ws!.id });
    // D1/F146 (F1000): a pre-fix SSO personal workspace — its owner seated as 'member'.
    const [ssoUser] = await pre.db.insert(users).values({ email: 'sso@x', passwordHash: 'h' }).returning();
    const [personal] = await pre.db.insert(workspaces).values({ name: 'Sso', slug: 'sso', ownerId: ssoUser!.id }).returning();
    const [ssoSeat] = await pre.db
      .insert(workspaceMembers)
      .values({ workspaceId: personal!.id, userId: ssoUser!.id, role: 'member' })
      .returning();
    pre.client?.close();

    const app = Fastify();
    await app.register(dbPlugin);
    const { getVaultAllowlist } = await import('../../src/lib/vault.js');
    const { getRegistryBindings } = await import('../../src/lib/registryBinding.js');
    // An un-tagged member service with a reference is grandfathered by id;
    // the registry source is bound to the host its service pulls from.
    expect(await getVaultAllowlist(app.db)).toEqual({ workspaceIds: [], serviceIds: [svc!.id] });
    expect(await getRegistryBindings(app.db)).toEqual({ [String(src!.id)]: ['ghcr.io'] });
    const { eq } = await import('drizzle-orm');
    const { settings } = await import('@ninedeploy/db');
    // Read from the table: the boot itself seeded it, not a lazy read here.
    const tokenHosts = await app.db.query.settings.findFirst({ where: eq(settings.key, 'git_source_token_hosts') });
    expect(tokenHosts?.value).toEqual({ [String(ghe!.id)]: ['ghe.example.com'] });
    const rehomed = await app.db.query.services.findFirst({ where: eq(services.id, orphan!.id) });
    expect(rehomed!.ownerUserId).toBe(teamOwner!.id);
    // The un-tagged legacy service is personal and stays its creator's.
    expect((await app.db.query.services.findFirst({ where: eq(services.id, svc!.id) }))!.ownerUserId).toBe(member!.id);
    // F1000: the boot repair gave the personal workspace's owner their owner seat back.
    expect((await app.db.query.workspaceMembers.findFirst({ where: eq(workspaceMembers.id, ssoSeat!.id) }))!.role).toBe('owner');
    await app.close();
  });
});

describe('db plugin', () => {
  it('decorates fastify.db when registered', async () => {
    const app = Fastify();
    await app.register(dbPlugin);
    expect(app.db).toBeDefined();
    expect(typeof app.db.select).toBe('function');
    expect(typeof app.db.insert).toBe('function');
    expect(typeof app.db.query).toBe('object');
    await app.close();
  });

  it('can be registered twice and only decorates once', async () => {
    const app = Fastify();
    await app.register(dbPlugin);
    const first = app.db;
    await app.register(dbPlugin);
    expect(app.db).toBe(first);
    await app.close();
  });

  it('keeps an existing decoration untouched', async () => {
    const app = Fastify();
    const fake = { select: vi.fn() };
    app.decorate('db', fake);
    await app.register(dbPlugin);
    expect(app.db).toBe(fake);
    await app.close();
  });
});
