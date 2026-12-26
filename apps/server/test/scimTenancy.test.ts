/**
 * r501 — SCIM tenancy against a real migrated SQLite: which account a
 * workspace's IdP may adopt, and whether its "deactivate" reaches the whole
 * instance or only the seat in its own workspace. Membership rosters,
 * ownership and the parked-seat setting are SQL state a fake db cannot model.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  databases,
  projects,
  scimTokens,
  serviceProjects,
  serviceWorkspaces,
  services,
  users,
  workspaceMembers,
  workspaces,
  type DB,
} from '@ninedeploy/db';
import { scimRoutes } from '../src/modules/scim.js';
import { sha256 } from '../src/lib/crypto.js';
import {
  databaseRole,
  loadDatabaseForUser,
  loadServiceForUser,
  serviceRole,
  visibleDatabaseIds,
  visibleServiceIdSet,
} from '../src/lib/resourceAccess.js';
import { buildTestApp } from './helpers.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
const TOKEN_A = ['scim', 'tenant-a', 'token'].join('_');
/** A real local/SSO account always has an argon2 hash; SCIM-created ones never do. */
const LOCAL_HASH = '$argon2id$v=19$m=19456,t=2,p=1$fixture$fixture';

let db: DB;
let close: () => void;
let dir: string;
let app: FastifyInstance;
let wsA: number;
let wsB: number;
let ownerA: number;

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-scim-tenancy-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  const [oa] = await db.insert(users).values({ email: 'owner-a@x.test', passwordHash: LOCAL_HASH }).returning();
  const [ob] = await db.insert(users).values({ email: 'owner-b@x.test', passwordHash: LOCAL_HASH }).returning();
  ownerA = oa!.id;
  const [a] = await db.insert(workspaces).values({ name: 'A', slug: 'a', ownerId: oa!.id }).returning();
  const [b] = await db.insert(workspaces).values({ name: 'B', slug: 'b', ownerId: ob!.id }).returning();
  wsA = a!.id;
  wsB = b!.id;
  await db.insert(workspaceMembers).values([
    { workspaceId: wsA, userId: oa!.id, role: 'owner' },
    { workspaceId: wsB, userId: ob!.id, role: 'owner' },
  ]);
  await db.insert(scimTokens).values({ name: 'IdP A', tokenHash: sha256(TOKEN_A), workspaceId: wsA });
  app = await buildTestApp({ db });
  await app.register(scimRoutes, { prefix: '/scim/v2' });
});

afterEach(async () => {
  await app.close();
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

const auth = { authorization: `Bearer ${TOKEN_A}` };
const deactivate = (id: number) =>
  app.inject({
    method: 'PATCH',
    url: `/scim/v2/Users/${id}`,
    headers: auth,
    payload: { Operations: [{ op: 'replace', path: 'active', value: false }] },
  });
const reactivate = (id: number) =>
  app.inject({
    method: 'PATCH',
    url: `/scim/v2/Users/${id}`,
    headers: auth,
    payload: { Operations: [{ op: 'replace', path: 'active', value: true }] },
  });
const seat = async (userId: number, workspaceId: number) =>
  db.query.workspaceMembers.findFirst({
    where: and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId)),
  });
const userById = async (id: number) => db.query.users.findFirst({ where: eq(users.id, id) });

async function localUserIn(...memberships: Array<[number, 'admin' | 'member']>) {
  const [u] = await db.insert(users).values({ email: `local-${Math.random()}@x.test`, passwordHash: LOCAL_HASH }).returning();
  for (const [workspaceId, role] of memberships) await db.insert(workspaceMembers).values({ workspaceId, userId: u!.id, role });
  return u!;
}

describe('r501: SCIM adoption is limited to the workspace', () => {
  it("cannot pull another tenant's user into its workspace by email", async () => {
    const victim = await localUserIn([wsB, 'member']);
    const res = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: victim.email, externalId: 'evil-1' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().scimType).toBe('uniqueness');
    expect(await seat(victim.id, wsA)).toBeUndefined();
    expect((await userById(victim.id))!.scimExternalId).toBeNull();
    // …so its deactivation switch cannot reach the victim either.
    expect((await deactivate(victim.id)).statusCode).toBe(404);
    expect((await userById(victim.id))!.deactivatedAt).toBeNull();
  });

  it('still adopts an account that is already a member (IdP retry / first sync)', async () => {
    const member = await localUserIn([wsA, 'member']);
    const res = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: member.email, externalId: 'okta-42' } });
    expect(res.statusCode).toBe(200);
    expect((await userById(member.id))!.scimExternalId).toBe('okta-42');
  });
});

describe('r501: SCIM deactivation reaches only what the workspace owns', () => {
  it('a member of several tenants is only suspended in this workspace — and can be reinstated with their role', async () => {
    const shared = await localUserIn([wsA, 'admin'], [wsB, 'member']);
    const off = await deactivate(shared.id);
    expect(off.statusCode).toBe(200);
    expect(off.json().active).toBe(false);
    // The account itself and the other tenant's seat are untouched.
    expect((await userById(shared.id))!.deactivatedAt).toBeNull();
    expect(await seat(shared.id, wsB)).toBeDefined();
    expect(await seat(shared.id, wsA)).toBeUndefined();
    // The IdP still sees its (inactive) user…
    const get = await app.inject({ method: 'GET', url: `/scim/v2/Users/${shared.id}`, headers: auth });
    expect(get.statusCode).toBe(200);
    expect(get.json().active).toBe(false);
    const list = await app.inject({ method: 'GET', url: `/scim/v2/Users?filter=${encodeURIComponent(`userName eq "${shared.email}"`)}`, headers: auth });
    expect(list.json().Resources[0]).toMatchObject({ id: String(shared.id), active: false });
    // …and re-enabling gives the seat back with the role it had.
    const on = await reactivate(shared.id);
    expect(on.statusCode).toBe(200);
    expect(on.json().active).toBe(true);
    expect((await seat(shared.id, wsA))!.role).toBe('admin');
  });

  it('a local (non-SCIM) account in this workspace only is suspended, not deactivated', async () => {
    const local = await localUserIn([wsA, 'member']);
    expect((await deactivate(local.id)).statusCode).toBe(200);
    expect((await userById(local.id))!.deactivatedAt).toBeNull();
    expect(await seat(local.id, wsA)).toBeUndefined();
  });

  it('an account SCIM created here, with no other tenant, is deactivated instance-wide as before', async () => {
    const created = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'fresh@corp.test', externalId: 'okta-1' } });
    expect(created.statusCode).toBe(201);
    const id = Number(created.json().id);
    // Their own personal workspace (alone in it) is not another tenant.
    const [personal] = await db.insert(workspaces).values({ name: 'Mine', slug: 'mine', ownerId: id }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: personal!.id, userId: id, role: 'owner' });
    expect((await deactivate(id)).statusCode).toBe(200);
    expect((await userById(id))!.deactivatedAt).not.toBeNull();
    expect((await userById(id))!.deactivatedByWorkspaceId).toBe(wsA);
  });

  it('a SCIM-created account that another tenant also seated is only suspended', async () => {
    const created = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'both@corp.test' } });
    const id = Number(created.json().id);
    await db.insert(workspaceMembers).values({ workspaceId: wsB, userId: id, role: 'member' });
    expect((await deactivate(id)).statusCode).toBe(200);
    expect((await userById(id))!.deactivatedAt).toBeNull();
    expect(await seat(id, wsB)).toBeDefined();
  });

  it("refuses to strip the workspace owner's own seat", async () => {
    await db.insert(workspaceMembers).values({ workspaceId: wsB, userId: ownerA, role: 'member' });
    const res = await deactivate(ownerA);
    expect(res.statusCode).toBe(403);
    expect(await seat(ownerA, wsA)).toBeDefined();
  });

  it('DELETE of a shared user leaves this workspace and forgets the parked seat', async () => {
    const shared = await localUserIn([wsA, 'member'], [wsB, 'member']);
    await deactivate(shared.id);
    const del = await app.inject({ method: 'DELETE', url: `/scim/v2/Users/${shared.id}`, headers: auth });
    expect(del.statusCode).toBe(200);
    expect((await userById(shared.id))!.deactivatedAt).toBeNull();
    expect(await seat(shared.id, wsB)).toBeDefined();
    expect((await app.inject({ method: 'GET', url: `/scim/v2/Users/${shared.id}`, headers: auth })).statusCode).toBe(404);
  });

  it('a re-provisioning push for a suspended member reinstates the seat', async () => {
    const shared = await localUserIn([wsA, 'member'], [wsB, 'member']);
    await deactivate(shared.id);
    const push = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: shared.email } });
    expect(push.statusCode).toBe(200);
    expect(await seat(shared.id, wsA)).toBeDefined();
  });
});

describe('r694/r695: an IdP removal ends what the user created in the workspace', () => {
  /** A service and a database the user created in workspace A (tagged into it, in its project). */
  async function createdIn(userId: number) {
    const [proj] = await db.insert(projects).values({ name: 'Team', slug: `team-${Math.random()}`, workspaceId: wsA }).returning();
    const [svc] = await db
      .insert(services)
      .values({ name: 'api', slug: `api-${Math.random().toString(36).slice(2)}`, ownerUserId: userId })
      .returning();
    await db.insert(serviceWorkspaces).values({ serviceId: svc!.id, workspaceId: wsA });
    await db.insert(serviceProjects).values({ serviceId: svc!.id, projectId: proj!.id });
    const [database] = await db
      .insert(databases)
      .values({ name: 'pg', slug: `pg-${Math.random().toString(36).slice(2)}`, engine: 'postgres', projectId: proj!.id, ownerUserId: userId, passwordEncrypted: 'x' })
      .returning();
    return { svc: svc!, database: database! };
  }
  const asUser = (id: number) => ({ id, isOperator: false });

  it('a suspended creator keeps no access, and the workspace owner now owns what they made', async () => {
    const creator = await localUserIn([wsA, 'member'], [wsB, 'member']);
    const { svc, database } = await createdIn(creator.id);
    // Seated: the creator is the owner of their own service and database.
    expect(await serviceRole(db, svc, asUser(creator.id))).toBe('owner');
    expect(await databaseRole(db, database, asUser(creator.id))).toBe('owner');

    expect((await deactivate(creator.id)).statusCode).toBe(200);
    expect(await seat(creator.id, wsA)).toBeUndefined();
    // r695: ownership moved to the workspace owner, like an API removal (r097).
    const [after] = await db.select().from(services).where(eq(services.id, svc.id));
    expect(after!.ownerUserId).toBe(ownerA);
    const [dbAfter] = await db.select().from(databases).where(eq(databases.id, database.id));
    expect(dbAfter!.ownerUserId).toBe(ownerA);
    // r694: and even a creator row left behind (an older removal, a path that
    // forgets to re-home) grants nothing without a seat.
    await db.update(services).set({ ownerUserId: creator.id }).where(eq(services.id, svc.id));
    await db.update(databases).set({ ownerUserId: creator.id }).where(eq(databases.id, database.id));
    await expect(loadServiceForUser(db, svc.id, asUser(creator.id))).rejects.toThrow('Service not found');
    expect(await serviceRole(db, { ...svc, ownerUserId: creator.id }, asUser(creator.id))).toBeNull();
    await expect(loadDatabaseForUser(db, database.id, asUser(creator.id))).rejects.toThrow('Database not found');
    expect(await databaseRole(db, { ...database, ownerUserId: creator.id }, asUser(creator.id))).toBeNull();
    expect(await visibleServiceIdSet(db, asUser(creator.id))).not.toContain(svc.id);
    expect(await visibleDatabaseIds(db, asUser(creator.id))).not.toContain(database.id);
  });

  it('SCIM DELETE (leave the workspace) re-homes too', async () => {
    const creator = await localUserIn([wsA, 'member'], [wsB, 'member']);
    const { svc } = await createdIn(creator.id);
    const del = await app.inject({ method: 'DELETE', url: `/scim/v2/Users/${creator.id}`, headers: auth });
    expect(del.statusCode).toBe(200);
    const [after] = await db.select().from(services).where(eq(services.id, svc.id));
    expect(after!.ownerUserId).toBe(ownerA);
  });

  it('F884: an instance-wide DELETE also hands over a service shared with the dead account’s personal workspace', async () => {
    const prov = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'leaver@x.test' } });
    expect(prov.statusCode).toBe(201);
    const uid = Number(prov.json().id);
    const [personal] = await db.insert(workspaces).values({ name: 'Mine', slug: 'mine', ownerId: uid }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: personal!.id, userId: uid, role: 'owner' });
    const { svc } = await createdIn(uid);
    await db.insert(serviceWorkspaces).values({ serviceId: svc.id, workspaceId: personal!.id });

    expect((await app.inject({ method: 'DELETE', url: `/scim/v2/Users/${uid}`, headers: auth })).statusCode).toBe(200);
    expect((await userById(uid))!.deactivatedAt).not.toBeNull();
    // The personal seat of a deactivated account keeps nothing: the team gets the service.
    const [after] = await db.select().from(services).where(eq(services.id, svc.id));
    expect(after!.ownerUserId).toBe(ownerA);
  });

  it('a personal (untagged) service and a database outside every workspace stay their creator’s', async () => {
    const creator = await localUserIn([wsB, 'member']);
    const [svc] = await db.insert(services).values({ name: 'solo', slug: `solo-${Math.random().toString(36).slice(2)}`, ownerUserId: creator.id }).returning();
    const [database] = await db
      .insert(databases)
      .values({ name: 'solo-db', slug: `solo-db-${Math.random().toString(36).slice(2)}`, engine: 'redis', ownerUserId: creator.id, passwordEncrypted: 'x' })
      .returning();
    expect((await loadServiceForUser(db, svc!.id, asUser(creator.id))).id).toBe(svc!.id);
    expect(await serviceRole(db, svc!, asUser(creator.id))).toBe('owner');
    expect((await loadDatabaseForUser(db, database!.id, asUser(creator.id))).id).toBe(database!.id);
    expect(await visibleServiceIdSet(db, asUser(creator.id))).toContain(svc!.id);
    expect(await visibleDatabaseIds(db, asUser(creator.id))).toContain(database!.id);
  });
});

describe('F148/F149: IdP request shapes', () => {
  // F148: Okta deactivates with a path-less replace whose value is an attribute
  // object; the route read `value` itself as the boolean and answered 200 with
  // nothing revoked.
  it('a path-less replace {active:false} deprovisions, {active:true} reactivates', async () => {
    const created = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'okta@corp.test', externalId: 'okta-9' } });
    const id = Number(created.json().id);
    const patch = (value: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/scim/v2/Users/${id}`, headers: auth, payload: { Operations: [{ op: 'replace', value }] } });
    const off = await patch({ active: false });
    expect(off.json().active).toBe(false);
    expect((await userById(id))!.deactivatedAt).not.toBeNull();
    expect((await userById(id))!.tokenVersion).toBe(1);
    expect((await patch({ Active: 'True' })).json().active).toBe(true);
    expect((await userById(id))!.deactivatedAt).toBeNull();
  });

  // F149: an unsupported filter answered every member — an IdP linking
  // Resources[0] of the lookup bound its user to the wrong account.
  it('an unsupported filter is 400 invalidFilter, never "every member"', async () => {
    await localUserIn([wsA, 'member']);
    const list = (filter: string) => app.inject({ method: 'GET', url: `/scim/v2/Users?filter=${encodeURIComponent(filter)}`, headers: auth });
    for (const f of ['externalId eq "nobody"', 'emails.value eq "nobody@x.test"', 'userName sw "x"']) {
      const res = await list(f);
      expect(res.statusCode, f).toBe(400);
      expect(res.json().scimType).toBe('invalidFilter');
    }
    expect((await list('userName eq ""')).json().totalResults).toBe(0);
    expect((await list('userName eq "OWNER-A@x.test"')).json().totalResults).toBe(1);
  });
});

// D6/F1004: a seat goes only to an account that is active once the push is
// applied. Re-activation followed by seating stays legitimate.
describe('F1004: a deactivated account gets no SCIM seat', () => {
  const TOKEN_B = ['scim', 'tenant-b', 'token'].join('_');
  const authB = { authorization: `Bearer ${TOKEN_B}` };
  const push = (email: string) => app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: email } });
  const patchB = (id: number, active: boolean) =>
    app.inject({ method: 'PATCH', url: `/scim/v2/Users/${id}`, headers: authB, payload: { Operations: [{ op: 'replace', path: 'active', value: active }] } });

  it("a re-push cannot reinstate a parked seat while another tenant's deactivation stands; it can once that tenant re-activates", async () => {
    await db.insert(scimTokens).values({ name: 'IdP B', tokenHash: sha256(TOKEN_B), workspaceId: wsB });
    // SCIM-created (no argon2 hash), seated in A and B.
    const [u] = await db.insert(users).values({ email: 'both@x.test', passwordHash: 'scim-random-secret' }).returning();
    await db.insert(workspaceMembers).values([
      { workspaceId: wsA, userId: u!.id, role: 'member' },
      { workspaceId: wsB, userId: u!.id, role: 'member' },
    ]);
    expect((await deactivate(u!.id)).statusCode).toBe(200); // A: suspended (B seat elsewhere)
    expect(await seat(u!.id, wsA)).toBeUndefined();
    expect((await patchB(u!.id, false)).statusCode).toBe(200); // B: its only tenant now → instance-wide
    expect((await userById(u!.id))!.deactivatedByWorkspaceId).toBe(wsB);

    const refused = await push('both@x.test');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toBe('This account was deprovisioned by another workspace');
    expect(await seat(u!.id, wsA)).toBeUndefined();
    expect((await userById(u!.id))!.deactivatedAt).not.toBeNull();

    expect((await patchB(u!.id, true)).statusCode).toBe(200);
    const ok = await push('both@x.test');
    expect([ok.statusCode, ok.json().active]).toEqual([200, true]);
    expect((await seat(u!.id, wsA))!.role).toBe('member');
  });

  it('the deactivating tenant re-activates and seats in one push (unchanged)', async () => {
    const created = await app.inject({ method: 'POST', url: '/scim/v2/Users', headers: auth, payload: { userName: 'gone@x.test' } });
    const id = Number(created.json().id);
    expect((await app.inject({ method: 'DELETE', url: `/scim/v2/Users/${id}`, headers: auth })).statusCode).toBe(200);
    expect((await userById(id))!.deactivatedAt).not.toBeNull();
    expect(await seat(id, wsA)).toBeUndefined();
    const back = await push('gone@x.test');
    expect([back.statusCode, back.json().active]).toEqual([200, true]);
    expect((await seat(id, wsA))!.role).toBe('member');
  });

  it('refuses to reactivate an operator-deactivated instance operator or local ($argon2) account (F2271)', async () => {
    const [op] = await db
      .insert(users)
      .values({ email: 'deactivated-op@x.test', passwordHash: LOCAL_HASH, isInstanceOperator: true, deactivatedAt: new Date(), deactivatedByWorkspaceId: null })
      .returning();
    const [local] = await db
      .insert(users)
      .values({ email: 'deactivated-local@x.test', passwordHash: LOCAL_HASH, isInstanceOperator: false, deactivatedAt: new Date(), deactivatedByWorkspaceId: null })
      .returning();
    await db.insert(workspaceMembers).values([
      { workspaceId: wsA, userId: op!.id, role: 'member' },
      { workspaceId: wsA, userId: local!.id, role: 'member' },
    ]);
    expect((await reactivate(op!.id)).statusCode).toBe(403);
    expect((await reactivate(local!.id)).statusCode).toBe(403);
    expect((await userById(op!.id))!.deactivatedAt).not.toBeNull();
    expect((await userById(local!.id))!.deactivatedAt).not.toBeNull();
  });
});
