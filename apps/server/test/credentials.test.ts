import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiTokens, auditLog, ciRunners, createDb, runMigrations, scimTokens, servers, services, settings, users, workspaces, type DB } from '@ninedeploy/db';
import { credentialExternal as CredentialExternal, credentialInventory, credentialRevoked } from '@ninedeploy/schemas';
import { encrypt } from '../src/lib/crypto.js';
import { EXTERNAL_GUIDANCE, listCredentials } from '../src/lib/credentialInventory.js';
import { revokeCredential } from '../src/lib/credentialRevoke.js';
import { getEnrolmentToken } from '../src/lib/enrolment.js';
import { credentialRoutes } from '../src/modules/credentials.js';
import { requiredFineGrainedScope } from '../src/plugins/auth.js';
import { asUser, buildTestApp } from './helpers.js';

/**
 * N16: the inventory of every secret the panel issued, and withdrawing one,
 * read from a real database (joins, JSON columns and timestamps). Nothing
 * here may ever show a value or a hash: every test that reads the inventory
 * also checks that the secrets it seeded are absent from the answer.
 */

const DAY = 86400000;
/** The library takes the time it measures age from; the route reads the clock, so its seed is relative to now. */
const NOW = new Date('2026-12-14T12:00:00Z');
const agoFrom =
  (base: Date) =>
  (days: number, hours = 0) =>
    new Date(base.getTime() - days * DAY - hours * 3600000);
const ago = agoFrom(NOW);
const hex = (c: string) => c.repeat(64);

/** Every secret the seed stores, in the form the tables hold it. */
const SECRET = {
  apiHash: hex('1'),
  scimHash: hex('2'),
  runnerHash: hex('3'),
  node: 'enc:v1:node-agent-secret',
  registryHash: hex('4'),
  ingestHash: hex('5'),
  deployHook: 'deploy-hook-secret-token',
  badge: 'badge-secret-token',
  // Stored encrypted, as the panel stores it; the ciphertext joins this list in the seed.
  enrolment: 'the-enrolment-secret',
};

/** Every form of a seeded secret (the enrolment's ciphertext too): none may appear in an answer. */
const LEAKS: string[] = Object.values(SECRET);

const connections: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const c of connections.splice(0)) c.close();
});

async function realDb() {
  const connection = createDb({ url: 'file::memory:' });
  await connection.ready;
  await runMigrations(connection.db);
  const handle = { db: connection.db, close: () => connection.client!.close() };
  connections.push(handle);
  return handle;
}

async function seed(db: DB, base: Date = NOW) {
  const ago = agoFrom(base);
  await db.insert(users).values([
    { id: 1, email: 'operator@example.test', passwordHash: 'x', isInstanceOperator: true },
    { id: 2, email: 'member@example.test', passwordHash: 'x' },
  ]);
  await db.insert(workspaces).values({ id: 1, name: 'Acme', slug: 'acme', ownerId: 1 });
  await db.insert(services).values([
    {
      id: 1,
      name: 'api',
      slug: 'api',
      ownerUserId: 2,
      deployHookToken: SECRET.deployHook,
      deployHookUserId: 2,
      deployHookOperator: false,
      badgeToken: SECRET.badge,
    },
    { id: 2, name: 'web', slug: 'web', ownerUserId: 1 },
  ]);
  await db.insert(apiTokens).values([
    {
      id: 1,
      userId: 2,
      name: 'prometheus',
      hash: SECRET.apiHash,
      scopes: ['nd://scope/read/metrics'],
      createdAt: ago(40, 1),
      lastUsedAt: ago(0, 1),
      expiresAt: new Date(base.getTime() + 10 * DAY),
    },
    { id: 2, userId: 2, name: 'old-ci', hash: hex('9'), scopes: ['read'], createdAt: ago(400, 1), expiresAt: ago(0, 2) },
  ]);
  await db.insert(scimTokens).values([
    { id: 1, name: 'Okta', tokenHash: SECRET.scimHash, workspaceId: 1, createdAt: ago(100), lastUsedAt: ago(0, 3) },
    { id: 2, name: 'Entra', tokenHash: hex('8'), workspaceId: 1, createdAt: ago(200), revokedAt: ago(10) },
  ]);
  await db.insert(ciRunners).values({
    id: 1,
    name: 'linux-1',
    tokenHash: SECRET.runnerHash,
    labels: ['linux'],
    createdBy: 1,
    createdAt: ago(30),
    lastSeenAt: ago(0, 0.5),
  });
  await db.insert(servers).values([
    { id: 1, name: 'node-a', host: '10.0.0.5', tokenEncrypted: SECRET.node, status: 'online', createdAt: ago(5), lastSeenAt: ago(0, 1) },
    { id: 2, name: 'node-b', host: '10.0.0.6', tokenEncrypted: 'enc:v1:other', status: 'pending', createdAt: ago(1) },
  ]);
  const enrolment = encrypt(SECRET.enrolment);
  LEAKS.push(enrolment);
  await db.insert(settings).values([
    {
      key: 'registry_hook:1',
      value: { tokenSha256: SECRET.registryHash, userId: 2, operator: false, createdAt: ago(20).toISOString(), lastPushAt: ago(0, 2).toISOString() },
    },
    { key: 'error_ingest:1', value: { keyHash: SECRET.ingestHash, createdAt: ago(15).toISOString() } },
    { key: 'agent_enrolment_token', value: enrolment, updatedAt: ago(3) },
  ]);
}

const operator = { id: 1, email: 'operator@example.test' };
const member = { id: 2, email: 'member@example.test' };

/** The whole seeded inventory, in the order the route answers it. */
const SEEDED = [
  {
    kind: 'api_token', id: 1, name: 'prometheus', owner: member, subject: null, scopes: ['nd://scope/read/metrics'],
    createdAt: ago(40, 1).toISOString(), lastUsedAt: ago(0, 1).toISOString(), expiresAt: new Date(NOW.getTime() + 10 * DAY).toISOString(),
    revokedAt: null, ageDays: 40, state: 'active', rotation: 'owner', revocable: true,
  },
  {
    kind: 'api_token', id: 2, name: 'old-ci', owner: member, subject: null, scopes: ['read'],
    createdAt: ago(400, 1).toISOString(), lastUsedAt: null, expiresAt: ago(0, 2).toISOString(),
    revokedAt: null, ageDays: 400, state: 'expired', rotation: 'owner', revocable: true,
  },
  {
    kind: 'scim_token', id: 1, name: 'Okta', owner: null, subject: { id: 1, name: 'Acme', kind: 'workspace' },
    createdAt: ago(100).toISOString(), lastUsedAt: ago(0, 3).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 100, state: 'active', rotation: 'operator', revocable: true,
  },
  {
    kind: 'scim_token', id: 2, name: 'Entra', owner: null, subject: { id: 1, name: 'Acme', kind: 'workspace' },
    createdAt: ago(200).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: ago(10).toISOString(),
    ageDays: 200, state: 'revoked', rotation: 'operator', revocable: false,
  },
  {
    kind: 'ci_runner', id: 1, name: 'linux-1', owner: operator, subject: null,
    createdAt: ago(30).toISOString(), lastUsedAt: ago(0, 0.5).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 30, state: 'active', rotation: 'operator', revocable: true,
  },
  {
    kind: 'node_agent', id: 2, name: 'node-b', owner: null, subject: null,
    createdAt: ago(1).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 1, state: 'pending', rotation: 'operator', revocable: false,
  },
  {
    kind: 'node_agent', id: 1, name: 'node-a', owner: null, subject: null,
    createdAt: ago(5).toISOString(), lastUsedAt: ago(0, 1).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 5, state: 'active', rotation: 'operator', revocable: false,
  },
  {
    kind: 'registry_hook', id: 1, name: 'api', owner: member, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: ago(20).toISOString(), lastUsedAt: ago(0, 2).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 20, state: 'active', rotation: 'member', revocable: true,
  },
  {
    kind: 'error_ingest', id: 1, name: 'api', owner: null, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: ago(15).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 15, state: 'active', rotation: 'member', revocable: true,
  },
  {
    kind: 'deploy_hook', id: 1, name: 'api', owner: member, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: null, state: 'active', rotation: 'member', revocable: true,
  },
  {
    kind: 'status_badge', id: 1, name: 'api', owner: null, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: null, state: 'active', rotation: 'member', revocable: true,
  },
  {
    kind: 'agent_enrolment', id: 0, name: 'Node enrolment', owner: null, subject: null,
    createdAt: ago(3).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 3, state: 'active', rotation: 'operator', revocable: true,
  },
];

const EXTERNAL: CredentialExternal[] = [
  { id: 'docker_registry_login', title: "The hosts' Docker registry login", lives: 'the daemon store', rotation: 'docker login again.', caveat: 'pulls fail until rotated.' },
];
const SUMMARY = {
  total: 12,
  active: 9,
  expired: 1,
  revoked: 1,
  pending: 1,
  byKind: {
    api_token: 2,
    scim_token: 2,
    ci_runner: 1,
    node_agent: 2,
    registry_hook: 1,
    error_ingest: 1,
    deploy_hook: 1,
    status_badge: 1,
    agent_enrolment: 1,
  },
};

/** The answer matches its schema, and carries none of the seeded secrets. */
function expectSafe(answer: unknown) {
  const parsed = credentialInventory.parse(answer);
  const text = JSON.stringify(parsed);
  for (const value of LEAKS) expect(text, `the answer carries ${value.slice(0, 12)}…`).not.toContain(value);
  return parsed;
}

describe('credential inventory', () => {
  it('lists every kind the panel issued with its owner, age, last use and state', async () => {
    const { db } = await realDb();
    await seed(db);
    expect(expectSafe(await listCredentials(db, {}, NOW))).toEqual({ credentials: SEEDED, summary: SUMMARY, external: EXTERNAL_GUIDANCE });
  });

  it('orders by kind, then newest first, and by id when two were made together', async () => {
    const { db } = await realDb();
    await seed(db);
    await db.insert(apiTokens).values([
      { id: 3, userId: 1, name: 'twin-b', hash: hex('6'), createdAt: ago(40, 1) },
      { id: 4, userId: 1, name: 'twin-a', hash: hex('7'), createdAt: ago(40, 1) },
    ]);
    const { credentials, summary } = expectSafe(await listCredentials(db, {}, NOW));
    expect(credentials.slice(0, 4).map((c) => `${c.id}:${c.name}`)).toEqual(['4:twin-a', '3:twin-b', '1:prometheus', '2:old-ci']);
    expect(summary.total).toBe(14);
    expect(summary.byKind.api_token).toBe(4);
    expect(summary.active).toBe(11);
  });

  it('narrows the list by kind and state, and still counts the whole inventory', async () => {
    const { db } = await realDb();
    await seed(db);
    const api = expectSafe(await listCredentials(db, { kind: 'api_token' }, NOW));
    expect(api.credentials.map((c) => c.name)).toEqual(['prometheus', 'old-ci']);
    const live = expectSafe(await listCredentials(db, { state: 'active' }, NOW));
    expect(live.credentials.map((c) => c.kind)).toEqual([
      'api_token', 'scim_token', 'ci_runner', 'node_agent', 'registry_hook', 'error_ingest', 'deploy_hook', 'status_badge', 'agent_enrolment',
    ]);
    const both = expectSafe(await listCredentials(db, { kind: 'api_token', state: 'expired' }, NOW));
    expect(both.credentials.map((c) => c.name)).toEqual(['old-ci']);
    expect(both.summary).toEqual(SUMMARY);
    expect(live.summary).toEqual(SUMMARY);
    expect(api.summary).toEqual(SUMMARY);
  });

  // The first is what an operator leaves when they turn enrolment off; the second is what a lost key leaves.
  it.each(['', 'v9:AAAA:BBBB:CCCC'])(
    'leaves out what cannot work (enrolment stored as %j): a row outside its shape, a secret whose service is gone, an enrolment the announce route refuses',
    async (stored) => {
      const { db } = await realDb();
      await db.insert(users).values({ id: 1, email: 'operator@example.test', passwordHash: 'x' });
      await db.insert(services).values({ id: 2, name: 'web', slug: 'web', ownerUserId: 1 });
      await db.insert(settings).values([
        { key: 'registry_hook:2', value: { tokenSha256: 'not-a-hash', userId: 1 } },
        { key: 'registry_hook:999', value: { tokenSha256: hex('a'), userId: 1, operator: true, createdAt: ago(1).toISOString() } },
        { key: 'error_ingest:999', value: { keyHash: hex('b'), createdAt: ago(1).toISOString() } },
        { key: 'registry_hook:web', value: { tokenSha256: hex('c'), userId: 1, operator: false, createdAt: ago(1).toISOString() } },
        { key: 'registry_hook:0', value: { tokenSha256: hex('d'), userId: 1, operator: false, createdAt: ago(1).toISOString() } },
        { key: 'agent_enrolment_token', value: stored },
      ]);
      const answer = expectSafe(await listCredentials(db, {}, NOW));
      expect(answer.credentials).toEqual([]);
      expect(answer.summary.total).toBe(0);
    },
  );

  it('reads a secret whose maker is gone without an owner, and one an older panel stored as JSON text', async () => {
    const { db } = await realDb();
    await db.insert(users).values({ id: 1, email: 'operator@example.test', passwordHash: 'x' });
    await db.insert(services).values({ id: 2, name: 'web', slug: 'web', ownerUserId: 1 });
    const ingest = { keyHash: hex('b'), createdAt: ago(2).toISOString() };
    await db.insert(settings).values([
      // No `createdAt` on this one: an older panel did not write it.
      { key: 'registry_hook:2', value: { tokenSha256: hex('a'), userId: 999, operator: false, lastPushAt: null } },
      { key: 'error_ingest:2', value: JSON.stringify(ingest) },
    ]);
    const { credentials } = expectSafe(await listCredentials(db, {}, NOW));
    expect(credentials).toEqual([
      {
        kind: 'registry_hook', id: 2, name: 'web', owner: null, subject: { id: 2, name: 'web', kind: 'service' },
        createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null, ageDays: null, state: 'active', rotation: 'member', revocable: true,
      },
      {
        kind: 'error_ingest', id: 2, name: 'web', owner: null, subject: { id: 2, name: 'web', kind: 'service' },
        createdAt: ago(2).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null, ageDays: 2, state: 'active', rotation: 'member', revocable: true,
      },
    ]);
  });

  it('answers an empty list and zero counts for an instance that issued nothing', async () => {
    const { db } = await realDb();
    expect(await listCredentials(db, {}, NOW)).toEqual({
      credentials: [],
      external: EXTERNAL_GUIDANCE,

      summary: {
        total: 0, active: 0, expired: 0, revoked: 0, pending: 0,
        byKind: {
          api_token: 0, scim_token: 0, ci_runner: 0, node_agent: 0, registry_hook: 0, error_ingest: 0, deploy_hook: 0, status_badge: 0, agent_enrolment: 0,
        },
      },
    });
  });

  it('is not classified for a fine-grained token, which therefore can neither list nor withdraw', () => {
    expect(requiredFineGrainedScope('/v1/credentials', 'GET')).toBeNull();
    expect(requiredFineGrainedScope('/v1/credentials?kind=api_token', 'GET')).toBeNull();
    expect(requiredFineGrainedScope('/v1/credentials/api_token/1', 'DELETE')).toBeNull();
  });
});

describe('withdrawing a credential', () => {
  it('withdraws the API token of another member: the row is gone and the answer names it', async () => {
    const { db } = await realDb();
    await seed(db);
    expect(await revokeCredential(db, 'api_token', 1, NOW)).toEqual({ kind: 'api_token', id: 1, name: 'prometheus', ownerId: 2, subjectId: null });
    expect((await db.select().from(apiTokens)).map((t) => t.name)).toEqual(['old-ci']);
    // An expired one goes the same way: there is nothing left to keep.
    expect(await revokeCredential(db, 'api_token', 2, NOW)).toMatchObject({ name: 'old-ci' });
    expect(await db.select().from(apiTokens)).toEqual([]);
  });

  it('marks a SCIM token revoked, and refuses a second withdrawal', async () => {
    const { db } = await realDb();
    await seed(db);
    expect(await revokeCredential(db, 'scim_token', 1, NOW)).toMatchObject({ name: 'Okta', ownerId: null, subjectId: 1 });
    const { credentials } = expectSafe(await listCredentials(db, { kind: 'scim_token' }, NOW));
    // Newest first, as the inventory always answers.
    expect(credentials.map((c) => [c.id, c.state, c.revocable])).toEqual([
      [1, 'revoked', false],
      [2, 'revoked', false],
    ]);
    expect(credentials[0].revokedAt).toBe(NOW.toISOString());
    await expect(revokeCredential(db, 'scim_token', 1, NOW)).rejects.toMatchObject({ statusCode: 409, code: 'credential_already_revoked' });
  });

  it('revokes a CI runner as its own page does', async () => {
    const { db } = await realDb();
    await seed(db);
    await revokeCredential(db, 'ci_runner', 1, NOW);
    const [row] = await db.select().from(ciRunners);
    expect(row.revokedAt?.toISOString()).toBe(NOW.toISOString());
    await expect(revokeCredential(db, 'ci_runner', 1, NOW)).rejects.toMatchObject({ statusCode: 409, code: 'credential_already_revoked' });
  });

  it("removes a service's webhook and ingest key and turns its hook and badge off, without touching the service", async () => {
    const { db } = await realDb();
    await seed(db);
    for (const kind of ['registry_hook', 'error_ingest', 'deploy_hook', 'status_badge'] as const) {
      expect(await revokeCredential(db, kind, 1, NOW)).toMatchObject({ kind, id: 1, name: 'api', subjectId: 1 });
    }
    // The service is its member's as before; the deploy hook keeps neither a token nor the identity it had.
    const [svc] = await db.select().from(services).where(eq(services.id, 1));
    expect(svc).toMatchObject({ name: 'api', ownerUserId: 2, deployHookToken: null, deployHookUserId: null, deployHookOperator: false, badgeToken: null });
    expect((await db.select().from(settings)).map((s) => s.key)).toEqual(['agent_enrolment_token']);
    const after = expectSafe(await listCredentials(db, {}, NOW));
    expect(after.credentials.map((c) => c.kind)).toEqual([
      'api_token', 'api_token', 'scim_token', 'scim_token', 'ci_runner', 'node_agent', 'node_agent', 'agent_enrolment',
    ]);
  });

  it('clears the node enrolment secret, so no node can announce itself until an operator makes one', async () => {
    const { db } = await realDb();
    await seed(db);
    expect(await revokeCredential(db, 'agent_enrolment', 0, NOW)).toEqual({
      kind: 'agent_enrolment', id: 0, name: 'Node enrolment', ownerId: null, subjectId: null,
    });
    expect(await getEnrolmentToken(db)).toBeNull();
    // With nothing configured there is no credential left to withdraw.
    await expect(revokeCredential(db, 'agent_enrolment', 0, NOW)).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each([1, 2])("does not withdraw node %i's secret: it leaves with its node", async (id) => {
    const { db } = await realDb();
    await seed(db);
    await expect(revokeCredential(db, 'node_agent', id, NOW)).rejects.toMatchObject({ statusCode: 409, code: 'credential_not_revocable' });
    expect((await db.select().from(servers)).map((s) => s.id)).toEqual([1, 2]);
  });

  it('answers not found for what the inventory does not list, and leaves the row as it found it', async () => {
    const { db } = await realDb();
    await seed(db);
    const unknown = [
      ['api_token', 999], ['scim_token', 999], ['ci_runner', 999],
      ['registry_hook', 2], ['registry_hook', 999], ['error_ingest', 999], ['deploy_hook', 2], ['status_badge', 2],
    ] as const;
    for (const [kind, id] of unknown) {
      await expect(revokeCredential(db, kind, id, NOW), `${kind} ${id}`).rejects.toMatchObject({ statusCode: 404 });
    }
    // A webhook row outside its shape is no working credential: it is neither listed nor withdrawn.
    await db.insert(settings).values({ key: 'registry_hook:2', value: { tokenSha256: 'not-a-hash', userId: 2 } });
    await expect(revokeCredential(db, 'registry_hook', 2, NOW)).rejects.toMatchObject({ statusCode: 404 });
    // Nor is a row keyed by no id, or one whose value is only text: they too stay as they were found.
    await db.insert(settings).values([
      { key: 'registry_hook:0', value: { tokenSha256: hex('a'), userId: 1, operator: false, lastPushAt: null } },
      { key: 'error_ingest:2', value: 'not json' },
    ]);
    for (const [kind, id] of [['registry_hook', 0], ['error_ingest', 2]] as const) {
      expect(expectSafe(await listCredentials(db, { kind }, NOW)).credentials.map((c) => c.id), `${kind} ${id}`).not.toContain(id);
      await expect(revokeCredential(db, kind, id, NOW), `${kind} ${id}`).rejects.toMatchObject({ statusCode: 404 });
    }
    expect((await db.select().from(settings)).map((s) => s.key).sort()).toEqual([
      'agent_enrolment_token', 'error_ingest:1', 'error_ingest:2', 'registry_hook:0', 'registry_hook:1', 'registry_hook:2',
    ]);
    expect(await db.select().from(apiTokens)).toHaveLength(2);
  });
});

describe('DELETE /v1/credentials/:kind/:id', () => {
  it('withdraws for an operator and answers the fact and the time, never a value', async () => {
    const server = await app();
    const res = await server.inject({ method: 'DELETE', url: '/v1/credentials/api_token/1', headers: asUser(1) });
    expect(res.statusCode).toBe(200);
    const answer = credentialRevoked.parse(res.json());
    expect(answer).toMatchObject({ kind: 'api_token', id: 1, name: 'prometheus', state: 'revoked' });
    expect(JSON.stringify(answer)).not.toContain(SECRET.apiHash);
    const after = await server.inject({ url: '/v1/credentials?kind=api_token', headers: asUser(1) });
    expect(expectSafe(after.json()).credentials.map((c) => c.name)).toEqual(['old-ci']);
  });

  it('writes an audit entry that names the credential and its owner, and no value', async () => {
    const handle = await realDb();
    await seed(handle.db, new Date());
    const server = await buildTestApp({ db: handle.db });
    await server.register(credentialRoutes, { prefix: '/v1/credentials' });
    expect((await server.inject({ method: 'DELETE', url: '/v1/credentials/registry_hook/1', headers: asUser(1) })).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await handle.db.select().from(auditLog)).toHaveLength(1));
    const [entry] = await handle.db.select().from(auditLog);
    expect(entry).toMatchObject({ userId: 1, action: 'credential.revoked', entity: 'api', meta: { kind: 'registry_hook', id: 1, ownerId: 2, subjectId: 1 } });
    for (const value of LEAKS) expect(JSON.stringify(entry), `the audit entry carries ${value.slice(0, 12)}…`).not.toContain(value);
  });

  it('refuses a member, a signed-out caller and a token that is not an operator', async () => {
    const server = await app();
    const url = '/v1/credentials/api_token/1';
    expect((await server.inject({ method: 'DELETE', url })).statusCode).toBe(401);
    expect((await server.inject({ method: 'DELETE', url, headers: asUser({ id: 2, isOperator: false }) })).statusCode).toBe(403);
    const scoped = { 'x-test-user': '1', 'x-test-operator': 'false', 'x-test-token-scopes': 'operator' };
    expect((await server.inject({ method: 'DELETE', url, headers: scoped })).statusCode).toBe(403);
    // Nothing was withdrawn behind a refusal.
    expect(expectSafe((await server.inject({ url: '/v1/credentials?kind=api_token', headers: asUser(1) })).json()).credentials).toHaveLength(2);
  });

  it('refuses a kind or an id it does not know', async () => {
    const server = await app();
    for (const tail of ['nope/1', 'api_token/abc', 'api_token/-1', 'api_token/1.5', 'api_token/']) {
      const res = await server.inject({ method: 'DELETE', url: `/v1/credentials/${tail}`, headers: asUser(1) });
      expect(res.statusCode, tail).toBe(400);
      expect(res.json().error.code, tail).toBe('validation_error');
    }
  });

  it('answers not found for what is not listed, and a conflict for what cannot be withdrawn or already is', async () => {
    const server = await app();
    const node = await server.inject({ method: 'DELETE', url: '/v1/credentials/node_agent/1', headers: asUser(1) });
    expect(node.statusCode).toBe(409);
    expect(node.json().error.code).toBe('credential_not_revocable');
    const unknown = await server.inject({ method: 'DELETE', url: '/v1/credentials/api_token/999', headers: asUser(1) });
    expect(unknown.statusCode).toBe(404);
    const gone = await server.inject({ method: 'DELETE', url: '/v1/credentials/scim_token/2', headers: asUser(1) });
    expect(gone.statusCode).toBe(409);
    expect(gone.json().error.code).toBe('credential_already_revoked');
  });
});

/** An app with the seeded inventory; the routes read the clock, so this seed is relative to now. */
async function app() {
  const handle = await realDb();
  await seed(handle.db, new Date());
  const server = await buildTestApp({ db: handle.db });
  // api.ts mounts every module under /v1.
  await server.register(credentialRoutes, { prefix: '/v1/credentials' });
  return server;
}

describe('GET /v1/credentials', () => {
  it('answers an operator the inventory, and matches what the library answers', async () => {
    const server = await app();
    const res = await server.inject({ url: '/v1/credentials', headers: asUser(1) });
    expect(res.statusCode).toBe(200);
    const answer = expectSafe(res.json());
    expect(answer.summary).toEqual(SUMMARY);
    expect(answer.credentials.map((c) => `${c.kind}:${c.id}`)).toEqual(SEEDED.map((c) => `${c.kind}:${c.id}`));
  });

  it('refuses a member, a signed-out caller and a token that is not an operator', async () => {
    const server = await app();
    expect((await server.inject({ url: '/v1/credentials' })).statusCode).toBe(401);
    expect((await server.inject({ url: '/v1/credentials', headers: asUser({ id: 2, isOperator: false }) })).statusCode).toBe(403);
    const scoped = { 'x-test-user': '1', 'x-test-operator': 'false', 'x-test-token-scopes': 'read' };
    expect((await server.inject({ url: '/v1/credentials', headers: scoped })).statusCode).toBe(403);
  });

  it('takes kind and state from the query', async () => {
    const server = await app();
    const live = expectSafe((await server.inject({ url: '/v1/credentials?kind=api_token&state=active', headers: asUser(1) })).json());
    expect(live.credentials.map((c) => c.name)).toEqual(['prometheus']);
    expect(live.summary).toEqual(SUMMARY);
    const nodes = expectSafe((await server.inject({ url: '/v1/credentials?kind=node_agent', headers: asUser(1) })).json());
    expect(nodes.credentials.map((c) => c.state)).toEqual(['pending', 'active']);
  });

  it('refuses a filter it does not know', async () => {
    const server = await app();
    for (const query of ['kind=nope', 'state=gone', 'kind=api_token&state=']) {
      const res = await server.inject({ url: `/v1/credentials?${query}`, headers: asUser(1) });
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code, query).toBe('validation_error');
    }
  });
});
