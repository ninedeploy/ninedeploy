/**
 * A stolen operator session must not lead to another sign-in: the ways to one
 * outside the user routes ask for the caller's proof. Real tokens and the real
 * auth plugin on a migrated SQLite; the session was signed in an hour ago, so
 * it does not count as a proof itself.
 */
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, eq, notificationChannels, oauthIdentities, oidcProviders, runMigrations, sessions, ssoProviders, users } from '@ninedeploy/db';

vi.hoisted(() => { process.env['NINEDEPLOY_MASTER_KEY'] = 'cd'.repeat(32); });
const idp = vi.hoisted(() => ({ down: false }));
vi.mock('../src/lib/oauth.js', async (original) => ({
  ...(await original<typeof import('../src/lib/oauth.js')>()),
  fetchOidcConfiguration: async () => {
    if (idp.down) throw new Error('unreachable');
    return { authorization_endpoint: 'https://idp.test/authorize', token_endpoint: 'https://idp.test/token' };
  },
}));
vi.mock('../src/lib/samlLogin.js', async (original) => ({
  ...(await original<typeof import('../src/lib/samlLogin.js')>()),
  resolveSamlConfig: () => ({ emailDomains: [] }),
  samlProviderFingerprint: () => 'f',
  samlFor: () => ({
    getAuthorizeUrlAsync: async () => {
      if (idp.down) throw new Error('unreachable');
      return 'https://idp.test/saml';
    },
  }),
}));

const { default: authPlugin } = await import('../src/plugins/auth.js');
const { authRoutes } = await import('../src/modules/auth.js');
const { notificationRoutes } = await import('../src/modules/notifications.js');
const { samlLoginRoutes } = await import('../src/modules/samlLogin.js');
const { ssoRoutes } = await import('../src/modules/sso.js');
const { decrypt, encrypt, hashPassword } = await import('../src/lib/crypto.js');
const { issueSessionTokens } = await import('../src/lib/sessions.js');
const { generateSecret, totpAt } = await import('../src/lib/totp.js');

const PASSWORD = ['correct', '-horse-', 'battery'].join('');
const PROOF = { password: PASSWORD };
let db: DB;
let client: ReturnType<typeof createDb>['client'];
let app: FastifyInstance;
let token = '';

const call = async (method: 'POST' | 'PATCH', url: string, payload: object = {}) => {
  const res = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const body = res.json();
  return { status: res.statusCode, code: body?.error?.code as string | undefined, body };
};
const refused = { status: 403, code: 'reauth_required' };
const signedIn = (msAgo: number) => db.update(sessions).set({ createdAt: new Date(Date.now() - msAgo) });

beforeEach(async () => {
  idp.down = false;
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'operator@example.com', passwordHash: await hashPassword(PASSWORD), isInstanceOperator: true });
  token = (await issueSessionTokens(db, { id: 1, tokenVersion: 0 })).accessToken;
  await signedIn(3_600_000);
  app = Fastify({ logger: false });
  app.decorate('db', db);
  app.setErrorHandler((err: { statusCode?: number; code?: string; message: string }, _req, reply) =>
    reply.status(err.statusCode ?? 500).send({ error: { code: err.code, message: err.message } }));
  await app.register(authPlugin);
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(samlLoginRoutes, { prefix: '/auth/saml' });
  await app.register(ssoRoutes, { prefix: '/sso' });
  await app.register(notificationRoutes, { prefix: '/notifications' });
});
afterEach(async () => { await app.close(); client?.close(); });

describe('a channel that password reset links go through', () => {
  const channel = (type: string, target = 'first') => ({ name: 'mail', type, target });

  it.each(['email', 'resend'])('%s: adding one needs the proof', async (type) => {
    expect(await call('POST', '/notifications/channels', channel(type))).toMatchObject(refused);
    expect(await call('POST', '/notifications/channels', { ...channel(type), password: 'wrong' })).toMatchObject({ status: 403, code: 'invalid_password' });
    expect(await db.select().from(notificationChannels)).toEqual([]);
    expect((await call('POST', '/notifications/channels', { ...channel(type), ...PROOF })).status).toBe(200);
  });

  it('delivering elsewhere needs it, and nothing else about the channel does', async () => {
    const { id } = (await call('POST', '/notifications/channels', { ...channel('email'), ...PROOF })).body;
    const stored = async () => decrypt((await db.select().from(notificationChannels))[0]!.targetEncrypted);
    expect(await call('PATCH', `/notifications/channels/${id}`, { target: 'mine' })).toMatchObject(refused);
    expect(await stored()).toBe('first');
    expect((await call('PATCH', `/notifications/channels/${id}`, { name: 'renamed', active: false, target: 'first' })).status).toBe(200);
    expect((await call('PATCH', `/notifications/channels/${id}`, { target: 'second', ...PROOF })).status).toBe(200);
    expect(await stored()).toBe('second');
    await db.update(notificationChannels).set({ targetEncrypted: 'not an envelope' });
    expect(await call('PATCH', `/notifications/channels/${id}`, { target: 'not an envelope' })).toMatchObject(refused);
    expect((await call('PATCH', '/notifications/channels/99', { target: 'x' })).status).toBe(404);
  });

  it('other types ask for nothing', async () => {
    const { status, body } = await call('POST', '/notifications/channels', channel('slack', 'https://hooks.slack.test/a'));
    expect(status).toBe(200);
    expect((await call('PATCH', `/notifications/channels/${body.id}`, { target: 'https://hooks.slack.test/b' })).status).toBe(200);
  });
});

describe('a sign-in provider', () => {
  const oidc = { name: 'Company', slug: 'company', issuerUrl: 'https://idp.test', clientId: 'panel', clientSecret: 's' };

  it('OIDC: adding one needs the proof, and so does turning it into another one', async () => {
    expect(await call('POST', '/auth/oidc/providers', oidc)).toMatchObject(refused);
    expect(await db.select().from(oidcProviders)).toEqual([]);
    const { id } = (await call('POST', '/auth/oidc/providers', { ...oidc, ...PROOF })).body;
    await db.insert(oauthIdentities).values({ providerId: id, subject: 's', userId: 1, providerFingerprint: 'f' });
    for (const change of [{ issuerUrl: 'https://evil.test' }, { clientId: 'other' }]) {
      expect(await call('PATCH', `/auth/oidc/providers/${id}`, change)).toMatchObject(refused);
    }
    expect(await db.select().from(oauthIdentities)).toHaveLength(1);
    expect((await call('PATCH', `/auth/oidc/providers/${id}`, { ...oidc, slug: undefined, name: 'Renamed', enabled: false })).status).toBe(200);
    expect((await call('PATCH', `/auth/oidc/providers/${id}`, { clientId: 'other', ...PROOF })).status).toBe(200);
  });

  it('the provider list of /sso needs it too', async () => {
    const saml = { type: 'saml', name: 'corp', config: { idpMetadataXml: '<x/>' } };
    expect(await call('POST', '/sso/providers', saml)).toMatchObject(refused);
    expect(await db.select().from(ssoProviders)).toEqual([]);
    expect((await call('POST', '/sso/providers', { ...saml, ...PROOF })).body).toMatchObject({ ok: true });
    // Refused before the proof is looked at: a taken name must not cost a code.
    expect((await call('POST', '/sso/providers', saml)).body).toMatchObject({ ok: false, error: expect.stringContaining('already exists') });
  });
});

describe('linking an identity to the own account', () => {
  const links = ['/auth/oidc/company/link', '/auth/saml/1/link'];
  beforeEach(async () => {
    await db.insert(oidcProviders).values({ name: 'Company', slug: 'company', issuerUrl: 'https://idp.test', clientId: 'panel', clientSecretEncrypted: encrypt('s') });
    await db.insert(ssoProviders).values({ id: 1, type: 'saml', name: 'corp', configJson: encrypt('{}') });
  });

  it.each(links)('%s needs the proof', async (url) => {
    expect(await call('POST', url)).toMatchObject(refused);
    expect((await call('POST', url, PROOF)).body).toMatchObject({ authUrl: expect.stringContaining('https://idp.test/') });
  });

  it.each(links)('%s: a sign-in of the last minutes counts as the password, but not as the code', async (url) => {
    await signedIn(60_000);
    expect((await call('POST', url)).status).toBe(200);
    const secret = generateSecret();
    await db.update(users).set({ totpEnabled: true, totpSecretEncrypted: encrypt(secret) });
    expect(await call('POST', url)).toMatchObject({ status: 400, code: 'totp_required' });
    // A link that cannot start leaves the code unspent.
    const code = totpAt(secret, Date.now());
    idp.down = true;
    expect((await call('POST', url, { code })).status).toBe(500);
    idp.down = false;
    expect((await call('POST', url, { code })).status).toBe(200);
  });
});
