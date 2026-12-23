/** A quoted value of a .env file that runs over several lines (a PEM key), and the export that must read back through the same parser. */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envVars, services, users, type DB } from '@ninedeploy/db';

vi.hoisted(() => { process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32); });
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { envRoutes, parseDotEnv } = await import('../src/modules/env.js');
const { decrypt, encrypt } = await import('../src/lib/crypto.js');
const { asUser, buildTestApp } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');

const PEM = '-----BEGIN KEY-----\nabc==\nA=b\n-----END KEY-----';
let db: DB;
beforeEach(async () => {
  db = await migratedDb();
  await db.insert(users).values({ id: 1, email: 'a@example.com', passwordHash: 'x', isOperator: true });
  await db.insert(services).values({ id: 5, name: 'api', slug: 'api', type: 'docker', ownerUserId: 1 } as never);
});
afterEach(() => closeMigratedDb(db));

describe('F2027: a value over several lines', () => {
  it('is one variable, up to its closing quote', () => {
    const read = (s: string) => parseDotEnv(s).map((p) => [p.key, p.value, p.line]);
    expect(read(`KEY="${PEM}"\nMODE=prod`)).toEqual([['KEY', PEM, 1], ['MODE', 'prod', 5]]);
    expect(read(`export KEY='${PEM.replaceAll('\n', '\r\n')}' # note\r\nMODE=prod`)).toEqual([['KEY', PEM, 1], ['MODE', 'prod', 5]]);
  });

  it('swallows no other variable when a quote is never closed, or closed on its own line', () => {
    const read = (s: string) => parseDotEnv(s).map((p) => [p.key, p.value]);
    expect(read('A="open\nB="x"\nC=1')).toEqual([['A', '"open'], ['B', 'x'], ['C', '1']]);
    expect(read('A="x" # it\'s\nB=2')).toEqual([['A', '"x" # it\'s'], ['B', '2']]);
    expect(read('A="\nB=2')).toEqual([['A', '"'], ['B', '2']]);
  });

  it('is stored whole by the import, and an export reads back whatever quote a value opens with', async () => {
    const app = await buildTestApp({ db });
    await app.register(envRoutes, { prefix: '/services' });
    const res = await app.inject({ method: 'POST', url: '/services/5/env/import', headers: asUser({ id: 1, isOperator: true }), payload: { content: `KEY="${PEM}"\nMODE=prod\n` } });
    expect(res.json()).toMatchObject({ imported: 2, errors: [] });
    expect(decrypt((await db.select().from(envVars).where(eq(envVars.key, 'KEY')))[0]!.valueEncrypted)).toBe(PEM);
    await db.delete(envVars);
    const values = { A: '"abc', B: 'd"', C: "'x", D: '"q"' };
    for (const [key, value] of Object.entries(values)) await db.insert(envVars).values({ serviceId: 5, scope: 'service', scopeKey: 5, key, valueEncrypted: encrypt(value), isSecret: false });
    const out = await app.inject({ method: 'GET', url: '/services/5/env/export', headers: asUser({ id: 1, isOperator: true }) });
    const text = (out.headers['content-type'] ?? '').toString().includes('json') ? (out.json() as { content: string }).content : out.body;
    expect(Object.fromEntries(parseDotEnv(text).map((p) => [p.key, p.value]))).toEqual(values);
    await app.close();
  });
});
