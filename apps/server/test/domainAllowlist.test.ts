import { describe, expect, it, vi } from 'vitest';
import { domainsRoutes } from '../src/modules/domains.js';
import { asUser, buildTestApp, createFakeDb, domainRow, svcRow } from './helpers.js';

// The same boundaries test/domains.test.ts mocks for this module.
const proxyMocks = vi.hoisted(() => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  parseHeaders: (raw: string | null | undefined) => (raw ? JSON.parse(raw) : []),
}));
vi.mock('../src/engine/proxy.js', () => proxyMocks);
vi.mock('../src/lib/cloudflare.js', () => ({
  getDnsRecordsConfig: vi.fn(async () => ({ enabled: false, token: null, content: null })),
  createDnsRecord: vi.fn(async () => 'rec-1'),
  deleteDnsRecord: vi.fn(async () => undefined),
  detectPublicIp: vi.fn(async () => '203.0.113.5'),
  listDnsRecordsByName: vi.fn(async () => []),
}));

// A saved allow-list is written into Traefik's ipAllowList as it is stored. An entry its
// checker refuses fails the middleware, and the domain's router is not served — so the
// list is refused when saved, naming the entry, the way a hostname and a redirect rule are.
describe('a domain IP allowlist', () => {
  it('POST stores every entry canonical, in order, without duplicates', async () => {
    let stored: Record<string, unknown> | undefined;
    const db = createFakeDb({
      findFirst: { services: svcRow() },
      insert: { domains: (v: Record<string, unknown>) => { stored = v; return [domainRow(v)]; } },
    });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: 'locked.example.com', ipAllowlist: '1.2.3.4/24, 10.0.0.0/8, 10.0.0.0/8' } });
    expect(res.statusCode).toBe(200);
    expect(stored?.['ipAllowlist']).toBe('1.2.3.0/24, 10.0.0.0/8');
  });

  it('POST refuses an entry Traefik cannot load, names it, and stores nothing', async () => {
    const db = createFakeDb({ findFirst: { services: svcRow() }, insert: { domains: [domainRow({})] } });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: 'locked.example.com', ipAllowlist: '10.0.0.0/8, 10.0.0.0/33' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_allowlist');
    expect(res.json().error.message).toContain('10.0.0.0/33');
    expect(JSON.stringify(res.json())).not.toContain('10.0.0.0/8, 10.0.0.0/8');
  });

  it('PATCH stores a canonical list and refuses an entry Traefik cannot load', async () => {
    let set: Record<string, unknown> | undefined;
    const db = createFakeDb({
      findFirst: { services: svcRow(), domains: domainRow({ id: 3 }) },
      update: { domains: (v: Record<string, unknown>) => { set = v; return [domainRow({ id: 3, ...v })]; } },
    });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const ok = await app.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ipAllowlist: '192.0.2.1, 2001:DB8::/32' } });
    expect(ok.statusCode).toBe(200);
    expect(set?.['ipAllowlist']).toBe('192.0.2.1/32, 2001:db8::/32');
    const bad = await app.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ipAllowlist: '10.0.0.0/33' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_allowlist');
    expect(bad.json().error.message).toContain('10.0.0.0/33');
  });
});
