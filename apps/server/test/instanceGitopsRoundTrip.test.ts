/**
 * N14: instance GitOps through the REAL routes. The stand-ins of the other
 * GitOps files record what apply would ask; here the ordinary API answers, so
 * the whole way is proved: an instance built through the API, exported, and
 * applied from that file into an empty instance — the plan first, then the
 * steps, then a second apply that has nothing left to do; what the plan refuses
 * in advance stays unmade; an alias the file changes is reattached.
 *
 * Only the database engine is a stand-in (no server is started); no Docker is
 * asked anything (the retained-volume probe of a new service's slug is a no-op).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { databaseAttachments, databases, users, workspaces, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const engineMocks = vi.hoisted(() => ({
  startDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => {
    log('started');
  }),
  volumeExists: vi.fn(async (_name: string) => false),
}));
vi.mock('../src/engine/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/engine/database.js')>();
  return { ...actual, startDatabase: engineMocks.startDatabase, volumeExists: engineMocks.volumeExists };
});
vi.mock('../src/lib/retainedSlugVolume.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/retainedSlugVolume.js')>();
  return { ...actual, assertSlugVolumeNotRetained: vi.fn(async () => undefined) };
});

const { buildTestApp } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');
const { instanceGitopsRoutes } = await import('../src/modules/instanceGitops.js');
const { projectRoutes } = await import('../src/modules/projects.js');
const { servicesRoutes } = await import('../src/modules/services.js');
const { domainsRoutes } = await import('../src/modules/domains.js');
const { databasesRoutes, attachmentRoutes } = await import('../src/modules/databases.js');
const { accessGrantRoutes } = await import('../src/modules/accessGrants.js');

const open: DB[] = [];
afterAll(async () => {
  for (const db of open) await closeMigratedDb(db);
});

const seed = async (db: DB) => {
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true },
    { id: 2, email: 'bob@example.com', passwordHash: 'x' },
  ] as never);
  await db.insert(workspaces).values({ id: 1, name: 'Main', slug: 'main', ownerId: 1 } as never);
};

/** The ordinary routes under /v1, and GitOps reading its file from the given "repository". */
async function app(db: DB, file: string | null) {
  const a = await buildTestApp({ db });
  // Applying calls the routes as the caller, forwarding their cookie; the test
  // app authenticates by header, so the header comes from the cookie.
  const authenticate = a.authenticate;
  a.authenticate = async (req, reply) => {
    const who = /(?:^|;\s*)nd-roundtrip=(\d+)/.exec(String(req.headers['cookie'] ?? ''));
    if (who) {
      req.headers['x-test-user'] = who[1]!;
      req.headers['x-test-operator'] = 'true';
    }
    return authenticate(req, reply);
  };
  for (const [routes, prefix] of [
    [projectRoutes, '/v1/projects'],
    [servicesRoutes, '/v1/services'],
    [domainsRoutes, '/v1/services'],
    [databasesRoutes, '/v1/databases'],
    [attachmentRoutes, '/v1/services'],
    [accessGrantRoutes, '/v1/workspaces'],
  ] as const) {
    await a.register(routes, { prefix });
  }
  await a.register(
    instanceGitopsRoutes({
      checkout: vi.fn(async (_url: string, _branch: string, _sha: string | undefined, dir: string) => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        if (file !== null) writeFileSync(path.join(dir, 'ninedeploy-instance.yaml'), file);
        return 'abc1234def';
      }),
    }),
    { prefix: '/v1/gitops' },
  );
  return a;
}

type App = Awaited<ReturnType<typeof app>>;
const OP = { cookie: 'nd-roundtrip=1' };
const call = async (a: App, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', url: string, payload?: object) => {
  const res = await a.inject({ method, url: `/v1${url}`, headers: OP, ...(payload ? { payload } : {}) });
  const body = res.statusCode >= 400 ? res.json() : undefined;
  expect(body === undefined ? res.statusCode : 0, `${method} ${url}: ${JSON.stringify(body)}`).toBe(res.statusCode);
  return res.statusCode === 204 ? undefined : res.json();
};

/** A step as one line: what happened to it. */
const line = (s: { item: string; ok?: boolean; error?: string; refusal?: string }) => `${s.ok === false ? '✗' : '→'} ${s.item}${s.error ? ` — ${s.error}` : s.refusal ? ` — ${s.refusal}` : ''}`;

it('N14: an instance built through the API, exported, is planned and applied into an empty one, and a second apply has nothing to do', async () => {
  // ── Instance A, built through the ordinary routes.
  const dbA = await migratedDb();
  open.push(dbA);
  await seed(dbA);
  const a = await app(dbA, null);
  await call(a, 'POST', '/projects', { name: 'Shop', slug: 'shop', description: 'the shop', workspaceId: 1 });
  await call(a, 'POST', '/services', { name: 'api', slug: 'api', type: 'docker', tagProjectIds: [1], image: 'nginx:1.27', port: 3000 });
  await call(a, 'POST', '/services', { name: 'web', slug: 'web', type: 'docker', tagProjectIds: [1], repoUrl: 'https://github.com/acme/web', branch: 'main' });
  await call(a, 'POST', '/services/1/domains', { hostname: 'api.example.com' });
  await call(a, 'POST', '/workspaces/1/access-grants', { email: 'bob@example.com', projectId: 1, role: 'admin' });
  await call(a, 'POST', '/databases', { name: 'orders', engine: 'postgres', version: '17', projectId: 1, extensions: ['pgvector'] });
  await call(a, 'POST', '/services/1/attachments', { databaseId: 1, envAlias: 'DATABASE_URL' });
  const { file } = (await call(a, 'GET', '/gitops/export?format=json')) as { file: string };
  // What the export carries: the database with what it was made with, and the attachment.
  expect(file).toContain('slug: orders');
  // With pgvector the panel runs the engine's `vector` release, whatever version was asked: the row says so, and so does the file.
  expect(file).toContain('version: vector');
  expect(file).toContain('- pgvector');
  expect(file).toContain('alias: DATABASE_URL');
  expect(file).not.toContain('password');
  await a.close();

  // ── Instance B, empty; its GitOps reads A's export.
  const dbB = await migratedDb();
  open.push(dbB);
  await seed(dbB);
  const b = await app(dbB, file);
  await call(b, 'PUT', '/gitops', { enabled: true, repoUrl: 'https://github.com/acme/instance' });
  engineMocks.startDatabase.mockClear();

  // The plan: seven steps, none refused, and nothing made.
  const plan = (await call(b, 'POST', '/gitops/plan')) as { steps: Array<{ item: string; ok?: boolean; refusal?: string }>; check: { drift: unknown[] } };
  expect(plan.steps.map(line)).toEqual([
    '→ create project shop',
    '→ create service shop/api',
    '→ create service shop/web',
    '→ add domain api.example.com to shop/api',
    '→ grant bob@example.com admin on shop',
    '→ create database shop/orders',
    '→ attach orders to shop/api as DATABASE_URL',
  ]);
  expect(plan.check.drift).toHaveLength(7);
  expect(await dbB.query.projects.findMany()).toEqual([]);
  expect(await dbB.query.databases.findMany()).toEqual([]);
  expect(engineMocks.startDatabase).not.toHaveBeenCalled();

  // Applying runs exactly the plan.
  const applied = (await call(b, 'POST', '/gitops/apply')) as { steps: Array<Parameters<typeof line>[0]>; check: { drift: unknown[] } };
  expect(applied.steps.map(line)).toEqual(plan.steps.map(line));
  expect(applied.steps.every((s) => s.ok)).toBe(true);
  expect(applied.check.drift).toEqual([]);
  expect(engineMocks.startDatabase).toHaveBeenCalledTimes(1);
  const db = await dbB.query.databases.findFirst({ where: (d, { eq }) => eq(d.slug, 'orders') });
  expect(db).toMatchObject({ engine: 'postgres', version: 'vector', extensions: ['pgvector'], status: 'running' });
  const att = await dbB.query.databaseAttachments.findMany();
  expect(att).toHaveLength(1);
  expect(att[0]).toMatchObject({ databaseId: db!.id, envAlias: 'DATABASE_URL' });

  // The second apply is a no-op, and B exports the file it was made from.
  const again = (await call(b, 'POST', '/gitops/apply')) as { steps: unknown[]; check: { drift: unknown[] } };
  expect(again.steps).toEqual([]);
  expect(again.check.drift).toEqual([]);
  expect(engineMocks.startDatabase).toHaveBeenCalledTimes(1);
  expect(((await call(b, 'GET', '/gitops/export?format=json')) as { file: string }).file).toBe(file);
  await b.close();
});

it('N14: what the plan refuses in advance stays unmade; the rest is applied, and a changed alias reattaches', async () => {
  const db = await migratedDb();
  open.push(db);
  await seed(db);
  const b = await app(db, 'version: "1"\nprojects: []\n');
  await call(b, 'PUT', '/gitops', { enabled: true, repoUrl: 'https://github.com/acme/instance' });
  await call(b, 'POST', '/projects', { name: 'Shop', slug: 'shop', workspaceId: 1 });
  await call(b, 'POST', '/services', { name: 'api', slug: 'api', type: 'docker', tagProjectIds: [1], image: 'nginx:1.27' });
  await call(b, 'POST', '/databases', { name: 'orders', engine: 'postgres', version: '17', projectId: 1 });
  await call(b, 'POST', '/services/1/attachments', { databaseId: 1, envAlias: 'DB_URL' });
  await b.close();

  const file = `version: "1"
projects:
  - slug: shop
    name: Shop
    databases:
      - { slug: orders, engine: mysql }
      - { slug: cache, engine: redis, node: edge-9 }
      - { slug: sessions, engine: valkey }
    services:
      - slug: api
        databases:
          - { slug: orders, alias: DATABASE_URL }
          - sessions
    grants: []
`;
  const c = await app(db, file);
  engineMocks.startDatabase.mockClear();
  const plan = (await call(c, 'POST', '/gitops/plan')) as { steps: Array<Parameters<typeof line>[0]> };
  expect(plan.steps.map(line)).toEqual([
    '✗ database shop/orders — Not applied: engine postgres → mysql. A database\'s engine, node and extensions are set when it is created, and its version changes by an upgrade, not by the instance file',
    '✗ create database shop/cache — No node is named edge-9',
    '→ create database shop/sessions',
    '→ reattach orders to shop/api as DATABASE_URL (now DB_URL)',
    '→ attach sessions to shop/api as REDIS_URL', // the alias the engine family gets when the file names none
  ]);
  expect(await db.query.databases.findMany()).toHaveLength(1);

  const applied = (await call(c, 'POST', '/gitops/apply')) as { steps: Array<Parameters<typeof line>[0]> };
  expect(applied.steps.map(line)).toEqual(plan.steps.map(line));
  const rows = await db.query.databases.findMany({ orderBy: (d, { asc }) => asc(d.slug) });
  expect(rows.map((d) => `${d.slug}:${d.engine}`)).toEqual(['orders:postgres', 'sessions:valkey']);
  const attachments = await serviceAttachments(db);
  expect(attachments).toEqual([
    ['orders', 'DATABASE_URL'],
    ['sessions', 'REDIS_URL'],
  ]);
  await c.close();
});

/** Every attachment, as database slug and alias (one service in this file). */
async function serviceAttachments(db: DB): Promise<Array<[string, string]>> {
  const rows = await db.query.databaseAttachments.findMany();
  const out: Array<[string, string]> = [];
  for (const a of rows) {
    const d = await db.query.databases.findFirst({ where: (x, { eq }) => eq(x.id, a.databaseId) });
    out.push([d!.slug, a.envAlias]);
  }
  return out.sort((x, y) => x[0].localeCompare(y[0]));
}
