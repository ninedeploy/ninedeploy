import { describe, expect, it, vi } from 'vitest';
import { basicAuthForDisplay, basicAuthProblem, basicAuthForStorage, isHtpasswdHash } from '../src/lib/htpasswd.js';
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

// A basicAuth entry reaches Traefik's basicAuth as `user:hash`, and Traefik only compares the
// hash. `admin:` is hashed like any other secret — of the empty string — and anyone who sends
// that username with an empty password is let in. So it is refused when saved and named, like an
// allowlist that allows every address (/0) and an empty git credential.
describe('a domain basic-auth entry with an empty password', () => {
  it('is named by the check; real passwords and an htpasswd paste are not a problem', () => {
    expect(basicAuthProblem('["admin:"]')).toBe('basicAuth: "admin" has an empty password — anyone could sign in with it');
    expect(basicAuthProblem('["ops:$apr1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/", "u:  "]')).toBe('basicAuth: "u" has an empty password — anyone could sign in with it');
    expect(basicAuthProblem('not json\nadmin:')).toBe('basicAuth: "admin" has an empty password — anyone could sign in with it');
    expect(basicAuthProblem('["admin:s3cret", "ops:$apr1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/"]')).toBeNull();
    expect(basicAuthProblem('nonsense')).toBeNull();
    expect(basicAuthProblem(null)).toBeNull();
  });

  it('POST refuses it with 400 and stores nothing; a real password is stored hashed', async () => {
    let stored: Record<string, unknown> | undefined;
    const db = createFakeDb({
      findFirst: { services: svcRow() },
      insert: { domains: (v: Record<string, unknown>) => { stored = v; return [domainRow(v)]; } },
    });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const bad = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: 'private.example.com', basicAuth: '["admin:"]' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_basic_auth');
    expect(bad.json().error.message).toContain('"admin"');
    expect(stored).toBeUndefined();
    const ok = await app.inject({ method: 'POST', url: '/1/domains', headers: asUser(), payload: { hostname: 'private.example.com', basicAuth: '["admin:s3cret"]' } });
    expect(ok.statusCode).toBe(200);
    expect(String(stored?.['basicAuth'])).toMatch(/^\["admin:\$apr1\$[A-Za-z0-9./]{8}\$[A-Za-z0-9./]{22}"\]$/);
    expect(String(stored?.['basicAuth'])).not.toContain('s3cret');
  });

  it('PATCH refuses it with 400 and changes nothing', async () => {
    let set: Record<string, unknown> | undefined;
    const db = createFakeDb({
      findFirst: { services: svcRow(), domains: domainRow({ id: 3 }) },
      update: { domains: (v: Record<string, unknown>) => { set = v; return [domainRow({ id: 3, ...v })]; } },
    });
    const app = await buildTestApp({ db });
    await app.register(domainsRoutes);
    const bad = await app.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { basicAuth: '["ops:$apr1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/", "admin:"]' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_basic_auth');
    expect(bad.json().error.message).toContain('"admin"');
    expect(set).toBeUndefined();
    const ok = await app.inject({ method: 'PATCH', url: '/1/domains/3', headers: asUser(), payload: { basicAuth: '["admin:s3cret"]' } });
    expect(ok.statusCode).toBe(200);
    expect(String(set?.['basicAuth'])).toMatch(/^\["admin:\$apr1\$[A-Za-z0-9./]{8}\$[A-Za-z0-9./]{22}"\]$/);
    expect(String(set?.['basicAuth'])).not.toContain('s3cret');
  });
});

// A password that merely starts like a hash (`$apr1$nothash`) is not one: Traefik's comparer
// dispatches on the prefix and then parses the shape, so such an entry could never sign in —
// and kept "as a hash" it sat in the database and in GET responses as plaintext (r636's leak).
describe('a basic-auth secret that only starts like a hash', () => {
  const secretOf = (entry: string): string => entry.slice(entry.indexOf(':') + 1);
  const storedFor = (basicAuth: string): string[] => JSON.parse(basicAuthForStorage(basicAuth) ?? '[]') as string[];

  it.each(['$apr1$nothash', '$1$', '$2y$hello', '$2a$12$short', '{SHA}nothash'])('%s is taken for a password', (typed) => {
    expect(isHtpasswdHash(typed)).toBe(false);
    const stored = storedFor(JSON.stringify([`ops:${typed}`]));
    expect(secretOf(stored[0]!)).toMatch(/^\$apr1\$[./0-9A-Za-z]{8}\$[./0-9A-Za-z]{22}$/);
    expect(basicAuthForDisplay(JSON.stringify(stored))).not.toContain(typed);
  });

  it.each([
    ['$apr1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/'],
    ['$1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/'],
    ['$2y$12$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234'],
    ['{SHA}W6ph5Mm5Pz8GgiULbPgzG37mj9g='],
  ])('%s is a hash Traefik accepts, and is kept byte for byte', (hash) => {
    expect(isHtpasswdHash(hash)).toBe(true);
    expect(storedFor(JSON.stringify([`ops:${hash}`]))).toEqual([`ops:${hash}`]);
  });

  it('F2518: refuses an empty-username entry and never stores or echoes its secret in plaintext', () => {
    expect(basicAuthProblem(':s3cret')).toContain('empty username');
    expect(basicAuthProblem('["admin:ok", ":leaked"]')).toContain('empty username');
    expect(basicAuthForStorage(':s3cret')).toBeNull();
    expect(basicAuthForDisplay('[":s3cret"]')).toBeNull();
    const mixed = basicAuthForDisplay('["admin:$apr1$abcdefgh$h9FWgUz3n9YxylKLlR5SQ/", ":leaked"]');
    expect(mixed).not.toContain('leaked');
  });
});
