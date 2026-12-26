import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb, domains, runMigrations, services, users } from '@ninedeploy/db';
import { asUser, buildTestApp } from './helpers.js';

const h = vi.hoisted(() => ({
  onCheck: null as null | ((host: string) => Promise<void>),
}));

vi.mock('../src/lib/domainVerification.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/domainVerification.js')>();
  return {
    ...actual,
    requiresOwnershipProof: () => true,
    checkOwnershipRecord: vi.fn(async (host: string) => {
      const fn = h.onCheck;
      if (fn) await fn(host);
      return { ok: true, found: ['ok'] };
    }),
  };
});

vi.mock('../src/engine/proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/engine/proxy.js')>()),
  writeDynamicConfig: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/cloudflare.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/cloudflare.js')>()),
  getDnsRecordsConfig: vi.fn(async () => ({ enabled: false, token: '', content: '' })),
}));

const { domainsRoutes } = await import('../src/modules/domains.js');
const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

describe('domain ownership verification races', () => {
  it('refuses activation when redirectWww is enabled while verify awaits DNS (F2295)', async () => {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);
    await db.insert(users).values({ id: 7, email: 'member@example.com', passwordHash: 'x', isInstanceOperator: false });
    await db.insert(services).values({ id: 1, name: 'web', slug: 'web', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 7 } as never);
    await db.insert(domains).values({
      id: 2,
      serviceId: 1,
      hostname: 'www.victim.example',
      path: '/',
      ssl: true,
      redirectWww: false,
      status: 'pending',
      verificationToken: 'tok-victim',
    } as never);

    const app = await buildTestApp({ db });
    await app.register(domainsRoutes, { prefix: '/services' });
    const member = asUser({ id: 7, isOperator: false });
    try {
      h.onCheck = async (host) => {
        if (host !== 'www.victim.example') return;
        h.onCheck = null;
        const patch = await app.inject({ method: 'PATCH', url: '/services/1/domains/2', headers: member, payload: { redirectWww: true } });
        expect(patch.statusCode).toBe(200);
      };
      const res = await app.inject({ method: 'POST', url: '/services/1/domains/2/verify', headers: member });
      expect(res.statusCode).toBe(409);
      const row = await db.query.domains.findFirst({ where: eq(domains.id, 2) });
      expect(row?.status).toBe('pending');
    } finally {
      h.onCheck = null;
      await app.close();
    }
  });

  it('refuses the www redirect when the domain is verified while the redirect is being checked', async () => {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);
    await db.insert(users).values({ id: 7, email: 'member@example.com', passwordHash: 'x', isInstanceOperator: false });
    await db.insert(services).values({ id: 1, name: 'web', slug: 'web', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 7 } as never);
    await db.insert(domains).values({
      id: 2, serviceId: 1, hostname: 'www.victim.example', path: '/', ssl: true, redirectWww: false, status: 'pending', verificationToken: 'tok-victim',
    } as never);
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes, { prefix: '/services' });
    const member = asUser({ id: 7, isOperator: false });
    // The claim check lists every domain: verify right there, between the read and the write.
    const list = db.query.domains.findMany.bind(db.query.domains);
    const spy = vi.spyOn(db.query.domains, 'findMany').mockImplementationOnce((async (...args: Parameters<typeof list>) => {
      const rows = await list(...args);
      await db.update(domains).set({ status: 'active', verifiedAt: new Date() }).where(eq(domains.id, 2));
      return rows;
    }) as never);
    try {
      const res = await app.inject({ method: 'PATCH', url: '/services/1/domains/2', headers: member, payload: { redirectWww: true } });
      expect(res.statusCode).toBe(409);
      expect(await db.query.domains.findFirst({ where: eq(domains.id, 2) })).toMatchObject({ status: 'active', redirectWww: false });
    } finally {
      spy.mockRestore();
      await app.close();
    }
  });

  it('takes the hostname when the pending claim is removed during the takeover DNS lookup', async () => {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);
    await db.insert(users).values([
      { id: 1, email: 'alice@example.com', passwordHash: 'x', isInstanceOperator: false },
      { id: 2, email: 'bob@example.com', passwordHash: 'x', isInstanceOperator: false },
    ]);
    await db.insert(services).values([
      { id: 1, name: 'alice-svc', slug: 'alice-svc', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 1 },
      { id: 2, name: 'bob-svc', slug: 'bob-svc', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 2 },
    ] as never);
    await db.insert(domains).values({ id: 11, serviceId: 1, hostname: 'race.example.com', path: '/', ssl: true, status: 'pending', verificationToken: 'tok-race' } as never);
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes, { prefix: '/services' });
    try {
      h.onCheck = async () => {
        h.onCheck = null;
        await db.delete(domains).where(eq(domains.id, 11));
      };
      const res = await app.inject({ method: 'POST', url: '/services/2/domains', headers: asUser({ id: 2, isOperator: false }), payload: { hostname: 'race.example.com', path: '/' } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ serviceId: 2, status: 'active' });
    } finally {
      h.onCheck = null;
      await app.close();
    }
  });

  it('does not evict a pending domain that became active during takeover DNS lookup (F2296)', async () => {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);
    await db.insert(users).values([
      { id: 1, email: 'alice@example.com', passwordHash: 'x', isInstanceOperator: false },
      { id: 2, email: 'bob@example.com', passwordHash: 'x', isInstanceOperator: false },
    ]);
    await db.insert(services).values([
      { id: 1, name: 'alice-svc', slug: 'alice-svc', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 1 },
      { id: 2, name: 'bob-svc', slug: 'bob-svc', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 2 },
    ] as never);
    await db.insert(domains).values({
      id: 11,
      serviceId: 1,
      hostname: 'race.example.com',
      path: '/',
      ssl: true,
      status: 'pending',
      verificationToken: 'tok-race',
    } as never);

    const app = await buildTestApp({ db });
    await app.register(domainsRoutes, { prefix: '/services' });
    const bob = asUser({ id: 2, isOperator: false });
    try {
      h.onCheck = async (host) => {
        if (host !== 'race.example.com') return;
        h.onCheck = null;
        await db.update(domains).set({ status: 'active', verifiedAt: new Date() }).where(eq(domains.id, 11));
      };
      const res = await app.inject({ method: 'POST', url: '/services/2/domains', headers: bob, payload: { hostname: 'race.example.com', path: '/' } });
      expect(res.statusCode).toBe(409);
      const aliceRow = await db.query.domains.findFirst({ where: eq(domains.id, 11) });
      expect(aliceRow?.status).toBe('active');
      expect(aliceRow?.serviceId).toBe(1);
    } finally {
      h.onCheck = null;
      await app.close();
    }
  });
});
