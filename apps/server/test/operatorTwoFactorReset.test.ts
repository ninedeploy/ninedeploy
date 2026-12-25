/**
 * Turning someone else's 2FA off, in the panel and from the server, and the
 * proof a new operator needs: real password hashes and TOTP codes on a
 * migrated SQLite.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, createDb, type DB, runMigrations, sessions, userRecoveryCodes, users } from '@ninedeploy/db';

vi.hoisted(() => { process.env['NINEDEPLOY_MASTER_KEY'] = 'cd'.repeat(32); });
vi.mock('../src/lib/notifier.js', () => ({ sendSystemEmail: vi.fn(async () => false), notifyEvent: vi.fn(async () => undefined) }));

const { authRoutes } = await import('../src/modules/auth.js');
const { userRoutes } = await import('../src/modules/users.js');
const { resetTwoFactor } = await import('../src/resetTwoFactor.js');
const { encrypt, hashPassword } = await import('../src/lib/crypto.js');
const { generateSecret, totpAt } = await import('../src/lib/totp.js');
const { issueRecoveryCodes } = await import('../src/lib/recoveryCodes.js');
const { _resetLoginLockoutForTests } = await import('../src/lib/loginLockout.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const PASSWORD = ['correct', '-horse-', 'battery'].join('');
const OPERATOR = 1;
const LOST = 2;
let db: DB;
let client: ReturnType<typeof createDb>['client'];
let app: Awaited<ReturnType<typeof buildTestApp>>;
let now = 0;
let seq = 0;
let lostEmail = '';

const row = async (id: number) => (await db.query.users.findFirst({ where: eq(users.id, id) }))!;
const call = (method: 'POST' | 'PATCH', url: string, payload: object, headers = asUser(OPERATOR)) => app.inject({ method, url, headers, payload });
const reset = (payload: object = { password: PASSWORD }, id: number = LOST, headers = asUser(OPERATOR)) => call('POST', `/users/${id}/2fa/reset`, payload, headers);
const grant = (payload: object, isOperator = true) => call('PATCH', `/users/${LOST}/operator`, { isOperator, ...payload });
const login = (payload: object = {}) => call('POST', '/login', { email: lostEmail, password: PASSWORD, ...payload });
const refusal = (res: Awaited<ReturnType<typeof reset>>) => [res.statusCode, res.json().error.code];
/** Give an account an authenticator app and recovery codes. */
async function protect(id: number) {
  const secret = generateSecret();
  await db.update(users).set({ totpEnabled: true, totpSecretEncrypted: encrypt(secret) }).where(eq(users.id, id));
  return { secret, recovery: await issueRecoveryCodes(db, id) };
}

beforeEach(async () => {
  _resetLoginLockoutForTests();
  now = Date.UTC(2026, 11, 25, 12, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'], now });
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  lostEmail = `Lost-${++seq}@example.com`;
  const passwordHash = await hashPassword(PASSWORD);
  await db.insert(users).values([
    { id: OPERATOR, email: `operator-${seq}@example.com`, passwordHash, isInstanceOperator: true },
    { id: LOST, email: lostEmail, passwordHash },
  ]);
  await protect(LOST);
  app = await buildTestApp({ db });
  await app.register(authRoutes);
  await app.register(userRoutes, { prefix: '/users' });
});
afterEach(async () => { await app.close(); client?.close(); vi.useRealTimers(); });

describe('an operator turns off the 2FA of someone who lost it', () => {
  it('lets them in with the password alone, ends their sessions and drops the recovery codes', async () => {
    expect((await login()).statusCode).not.toBe(200);
    await db.insert(sessions).values({ userId: LOST, jti: 'old', expiresAt: new Date(now + 1e9) } as typeof sessions.$inferInsert);
    const before = await row(LOST);

    expect((await reset()).json()).toEqual({ ok: true });

    const after = await row(LOST);
    expect(after).toMatchObject({ totpEnabled: false, totpSecretEncrypted: null, totpPendingSecretEncrypted: null, tokenVersion: before.tokenVersion + 1, passwordHash: before.passwordHash });
    expect((await db.select().from(sessions).where(eq(sessions.userId, LOST))).every((s) => s.revokedAt !== null)).toBe(true);
    expect(await db.select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, LOST))).toEqual([]);
    expect((await login()).statusCode).toBe(200);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, 'user.2fa_reset'));
    expect(entry).toMatchObject({ userId: OPERATOR, entity: lostEmail });
  });

  it('needs the password of the operator, and never a session or an API token alone', async () => {
    expect(refusal(await reset({}))).toEqual([403, 'reauth_required']);
    expect(refusal(await reset({ password: 'wrong' }))).toEqual([403, 'invalid_password']);
    expect((await reset({ password: PASSWORD }, LOST, { ...asUser(OPERATOR), 'x-test-token-scopes': 'operator' })).statusCode).toBe(403);
    expect((await reset({ password: PASSWORD }, LOST, asUser({ id: OPERATOR, isOperator: false }))).statusCode).toBe(403);
    expect((await row(LOST)).totpEnabled).toBe(true);
  });

  it('needs a code too when the operator has 2FA, and five wrong ones lock', async () => {
    const own = await protect(OPERATOR);
    expect(refusal(await reset())).toEqual([400, 'totp_required']);
    for (let i = 0; i < 5; i++) expect(refusal(await reset({ password: PASSWORD, recoveryCode: 'zzzz-zzzz-zzzz-zzzz' }))).toEqual([400, 'recovery_code_invalid']);
    expect(refusal(await reset({ password: PASSWORD, code: totpAt(own.secret, now) }))).toEqual([429, 'second_factor_locked']);
    expect((await row(LOST)).totpEnabled).toBe(true);
    _resetLoginLockoutForTests();
    expect((await reset({ password: PASSWORD, code: totpAt(own.secret, now) })).statusCode).toBe(200);
    expect((await row(OPERATOR)).totpEnabled).toBe(true);
  });

  it('is not a way around the code of the own account, and spends nothing when there is nothing to do', async () => {
    const own = await protect(OPERATOR);
    const proof = { password: PASSWORD, recoveryCode: own.recovery[0] };
    expect(refusal(await reset(proof, OPERATOR))).toEqual([400, 'own_account']);
    expect(refusal(await reset(proof, 99))[0]).toBe(404);
    await db.update(users).set({ totpEnabled: false }).where(eq(users.id, LOST));
    expect(refusal(await reset(proof))).toEqual([400, 'two_factor_off']);
    expect((await grant(proof)).statusCode).toBe(200);
  });

  it.each([
    ['set up a new app', () => protect(LOST)],
    ['was deleted', () => db.delete(users).where(eq(users.id, LOST))],
  ])('changes nothing when the person %s meanwhile', async (_name, change) => {
    const find = db.query.users.findFirst.bind(db.query.users);
    vi.spyOn(db.query.users, 'findFirst').mockImplementationOnce(((q: never) => find(q).then(async (u) => { await change(); return u; })) as never);
    expect((await reset()).statusCode).toBe(409);
    expect((await row(LOST))?.totpEnabled ?? 'gone').not.toBe(false);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, 'user.2fa_reset'))).toEqual([]);
  });

  it('the list says who has 2FA on', async () => {
    const res = await app.inject({ method: 'GET', url: '/users', headers: asUser(OPERATOR) });
    expect(res.json().map((u: { id: number; totpEnabled: boolean }) => [u.id, u.totpEnabled])).toEqual([[OPERATOR, false], [LOST, true]]);
  });
});

describe('making someone an operator', () => {
  it('needs the password, and with 2FA on a code', async () => {
    expect(refusal(await grant({}))).toEqual([403, 'reauth_required']);
    expect(refusal(await grant({ password: 'wrong' }))).toEqual([403, 'invalid_password']);
    const own = await protect(OPERATOR);
    expect(refusal(await grant({ password: PASSWORD }))).toEqual([400, 'totp_required']);
    expect((await row(LOST)).isInstanceOperator).toBe(false);
    expect((await grant({ password: PASSWORD, code: totpAt(own.secret, now) })).statusCode).toBe(200);
    expect((await row(LOST)).isInstanceOperator).toBe(true);
  });

  it('does not write the flag again for someone who has it, so a removal under way stays', async () => {
    await grant({ password: PASSWORD });
    const find = db.query.users.findFirst.bind(db.query.users);
    // They ask for their own flag without a proof; the removal lands after the read.
    vi.spyOn(db.query.users, 'findFirst').mockImplementationOnce(((q: never) => find(q).then(async (u) => { await grant({}, false); return u; })) as never);
    expect((await call('PATCH', `/users/${LOST}/operator`, { isOperator: true }, asUser(LOST))).statusCode).toBe(200);
    expect((await row(LOST)).isInstanceOperator).toBe(false);
  });

  it('taking it away needs no proof', async () => {
    await grant({ password: PASSWORD });
    expect((await grant({}, false)).statusCode).toBe(200);
    expect((await row(LOST)).isInstanceOperator).toBe(false);
  });
});

describe('the password of an operator', () => {
  const NEW = ['another', 'good', 'one'].join('-');
  const set = (id: number, payload: object = {}) => call('PATCH', `/users/${id}/password`, { newPassword: NEW, ...payload });
  const link = (id: number, payload?: object) => app.inject({ method: 'POST', url: `/users/${id}/reset-link`, headers: asUser(OPERATOR), ...(payload ? { payload } : {}) });

  it('is set, or a link made for it, only with the proof; the own one too', async () => {
    await db.update(users).set({ isInstanceOperator: true }).where(eq(users.id, LOST));
    const before = (await row(LOST)).passwordHash;
    for (const id of [LOST, OPERATOR]) {
      expect(refusal(await set(id))).toEqual([403, 'reauth_required']);
      expect(refusal(await link(id))).toEqual([403, 'reauth_required']);
      expect(refusal(await set(id, { password: 'wrong' }))).toEqual([403, 'invalid_password']);
    }
    expect((await row(LOST)).passwordHash).toBe(before);
    expect((await link(LOST, { password: PASSWORD })).json().url).toContain('/reset-password?token=');
    expect((await set(LOST, { password: PASSWORD })).statusCode).toBe(200);
    expect((await row(LOST)).passwordHash).not.toBe(before);
  });

  it('asks for nothing more when it is anyone else', async () => {
    expect((await link(LOST)).statusCode).toBe(200);
    expect((await set(LOST)).statusCode).toBe(200);
  });
});

describe('the command on the server', () => {
  it('turns 2FA off for the address, whatever its case, and leaves a trace', async () => {
    const done = await resetTwoFactor(db, lostEmail.toLowerCase());
    expect(done).toMatchObject({ ok: true, message: expect.stringContaining(lostEmail) });
    expect((await login()).statusCode).toBe(200);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, 'user.2fa_reset'));
    expect(entry).toMatchObject({ userId: null, entity: lostEmail, meta: { from: 'server' } });
  });

  it('says so when there is nothing to do', async () => {
    expect(await resetTwoFactor(db, 'nobody@example.com')).toMatchObject({ ok: false, message: expect.stringContaining('No account') });
    expect(await resetTwoFactor(db, (await row(OPERATOR)).email)).toMatchObject({ ok: false, message: expect.stringContaining('already off') });
    expect((await row(LOST)).totpEnabled).toBe(true);
  });
});
