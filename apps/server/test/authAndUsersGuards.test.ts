import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { users } from '@ninedeploy/db';

const h = vi.hoisted(() => ({
  onHash: undefined as undefined | ((password: string) => Promise<void>),
}));

vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/autoUrl.js', () => ({ seedFreshInstallAutoUrl: vi.fn(async () => undefined) }));
vi.mock('../src/lib/crypto.js', async (orig) => {
  const actual = await orig<typeof import('../src/lib/crypto.js')>();
  return {
    ...actual,
    hashPassword: async (password: string) => {
      if (h.onHash) await h.onHash(password);
      return actual.hashPassword(password);
    },
  };
});

const { authRoutes } = await import('../src/modules/auth.js');
const { userRoutes } = await import('../src/modules/users.js');
const { issueSessionTokens } = await import('../src/lib/sessions.js');
const { hashPassword } = await import('../src/lib/crypto.js');
const { asUser, buildTestApp } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

describe('auth & users security guards (F2267, F2268, F2269)', () => {
  it('F2267: concurrent first-run POST /register refuses the second account when registration is disabled', async () => {
    const prevTok = process.env['NINEDEPLOY_SETUP_TOKEN'];
    process.env['NINEDEPLOY_SETUP_TOKEN'] = 'bootstrap-secret-tok';
    const db = await migratedDb();
    const app = await buildTestApp({ db });
    await app.register(authRoutes);
    await app.ready();
    try {
      const g1Entered = gate(), g1Release = gate();
      const g2Entered = gate(), g2Release = gate();
      h.onHash = async (pw) => {
        if (pw === 'admin-pass-123') { g1Entered.release(); await g1Release.promise; }
        if (pw === 'anon-pass-123') { g2Entered.release(); await g2Release.promise; }
      };
      const p1 = app.inject({ method: 'POST', url: '/register', payload: { email: 'admin@x.test', password: 'admin-pass-123', setupToken: 'bootstrap-secret-tok' } });
      await g1Entered.promise;
      const p2 = app.inject({ method: 'POST', url: '/register', payload: { email: 'anon@x.test', password: 'anon-pass-123' } });
      await g2Entered.promise;
      g1Release.release();
      const r1 = await p1;
      g2Release.release();
      const r2 = await p2;
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(403);
      expect(await db.select().from(users)).toHaveLength(1);
    } finally {
      h.onHash = undefined;
      if (prevTok === undefined) delete process.env['NINEDEPLOY_SETUP_TOKEN'];
      else process.env['NINEDEPLOY_SETUP_TOKEN'] = prevTok;
      await app.close();
      closeMigratedDb(db);
    }
  });

  it('F2268: replaying a rotated refresh token returns 401 instead of 500', async () => {
    const db = await migratedDb();
    const app = await buildTestApp({ db });
    await app.register(authRoutes);
    await app.ready();
    try {
      const [user] = await db.insert(users).values({ email: 'u@x.test', passwordHash: 'x', isInstanceOperator: false }).returning();
      const pair1 = await issueSessionTokens(db, user!);
      const r1 = await app.inject({ method: 'POST', url: '/refresh', payload: { refreshToken: pair1.refreshToken } });
      expect(r1.statusCode).toBe(200);
      const replay = await app.inject({ method: 'POST', url: '/refresh', payload: { refreshToken: pair1.refreshToken } });
      expect(replay.statusCode).toBe(401);
    } finally {
      await app.close();
      closeMigratedDb(db);
    }
  });

  it('F2269: last-instance-operator guard excludes deactivated accounts and is enforced transactionally', async () => {
    const db = await migratedDb();
    const app = await buildTestApp({ db });
    await app.register(userRoutes, { prefix: '/users' });
    await app.ready();
    try {
      const pwHash = await hashPassword('operator-pass-123');
      const [op1] = await db.insert(users).values({ email: 'op1@x.test', passwordHash: pwHash, isInstanceOperator: true, deactivatedAt: null }).returning();
      const [op2] = await db.insert(users).values({ email: 'op2@x.test', passwordHash: pwHash, isInstanceOperator: true, deactivatedAt: null }).returning();
      const [deact] = await db.insert(users).values({ email: 'deact@x.test', passwordHash: pwHash, isInstanceOperator: true, deactivatedAt: new Date() }).returning();

      // Revoking sole active operator fails even when a deactivated operator exists.
      await db.update(users).set({ isInstanceOperator: false }).where(eq(users.id, op2!.id));
      const revokeSole = await app.inject({ method: 'PATCH', url: `/users/${op1!.id}/operator`, headers: asUser(op1!.id, true), payload: { isOperator: false } });
      expect(revokeSole.statusCode).toBe(400);

      // Granting operator to a deactivated user fails.
      await db.update(users).set({ isInstanceOperator: false }).where(eq(users.id, deact!.id));
      const grantDeact = await app.inject({ method: 'PATCH', url: `/users/${deact!.id}/operator`, headers: asUser(op1!.id, true), payload: { isOperator: true, password: 'operator-pass-123' } });
      expect(grantDeact.statusCode).toBe(400);

      // Concurrent revokes with 2 active operators leave 1 active operator intact.
      await db.update(users).set({ isInstanceOperator: true }).where(eq(users.id, op2!.id));
      const [r1, r2] = await Promise.all([
        app.inject({ method: 'PATCH', url: `/users/${op1!.id}/operator`, headers: asUser(op1!.id, true), payload: { isOperator: false } }),
        app.inject({ method: 'PATCH', url: `/users/${op2!.id}/operator`, headers: asUser(op2!.id, true), payload: { isOperator: false } }),
      ]);
      expect([r1.statusCode, r2.statusCode].sort((a, b) => a - b)).toEqual([200, 400]);
      const activeOps = (await db.select().from(users)).filter((u) => u.isInstanceOperator && u.deactivatedAt == null);
      expect(activeOps).toHaveLength(1);
    } finally {
      await app.close();
      closeMigratedDb(db);
    }
  });
});
