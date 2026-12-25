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
const { openPendingTotp } = await import('../src/lib/totpReplay.js');
const { recordFailure, _resetLoginLockoutForTests } = await import('../src/lib/loginLockout.js');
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
  _resetLoginLockoutForTests();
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

describe('turning 2FA on', () => {
  beforeEach(async () => { await post('/2fa/disable', { password: PASSWORD, code: code(old!.secret) }); old = null; later(); });

  it.each([
    ['a setup', () => start()],
    ['a turn-off without a valid code', () => post('/2fa/disable', { password: PASSWORD, code: '000000' })],
  ])('%s that read "off" before does not turn it off again', async (_name, request) => {
    const first = await setup();
    const find = db.query.users.findFirst.bind(db.query.users);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    // The late request has read the account; it goes on once 2FA is on.
    const spy = vi.spyOn(db.query.users, 'findFirst').mockImplementationOnce(((q: never) => find(q).then(async (u) => { await held; return u; })) as never);
    const late = request();
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    const on = await enable(code(first.secret));
    expect(on.statusCode).toBe(200);
    release();
    expect((await late).statusCode).toBe(409);
    expect((await row()).totpEnabled).toBe(true);
    expect((await login({ recoveryCode: on.json().recoveryCodes[0] })).statusCode).toBe(200);
  });

  it('is refused when a new setup replaced the secret after its code was accepted', async () => {
    const first = await setup();
    const update = db.update.bind(db);
    let second = '';
    // The other setup lands right after the write that spends the code.
    vi.spyOn(db, 'update').mockImplementationOnce(((table: typeof users) => ({
      set: (values: never) => ({ where: (cond: never) => ({ returning: async (cols: never) => {
        const spent = await update(table).set(values).where(cond).returning(cols);
        second = (await start()).json().secret;
        return spent;
      } }) }),
    })) as never);
    expect((await enable(code(first.secret))).statusCode).toBe(409);
    expect((await row()).totpEnabled).toBe(false);
    later();
    expect((await enable(code(second))).statusCode).toBe(200);
  });

  it('ends a passkey registration that was started without a code', async () => {
    const first = await setup();
    expect((await post('/passkey/register/options', { password: PASSWORD })).statusCode).toBe(200);
    expect((await enable(code(first.secret))).statusCode).toBe(200);
    const done = await post('/passkey/register/verify', { name: 'k', response: { id: 'x' }, password: PASSWORD });
    expect(done.json().error.message).toContain('No pending registration');
  });
});

describe('adding a passkey while 2FA is on', () => {
  const add = (proof: object) => post('/passkey/register/options', { password: PASSWORD, ...proof });

  it('needs a code of the app or a recovery code besides the password, and spends it', async () => {
    expect((await add({})).json().error.code).toBe('totp_required');
    const proof = { code: code(old!.secret) };
    expect((await add({ ...proof, password: 'wrong' })).statusCode).toBe(403);
    expect((await add(proof)).json().options).toContain('challenge');
    expect((await add(proof)).json().error.code).toBe('totp_invalid');
    const recovery = { recoveryCode: old!.recovery[0] };
    expect((await add(recovery)).statusCode).toBe(200);
    expect((await add(recovery)).json().error.code).toBe('recovery_code_invalid');
    await vi.waitFor(async () => {
      const used = (await db.select().from(auditLog)).filter((a) => a.action === 'auth.recovery_code_used');
      expect(JSON.stringify(used.map((a) => a.meta))).toContain('passkey');
    });
  });
});

describe('guessing codes from a signed-in session', () => {
  /** Wrong codes for `secret`; those of the steps next to this one count as right and are left out. */
  const wrongCodes = (secret: string, n: number) => {
    const near = [-1, 0, 1].map((d) => totpAt(secret, now + d * STEP));
    return Array.from({ length: n + 3 }, (_, i) => String((Number(code(secret)) + i) % 1_000_000).padStart(6, '0')).filter((c) => !near.includes(c)).slice(0, n);
  };

  it.each(['/2fa/setup', '/passkey/register/options', '/2fa/recovery-codes', '/2fa/disable'])('%s refuses the source after five wrong codes, a right one too', async (url) => {
    const right = code(old!.secret);
    for (const guess of wrongCodes(old!.secret, 5)) expect((await post(url, { password: PASSWORD, code: guess })).json().error.code).toBe('totp_invalid');
    const locked = await post(url, { password: PASSWORD, code: right });
    expect([locked.statusCode, locked.json().error.code]).toEqual([429, 'second_factor_locked']);
    expect((await row()).totpEnabled).toBe(true);
    await vi.waitFor(async () => expect((await db.select().from(auditLog)).filter((a) => a.action === 'auth.lockout')).toHaveLength(1));
    now += 15 * 60_000 + STEP;
    vi.setSystemTime(now);
    expect((await post(url, { password: PASSWORD, code: code(old!.secret) })).statusCode).toBe(200);
  });

  it('confirming the new app counts too, on the same count', async () => {
    const next = await setup();
    for (const guess of wrongCodes(next.secret, 5)) expect((await enable(guess)).statusCode).toBe(400);
    expect((await enable(code(next.secret))).statusCode).toBe(429);
    expect((await start({ code: code(old!.secret) })).statusCode).toBe(429);
  });

  it('enable tells nothing about the app in use, and leaves its recovery codes alone', async () => {
    for (const guess of [code(old!.secret), ...wrongCodes(old!.secret, 1)]) {
      const res = await enable(guess);
      expect([res.statusCode, res.json().error.code]).toEqual([400, 'two_factor_setup_expired']);
    }
    expect((await login({ recoveryCode: old!.recovery[0] })).statusCode).toBe(200);
  });

  it('wrong passwords of a stranger do not keep the signed-in owner out', async () => {
    for (let ip = 1; ip <= 5; ip++) for (let i = 0; i < 5; i++) recordFailure(email, `203.0.113.${ip}`);
    expect((await login({ totpCode: code(old!.secret) })).statusCode).toBe(401);
    expect((await start({ code: code(old!.secret) })).statusCode).toBe(200);
  });

  it('a right code clears the count', async () => {
    const [last, ...first] = wrongCodes(old!.secret, 5);
    for (const guess of first) await start({ code: guess });
    expect((await start({ code: code(old!.secret) })).statusCode).toBe(200);
    expect((await start({ code: last })).statusCode).toBe(400);
    later();
    expect((await start({ code: code(old!.secret) })).statusCode).toBe(200);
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
    expect(openPendingTotp(user.totpPendingSecretEncrypted!)).toBe(next.secret);
  });

  it('has to be confirmed within 15 minutes', async () => {
    const next = await setup();
    now += 15 * 60_000;
    vi.setSystemTime(now);
    expect((await enable(code(next.secret))).json().error.code).toBe('two_factor_setup_expired');
    expect(decrypt((await row()).totpSecretEncrypted!)).toBe(old!.secret);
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
