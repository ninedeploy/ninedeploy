// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal secret references under test, not templates
/**
 * N14: instance GitOps through the REAL routes. The stand-ins of the other
 * GitOps files record what apply would ask; here the ordinary API answers, so
 * the whole way is proved: an instance built through the API, exported, and
 * applied from that file into an empty instance — the plan first, then the
 * steps, then a second apply that has nothing left to do; what the plan refuses
 * in advance stays unmade; an alias the file changes is reattached. The second
 * slice adds a service's build settings, where it mounts its own data volume,
 * a volume attached to it and a variable that is a secret reference.
 *
 * Only the database engine and Docker's volumes are stand-ins (no server is
 * started, no volume is made); the deploy a volume attachment queues is a row
 * no worker claims here.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { databaseAttachments, databases, serviceProjects, services, serviceVolumeAttachments, users, workspaces, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
// `docker volume ls` answers nothing: no volume exists on the host until one is made here. Any other command
// fails, as one that is not answered at all: an empty answer read as a success once made the database engine
// see a retained volume where there was none.
const execMocks = vi.hoisted(() => ({
  capture: vi.fn(async (_cmd: string, args: string[]) => {
    if (args[0] === 'volume' && args[1] === 'ls') return '';
    throw new Error('docker is not asked anything in this test');
  }),
}));
vi.mock('../src/lib/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/exec.js')>();
  return { ...actual, capture: execMocks.capture };
});
const engineMocks = vi.hoisted(() => ({
  startDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => {
    log('started');
  }),
  volumeExists: vi.fn(async (_name: string) => false),
  createDockerVolume: vi.fn(async (_name: string) => undefined),
}));
vi.mock('../src/engine/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/engine/database.js')>();
  return { ...actual, startDatabase: engineMocks.startDatabase, volumeExists: engineMocks.volumeExists, createDockerVolume: engineMocks.createDockerVolume };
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
const { envRoutes } = await import('../src/modules/env.js');
const { serviceVolumesRoutes } = await import('../src/modules/serviceVolumes.js');
const { decrypt } = await import('../src/lib/crypto.js');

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
    [envRoutes, '/v1/services'],
    [serviceVolumesRoutes, '/v1/services'],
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
  // The second slice: where the service mounts its own data volume, and its build settings (the create route takes
  // all of them but the single-page fallback, which is set after).
  await call(a, 'POST', '/services', { name: 'api', slug: 'api', type: 'docker', tagProjectIds: [1], image: 'nginx:1.27', port: 3000, volumeMount: '/data', build: { buildPack: 'dockerfile', dockerfilePath: 'Dockerfile.app', buildArgs: ['NODE_ENV'], stopGraceSeconds: 20 } });
  await call(a, 'PATCH', '/services/1', { build: { staticSpa: false } });
  await call(a, 'POST', '/services/1/volumes', { create: { label: 'uploads' }, containerPath: '/app/uploads' });
  // One variable that is a whole secret reference, and three the file must not carry: a plain value, a
  // reference inside other text, and a value the panel keeps hidden.
  await call(a, 'POST', '/services/1/env', { key: 'API_KEY', value: '${{vault:prod/api#key}}' });
  await call(a, 'POST', '/services/1/env', { key: 'PLAIN', value: 'hello', isSecret: false });
  await call(a, 'POST', '/services/1/env', { key: 'MIXED', value: 'prefix-${{vault:prod/api#key}}', isSecret: false });
  await call(a, 'POST', '/services/1/env', { key: 'HIDDEN', value: 'topsecret', isSecret: true });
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
  // The build as it differs from a service that was never set, the mount, the reference and the volume.
  expect(file).toContain('volumeMount: /data');
  expect(file).toContain('buildPack: dockerfile');
  expect(file).toContain('dockerfilePath: Dockerfile.app');
  expect(file).toContain('staticSpa: false');
  expect(file).toContain('stopGraceSeconds: 20');
  expect(file).toContain('- NODE_ENV');
  expect(file).toContain('API_KEY: ${{vault:prod/api#key}}');
  expect(file).toContain('- create: uploads');
  expect(file).toContain('path: /app/uploads');
  for (const value of ['hello', 'topsecret', 'prefix-', 'PLAIN', 'MIXED', 'HIDDEN', 'baseDir', 'restartPolicy']) expect(file, value).not.toContain(value);
  await a.close();

  // ── Instance B, empty; its GitOps reads A's export.
  const dbB = await migratedDb();
  open.push(dbB);
  await seed(dbB);
  const b = await app(dbB, file);
  await call(b, 'PUT', '/gitops', { enabled: true, repoUrl: 'https://github.com/acme/instance' });
  engineMocks.startDatabase.mockClear();
  engineMocks.createDockerVolume.mockClear();

  // The plan: ten steps, none refused, and nothing made.
  const plan = (await call(b, 'POST', '/gitops/plan')) as { steps: Array<{ item: string; ok?: boolean; refusal?: string }>; check: { drift: unknown[] } };
  expect(plan.steps.map(line)).toEqual([
    '→ create project shop',
    '→ create service shop/api',
    '→ create service shop/web',
    '→ add domain api.example.com to shop/api',
    '→ grant bob@example.com admin on shop',
    '→ create database shop/orders',
    '→ attach orders to shop/api as DATABASE_URL',
    // The single-page fallback the create route does not take, the reference, and the volume last.
    '→ update build of shop/api',
    '→ add secret API_KEY on shop/api',
    '→ attach volume uploads to shop/api at /app/uploads',
  ]);
  // Nine differences make the ten steps: the api service is one, and what only it can have — its domain, its
  // attachment, its volume and its reference — are five more.
  expect(plan.check.drift).toHaveLength(9);
  expect(await dbB.query.projects.findMany()).toEqual([]);
  expect(await dbB.query.databases.findMany()).toEqual([]);
  expect(await dbB.query.envVars.findMany()).toEqual([]);
  expect(await dbB.query.serviceVolumeAttachments.findMany()).toEqual([]);
  expect(engineMocks.startDatabase).not.toHaveBeenCalled();
  expect(engineMocks.createDockerVolume).not.toHaveBeenCalled();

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
  // The service is as it was made in A: its mount, its whole build, its volume and its one reference.
  const api = await dbB.query.services.findFirst({ where: (s, { eq }) => eq(s.slug, 'api') });
  expect(api!.volumeMount).toBe('/data');
  expect(await dbB.query.buildConfigs.findMany({ where: (b, { eq }) => eq(b.serviceId, api!.id) })).toMatchObject([
    { buildPack: 'dockerfile', baseDir: '/', dockerfilePath: 'Dockerfile.app', staticSpa: false, buildArgs: ['NODE_ENV'], stopGraceSeconds: 20, restartPolicy: 'unless-stopped' },
  ]);
  expect(await dbB.query.serviceVolumeAttachments.findMany()).toMatchObject([{ serviceId: api!.id, volumeName: 'nd-svc-api-uploads', containerPath: '/app/uploads', readOnly: false }]);
  // Attaching a volume is what the panel does when someone adds one: the volume is made and the service is told to deploy again.
  expect(engineMocks.createDockerVolume.mock.calls.map((c) => c[0])).toEqual(['nd-svc-api-uploads']);
  const deploys = await dbB.query.deployments.findMany();
  expect(deploys).toHaveLength(1);
  expect(deploys[0]).toMatchObject({ serviceId: api!.id, status: 'queued' });
  expect(String(deploys[0]!.message)).toContain('Volume attached');
  // Only the reference crossed; the route classifies the variable as it does one given by hand.
  const variables = await dbB.query.envVars.findMany();
  expect(variables).toHaveLength(1);
  expect(variables[0]).toMatchObject({ serviceId: api!.id, key: 'API_KEY', isSecret: false });
  expect(decrypt(variables[0]!.valueEncrypted)).toBe('${{vault:prod/api#key}}');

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

it('N14: a reference the file changes is written and the variable keeps its classification; a volume where the service mounts its own data volume is refused in advance', async () => {
  const db = await migratedDb();
  open.push(db);
  await seed(db);
  const a = await app(db, null);
  await call(a, 'POST', '/projects', { name: 'Shop', slug: 'shop', workspaceId: 1 });
  await call(a, 'POST', '/services', { name: 'api', slug: 'api', type: 'docker', tagProjectIds: [1], image: 'nginx:1.27', volumeMount: '/data' });
  await call(a, 'POST', '/services/1/volumes', { create: { label: 'cache' }, containerPath: '/cache', readOnly: true });
  // A reference the panel keeps hidden: its classification is the panel's, and stays so.
  await call(a, 'POST', '/services/1/env', { key: 'TOKEN', value: '${{aws:old/token}}', isSecret: true });
  await a.close();

  // The file keeps the volume as it is, changes the reference, and asks for a volume where the service mounts
  // its own data volume. The file itself cannot say that when it names the mount; the instance can.
  const file = `version: "1"
projects:
  - slug: shop
    name: Shop
    services:
      - slug: api
        image: nginx:1.27
        secrets: { TOKEN: "\${{aws:prod/token}}" }
        volumes:
          - { create: cache, path: /cache, readOnly: true }
          - { create: data, path: /data }
    grants: []
`;
  const c = await app(db, file);
  await call(c, 'PUT', '/gitops', { enabled: true, repoUrl: 'https://github.com/acme/instance' });
  engineMocks.createDockerVolume.mockClear();
  const plan = (await call(c, 'POST', '/gitops/plan')) as { steps: Array<Parameters<typeof line>[0]> };
  expect(plan.steps.map(line)).toEqual([
    '→ update secret TOKEN on shop/api',
    '✗ attach volume data to shop/api at /data — Path /data is where shop/api mounts its own data volume',
  ]);
  const applied = (await call(c, 'POST', '/gitops/apply')) as { steps: Array<Parameters<typeof line>[0]>; check: { drift: unknown[] } };
  expect(applied.steps.map(line)).toEqual(plan.steps.map(line));
  expect(applied.check.drift).toEqual([expect.objectContaining({ kind: 'volume', key: 'shop/api/data', change: 'missing' })]);
  // The reference is the file's now; the panel's own classification of the variable is untouched.
  const variables = await db.query.envVars.findMany();
  expect(variables).toHaveLength(1);
  expect(variables[0]).toMatchObject({ key: 'TOKEN', isSecret: true });
  expect(decrypt(variables[0]!.valueEncrypted)).toBe('${{aws:prod/token}}');
  // Nothing was attached, no volume was made and no deploy was queued: the refusal is the attach route's own, known before it ran.
  expect(await db.query.serviceVolumeAttachments.findMany()).toMatchObject([{ volumeName: 'nd-svc-api-cache', containerPath: '/cache', readOnly: true }]);
  expect(engineMocks.createDockerVolume).not.toHaveBeenCalled();
  expect(await db.query.deployments.findMany()).toHaveLength(1);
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

/** An instance of one project and one service, whose repository file the test writes. */
async function shop(service: object = { image: 'nginx:1.27' }) {
  const db = await migratedDb();
  open.push(db);
  await seed(db);
  const a = await app(db, null);
  await call(a, 'POST', '/projects', { name: 'Shop', slug: 'shop', workspaceId: 1 });
  await call(a, 'POST', '/services', { name: 'api', slug: 'api', type: 'docker', tagProjectIds: [1], ...service });
  const exported = async () => ((await call(a, 'GET', '/gitops/export?format=json')) as { file: string }).file;
  type Answer = { steps: Array<Parameters<typeof line>[0]>; check: { drift: unknown[]; error: string | null } };
  /** Apply (or plan) `file`. */
  const run = async (file: string, what: 'plan' | 'apply' = 'apply'): Promise<Answer> => {
    const b = await app(db, file);
    await call(b, 'PUT', '/gitops', { enabled: true, repoUrl: 'https://github.com/acme/instance' });
    const res = (await call(b, 'POST', `/gitops/${what}`)) as Answer;
    await b.close();
    return res;
  };
  return { db, a, exported, run };
}
const fileOf = (service: string, project = '') => `version: "1"\nprojects:\n  - slug: shop\n    name: Shop\n${project}    services:\n      - ${service}\n`;

it('F2060: a preview of a service, and the database copy attached to it, are not the file\u2019s and do not stop it', async () => {
  const { db, a, exported, run } = await shop();
  await call(a, 'POST', '/databases', { name: 'orders', engine: 'postgres', projectId: 1 });
  await db.insert(services).values({ id: 2, name: 'api-pr-7', slug: 'api-pr-7', type: 'docker', ownerUserId: 1, isEphemeralPreview: true, previewParentServiceId: 1, prNumber: 7 } as never);
  await db.insert(serviceProjects).values({ serviceId: 2, projectId: 1 });
  await db.insert(databases).values({ id: 9, name: 'copy', slug: 'orders-pr7', engine: 'postgres', passwordEncrypted: 'x', projectId: 1, previewCopyOf: 1, previewServiceId: 2 } as never);
  // Attached to the preview, and (by hand) to an ordinary service: neither may be looked up in vain.
  await db.insert(databaseAttachments).values([{ serviceId: 2, databaseId: 9, envAlias: 'DATABASE_URL' }, { serviceId: 1, databaseId: 9, envAlias: 'COPY_URL' }]);
  const file = await exported();
  expect(file).toContain('slug: api\n');
  expect(file).not.toContain('pr-7');
  expect(file).not.toContain('orders-pr7');
  expect((await run(file)).check.drift).toEqual([]);
});

it('F2061: a service in two projects is in the file once, and is extra in neither', async () => {
  const { db, a, exported, run } = await shop();
  await call(a, 'POST', '/projects', { name: 'Tools', slug: 'tools', workspaceId: 1 });
  await db.insert(serviceProjects).values({ serviceId: 1, projectId: 2 });
  const file = await exported();
  expect(file.match(/slug: api\n/g)).toHaveLength(1);
  const { steps, check } = await run(file);
  expect({ steps, drift: check.drift }).toEqual({ steps: [], drift: [] });
  // One the file names in neither is extra in both.
  const none = await run('version: "1"\nprojects:\n  - { slug: shop, name: Shop }\n  - { slug: tools, name: Tools }\n', 'plan');
  expect(none.check.drift).toEqual([{ kind: 'service', key: 'shop/api', change: 'extra' }, { kind: 'service', key: 'tools/api', change: 'extra' }]);
});

it('F2062: an alias another database holds is refused before the attachment is let go; two databases can trade theirs', async () => {
  const { db, a, run } = await shop();
  for (const name of ['orders', 'reports']) await call(a, 'POST', '/databases', { name, engine: 'postgres', projectId: 1 });
  await call(a, 'POST', '/services/1/attachments', { databaseId: 1, envAlias: 'ORDERS_URL' });
  await call(a, 'POST', '/services/1/attachments', { databaseId: 2, envAlias: 'DATABASE_URL' });
  const taken = fileOf('{ slug: api, databases: [{ slug: orders, alias: DATABASE_URL }] }');
  const said = '\u2717 reattach orders to shop/api as DATABASE_URL (now ORDERS_URL) \u2014 DATABASE_URL is held by database reports on shop/api';
  expect((await run(taken, 'plan')).steps.map(line)).toEqual([said]);
  expect((await run(taken)).steps.map(line)).toEqual([said]);
  expect(await serviceAttachments(db)).toEqual([['orders', 'ORDERS_URL'], ['reports', 'DATABASE_URL']]);
  const trade = await run(fileOf('{ slug: api, databases: [{ slug: orders, alias: DATABASE_URL }, { slug: reports, alias: ORDERS_URL }] }'));
  expect(trade.steps.every((s) => s.ok)).toBe(true);
  expect((trade.check.drift as Array<{ kind: string }>).filter((d) => d.kind === 'attachment')).toEqual([]);
  expect(await serviceAttachments(db)).toEqual([['orders', 'DATABASE_URL'], ['reports', 'ORDERS_URL']]);
});

it('F2064: a value the file empties is empty after one apply', async () => {
  const { db, a, run } = await shop({ image: 'nginx:1.27', build: { buildCmd: 'make' } });
  await call(a, 'PATCH', '/projects/1', { description: 'old' });
  const file = fileOf("{ slug: api, build: { buildCmd: '' } }", "    description: ''\n");
  const first = await run(file);
  expect(first.steps.map(line)).toEqual(['\u2192 update project shop', '\u2192 update build of shop/api']);
  expect(first.check.drift).toEqual([]);
  expect((await run(file)).steps).toEqual([]);
  expect((await db.query.buildConfigs.findFirst())!.buildCmd).toBeNull();
});

it('F2065: an own volume whose name is no label the file takes is written by its whole name', async () => {
  const { db, exported, run } = await shop();
  await db.insert(serviceVolumeAttachments).values(['uploads', 'user_files', 'a.b', 'x'.repeat(41)].map((l, i) => ({ serviceId: 1, volumeName: `nd-svc-api-${l}`, containerPath: `/v${i}` })));
  const file = await exported();
  expect(file).toContain('create: uploads');
  expect(file).toContain('name: nd-svc-api-user_files');
  const { steps, check } = await run(file);
  expect({ steps, drift: check.drift }).toEqual({ steps: [], drift: [] });
});

it('F2069: a credential in a repository URL is in no file, drift, plan or stored check, and applying does not erase it', async () => {
  const url = 'https://bob:p4ss-value@git.example.com/a/b.git';
  const { db, exported, run, a } = await shop({ repoUrl: url });
  const file = await exported();
  expect(file).toContain('repoUrl: https://git.example.com/a/b.git');
  const same = await run(file);
  expect({ steps: same.steps, drift: same.check.drift }).toEqual({ steps: [], drift: [] });
  expect((await db.query.services.findFirst())!.repoUrl).toBe(url);
  const moved = await run(file.replace('a/b.git', 'a/c.git'), 'plan');
  expect(moved.check.drift).toHaveLength(1);
  // A file that carries one is not repeated either.
  const carried = await run(file.replace('https://git.', 'https://bob:p4ss-value@git.').replace('a/b.git', 'a/c.git'), 'plan').catch((e: Error) => e.message);
  expect(JSON.stringify([file, same, moved, carried, await call(a, 'GET', '/gitops')])).not.toContain('p4ss-value');
  // The user of an SSH remote is part of the address, no secret.
  await db.update(services).set({ repoUrl: 'ssh://git@git.example.com/a/b.git' });
  expect(await exported()).toContain('ssh://git@git.example.com/a/b.git');
});
