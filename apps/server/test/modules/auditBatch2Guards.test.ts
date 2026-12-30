import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  databases,
  deployments,
  domains,
  runMigrations,
  scimTokens,
  services,
  statusPages,
  uptimeMonitors,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from '@ninedeploy/db';
import { encrypt } from '../../src/lib/crypto.js';
import { createDnsRecord } from '../../src/lib/cloudflare.js';
import { parseRepoUrl } from '../../src/lib/gitCommitStatus.js';
import { asUser, buildTestApp, createFakeDb } from '../helpers.js';

const ufwCalls: string[][] = [];
vi.mock('../../src/lib/firewall.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/firewall.js')>();
  return {
    ...actual,
    getFirewallStatus: vi.fn(async () => ({
      installed: true,
      active: true,
      supported: true,
      rules: [],
      defaultIncoming: 'deny',
      defaultOutgoing: 'allow',
    })),
    deleteFirewallRule: vi.fn(async (id: number | string) => {
      ufwCalls.push(['--force', 'delete', String(id)]);
    }),
  };
});

import { firewallRoutes } from '../../src/modules/firewall.js';
import { hostIpRoutes } from '../../src/modules/hostIps.js';
import { domainPresetsRoutes } from '../../src/modules/domainPresets.js';
import { settingsRoutes } from '../../src/modules/settings.js';
import { scimManagementRoutes, scimRoutes } from '../../src/modules/scim.js';
import { ssoRoutes } from '../../src/modules/sso.js';
import { invitationRoutes, tokensMatch } from '../../src/modules/invitations.js';
import { domainsRoutes } from '../../src/modules/domains.js';
import { databaseBackupRoutes } from '../../src/modules/backups.js';
import { servicesRoutes } from '../../src/modules/services.js';
import { monitorRoutes, statusPageRoutes } from '../../src/modules/uptime.js';
import { databasesRoutes } from '../../src/modules/databases.js';
import { _resetBrandingCacheForTests, brandingRoutes } from '../../src/modules/branding.js';
import { serviceErrorRoutes } from '../../src/modules/errorIngest.js';
import { deploysRoutes } from '../../src/modules/deploys.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function migratedDb() {
  const { db } = createDb({ url: ':memory:' });
  await runMigrations(db, MIGRATIONS);
  return db;
}

describe('audit batch 2 regression guards (F2328-F2349)', () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
    _resetBrandingCacheForTests();
  });

  it('F2328: DELETE /v1/firewall/rules/:id rejects non-positive-int ids', async () => {
    ufwCalls.length = 0;
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(firewallRoutes, { prefix: '/v1/firewall' });
    for (const bad of ['--dry-run', 'allow', '0', '-1', '1.5', 'abc']) {
      const res = await app.inject({ method: 'DELETE', url: `/v1/firewall/rules/${bad}`, headers: asUser() });
      expect(res.statusCode, `id=${bad}`).toBe(400);
    }
    expect(ufwCalls).toHaveLength(0);
    const ok = await app.inject({ method: 'DELETE', url: '/v1/firewall/rules/7', headers: asUser() });
    expect(ok.statusCode).toBe(200);
    expect(ufwCalls).toEqual([['--force', 'delete', '7']]);
    await app.close();
  });

  it('F2329: /v1/host-ips/:ip returns 400 invalid_ip for malformed double-encoding', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(hostIpRoutes, { prefix: '/v1/host-ips' });
    const res = await app.inject({ method: 'DELETE', url: '/v1/host-ips/%25ZZ', headers: asUser() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error?.code).toBe('invalid_ip');
    await app.close();
  });

  it('F2330 & F2332: DNS record type detection rejects out-of-range IPv4 octets', async () => {
    const created: Array<{ type: string; content: string }> = [];
    const db = createFakeDb({
      findFirst: { settings: () => ({ key: 'dns_records_provider', value: 'mock-dns' }) },
    });
    const app = await buildTestApp({ db });
    app.kernel.registry.registerDomainProvider({
      name: 'mock-dns',
      findZoneForHost: vi.fn(async () => ({ id: 'z1', name: 'example.com' })),
      createRecord: vi.fn(async (_z: string, r: { type: string; content: string }) => {
        created.push(r);
        return { recordId: 'r1' };
      }),
    } as never);
    await app.register(domainPresetsRoutes, { prefix: '/v1/domain-presets' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/domain-presets/apply',
      headers: asUser(),
      payload: { hostname: 'b.example.com', content: '999.999.999.999' },
    });
    expect(res.statusCode).toBe(200);
    expect(created[0]?.type).toBe('CNAME');
    await app.close();

    const cfTypes: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/zones?')) {
        return new Response(JSON.stringify({ success: true, result: [{ id: 'z1', name: 'example.com' }] }), { status: 200 });
      }
      if (u.includes('/dns_records') && init?.method === 'POST') {
        cfTypes.push((JSON.parse(String(init.body)) as { type: string }).type);
        return new Response(JSON.stringify({ success: true, result: { id: 'rec1' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    await createDnsRecord('tok', 'a.example.com', '999.999.999.999');
    expect(cfTypes[0]).toBe('CNAME');
  });

  it('F2331: PUT /v1/settings/dns-records/namecheap rejects invalid IPv4 octets', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(settingsRoutes, { prefix: '/v1/settings' });
    const bad = await app.inject({
      method: 'PUT',
      url: '/v1/settings/dns-records/namecheap',
      headers: asUser(),
      payload: { apiUser: 'alice', apiKey: '1234567890abcdef', clientIp: '999.999.999.999' },
    });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({
      method: 'PUT',
      url: '/v1/settings/dns-records/namecheap',
      headers: asUser(),
      payload: { apiUser: 'alice', apiKey: '1234567890abcdef', clientIp: '198.51.100.42' },
    });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });

  it('F2333, F2334, F2335: SCIM count/token delete id and SSO delete id validation', async () => {
    const db = await migratedDb();
    await db.insert(users).values([
      { id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true },
      { id: 2, email: 'a@example.com', passwordHash: 'x' },
    ]);
    await db.insert(workspaces).values({ id: 1, name: 'ws', slug: 'ws', ownerId: 1 });
    await db.insert(workspaceMembers).values([
      { workspaceId: 1, userId: 1, role: 'owner' },
      { workspaceId: 1, userId: 2, role: 'member' },
    ]);
    const token = 'scim_test_token_batch2';
    await db.insert(scimTokens).values({ name: 't', tokenHash: sha256(token), workspaceId: 1 });

    const app = await buildTestApp({ db });
    await app.register(scimRoutes, { prefix: '/scim/v2' });
    await app.register(scimManagementRoutes, { prefix: '/scim' });
    await app.register(ssoRoutes, { prefix: '/sso' });
    await app.ready();
    try {
      const negative = await app.inject({ method: 'GET', url: '/scim/v2/Users?count=-1', headers: { authorization: `Bearer ${token}` } });
      expect(negative.statusCode).toBe(200); // RFC 7644 §3.4.2.4: a negative count means 0
      expect(negative.json()).toMatchObject({ totalResults: 2, itemsPerPage: 0 });
      for (const bad of ['1.5', 'Infinity', 'abc']) {
        const res = await app.inject({ method: 'GET', url: `/scim/v2/Users?count=${bad}`, headers: { authorization: `Bearer ${token}` } });
        expect(res.statusCode, `count=${bad}`).toBe(400);
      }
      for (const bad of ['not-a-number', '0', '-1', '1.5']) {
        const res = await app.inject({ method: 'DELETE', url: `/scim/tokens/${bad}`, headers: asUser() });
        expect(res.statusCode, `token id=${bad}`).toBe(400);
      }
      for (const bad of ['abc', '0', '-1', '1.5']) {
        const res = await app.inject({ method: 'DELETE', url: `/sso/providers/${bad}`, headers: asUser() });
        expect(res.json().ok, `sso id=${bad}`).toBe(false);
      }
    } finally {
      await app.close();
    }
  });

  it('F2336 & F2337: parseRepoUrl rejects malformed escapes and tokensMatch rejects non-hex', () => {
    expect(parseRepoUrl('https://github.com/org/%ZZ')).toBeNull();
    expect(tokensMatch('zz', 'yy')).toBe(false);
    expect(tokensMatch('nothex00', '00000000')).toBe(false);
    expect(tokensMatch('', '')).toBe(false);
    expect(tokensMatch('aa11', 'aa11')).toBe(true);
  });

  it('F2338-F2343: empty PATCHes avoid 500 and backup drill validates backupId', async () => {
    const db = await migratedDb();
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
    const [svc] = await db.insert(services).values({ name: 'api', slug: 'api', type: 'docker', image: 'nginx', ownerUserId: 1 }).returning();
    const [dom] = await db.insert(domains).values({ serviceId: svc!.id, hostname: 'app.example.com', path: '/', ssl: true, status: 'pending' }).returning();
    const [d] = await db.insert(databases).values({
      name: 'pg', slug: 'pg', engine: 'postgres', version: '16',
      username: 'postgres', passwordEncrypted: encrypt('secret'), dbName: 'app', ownerUserId: 1,
    }).returning();
    const [mon] = await db.insert(uptimeMonitors).values({
      name: 'web', kind: 'http', target: 'https://example.com', method: 'GET',
      expectedStatus: '2xx', intervalSeconds: 60, timeoutSeconds: 10, failuresBeforeDown: 3,
      enabled: true, status: 'pending',
    }).returning();
    const [page] = await db.insert(statusPages).values({
      slug: 'main', title: 'Status', published: false, showResponseTimes: true, monitorIds: [],
    }).returning();

    const app = await buildTestApp({ db });
    await app.register(domainsRoutes, { prefix: '/v1/services' });
    await app.register(servicesRoutes, { prefix: '/v1/services' });
    await app.register(databaseBackupRoutes, { prefix: '/v1/databases' });
    await app.register(databasesRoutes, { prefix: '/v1/databases' });
    await app.register(monitorRoutes, { prefix: '/v1/monitors' });
    await app.register(statusPageRoutes, { prefix: '/v1/status-pages' });
    await app.ready();
    try {
      expect((await app.inject({ method: 'PATCH', url: `/v1/services/${svc!.id}/domains/${dom!.id}`, headers: asUser(), payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: `/v1/databases/${d!.id}/backups/drill`, headers: asUser(), payload: { backupId: -1 } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: `/v1/databases/${d!.id}/backups/drill`, headers: asUser(), payload: { backupId: 1.5 } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PATCH', url: `/v1/services/${svc!.id}/limits`, headers: asUser(), payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'PATCH', url: `/v1/monitors/${mon!.id}`, headers: asUser(), payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'PATCH', url: `/v1/status-pages/${page!.id}`, headers: asUser(), payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: 'PATCH', url: `/v1/databases/${d!.id}/limits`, headers: asUser(), payload: {} })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('F2344: DELETE invitation refuses concurrent accept with 409 and leaves revokedAt null', async () => {
    const db = await migratedDb();
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x', isInstanceOperator: true });
    await db.insert(workspaces).values({ id: 1, name: 'ws', slug: 'ws', ownerId: 1 });
    await db.insert(workspaceMembers).values({ workspaceId: 1, userId: 1, role: 'owner' });
    const [inv] = await db.insert(workspaceInvitations).values({
      workspaceId: 1, email: 'a@example.com', role: 'member', token: sha256('t1'), invitedByUserId: 1, expiresAt: new Date(Date.now() + 86_400_000),
    }).returning();

    const app = await buildTestApp({ db });
    await app.register(invitationRoutes, { prefix: '/v1/workspaces' });
    await app.ready();
    try {
      const origFind = db.query.workspaceInvitations.findFirst.bind(db.query.workspaceInvitations);
      (db.query.workspaceInvitations as { findFirst: typeof origFind }).findFirst = async (...args) => {
        const row = await origFind(...args);
        if (row?.id === inv!.id && row.acceptedAt == null) {
          await db.update(workspaceInvitations).set({ acceptedAt: new Date() }).where(eq(workspaceInvitations.id, inv!.id));
        }
        return row;
      };
      const res = await app.inject({ method: 'DELETE', url: `/v1/workspaces/1/invitations/${inv!.id}`, headers: asUser() });
      expect(res.statusCode).toBe(409);
      const after = await origFind({ where: eq(workspaceInvitations.id, inv!.id) });
      expect(after?.revokedAt).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('F2346, F2348, F2349: branding types and error/queue status query validation', async () => {
    const db = await migratedDb();
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
    const [svc] = await db.insert(services).values({ name: 'api', slug: 'api', type: 'docker', image: 'nginx', ownerUserId: 1 }).returning();
    await db.insert(deployments).values({ serviceId: svc!.id, status: 'queued', trigger: 'user', message: 'm' });

    const app = await buildTestApp({ db });
    await app.register(brandingRoutes, { prefix: '/v1/branding' });
    await app.register(serviceErrorRoutes, { prefix: '/v1/services' });
    await app.register(deploysRoutes, { prefix: '/v1/deploys' });
    await app.ready();
    try {
      expect((await app.inject({ method: 'PATCH', url: '/v1/branding', headers: asUser(), payload: { logoUrl: 123 } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: `/v1/services/${svc!.id}/errors?status=bogus`, headers: asUser() })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/deploys/queue?status=bogus', headers: asUser() })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/deploys/queue?status=queued', headers: asUser() })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
