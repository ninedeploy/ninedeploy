/**
 * Replacing the authenticator app while 2FA is on, with real TOTP codes on a
 * migrated SQLite: the app in use and its recovery codes work until a code of
 * the new one is confirmed, and only then stop.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, runMigrations, auditLog, users } from '@ninedeploy/db';

vi.hoisted(() => { process.env['NINEDEPLOY_MASTER_KEY'] = 'cd'.repeat(32); });
vi.mock('../src/lib/notifier.js', () => ({ sendSystemEmail: vi.fn(async () => false), notifyEvent: vi.fn(async () => undefined) }));

const { authRoutes } = await import('../src/modules/auth.js');
const { decrypt, hashPassword } = await import('../src/lib/crypto.js');
const { totpAt } = await import('../src/lib/totp.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const PASSWORD = ['correct', '-horse-', 'battery'].join('');
const STEP = 30_000;
let db: DB;
let client: ReturnType<typeof createDb>['client'];
let app: Awaited<ReturnType<typeof buildTestApp>>;
let now = 0;
let email = '';
let seq = 0;

const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: asUser(), payload });
const code = (secret: string) => totpAt(secret, now);
const login = (payload: object) => post('/login', { email, password: PASSWORD, ...payload });
const row = async () => (await db.query.users.findFirst({ where: eq(users.id, 1) }))!;
/** Start the setup; with 2FA on, `proof` is a code of the app in use or a recovery code. */
const start = (proof: object = {}) => post('/2fa/setup', { password: PASSWORD, ...proof });
const enable = (c: string) => post('/2fa/enable', { code: c, password: PASSWORD });
/** The next code of any app: a step is spent once. */
const later = () => { now += STEP; vi.setSystemTime(now); };
/** Start a replacement with a code of the app in use, and go on to the next step. */
const setup = async () => {
  const res = await start(old ? { code: code(old.secret) } : {});
  expect(res.statusCode, res.body).toBe(200);
  if (old) later();
  return res.json() as { secret: string; replacing: boolean };
};

let old: { secret: string; recovery: string[] } | null = null;
beforeEach(async () => {
  old = null;
  now = Date.UTC(2026, 11, 25, 12, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'], now });
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  email = `replace-${++seq}@example.com`;
  await db.insert(users).values({ id: 1, email, passwordHash: await hashPassword(PASSWORD) });
  app = await buildTestApp({ db });
  await app.register(authRoutes);
  const first = await setup();
  expect(first.replacing).toBe(false);
  const on = await enable(code(first.secret));
  expect(on.statusCode, on.body).toBe(200);
  old = { secret: first.secret, recovery: on.json().recoveryCodes };
  later();
});
afterEach(async () => { await app.close(); client.close(); vi.useRealTimers(); });

describe('starting a replacement', () => {
  const pending = async () => (await row()).totpPendingSecretEncrypted;
  const refused = async (proof: object, error: string) => {
    const before = await pending();
    const res = await start(proof);
    expect([res.statusCode, res.json().error.code]).toEqual([400, error]);
    expect(await pending()).toBe(before);
  };

  it('the password alone is refused, and nothing waits to be confirmed', async () => {
    await refused({}, 'totp_required');
    expect(await pending()).toBeNull();
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(200);
  });

  it('a code that has signed in, or started a replacement, does not count again', async () => {
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(200);
    await refused({ code: code(old!.secret) }, 'totp_invalid');
    later();
    const proof = { code: code(old!.secret) };
    expect((await start(proof)).statusCode).toBe(200);
    await refused(proof, 'totp_invalid');
  });

  it('a code of an app that is not confirmed yet does not count', async () => {
    const next = await setup();
    await refused({ code: code(next.secret) }, 'totp_invalid');
  });

  it('a recovery code stands in for a lost app, once, and the audit log says so', async () => {
    const proof = { recoveryCode: old!.recovery[0] };
    expect((await start(proof)).json().replacing).toBe(true);
    await vi.waitFor(async () => {
      const used = (await db.select().from(auditLog)).filter((a) => a.action === 'auth.recovery_code_used');
      expect(used).toHaveLength(1);
      expect(JSON.stringify(used[0]!.meta)).toContain('replacing');
    });
    await refused(proof, 'recovery_code_invalid');
    await refused({ recoveryCode: 'zzzz-zzzz-zzzz-zzzz' }, 'recovery_code_invalid');
  });

  it('a wrong password spends nothing', async () => {
    for (const proof of [{ code: code(old!.secret) }, { recoveryCode: old!.recovery[0] }]) {
      expect((await start({ ...proof, password: 'wrong' })).statusCode).toBe(401);
    }
    expect(await pending()).toBeNull();
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(200);
    expect((await login({ recoveryCode: old!.recovery[0] })).statusCode).toBe(200);
  });
});

describe('while the new app waits to be confirmed', () => {
  it('2FA stays on: the app in use and its recovery codes still sign in, the new app does not', async () => {
    const next = await setup();
    expect(next.replacing).toBe(true);
    expect((await row()).totpEnabled).toBe(true);
    expect((await login({})).json().error.code).toBe('totp_required');
    expect((await login({ totpCode: code(next.secret) })).statusCode).toBe(401);
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(200);
    expect((await login({ recoveryCode: old!.recovery[0] })).statusCode).toBe(200);
  });

  it('a code of the app in use does not confirm the new one', async () => {
    const next = await setup();
    expect((await enable(code(old!.secret))).statusCode).toBe(400);
    const user = await row();
    expect(decrypt(user.totpSecretEncrypted!)).toBe(old!.secret);
    expect(decrypt(user.totpPendingSecretEncrypted!)).toBe(next.secret);
  });

  it('a second setup ends the first one', async () => {
    const first = await setup();
    const second = await setup();
    expect((await enable(code(first.secret))).statusCode).toBe(400);
    expect((await enable(code(second.secret))).statusCode).toBe(200);
  });

  it('turning 2FA off drops it, with a code of the app in use only', async () => {
    const next = await setup();
    for (const url of ['/2fa/disable', '/2fa/recovery-codes']) {
      expect((await post(url, { code: code(next.secret), password: PASSWORD })).statusCode, url).toBe(400);
    }
    expect((await row()).totpEnabled).toBe(true);
    expect((await post('/2fa/disable', { code: code(old!.secret), password: PASSWORD })).statusCode).toBe(200);
    expect(await row()).toMatchObject({ totpEnabled: false, totpSecretEncrypted: null, totpPendingSecretEncrypted: null });
  });
});

describe('once a code of the new app is confirmed', () => {
  it('the new app and new recovery codes take over, and the old ones stop', async () => {
    const next = await setup();
    const done = await enable(code(next.secret));
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().recoveryCodes).toHaveLength(10);
    expect((await row()).totpPendingSecretEncrypted).toBeNull();
    await vi.waitFor(async () => {
      const last = (await db.select().from(auditLog)).filter((a) => a.action === 'auth.2fa_enabled').at(-1);
      expect(JSON.stringify(last?.meta)).toContain('replaced');
    });
    later();
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(401);
    expect((await login({ recoveryCode: old!.recovery[1] })).statusCode).toBe(401);
    expect((await login({ totpCode: code(next.secret) })).statusCode).toBe(200);
    expect((await login({ recoveryCode: done.json().recoveryCodes[0] })).statusCode).toBe(200);
  });

  it('works in the very step the old app has just signed in with, and its own code is spent by it', async () => {
    const next = await setup();
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(200);
    expect((await enable(code(next.secret))).statusCode).toBe(200);
    expect((await login({ totpCode: code(next.secret) })).statusCode).toBe(401);
  });

  it('of two confirms at once, one wins', async () => {
    const next = await setup();
    const both = await Promise.all([enable(code(next.secret)), enable(code(next.secret))]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });
});
