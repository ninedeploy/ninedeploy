import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, users, workspaceInvitations, workspaceMembers, workspaces } from '@ninedeploy/db';
import {
  acceptInvitationRoutes,
  acceptInvitationsForUser,
  createOrRefreshInvitation,
  findPendingInvitationByToken,
  generateInvitationToken,
  invitationRoutes,
  publicInvitationRoutes,
  tokensMatch,
} from '../src/modules/invitations.js';
import { asUser, buildTestApp, createFakeDb } from './helpers.js';
import { sha256 } from '../src/lib/crypto.js';

const auditMocks = vi.hoisted(() => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/audit.js', () => auditMocks);
const notifierMocks = vi.hoisted(() => ({ sendSystemEmail: vi.fn(async () => true) }));
vi.mock('../src/lib/notifier.js', () => notifierMocks);

const workspaceRow = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Acme Workspace',
  slug: 'acme-workspace',
  description: 'Primary workspace',
  ownerId: 2,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

const memberRow = (over: Record<string, unknown> = {}) => ({
  id: 1,
  workspaceId: 1,
  userId: 2,
  role: 'owner',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

const userRow = (over: Record<string, unknown> = {}) => ({
  id: 2,
  email: 'alice@example.com',
  name: 'Alice Dev',
  role: 'member',
  ...over,
});

// One moment for the two dates: the route calls an invitation refreshed when they differ, and a
// table gives both the same statement's time. Two separate `new Date()` calls could fall either
// side of a millisecond under load, and the "creates a new invitation" test failed that way in
// hosted CI on November 25, 2026.
const invitationRow = (over: Record<string, unknown> = {}) => {
  const now = new Date();
  return {
    id: 50,
    workspaceId: 1,
    email: 'bob@example.com',
    role: 'member',
    token: 'a'.repeat(64),
    invitedByUserId: 2,
    expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    acceptedAt: null,
    acceptedByUserId: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
};

describe('invitation helpers', () => {
  describe('generateInvitationToken', () => {
    it('returns a 64-character hex string', () => {
      const token = generateInvitationToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('returns unique tokens on each call', () => {
      const a = generateInvitationToken();
      const b = generateInvitationToken();
      expect(a).not.toBe(b);
    });
  });

  describe('tokensMatch', () => {
    it('returns true for matching tokens', () => {
      const t = generateInvitationToken();
      expect(tokensMatch(t, t)).toBe(true);
    });

    it('returns false for mismatched tokens', () => {
      const a = generateInvitationToken();
      const b = generateInvitationToken();
      expect(tokensMatch(a, b)).toBe(false);
    });

    it('returns false for different lengths', () => {
      expect(tokensMatch('aa', 'aaaa')).toBe(false);
    });
  });

  describe('findPendingInvitationByToken', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns null for unknown tokens', async () => {
      const db = createFakeDb({ findFirst: { workspace_invitations: undefined } });
      const inv = await findPendingInvitationByToken(db, 'a'.repeat(64));
      expect(inv).toBeNull();
    });

    it('returns null for short / malformed tokens', async () => {
      const db = createFakeDb();
      expect(await findPendingInvitationByToken(db, '')).toBeNull();
      expect(await findPendingInvitationByToken(db, 'short')).toBeNull();
    });

    it('returns null when the invitation is revoked', async () => {
      const db = createFakeDb({
        findFirst: { workspace_invitations: invitationRow({ revokedAt: new Date() }) },
      });
      expect(await findPendingInvitationByToken(db, 'a'.repeat(64))).toBeNull();
    });

    it('returns null when the invitation was already accepted', async () => {
      const db = createFakeDb({
        findFirst: { workspace_invitations: invitationRow({ acceptedAt: new Date() }) },
      });
      expect(await findPendingInvitationByToken(db, 'a'.repeat(64))).toBeNull();
    });

    it('returns null when the invitation has expired', async () => {
      const db = createFakeDb({
        findFirst: { workspace_invitations: invitationRow({ expiresAt: new Date(Date.now() - 1000) }) },
      });
      expect(await findPendingInvitationByToken(db, 'a'.repeat(64))).toBeNull();
    });

    it('returns the row when the invitation is valid', async () => {
      const row = invitationRow();
      const db = createFakeDb({ findFirst: { workspace_invitations: row } });
      const inv = await findPendingInvitationByToken(db, row.token);
      expect(inv).toEqual(row);
    });
  });

  describe('createOrRefreshInvitation', () => {
    beforeEach(() => vi.clearAllMocks());

    it('inserts a new invitation when none exists', async () => {
      const row = invitationRow({ id: 100 });
      const db = createFakeDb({
        findFirst: { workspace_invitations: undefined },
        insert: { workspace_invitations: [row] },
      });
      const { token, invitation } = await createOrRefreshInvitation(db, {
        workspaceId: 1,
        email: 'bob@example.com',
        role: 'member',
        invitedByUserId: 2,
      });
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(invitation.id).toBe(100);
    });

    it('refreshes an existing pending invitation instead of inserting', async () => {
      const existing = invitationRow({ id: 50, token: 'old'.repeat(16) });
      const refreshed = invitationRow({ id: 50, token: 'new'.repeat(16) });
      const db = createFakeDb({
        findFirst: { workspace_invitations: existing },
        update: { workspace_invitations: [refreshed] },
      });
      const { token } = await createOrRefreshInvitation(db, {
        workspaceId: 1,
        email: 'bob@example.com',
        role: 'admin',
        invitedByUserId: 2,
      });
      expect(token).not.toBe(existing.token);
    });

    it('throws when the database returns no row', async () => {
      const db = createFakeDb({
        findFirst: { workspace_invitations: undefined },
        insert: { workspace_invitations: [] },
      });
      await expect(
        createOrRefreshInvitation(db, {
          workspaceId: 1,
          email: 'bob@example.com',
          role: 'member',
          invitedByUserId: 2,
        }),
      ).rejects.toThrow(/Could not create invitation/);
    });

    it('stores only the sha256 hash of the token, never the cleartext', async () => {
      // A leaked DB file/backup must not expose live membership-granting
      // tokens — same scheme as API and password-reset tokens.
      const inserted: Array<Record<string, unknown>> = [];
      const db = createFakeDb({
        findFirst: { workspace_invitations: undefined },
        insert: {
          workspace_invitations: (v: Record<string, unknown>) => {
            inserted.push(v);
            return [invitationRow({ id: 101 })];
          },
        },
      });
      const { token } = await createOrRefreshInvitation(db, {
        workspaceId: 1,
        email: 'bob@example.com',
        role: 'member',
        invitedByUserId: 2,
      });
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(inserted).toHaveLength(1);
      expect(inserted[0]!.token).toBe(sha256(token));
      expect(inserted[0]!.token).not.toBe(token);
    });
  });

  describe('token hashing round-trip', () => {
    beforeEach(() => vi.clearAllMocks());

    // F160: the old cleartext fallback matched the presented value against the
    // stored column verbatim, so the stored sha256 (64 hex, same shape as a
    // token) from a leaked DB/backup worked as a live token — preview, accept,
    // and it rewrote the row, killing the real invitee's link. Real migrated
    // SQLite: the fake db ignores WHERE and cannot tell the lookups apart.
    describe('F160: the stored hash is never itself a token (real SQLite)', () => {
      const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
      let dir: string;
      let close: () => void;

      afterEach(() => {
        close?.();
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* Windows file lock */
        }
      });

      async function realDbWithInvite() {
        dir = mkdtempSync(path.join(os.tmpdir(), 'nd-invite-f160-'));
        const created = createDb({ url: `file:${path.join(dir, 'test.db').split(path.sep).join('/')}` });
        close = () => created.client?.close();
        const db = created.db;
        await migrate(db, { migrationsFolder: MIGRATIONS });
        const [owner] = await db.insert(users).values({ email: 'owner@example.com', passwordHash: 'x' }).returning();
        const [invitee] = await db.insert(users).values({ email: 'bob@example.com', passwordHash: 'x' }).returning();
        const [ws] = await db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: owner!.id }).returning();
        const { token } = await createOrRefreshInvitation(db, {
          workspaceId: ws!.id,
          email: 'bob@example.com',
          role: 'admin',
          invitedByUserId: owner!.id,
        });
        const stored = (await db.select().from(workspaceInvitations))[0]!.token;
        const app = await buildTestApp({ db });
        await app.register(publicInvitationRoutes, { prefix: '/v1' });
        await app.register(acceptInvitationRoutes, { prefix: '/v1' });
        await app.ready();
        return { db, app, token, stored, inviteeId: invitee!.id, workspaceId: ws!.id };
      }

      it('refuses the stored hash on preview and accept, and leaves the real link working', async () => {
        const { db, app, token, stored, inviteeId, workspaceId } = await realDbWithInvite();
        expect(stored).toBe(sha256(token));

        expect((await findPendingInvitationByToken(db, stored))).toBeNull();
        expect((await app.inject({ method: 'GET', url: `/v1/invitations/${stored}` })).statusCode).toBe(404);
        const viaHash = await app.inject({
          method: 'POST',
          url: `/v1/invitations/${stored}/accept`,
          headers: asUser({ id: inviteeId, isOperator: false }),
        });
        expect(viaHash.statusCode).toBe(404);
        expect(await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, inviteeId))).toHaveLength(0);
        expect((await db.select().from(workspaceInvitations))[0]!.token).toBe(stored);

        // Control: the real token still previews and accepts.
        expect((await app.inject({ method: 'GET', url: `/v1/invitations/${token}` })).statusCode).toBe(200);
        const viaToken = await app.inject({
          method: 'POST',
          url: `/v1/invitations/${token}/accept`,
          headers: asUser({ id: inviteeId, isOperator: false }),
        });
        expect(viaToken.statusCode).toBe(200);
        const seats = await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, inviteeId));
        expect(seats).toEqual([expect.objectContaining({ workspaceId, role: 'admin' })]);
      });
    });

    it('returns the row without rewriting when it already stores the hash', async () => {
      const hashed = invitationRow({ token: sha256('b'.repeat(64)) });
      const updates: Array<Record<string, unknown>> = [];
      const db = createFakeDb({
        findFirst: { workspace_invitations: hashed },
        update: {
          workspace_invitations: (s: Record<string, unknown>) => {
            updates.push(s);
            return [hashed];
          },
        },
      });
      const inv = await findPendingInvitationByToken(db, 'b'.repeat(64));
      expect(inv).toEqual(hashed);
      expect(updates).toHaveLength(0);
    });
  });

  describe('acceptInvitationsForUser', () => {
    beforeEach(() => vi.clearAllMocks());

    it.each([undefined, false])('does not grant invitations for an unverified email (%s)', async (emailVerified) => {
      const grant = vi.fn(() => []);
      const consume = vi.fn(() => []);
      const db = createFakeDb({
        select: { workspace_invitations: [invitationRow({ role: 'admin' })] },
        insert: { workspace_members: grant },
        update: { workspace_invitations: consume },
      });
      expect(await acceptInvitationsForUser(db, { id: 99, email: 'bob@example.com', emailVerified })).toEqual([]);
      expect(grant).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
    });

    it('joins pending workspaces for matching email', async () => {
      const inv = invitationRow({ workspaceId: 1, role: 'admin' });
      const db = createFakeDb({
        select: { workspace_invitations: [inv] },
        findFirst: { workspace_members: undefined },
        update: { workspace_invitations: [invitationRow({ id: inv.id, acceptedAt: new Date() })] },
      });
      const joined = await acceptInvitationsForUser(db, { id: 99, email: 'bob@example.com', emailVerified: true });
      expect(joined).toEqual([{ workspaceId: 1, role: 'admin', email: 'bob@example.com' }]);
    });

    it('skips rows where the user is already a member but still marks the invite consumed', async () => {
      const inv = invitationRow({ workspaceId: 1 });
      const db = createFakeDb({
        select: { workspace_invitations: [inv] },
        findFirst: { workspace_members: memberRow({ workspaceId: 1, userId: 99, role: 'member' }) },
        update: { workspace_invitations: [inv] },
      });
      const joined = await acceptInvitationsForUser(db, { id: 99, email: 'bob@example.com', emailVerified: true });
      expect(joined).toEqual([]);
    });

    it('skips expired / revoked / accepted invitations', async () => {
      // Empty select result simulates the WHERE clause already filtering out
      // rows that are no longer pending.
      const db = createFakeDb({ select: { workspace_invitations: [] } });
      const joined = await acceptInvitationsForUser(db, { id: 99, email: 'bob@example.com', emailVerified: true });
      expect(joined).toEqual([]);
    });
  });
});

describe('invitationRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requires authentication for the workspace-scoped endpoints', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(invitationRoutes, { prefix: '/workspaces' });
    const res = await app.inject({ method: 'GET', url: '/workspaces/1/invitations' });
    expect(res.statusCode).toBe(401);
  });

  it('creates a new pending invitation and returns the row + token header', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          users: undefined,
          workspace_invitations: undefined,
        },
        insert: {
          workspace_invitations: [
            invitationRow({ id: 100, workspaceId: 1, email: 'newbie@example.com', role: 'member' }),
          ],
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/1/invitations',
      headers: { ...asUser({ id: 2 }), 'content-type': 'application/json' },
      payload: { email: 'newbie@example.com', role: 'member' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-invitation-token']).toMatch(/^[0-9a-f]{64}$/);
    const body = res.json();
    expect(body.email).toBe('newbie@example.com');
    expect(auditMocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      2,
      'workspace.invitation.create',
      expect.stringContaining('newbie@example.com'),
    );
  });

  it('forbids non-owner/admin callers from creating invitations (403)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'viewer' }),
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/1/invitations',
      headers: { ...asUser({ id: 3, role: 'member' }), 'content-type': 'application/json' },
      payload: { email: 'someone@example.com' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('r604: invites a registered email that is not a member yet — no account-existence oracle', async () => {
    let memberLookups = 0;
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          // the caller's seat, the authority check, then: target is not a member
          workspace_members: () => (++memberLookups <= 2 ? memberRow({ role: 'owner' }) : undefined),
          users: userRow({ id: 4, email: 'existing@example.com' }),
        },
        insert: { workspace_invitations: [invitationRow({ id: 51, email: 'existing@example.com' })] },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/1/invitations',
      headers: { ...asUser({ id: 2, isOperator: false }), 'content-type': 'application/json' },
      payload: { email: 'existing@example.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().email).toBe('existing@example.com');
  });

  it('refuses to invite an address that is already a member of this workspace (404)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          users: userRow({ id: 4, email: 'existing@example.com' }),
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/1/invitations',
      headers: { ...asUser({ id: 2 }), 'content-type': 'application/json' },
      payload: { email: 'existing@example.com' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for a missing workspace', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { workspaces: undefined } }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/99/invitations',
      headers: { ...asUser({ id: 2 }), 'content-type': 'application/json' },
      payload: { email: 'anyone@example.com' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('lists pending and historical invitations for a workspace', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
        },
        findMany: {
          workspace_invitations: [
            invitationRow({ id: 10, email: 'a@example.com' }),
            invitationRow({ id: 11, email: 'b@example.com', role: 'admin' }),
          ],
          users: [userRow({ id: 2, name: 'Alice' })],
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({ method: 'GET', url: '/workspaces/1/invitations', headers: asUser({ id: 2 }) });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toHaveLength(2);
    expect(list[0].invitedByName).toBe('Alice');
  });

  it('answers non-members with 404, not 403 — no workspace-id oracle', async () => {
    // A 403 on an EXISTING workspace vs a 404 on a missing one lets any
    // authenticated user enumerate private workspace ids instance-wide.
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspaceMembers: undefined,
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({ method: 'GET', url: '/workspaces/1/invitations', headers: asUser({ id: 9, role: 'member' }) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.message).toBe('Workspace not found');
  });

  it('answers non-members with 404 on invitation create, too', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspaceMembers: undefined,
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'POST',
      url: '/workspaces/1/invitations',
      headers: { ...asUser({ id: 9, role: 'member' }), 'content-type': 'application/json' },
      payload: { email: 'someone@example.com' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('revokes a pending invitation', async () => {
    const inv = invitationRow({ id: 33 });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          workspace_invitations: inv,
        },
        update: { workspace_invitations: [inv] },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'DELETE',
      url: '/workspaces/1/invitations/33',
      headers: asUser({ id: 2 }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(auditMocks.audit).toHaveBeenCalled();
  });

  it('refuses to revoke an already-revoked invitation (409)', async () => {
    const inv = invitationRow({ id: 33, revokedAt: new Date() });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          workspace_invitations: inv,
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'DELETE',
      url: '/workspaces/1/invitations/33',
      headers: asUser({ id: 2 }),
    });
    expect(res.statusCode).toBe(409);
  });

  it('refuses to revoke an already-accepted invitation (409)', async () => {
    const inv = invitationRow({ id: 33, acceptedAt: new Date() });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          workspace_invitations: inv,
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'DELETE',
      url: '/workspaces/1/invitations/33',
      headers: asUser({ id: 2 }),
    });
    expect(res.statusCode).toBe(409);
  });

  it('returns 404 when revoking a non-existent invitation', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspaces: workspaceRow({ id: 1 }),
          workspace_members: memberRow({ role: 'owner' }),
          workspace_invitations: undefined,
        },
      }),
    });
    await app.register(invitationRoutes, { prefix: '/workspaces' });

    const res = await app.inject({
      method: 'DELETE',
      url: '/workspaces/1/invitations/99',
      headers: asUser({ id: 2 }),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('publicInvitationRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns a public preview of the invitation', async () => {
    const inv = invitationRow({ token: 'a'.repeat(64) });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspace_invitations: inv,
          workspaces: workspaceRow({ id: 1, name: 'Acme' }),
          users: userRow({ id: 2, name: 'Alice' }),
        },
      }),
    });
    await app.register(publicInvitationRoutes);

    const res = await app.inject({ method: 'GET', url: `/invitations/${inv.token}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.workspaceName).toBe('Acme');
    expect(body.email).toBe('bob@example.com');
    expect(body.role).toBe('member');
    expect(body.invitedByName).toBe('Alice');
  });

  it('returns 404 for an unknown token', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { workspace_invitations: undefined } }),
    });
    await app.register(publicInvitationRoutes);

    const res = await app.inject({ method: 'GET', url: `/invitations/${'a'.repeat(64)}` });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for an expired or consumed invitation', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { workspace_invitations: invitationRow({ expiresAt: new Date(Date.now() - 1000) }) },
      }),
    });
    await app.register(publicInvitationRoutes);

    const res = await app.inject({ method: 'GET', url: `/invitations/${'a'.repeat(64)}` });
    expect(res.statusCode).toBe(404);
  });

  it('returns 401 when accept is called without a session', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(acceptInvitationRoutes);

    const res = await app.inject({ method: 'POST', url: `/invitations/${'a'.repeat(64)}/accept` });
    expect(res.statusCode).toBe(401);
  });

  it('accepts a valid invitation as the matching user', async () => {
    const inv = invitationRow({ workspaceId: 1, email: 'bob@example.com' });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspace_invitations: inv,
          workspace_members: undefined,
          users: userRow({ id: 99, email: 'bob@example.com', emailVerified: true }),
        },
        update: {
          workspace_invitations: [inv],
        },
      }),
    });
    await app.register(acceptInvitationRoutes);

    const res = await app.inject({
      method: 'POST',
      url: `/invitations/${inv.token}/accept`,
      headers: asUser({ id: 99 }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(res.json().role).toBe('member');
    expect(auditMocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      99,
      'workspace.invitation.accept',
      expect.stringContaining('bob@example.com'),
    );
  });

  it('refuses accept when the caller email does not match (403)', async () => {
    const inv = invitationRow({ email: 'bob@example.com' });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          workspace_invitations: inv,
          users: userRow({ id: 99, email: 'eve@example.com' }),
        },
      }),
    });
    await app.register(acceptInvitationRoutes);

    const res = await app.inject({
      method: 'POST',
      url: `/invitations/${inv.token}/accept`,
      headers: asUser({ id: 99 }),
    });
    expect(res.statusCode).toBe(403);
  });

  it('refuses accept when the token is invalid (404)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { workspace_invitations: undefined } }),
    });
    await app.register(acceptInvitationRoutes);

    const res = await app.inject({
      method: 'POST',
      url: `/invitations/${'a'.repeat(64)}/accept`,
      headers: asUser({ id: 99 }),
    });
    expect(res.statusCode).toBe(404);
  });

  it('refuses to seat a user if the invitation is revoked between token lookup and insert (F2291)', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)) });
    await db.insert(users).values([
      { id: 1, email: 'owner@example.com', passwordHash: 'x', isInstanceOperator: false },
      { id: 3, email: 'carol@example.com', passwordHash: 'x', isInstanceOperator: false },
    ]);
    await db.insert(workspaces).values({ id: 1, name: 'Acme', slug: 'acme', ownerId: 1 });
    await db.insert(workspaceMembers).values({ workspaceId: 1, userId: 1, role: 'owner' });
    const inv = await createOrRefreshInvitation(db, { workspaceId: 1, email: 'carol@example.com', role: 'member', invitedByUserId: 1 });

    const origFindFirst = db.query.users.findFirst.bind(db.query.users);
    let revokeOnce: (() => Promise<void>) | null = null;
    (db.query.users as { findFirst: typeof origFindFirst }).findFirst = (async (...args: Parameters<typeof origFindFirst>) => {
      const row = await origFindFirst(...args);
      const fn = revokeOnce;
      if (fn && row && (row as { id: number }).id === 3) {
        revokeOnce = null;
        await fn();
      }
      return row;
    }) as typeof origFindFirst;

    const app = await buildTestApp({ db });
    await app.register(invitationRoutes, { prefix: '/workspaces' });
    await app.register(acceptInvitationRoutes);
    try {
      revokeOnce = async () => {
        const res = await app.inject({
          method: 'DELETE',
          url: `/workspaces/1/invitations/${inv.invitation.id}`,
          headers: asUser({ id: 1, isOperator: false }),
        });
        expect(res.statusCode).toBe(200);
      };
      const res = await app.inject({ method: 'POST', url: `/invitations/${inv.token}/accept`, headers: asUser({ id: 3, isOperator: false }) });
      expect(res.statusCode).toBe(404);
      const seats = await db.select().from(workspaceMembers).where(eq(workspaceMembers.workspaceId, 1));
      expect(seats.some((s) => s.userId === 3)).toBe(false);
      const invRow = await db.query.workspaceInvitations.findFirst({ where: eq(workspaceInvitations.id, inv.invitation.id) });
      expect(invRow?.revokedAt).not.toBeNull();
      expect(invRow?.acceptedAt).toBeNull();
    } finally {
      await app.close();
    }
  });
});
