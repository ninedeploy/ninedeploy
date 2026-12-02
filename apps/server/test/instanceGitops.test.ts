/**
 * G5.3 instance GitOps: the file's rules, the drift against a migrated
 * instance, the export round trip, and applying through the API (the
 * routes it calls are recording stand-ins here).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessGrants, databaseAttachments, databases, domains, projects, servers, serviceProjects, services, users, workspaces, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const lib = await import('../src/lib/instanceGitops.js');
const { instanceGitopsRoutes } = await import('../src/modules/instanceGitops.js');
const { buildTestApp, asUser } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');

const FILE = `version: "1"
projects:
  - slug: shop
    name: Shop
    workspace: main
    services:
      - slug: api
        image: nginx:1.27
        domains: [api.example.com]
      - slug: web
        image: nginx:1.27
    grants:
      - { email: bob@example.com, role: admin }
      - { email: carol@example.com, role: viewer }
  - slug: blog
    name: Blog
    workspace: main
    services:
      - slug: blog-app
        image: ghost:5
`;

let db: DB;
beforeEach(async () => {
  db = await migratedDb();
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'x', isOperator: true },
    { id: 2, email: 'bob@example.com', passwordHash: 'x' },
    { id: 3, email: 'carol@example.com', passwordHash: 'x' },
  ] as never);
  await db.insert(workspaces).values({ id: 1, name: 'Main', slug: 'main', ownerId: 1 } as never);
  await db.insert(projects).values([
    { id: 10, workspaceId: 1, name: 'Shop', slug: 'shop' },
    { id: 11, workspaceId: 1, name: 'Legacy', slug: 'legacy' },
  ] as never);
  await db.insert(services).values({ id: 5, name: 'api', slug: 'api', type: 'docker', branch: 'main', ownerUserId: 1, image: 'nginx:1.26' } as never);
  await db.insert(serviceProjects).values({ serviceId: 5, projectId: 10 } as never);
  await db.insert(domains).values({ serviceId: 5, hostname: 'old.example.com', path: '/' } as never);
  await db.insert(accessGrants).values({ workspaceId: 1, userId: 2, projectId: 10, targetKey: 'p:10', role: 'member' } as never);
});
afterEach(() => closeMigratedDb(db));

/** A fresh checkout (as a real clone is) holding the given files. */
const repo = (files: Record<string, string>, extra?: (dir: string) => void) => ({
  checkout: vi.fn(async (_url: string, _branch: string, _sha: string | undefined, dir: string) => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    extra?.(dir);
    return 'abc1234def';
  }),
});

const CFG = { enabled: true, repoUrl: 'https://github.com/acme/instance', branch: 'main', path: 'ninedeploy-instance.yaml', sourceId: null, intervalMinutes: 15 };

describe('the instance file', () => {
  it('refuses secrets, unknown keys and a name given twice', () => {
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: A\n    description: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n')).toThrow(/secret/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: A\n    env: {}\n')).toThrow(/invalid/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - { slug: a, name: Aa }\n  - { slug: a, name: Ab }\n')).toThrow(/twice/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects: !!js/function "function(){}"\n')).toThrow(/YAML/);
  });

  it('reports what is missing, changed and extra', async () => {
    const drift = lib.computeDrift(lib.parseInstanceSpec(FILE), (await lib.loadLive(db)).spec);
    expect(drift.map((d) => `${d.change} ${d.kind} ${d.key}`).sort()).toEqual(
      [
        'changed service shop/api',
        'missing domain shop/api/api.example.com',
        'extra domain shop/api/old.example.com',
        'missing service shop/web',
        'changed grant shop/bob@example.com',
        'missing grant shop/carol@example.com',
        'missing project blog',
        'missing service blog/blog-app',
        'extra project legacy',
      ].sort(),
    );
    expect(drift.find((d) => d.key === 'shop/api')?.fields).toEqual([{ field: 'image', desired: 'nginx:1.27', actual: 'nginx:1.26' }]);
  });

  it('exports the live instance as a file that reads back without drift', async () => {
    const live = (await lib.loadLive(db)).spec;
    const text = lib.renderInstanceSpec(live);
    expect(lib.computeDrift(lib.parseInstanceSpec(text), live)).toEqual([]);
  });

  it('N14: refuses a database named twice, one attached to a service twice, a name that would make another slug, and an unknown key', () => {
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    databases: [{ slug: orders, engine: postgres }]\n  - slug: b\n    name: Bb\n    databases: [{ slug: orders, engine: mysql }]\n')).toThrow(/database orders twice/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    services:\n      - { slug: api, databases: [{ slug: orders }, { slug: orders, alias: DB2 }] }\n')).toThrow(/attaches database orders to service api twice/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    databases: [{ slug: orders, name: Orders DB, engine: postgres }]\n')).toThrow(/which the panel would create as orders-db/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    databases: [{ slug: orders, engine: postgres, password: x }]\n')).toThrow(/invalid/);
    expect(() => lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    services: [{ slug: api, databases: [{ slug: orders, alias: "MY ALIAS" }] }]\n')).toThrow(/invalid/);
    // What reads back is what the file said, with the list every database has.
    expect(lib.parseInstanceSpec('version: "1"\nprojects:\n  - slug: a\n    name: Aa\n    databases: [{ slug: orders, name: Orders, engine: postgres, version: "17", extensions: [pgvector] }]\n').projects[0]!.databases).toEqual([
      { slug: 'orders', name: 'Orders', engine: 'postgres', version: '17', extensions: ['pgvector'] },
    ]);
  });

  it('N14: reports databases and attachments as missing, changed and extra', async () => {
    await db.insert(databases).values([
      { id: 1, projectId: 10, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'postgres', version: '17', status: 'running', containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x' },
      { id: 2, projectId: 10, ownerUserId: 1, name: 'Cache', slug: 'cache', engine: 'redis', version: '7', status: 'running', containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data', passwordEncrypted: 'x' },
    ] as never);
    await db.insert(databaseAttachments).values([
      { id: 1, serviceId: 5, databaseId: 1, envAlias: 'DATABASE_URL' },
      { id: 2, serviceId: 5, databaseId: 2, envAlias: 'REDIS_URL' },
    ] as never);
    const drift = lib.computeDrift(
      lib.parseInstanceSpec(`version: "1"
projects:
  - slug: shop
    name: Shop
    databases:
      - { slug: orders, engine: mysql, extensions: [pgvector] }
      - { slug: sessions, engine: valkey }
    services:
      - slug: api
        databases:
          - { slug: orders, alias: DB_URL }
          - { slug: sessions }
    grants: []
`),
      (await lib.loadLive(db)).spec,
    );
    expect(drift.map((d) => `${d.change} ${d.kind} ${d.key}`).sort()).toEqual(
      [
        'changed database shop/orders',
        'missing database shop/sessions',
        'extra database shop/cache',
        'changed attachment shop/api/orders',
        'missing attachment shop/api/sessions',
        'extra attachment shop/api/cache',
        'extra domain shop/api/old.example.com',
        'extra grant shop/bob@example.com',
        'extra project legacy',
      ].sort(),
    );
    // Only what the file names is compared: orders' version is not in the file, so it is not in the drift.
    expect(drift.find((d) => d.key === 'shop/orders')?.fields).toEqual([
      { field: 'engine', desired: 'mysql', actual: 'postgres' },
      { field: 'extensions', desired: ['pgvector'], actual: [] },
    ]);
    expect(drift.find((d) => d.key === 'shop/api/orders')?.fields).toEqual([{ field: 'alias', desired: 'DB_URL', actual: 'DATABASE_URL' }]);
    // The same file against itself: nothing.
    const live = (await lib.loadLive(db)).spec;
    expect(lib.computeDrift(live, live)).toEqual([]);
  });

  it('N14: exports databases with their node, extensions and the name that differs, the attachments, and no preview copy; the file reads back without drift', async () => {
    await db.insert(servers).values({ id: 7, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' } as never);
    await db.insert(services).values({ id: 9, name: 'api (PR #12)', slug: 'api-pr-12', type: 'docker', branch: 'main', ownerUserId: 1, image: 'nginx:1.27', previewParentServiceId: 5, isEphemeralPreview: true, prNumber: 12 } as never);
    await db.insert(databases).values([
      { id: 1, projectId: 10, ownerUserId: 1, name: 'Orders', slug: 'orders', engine: 'postgres', version: '17', status: 'running', containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x', extensions: ['pgvector', 'postgis'] },
      { id: 2, projectId: 10, ownerUserId: 1, name: 'cache', slug: 'cache', engine: 'redis', version: '7', status: 'running', containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data', passwordEncrypted: 'x', serverId: 7 },
      // A preview's copy of orders (N13): in the project, made and removed with its preview.
      { id: 3, projectId: 10, ownerUserId: 1, name: 'orders', slug: 'orders-pr-12', engine: 'postgres', version: '17', status: 'running', containerName: 'nd-db-orders-pr-12', volumeName: 'nd-db-orders-pr-12-data', passwordEncrypted: 'x', previewCopyOf: 1, previewServiceId: 9 },
    ] as never);
    await db.insert(databaseAttachments).values([
      { id: 1, serviceId: 5, databaseId: 1, envAlias: 'DATABASE_URL' },
      { id: 2, serviceId: 9, databaseId: 3, envAlias: 'DATABASE_URL' },
    ] as never);
    const live = (await lib.loadLive(db)).spec;
    const shop = live.projects.find((p) => p.slug === 'shop')!;
    expect(shop.databases).toEqual([
      { slug: 'cache', engine: 'redis', version: '7', node: 'edge-1', extensions: [] },
      { slug: 'orders', name: 'Orders', engine: 'postgres', version: '17', extensions: ['pgvector', 'postgis'] },
    ]);
    expect(shop.services[0]!.databases).toEqual([{ slug: 'orders', alias: 'DATABASE_URL' }]);
    expect((await lib.loadLive(db)).attachmentIds.get('api/orders')).toEqual({ id: 1, alias: 'DATABASE_URL' });
    const text = lib.renderInstanceSpec(live);
    expect(text).toContain('node: edge-1');
    expect(text).toContain('- pgvector');
    expect(text).toContain('name: Orders');
    expect(text).not.toContain('orders-pr-12');
    expect(text).not.toContain('api-pr-12');
    expect(lib.computeDrift(lib.parseInstanceSpec(text), live)).toEqual([]);
  });

  it('does not follow a symlink out of the repository', async () => {
    const outside = path.join(mkdtempSync(path.join(os.tmpdir(), 'nd-gitops-')), 'host-file.yaml');
    writeFileSync(outside, 'version: "1"\n');
    let linked = true;
    const deps = repo({}, (dir) => {
      try {
        symlinkSync(outside, path.join(dir, 'ninedeploy-instance.yaml'));
      } catch {
        linked = false; // no symlink rights (Windows without developer mode)
      }
    });
    if (linked) await expect(lib.readSpecFromRepo(db, CFG, deps)).rejects.toThrow(/outside the repository/);
    else await expect(lib.readSpecFromRepo(db, CFG, deps)).rejects.toThrow(/not in the repository/);
  });
});

describe('the checkout', () => {
  it('never repeats a credential from git output, stops at the size cap and reads into a fresh directory each time', async () => {
    const leaky = {
      checkout: vi.fn(async () => {
        throw new Error('fatal: unable to access https://x-access-token:ghs_SECRETSECRET@github.com/acme/instance/: 403');
      }),
    };
    const err = await lib.readSpecFromRepo(db, CFG, leaky as never).catch((e: Error) => e);
    expect(String(err)).toMatch(/Could not clone/);
    expect(String(err)).not.toContain('ghs_SECRETSECRET');

    const saved = { ...lib.GITOPS_CHECKOUT_LIMITS };
    lib.GITOPS_CHECKOUT_LIMITS.maxBytes = 100;
    try {
      await expect(lib.readSpecFromRepo(db, CFG, repo({ 'ninedeploy-instance.yaml': FILE, 'big.bin': 'x'.repeat(1000) }))).rejects.toThrow(/larger than/);
    } finally {
      Object.assign(lib.GITOPS_CHECKOUT_LIMITS, saved);
    }

    const deps = repo({ 'ninedeploy-instance.yaml': FILE });
    await Promise.all([lib.readSpecFromRepo(db, CFG, deps), lib.readSpecFromRepo(db, CFG, deps)]);
    const dirs = deps.checkout.mock.calls.map((c) => c[3]);
    expect(new Set(dirs).size).toBe(2);
  });
});

describe('routes', () => {
  async function app(deps: lib.GitopsDeps, calls: Array<[string, string, unknown]>) {
    const a = await buildTestApp({ db });
    for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
      a.route({
        method,
        url: '/v1/*',
        handler: async (req) => {
          calls.push([method, req.url, req.body]);
          // Creating a project creates it, so the services under it can follow.
          if (method === 'POST' && req.url === '/v1/projects') {
            const b = req.body as { name: string; slug: string; workspaceId: number };
            await db.insert(projects).values({ id: 12, name: b.name, slug: b.slug, workspaceId: b.workspaceId } as never);
          }
          return {};
        },
      });
    }
    await a.register(instanceGitopsRoutes(deps), { prefix: '/gitops' });
    return a;
  }

  it('configures, checks and applies the file without deleting anything', async () => {
    const calls: Array<[string, string, unknown]> = [];
    const a = await app(repo({ 'ninedeploy-instance.yaml': FILE }), calls);
    expect((await a.inject({ method: 'POST', url: '/gitops/check', headers: asUser(1) })).statusCode).toBe(400);
    expect((await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: { enabled: true, repoUrl: CFG.repoUrl } })).json().config).toEqual(CFG);
    const check = (await a.inject({ method: 'POST', url: '/gitops/check', headers: asUser(1) })).json();
    expect(check).toMatchObject({ commit: 'abc1234def', error: null });
    expect(check.drift).toHaveLength(9);

    const res = await a.inject({ method: 'POST', url: '/gitops/apply', headers: asUser(1) });
    expect(res.statusCode).toBe(200);
    expect(res.json().steps.every((s: { ok: boolean }) => s.ok)).toBe(true);
    expect(calls).toEqual([
      ['POST', '/v1/projects', { name: 'Blog', slug: 'blog', description: null, workspaceId: 1 }],
      ['PATCH', '/v1/services/5', { image: 'nginx:1.27' }],
      ['POST', '/v1/services', { name: 'web', slug: 'web', type: 'docker', tagProjectIds: [10], image: 'nginx:1.27' }],
      ['POST', '/v1/services', { name: 'blog-app', slug: 'blog-app', type: 'docker', tagProjectIds: [12], image: 'ghost:5' }],
      ['POST', '/v1/services/5/domains', { hostname: 'api.example.com' }],
      ['PATCH', '/v1/workspaces/1/access-grants/1', { role: 'admin' }],
      ['POST', '/v1/workspaces/1/access-grants', { email: 'carol@example.com', projectId: 10, role: 'viewer' }],
    ]);
    // Nothing deletes: `legacy` and the extra domain stay.
    expect(await db.query.projects.findFirst({ where: (p, { eq }) => eq(p.slug, 'legacy') })).toBeTruthy();
    await a.close();
  });

  it('stores a read failure as the check, and members cannot see any of it', async () => {
    const a = await app(repo({}), []);
    await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: { enabled: true, repoUrl: CFG.repoUrl } });
    const check = (await a.inject({ method: 'POST', url: '/gitops/check', headers: asUser(1) })).json();
    expect(check.error).toMatch(/not in the repository/);
    expect((await a.inject({ method: 'GET', url: '/gitops', headers: asUser({ id: 2, isOperator: false }) })).statusCode).toBe(403);
    const exported = await a.inject({ method: 'GET', url: '/gitops/export', headers: asUser(1) });
    expect(exported.headers['content-type']).toContain('application/yaml');
    expect(exported.body).toContain('slug: legacy');
    await a.close();
  });

  for (const endpoint of ['check', 'apply'] as const) for (const change of ['none', 'remove', 'replace', 'recreate'] as const) {
    it(`${endpoint}: ${change} config after a gated checkout`, async () => {
      let entered!: () => void; let release!: () => void;
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const original = repo({ 'ninedeploy-instance.yaml': FILE });
      const deps = { checkout: vi.fn(async (...args: Parameters<typeof original.checkout>) => {
        entered(); await blocked; return original.checkout(...args);
      }) };
      const a = await app(deps, []);
      await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: CFG });
      const pending = a.inject({ method: 'POST', url: `/gitops/${endpoint}`, headers: asUser(1) }).then(result => result);
      try {
        await waiting;
        if (change === 'remove' || change === 'recreate') {
          expect((await a.inject({ method: 'DELETE', url: '/gitops', headers: asUser(1) })).statusCode).toBe(200);
          expect(await lib.getGitopsConfig(db)).toBeNull();
          expect(await lib.getLastCheck(db)).toBeNull();
        }
        if (change === 'replace' || change === 'recreate') {
          expect((await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: { ...CFG, branch: change === 'replace' ? 'replacement' : CFG.branch } })).statusCode).toBe(200);
        }
      } finally { release(); }
      try {
        const result = await pending;
        if (change !== 'none') {
          expect(await lib.getLastCheck(db)).toBeNull();
          expect(result.statusCode).toBe(endpoint === 'check' ? 409 : 200);
          if (endpoint === 'check') expect(result.json()).toMatchObject({ error: { code: 'conflict' } });
          else expect(result.json().steps).toEqual(expect.any(Array));
        }
        else {
          expect(result.statusCode).toBe(200);
          expect(await lib.getLastCheck(db)).toMatchObject({ commit: 'abc1234def', error: null });
        }
      } finally { await a.close(); }
    });
  }

  it('N14: plans the steps without running them, with what is refused in advance; applying runs them through the routes', async () => {
    await db.insert(databases).values([
      { id: 1, projectId: 10, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'postgres', version: '17', status: 'running', containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x' },
      // In no project: not the file's, and its slug is taken all the same.
      { id: 2, projectId: null, ownerUserId: 1, name: 'loose', slug: 'loose', engine: 'mysql', version: '8', status: 'running', containerName: 'nd-db-loose', volumeName: 'nd-db-loose-data', passwordEncrypted: 'x' },
    ] as never);
    const file = `version: "1"
projects:
  - slug: shop
    name: Shop
    databases:
      - { slug: orders, engine: mysql, version: "16", extensions: [pgvector] }
      - { slug: sessions, engine: valkey }
      - { slug: cache, engine: redis, node: edge-9 }
      - { slug: loose, engine: mysql }
    services:
      - slug: api
        databases:
          - orders
          - { slug: sessions, alias: VALKEY_URL }
          - { slug: ghost }
      - slug: fresh
        image: nginx:1.27
        databases: [orders]
    grants: []
`;
    const calls: Array<[string, string, unknown]> = [];
    const a = await app(repo({ 'ninedeploy-instance.yaml': file }), calls);
    await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: CFG });
    // The plan: nothing was asked of the API.
    const res = await a.inject({ method: 'POST', url: '/gitops/plan', headers: asUser(1) });
    expect(res.statusCode).toBe(200);
    const plan = res.json() as { steps: Array<Record<string, unknown>>; check: { commit: string | null; drift: unknown[] } };
    expect(plan.check).toMatchObject({ commit: 'abc1234def', error: null });
    expect(plan.check.drift.length).toBeGreaterThan(0);
    const brief = (s: Record<string, unknown>) => `${s['item']}|${s['action']}|${JSON.stringify(s['change'])}|${s['refusal'] ?? ''}`;
    expect(plan.steps.map(brief)).toEqual([
      'create service shop/fresh|create|{"name":"fresh","type":"docker","image":"nginx:1.27"}|',
      'database shop/orders|update|{"engine":"mysql","version":"16","extensions":["pgvector"]}|Not applied: engine postgres → mysql; version 17 → 16; extensions none → pgvector. A database\'s engine, node and extensions are set when it is created, and its version changes by an upgrade, not by the instance file',
      'create database shop/sessions|create|{"engine":"valkey"}|',
      'create database shop/cache|create|{"engine":"redis","node":"edge-9"}|No node is named edge-9',
      'create database shop/loose|create|{"engine":"mysql"}|The slug loose is taken by a database outside project shop',
      'attach orders to shop/api as DATABASE_URL|attach|{"database":"orders","alias":"DATABASE_URL"}|',
      'attach sessions to shop/api as VALKEY_URL|attach|{"database":"sessions","alias":"VALKEY_URL"}|',
      'attach ghost to shop/api|attach|{"database":"ghost","alias":null}|Database ghost is in neither the instance nor the file',
      'attach orders to shop/fresh as DATABASE_URL|attach|{"database":"orders","alias":"DATABASE_URL"}|',
    ]);
    expect(calls).toEqual([]);
    // A plan publishes no check: the stored one is whatever a check or an apply left.
    expect(await lib.getLastCheck(db)).toBeNull();
    // Members never reach it.
    expect((await a.inject({ method: 'POST', url: '/gitops/plan', headers: asUser({ id: 2, isOperator: false }) })).statusCode).toBe(403);
    // Applying: the same steps, run. The stand-ins create nothing here, so the attachments to
    // what they would have made are refused the way they are for the plan's refusals.
    const applied = (await a.inject({ method: 'POST', url: '/gitops/apply', headers: asUser(1) })).json() as { steps: Array<{ item: string; ok: boolean; error?: string }> };
    expect(applied.steps.map((s) => `${s.ok ? 'ok ' : 'no '}${s.item}${s.ok ? '' : ` — ${s.error}`}`)).toEqual([
      'ok create service shop/fresh',
      'no database shop/orders — Not applied: engine postgres → mysql; version 17 → 16; extensions none → pgvector. A database\'s engine, node and extensions are set when it is created, and its version changes by an upgrade, not by the instance file',
      'ok create database shop/sessions',
      'no create database shop/cache — No node is named edge-9',
      'no create database shop/loose — The slug loose is taken by a database outside project shop',
      'ok attach orders to shop/api as DATABASE_URL',
      'no attach sessions to shop/api as VALKEY_URL — Database sessions is in neither the instance nor the file',
      'no attach ghost to shop/api — Database ghost is in neither the instance nor the file',
      'no attach orders to shop/fresh as DATABASE_URL — Service shop/fresh is not created',
    ]);
    expect(calls).toEqual([
      ['POST', '/v1/services', { name: 'fresh', slug: 'fresh', type: 'docker', tagProjectIds: [10], image: 'nginx:1.27' }],
      ['POST', '/v1/databases', { name: 'sessions', engine: 'valkey', projectId: 10 }],
      ['POST', '/v1/services/5/attachments', { databaseId: 1, envAlias: 'DATABASE_URL' }],
    ]);
    expect(await lib.getLastCheck(db)).toMatchObject({ commit: 'abc1234def', error: null });
    await a.close();
  });

  it('N14: a changed alias reattaches through the routes, and a database on a named node is created on it', async () => {
    await db.insert(servers).values([
      { id: 7, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' },
      { id: 8, name: 'twin', host: '10.0.0.6', port: 4600, tokenEncrypted: 'x', status: 'online' },
      { id: 9, name: 'twin', host: '10.0.0.7', port: 4600, tokenEncrypted: 'x', status: 'online' },
    ] as never);
    await db.insert(databases).values([
      { id: 1, projectId: 10, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'postgres', version: '17', status: 'running', containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x' },
      // On edge-1 today; the file below would have it on `twin`.
      { id: 3, projectId: 10, ownerUserId: 1, name: 'queue', slug: 'queue', engine: 'rabbitmq', version: '4', status: 'running', containerName: 'nd-db-queue', volumeName: 'nd-db-queue-data', passwordEncrypted: 'x', serverId: 7 },
    ] as never);
    await db.insert(databaseAttachments).values({ id: 1, serviceId: 5, databaseId: 1, envAlias: 'DB_URL' } as never);
    const file = `version: "1"
projects:
  - slug: shop
    name: Shop
    databases:
      - { slug: orders, engine: postgres }
      - { slug: cache, engine: redis, node: edge-1 }
      - { slug: queue, engine: rabbitmq, node: twin }
      - { slug: logs, engine: clickhouse, node: twin }
    services:
      - slug: api
        databases: [{ slug: orders, alias: DATABASE_URL }]
    grants: []
`;
    const calls: Array<[string, string, unknown]> = [];
    const a = await app(repo({ 'ninedeploy-instance.yaml': file }), calls);
    await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: CFG });
    const applied = (await a.inject({ method: 'POST', url: '/gitops/apply', headers: asUser(1) })).json() as { steps: Array<Record<string, unknown>> };
    expect(applied.steps.map((s) => `${s['ok'] ? 'ok ' : 'no '}${s['item']}${s['error'] ? ` — ${s['error']}` : ''}`)).toEqual([
      'ok create database shop/cache',
      'no database shop/queue — Not applied: node edge-1 → twin. A database\'s engine, node and extensions are set when it is created, and its version changes by an upgrade, not by the instance file',
      'no create database shop/logs — 2 nodes are named twin: rename all but one',
      'ok reattach orders to shop/api as DATABASE_URL (now DB_URL)',
    ]);
    expect(applied.steps.find((s) => s['action'] === 'reattach')!['change']).toEqual({ database: 'orders', alias: 'DATABASE_URL', was: 'DB_URL' });
    expect(calls).toEqual([
      ['POST', '/v1/databases', { name: 'cache', engine: 'redis', projectId: 10, serverId: 7 }],
      ['DELETE', '/v1/services/5/attachments/1', undefined],
      ['POST', '/v1/services/5/attachments', { databaseId: 1, envAlias: 'DATABASE_URL' }],
    ]);
    await a.close();
  });

  it('N14: a plan sees what its own steps would make, so nothing is planned twice and nothing runs', async () => {
    await db.insert(workspaces).values({ id: 2, name: 'Other', slug: 'other', ownerId: 1 } as never);
    const file = `version: "1"
projects:
  - slug: shop
    name: Shop Renamed
    description: The shop
    workspace: other
    databases:
      - { slug: orders, engine: postgres }
      - { slug: sessions, engine: redis }
    services:
      - slug: api
        image: nginx:1.27
      - slug: worker
        repoUrl: https://github.com/acme/worker
        branch: main
        databases: [{ slug: orders, alias: DATABASE_URL }, sessions]
    grants:
      - { email: bob@example.com, role: admin }
      - { email: carol@example.com, role: viewer }
`;
    const calls: Array<[string, string, unknown]> = [];
    const a = await app(repo({ 'ninedeploy-instance.yaml': file }), calls);
    await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: CFG });
    const plan = (await a.inject({ method: 'POST', url: '/gitops/plan', headers: asUser(1) })).json() as {
      steps: Array<{ item: string; action: string; change: Record<string, unknown> }>;
      check: { drift: Array<{ change: string; kind: string; key: string }> };
    };
    expect(plan.steps.map((s) => `${s.action} ${s.item}`)).toEqual([
      'update update project shop',
      'update update service shop/api',
      'create create service shop/worker',
      'update set bob@example.com to admin on shop',
      'create grant carol@example.com viewer on shop',
      'create create database shop/orders',
      'create create database shop/sessions',
      'attach attach orders to shop/worker as DATABASE_URL',
      'attach attach sessions to shop/worker as REDIS_URL',
    ]);
    expect(plan.steps[0]!.change).toEqual({ name: 'Shop Renamed', description: 'The shop', workspace: 'other' });
    expect(plan.check.drift.map((d) => `${d.change} ${d.kind} ${d.key}`)).toContain('changed project shop');
    expect(calls).toEqual([]);
    // Nothing of it was made.
    expect(await db.query.databases.findMany()).toEqual([]);
    expect(await db.query.services.findMany({ where: (s, { eq }) => eq(s.slug, 'worker') })).toEqual([]);
    await a.close();
  });

  it('releases result publication after a settings write fails', async () => {
    const { sql } = await import('drizzle-orm');
    const a = await app(repo({ 'ninedeploy-instance.yaml': 'version: "1"\nprojects: []\n' }), []);
    await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(1), payload: CFG });
    await db.run(sql.raw("CREATE TRIGGER f1056_reject_check BEFORE INSERT ON settings WHEN NEW.key = 'instance_gitops_check' BEGIN SELECT RAISE(ABORT, 'injected publication failure'); END"));
    try {
      expect((await a.inject({ method: 'POST', url: '/gitops/check', headers: asUser(1) })).statusCode).toBe(500);
      expect(await lib.getLastCheck(db)).toBeNull();
      await db.run(sql.raw('DROP TRIGGER f1056_reject_check'));
      const retry = await a.inject({ method: 'POST', url: '/gitops/check', headers: asUser(1) });
      expect(retry.statusCode).toBe(200);
      expect(await lib.getLastCheck(db)).toMatchObject({ commit: 'abc1234def', error: null });
    } finally { await db.run(sql.raw('DROP TRIGGER IF EXISTS f1056_reject_check')); await a.close(); }
  });

  it('does not give a queued snapshot the revision of a later config write', async () => {
    await lib.setGitopsConfig(db, CFG);
    let entered!: () => void; let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const original = db.query.settings.findFirst.bind(db.query.settings);
    const read = vi.spyOn(db.query.settings, 'findFirst').mockImplementationOnce(((...args: Parameters<typeof original>) => (async () => {
      const row = await original(...args); entered(); await blocked; return row;
    })()) as typeof original);
    const holding = lib.getGitopsConfigSnapshot(db);
    await waiting;
    const snapshot = lib.getGitopsConfigSnapshot(db);
    const replacing = lib.setGitopsConfig(db, { ...CFG, branch: 'replacement' });
    try {
      release(); await holding;
      const old = await snapshot; await replacing;
      expect(old.config?.branch).toBe('main');
      expect(await lib.setLastCheck(db, { at: '2026-11-09T12:00:00Z', commit: 'stale', error: null, drift: [] }, old.revision)).toBe(false);
      expect(await lib.getLastCheck(db)).toBeNull();
    } finally { release(); await Promise.allSettled([holding, snapshot, replacing]); read.mockRestore(); }
  });
});
