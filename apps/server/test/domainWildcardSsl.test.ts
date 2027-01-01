/**
 * A wildcard domain is refused with SSL on when the panel cannot issue its certificate:
 * Let's Encrypt issues a wildcard only over the DNS-01 challenge, for the panel's own apex
 * (the renderer's wildcard block), and Traefik derives none from a HostRegexp router — or
 * it comes from an uploaded wildcard certificate. Before, `*.example.com` was saved with SSL
 * and shown as secure while every visit got the default certificate.
 *
 * Real routes on the suite's fake db; the proxy module is real except for the write, and
 * the DNS/ACME configuration is driven through a live view of `config`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  config: { acmeEmail: null as string | null, dnsProvider: null as string | null, dnsToken: null as string | null, wildcardDomain: '' },
}));
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: new Proxy(actual.config, { get: (target, key) => (key in h.config ? h.config[key as keyof typeof h.config] : target[key as keyof typeof target]) }),
  };
});
vi.mock('../src/engine/proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/engine/proxy.js')>()),
  writeDynamicConfig: vi.fn(async () => undefined),
}));

const { domainsRoutes } = await import('../src/modules/domains.js');
const { asUser, buildTestApp, createFakeDb, domainRow, svcRow } = await import('./helpers.js');

const dnsFor = (apex: string) => {
  h.config.dnsProvider = 'cloudflare';
  h.config.dnsToken = 'tok';
  h.config.wildcardDomain = apex;
  h.config.acmeEmail = 'ops@example.com';
};
afterEach(() => {
  h.config.acmeEmail = null;
  h.config.dnsProvider = null;
  h.config.dnsToken = null;
  h.config.wildcardDomain = '';
});

describe('a wildcard domain saved with SSL', () => {
  it('POST: refused without the DNS challenge or an uploaded certificate, naming what it needs; nothing stored', async () => {
    let stored: Record<string, unknown> | undefined;
    const db = createFakeDb({
      findFirst: { services: svcRow() },
      insert: { domains: (v: Record<string, unknown>) => { stored = v; return [domainRow(v)]; } },
    });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: '*.example.com', path: '/', ssl: true } });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe('wildcard_needs_dns_challenge');
    expect(res.json().error.message).toMatch(/DNS challenge for example\.com|uploaded wildcard certificate/);
    expect(stored).toBeUndefined();
    await app.close();
  });

  it('POST: controls — a plain host with SSL, and the wildcard without SSL, are saved', async () => {
    const db = createFakeDb({ findFirst: { services: svcRow() }, insert: { domains: [domainRow()] } });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const plain = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: 'app.example.com', path: '/', ssl: true } });
    expect(plain.statusCode, plain.body).toBe(200);
    const http = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: '*.example.com', path: '/', ssl: false } });
    expect(http.statusCode, http.body).toBe(200);
    await app.close();
  });

  it('POST: saved when the DNS challenge covers its apex; another apex is still refused', async () => {
    dnsFor('example.com');
    const db = createFakeDb({ findFirst: { services: svcRow() }, insert: { domains: [domainRow()] } });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const covered = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: '*.example.com', path: '/', ssl: true } });
    expect(covered.statusCode, covered.body).toBe(200);
    const other = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: '*.other.example', path: '/', ssl: true } });
    expect(other.statusCode, other.body).toBe(400);
    expect(other.json().error.code).toBe('wildcard_needs_dns_challenge');
    await app.close();
  });

  it('PATCH: turning SSL on for a wildcard row is held to the rule; turning it off, or a plain row, is not', async () => {
    const patchApp = async (row: Record<string, unknown>) => {
      const db = createFakeDb({
        findFirst: { services: svcRow(), domains: domainRow({ id: 3, ...row }) },
        update: { domains: (v: Record<string, unknown>) => [domainRow({ id: 3, ...row, ...v })] },
      });
      const app = await buildTestApp({ db });
      await app.register(domainsRoutes);
      return app;
    };
    const on = await patchApp({ hostname: '*.example.com', ssl: false });
    const refused = await on.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ssl: true } });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.code).toBe('wildcard_needs_dns_challenge');
    const off = await on.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ssl: false } });
    expect(off.statusCode, off.body).toBe(200);
    await on.close();
    // Already on: a client that sends the whole row back with another change is not refused.
    const saved = await patchApp({ hostname: '*.example.com', ssl: true });
    const resent = await saved.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ssl: true, rateLimitAverage: 50 } });
    expect(resent.statusCode, resent.body).toBe(200);
    await saved.close();

    dnsFor('example.com');
    const plain = await patchApp({ hostname: 'app.example.com', ssl: false });
    expect((await plain.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ssl: true } })).statusCode).toBe(200);
    await plain.close();
    const covered = await patchApp({ hostname: '*.example.com', ssl: false });
    expect((await covered.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { ssl: true } })).statusCode).toBe(200);
    await covered.close();
  });
});
