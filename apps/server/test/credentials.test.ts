import { afterEach, describe, expect, it } from 'vitest';
import { apiTokens, ciRunners, createDb, runMigrations, scimTokens, servers, services, settings, users, workspaces, type DB } from '@ninedeploy/db';
import { credentialInventory } from '@ninedeploy/schemas';
import { encrypt } from '../src/lib/crypto.js';
import { listCredentials } from '../src/lib/credentialInventory.js';
import { credentialRoutes } from '../src/modules/credentials.js';
import { requiredFineGrainedScope } from '../src/plugins/auth.js';
import { asUser, buildTestApp } from './helpers.js';

/**
 * N16: the inventory of every secret the panel issued, read from a real
 * database (joins, JSON columns and timestamps). Nothing here may ever show
 * a value or a hash: every test that reads the inventory also checks that
 * the secrets it seeded are absent from the answer.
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
    revokedAt: null, ageDays: 40, state: 'active', rotation: 'owner',
  },
  {
    kind: 'api_token', id: 2, name: 'old-ci', owner: member, subject: null, scopes: ['read'],
    createdAt: ago(400, 1).toISOString(), lastUsedAt: null, expiresAt: ago(0, 2).toISOString(),
    revokedAt: null, ageDays: 400, state: 'expired', rotation: 'owner',
  },
  {
    kind: 'scim_token', id: 1, name: 'Okta', owner: null, subject: { id: 1, name: 'Acme', kind: 'workspace' },
    createdAt: ago(100).toISOString(), lastUsedAt: ago(0, 3).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 100, state: 'active', rotation: 'operator',
  },
  {
    kind: 'scim_token', id: 2, name: 'Entra', owner: null, subject: { id: 1, name: 'Acme', kind: 'workspace' },
    createdAt: ago(200).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: ago(10).toISOString(),
    ageDays: 200, state: 'revoked', rotation: 'operator',
  },
  {
    kind: 'ci_runner', id: 1, name: 'linux-1', owner: operator, subject: null,
    createdAt: ago(30).toISOString(), lastUsedAt: ago(0, 0.5).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 30, state: 'active', rotation: 'operator',
  },
  {
    kind: 'node_agent', id: 2, name: 'node-b', owner: null, subject: null,
    createdAt: ago(1).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 1, state: 'pending', rotation: 'operator',
  },
  {
    kind: 'node_agent', id: 1, name: 'node-a', owner: null, subject: null,
    createdAt: ago(5).toISOString(), lastUsedAt: ago(0, 1).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 5, state: 'active', rotation: 'operator',
  },
  {
    kind: 'registry_hook', id: 1, name: 'api', owner: member, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: ago(20).toISOString(), lastUsedAt: ago(0, 2).toISOString(), expiresAt: null, revokedAt: null,
    ageDays: 20, state: 'active', rotation: 'member',
  },
  {
    kind: 'error_ingest', id: 1, name: 'api', owner: null, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: ago(15).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 15, state: 'active', rotation: 'member',
  },
  {
    kind: 'deploy_hook', id: 1, name: 'api', owner: member, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: null, state: 'active', rotation: 'member',
  },
  {
    kind: 'status_badge', id: 1, name: 'api', owner: null, subject: { id: 1, name: 'api', kind: 'service' },
    createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: null, state: 'active', rotation: 'member',
  },
  {
    kind: 'agent_enrolment', id: 0, name: 'Node enrolment', owner: null, subject: null,
    createdAt: ago(3).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null,
    ageDays: 3, state: 'active', rotation: 'operator',
  },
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
    expect(expectSafe(await listCredentials(db, {}, NOW))).toEqual({ credentials: SEEDED, summary: SUMMARY });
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
        createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null, ageDays: null, state: 'active', rotation: 'member',
      },
      {
        kind: 'error_ingest', id: 2, name: 'web', owner: null, subject: { id: 2, name: 'web', kind: 'service' },
        createdAt: ago(2).toISOString(), lastUsedAt: null, expiresAt: null, revokedAt: null, ageDays: 2, state: 'active', rotation: 'member',
      },
    ]);
  });

  it('answers an empty list and zero counts for an instance that issued nothing', async () => {
    const { db } = await realDb();
    expect(await listCredentials(db, {}, NOW)).toEqual({
      credentials: [],
      summary: {
        total: 0, active: 0, expired: 0, revoked: 0, pending: 0,
        byKind: {
          api_token: 0, scim_token: 0, ci_runner: 0, node_agent: 0, registry_hook: 0, error_ingest: 0, deploy_hook: 0, status_badge: 0, agent_enrolment: 0,
        },
      },
    });
  });

  it('is not classified for a fine-grained token, which therefore cannot ask for it', () => {
    expect(requiredFineGrainedScope('/v1/credentials', 'GET')).toBeNull();
    expect(requiredFineGrainedScope('/v1/credentials?kind=api_token', 'GET')).toBeNull();
  });
});

describe('GET /v1/credentials', () => {
  async function app() {
    const handle = await realDb();
    await seed(handle.db, new Date());
    const server = await buildTestApp({ db: handle.db });
    // api.ts mounts every module under /v1.
    await server.register(credentialRoutes, { prefix: '/v1/credentials' });
    return server;
  }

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
