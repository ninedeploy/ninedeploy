import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { createDb, deployments, services, users } from '@ninedeploy/db';
import { servicesRoutes } from '../src/modules/services.js';
import runtimeStatePlugin from '../src/plugins/runtimeState.js';
import { getBundledTemplates } from '../src/templates/registry.js';
import { asUser, buildTestApp, createFakeDb, svcRow, trackStatusUpdates } from './helpers.js';

const execMocks = vi.hoisted(() => ({
  capture: vi.fn(async () => 'line1\nline2'),
  run: vi.fn(async (_c: unknown, _a: unknown, _o: unknown, sink?: (l: string) => void) => { sink?.('out'); }),
}));
vi.mock('../src/lib/exec.js', () => execMocks);

const pm2Mocks = vi.hoisted(() => ({
  connect: vi.fn((cb: (err?: Error | null) => void) => cb(null)),
  disconnect: vi.fn(),
  stop: vi.fn((_name: string, cb: (err?: Error | null) => void) => cb(null)),
  restart: vi.fn((_name: string, cb: (err?: Error | null) => void) => cb(null)),
  delete: vi.fn((_name: string, cb: (err?: Error | null) => void) => cb(null)),
  describe: vi.fn((_name: string, cb: (err: Error | null, desc?: unknown[]) => void) => cb(null, [])),
}));
vi.mock('pm2', () => ({ default: pm2Mocks }));

const proxyMocks = vi.hoisted(() => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  // Inline compose stacks resolve their SERVICE_URL_* tokens against the
  // wildcard domain, and the scheme comes from whether ACME is configured.
  getAcmeEmail: vi.fn(async () => null as string | null),
  getStickyEnabledForService: vi.fn(async () => false),
  // docker.ts imports NETWORK from proxy.js; provide it so the mock stays complete.
  NETWORK: 'ninedeploy',
  TRAEFIK_CONTAINER: 'ninedeploy-traefik',
  TRAEFIK_IMAGE: 'traefik:3',
}));

/**
 * Calls that act on a service's *runtime* (container, compose project, PM2
 * process), as opposed to the per-service Docker bridge that deleting a
 * service reaps via `removeServiceBridgeIfEmpty`.
 *
 * The delete tests below used to assert `run` was never called at all. That
 * held only because this mock was incomplete: `serviceBridge` imported
 * `TRAEFIK_CONTAINER` from the mocked `proxy.js`, the binding was missing, and
 * the resulting throw was swallowed by the delete route — so the bridge reap
 * silently never ran under test. Splitting the two concerns asserts the real
 * contract instead of a mock artifact.
 */
const runtimeRunCalls = () =>
  execMocks.run.mock.calls.filter((c) => (c[1] as string[])[0] !== 'network');
vi.mock('../src/engine/proxy.js', () => proxyMocks);

// Deleting a service also takes its deploy log files; the real helper touches
// the filesystem, so it is stubbed and asserted on.
const composeWorkspaceMocks = vi.hoisted(() => ({
  materialiseComposeFile: vi.fn((_id: number, _content: string) => '/tmp/docker-compose.yml'),
  INLINE_COMPOSE_FILE: 'docker-compose.yml',
  stackWorkspace: vi.fn((id: number) => `/tmp/${id}`),
}));
vi.mock('../src/lib/composeWorkspace.js', () => composeWorkspaceMocks);

const logsMocks = vi.hoisted(() => ({ deleteLog: vi.fn(() => true) }));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: logsMocks.deleteLog }));

const configMock = vi.hoisted(() => ({
  wildcardDomain: '',
  isProd: false,
  publicUrl: 'http://localhost:3000',
  paths: { dataDir: '/tmp', masterKeyFile: '/tmp/master.key' },
  jwt: { secret: 'x', accessTtl: '15m', refreshTtl: '7d' },
}));
vi.mock('../src/config.js', () => ({ config: configMock }));

const validCreate = {
  name: 'My App',
  type: 'docker',
  repoUrl: 'https://github.com/acme/app.git',
  branch: 'main',
  port: 8080,
  build: { buildPack: 'auto', baseDir: '/' },
};

describe('services routes', () => {
  beforeEach(() => {
    // Isolate exec/pm2 call history per test (assertions like "not called with
    // docker logs" must not see earlier tests' calls).
    vi.clearAllMocks();
  });

  it('exposes the configured orchestrator in list and detail responses', async () => {
    const row = svcRow({ id: 1, name: 'swarm', orchestrator: 'swarm' });
    const app = await buildTestApp({ db: createFakeDb({ findMany: { services: [row] }, findFirst: { services: row } }) });
    await app.register(servicesRoutes);
    try {
      const list = await app.inject({ method: 'GET', url: '/', headers: asUser() });
      expect(list.statusCode).toBe(200); expect(list.json()[0].orchestrator).toBe('swarm');
      const detail = await app.inject({ method: 'GET', url: '/1', headers: asUser() });
      expect(detail.statusCode).toBe(200); expect(detail.json().orchestrator).toBe('swarm');
    } finally { await app.close(); }
  });
  it('lists services', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findMany: { services: [svcRow({ id: 1, name: 'web' })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()[0]).toMatchObject({ id: 1, name: 'web', autoUrl: null });
  });

  it('scopes the list to a project when ?projectId= is a positive integer', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findMany: { services: [svcRow({ id: 1, name: 'web' })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/?projectId=2', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()[0]).toMatchObject({ id: 1, name: 'web' });
    // A non-numeric projectId is ignored (no scoping).
    const bad = await app.inject({ method: 'GET', url: '/?projectId=abc', headers: asUser() });
    expect(bad.statusCode).toBe(200);
  });

  it('resolves the attached Git credential name per service (sourceName)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findMany: {
          services: [
            svcRow({ id: 1, name: 'private-app', sourceId: 7 }),
            svcRow({ id: 2, name: 'public-app', sourceId: null }),
            svcRow({ id: 3, name: 'dangling', sourceId: 99 }),
          ],
          // One query feeds the whole list page — no per-row source lookups.
          sources: [{ id: 7, name: 'github-app', type: 'github' }],
        },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows[0]).toMatchObject({ name: 'private-app', sourceId: 7, sourceName: 'github-app' });
    expect(rows[1]).toMatchObject({ name: 'public-app', sourceId: null, sourceName: null });
    // A credential deleted after the service was linked degrades to null.
    expect(rows[2]).toMatchObject({ name: 'dangling', sourceId: 99, sourceName: null });
  });

  it('creates a service and its build config', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 4, slug: 'my-app' });
  });

  it('refuses a member-supplied sourceId on create (operator-managed credentials)', async () => {
    // Sources hold operator-managed deploy keys/tokens; a member guessing id 1
    // could otherwise clone the operator's PRIVATE repos into their own
    // container and read the source.
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { ...validCreate, sourceId: 1 },
    });
    expect(res.statusCode).toBe(403);
  });

  it('refuses a member-supplied serverId on create and patch; null stays allowed (r097)', async () => {
    // Remote servers are operator-registered capacity with their own public
    // Traefik edge; placing a member's container there is the operator's call.
    const createApp = await buildTestApp({
      db: createFakeDb({ insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] } }),
    });
    await createApp.register(servicesRoutes);
    const created = await createApp.inject({
      method: 'POST',
      url: '/',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { ...validCreate, serverId: 3 },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json().error.message).toContain('remote server');

    const patchApp = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, ownerUserId: 7, runtimeId: 'nd-svc-web' }) },
        update: { services: [svcRow({ id: 1, ownerUserId: 7, serverId: null })] },
      }),
    });
    await patchApp.register(servicesRoutes);
    const moved = await patchApp.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { serverId: 3 },
    });
    expect(moved.statusCode).toBe(403);
    const backHome = await patchApp.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { serverId: null },
    });
    expect(backHome.statusCode).not.toBe(403);
  });

  it('r648: refuses turning on volumeMount when another service attaches nd-svc-<slug>-data', async () => {
    // Service `shop` (slug + label `api-data`) could pre-create
    // `nd-svc-shop-api-data` as an extra volume before `shop-api` enabled its
    // primary mount — which then mounted the other tenant's volume.
    const victim = svcRow({ id: 1, slug: 'shop-api', ownerUserId: 7, runtimeId: 'nd-svc-shop-api', volumeMount: null });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: victim },
        select: { service_volume_attachments: [{ serviceId: 44 }] },
        update: { services: [{ ...victim, volumeMount: '/data' }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser({ id: 7, isOperator: false }),
      payload: { volumeMount: '/data' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_volume_attached');
    expect(res.json().error.message).toContain("'nd-svc-shop-api-data' is already attached to another service");
  });

  it('F841: a clone carrying volumeMount refuses a slug whose primary volume another service attaches', async () => {
    const db = createFakeDb({
      findFirst: { services: (() => { let n = 0; return () => (n++ === 0 ? svcRow({ id: 1, slug: 'orig', volumeMount: '/data' }) : undefined); })() as never },
      select: { service_volume_attachments: [{ serviceId: 44 }] },
      insert: { services: [svcRow({ id: 2, slug: 'shop-api' })] },
    });
    const insert = vi.spyOn(db, 'insert');
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser(), payload: { name: 'shop api', slug: 'shop-api' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_volume_attached');
    expect(insert).not.toHaveBeenCalled();
  });

  it('r648: an already-enabled volumeMount (or its own attachment) is not a new collision', async () => {
    const svc = svcRow({ id: 1, slug: 'shop-api', ownerUserId: 7, runtimeId: 'nd-svc-shop-api', volumeMount: '/data' });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svc },
        select: { service_volume_attachments: [{ serviceId: 44 }] },
        update: { services: [svc] },
      }),
    });
    await app.register(servicesRoutes);
    const resend = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser({ id: 7, isOperator: false }),
      payload: { volumeMount: '/data' },
    });
    expect(resend.statusCode).toBe(200);
  });

  it('refuses a member-supplied sourceId on patch (operator-managed credentials)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, ownerUserId: 7, runtimeId: 'nd-svc-web' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { sourceId: 1 },
    });
    expect(res.statusCode).toBe(403);
  });

  it('refuses a member retargeting repoUrl/branch on a sourced service (same gate, mirror image)', async () => {
    // The operator attached their managed source; the repository pointer is
    // part of that attachment. A member swapping repoUrl would point the
    // operator's decrypted token at an arbitrary repo and stream the clone.
    const sourced = svcRow({
      id: 1, ownerUserId: 7, runtimeId: 'nd-svc-web', sourceId: 5,
      repoUrl: 'https://github.com/acme/original.git', branch: 'main',
    });
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: sourced }, update: { services: [sourced] } }),
    });
    await app.register(servicesRoutes);
    const member = asUser({ id: 7, isOperator: false });
    const retarget = await app.inject({
      method: 'PATCH', url: '/1', headers: member,
      payload: { repoUrl: 'https://github.com/acme/attacker.git' },
    });
    expect(retarget.statusCode).toBe(403);
    expect(retarget.json().error.message).toContain('managed git source');
    const branch = await app.inject({
      method: 'PATCH', url: '/1', headers: member,
      payload: { branch: 'evil' },
    });
    expect(branch.statusCode).toBe(403);
    // A no-op send (same value, e.g. a full-object UI PATCH) stays allowed.
    const noop = await app.inject({
      method: 'PATCH', url: '/1', headers: member,
      payload: { repoUrl: 'https://github.com/acme/original.git' },
    });
    expect(noop.statusCode).not.toBe(403);
    // The operator retargets freely — attaching the credential was their act.
    const op = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser({ id: 1, isOperator: true }),
      payload: { repoUrl: 'https://github.com/acme/next.git' },
    });
    expect(op.statusCode).not.toBe(403);
    // And an unsourced service keeps the member-writable repoUrl it always had.
    const plain = svcRow({ id: 1, ownerUserId: 7, runtimeId: 'nd-svc-web', sourceId: null, repoUrl: 'https://x/a.git' });
    const appPlain = await buildTestApp({
      db: createFakeDb({ findFirst: { services: plain }, update: { services: [plain] } }),
    });
    await appPlain.register(servicesRoutes);
    const free = await appPlain.inject({
      method: 'PATCH', url: '/1', headers: member,
      payload: { repoUrl: 'https://github.com/acme/own-repo.git' },
    });
    expect(free.statusCode).not.toBe(403);
  });

  it('persists trusted command, socket and database mappings from a Hub template', async () => {
    let inserted: Record<string, unknown> | undefined;
    const app = await buildTestApp({
      db: createFakeDb({
        insert: {
          services: (value) => {
            inserted = value as Record<string, unknown>;
            return [svcRow({ id: 4, name: 'WordPress', slug: 'wordpress' })];
          },
        },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: {
        templateId: 'wordpress',
        name: 'WordPress',
        type: 'docker',
        image: 'wordpress:latest',
        port: 80,
        volumeMount: '/var/www/html',
        build: { buildPack: 'auto', baseDir: '/' },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(inserted).toMatchObject({
      templateId: 'wordpress',
      cmd: null,
      dockerSocket: false,
      templateDatabaseEnv: {
        WORDPRESS_DB_HOST: 'host', // internal bridge alias — see registry note
        WORDPRESS_DB_USER: 'username',
        WORDPRESS_DB_PASSWORD: 'password',
        WORDPRESS_DB_NAME: 'database',
      },
    });
  });

  // r351: deleting a service keeps `nd-svc-<slug>-data`; slug uniqueness
  // only covers live rows, so a new service under the freed slug used to
  // mount the deleted service's data on its first deploy.
  describe("r351: a deleted service's retained data volume", () => {
    const volumeLs = (names: string[]) =>
      execMocks.capture.mockImplementation((async (_cmd: string, args: string[]) =>
        args[0] === 'volume' ? names.join('\n') : '') as never);
    // clearAllMocks keeps implementations — put the file-wide default back.
    afterEach(() => {
      execMocks.capture.mockImplementation(async () => 'line1\nline2');
    });

    it('refuses a create whose slug would re-mount it (409 slug_volume_retained, no row written)', async () => {
      volumeLs(['nd-svc-my-app-data', 'nd-db-pg-data']);
      const db = createFakeDb({ insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] } });
      const insert = vi.spyOn(db, 'insert');
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('slug_volume_retained');
      expect(res.json().error.message).toContain('nd-svc-my-app-data');
      expect(insert).not.toHaveBeenCalled();
    });

    it("does not confuse another slug's volume with this one", async () => {
      volumeLs(['nd-svc-my-app-2-data', 'nd-svc-my-data']);
      const app = await buildTestApp({
        db: createFakeDb({ insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] } }),
      });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
      expect(res.statusCode).toBe(200);
    });

    it('fails closed when Docker cannot be asked, except for a PM2 service', async () => {
      execMocks.capture.mockImplementation((async () => {
        throw new Error('Cannot connect to the Docker daemon');
      }) as never);
      const app = await buildTestApp({
        db: createFakeDb({ insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app', type: 'pm2' })] } }),
      });
      await app.register(servicesRoutes);
      const docker = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
      expect(docker.statusCode).toBe(409);
      expect(docker.json().error.code).toBe('slug_volume_retained');
      const pm2 = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { ...validCreate, type: 'pm2' } });
      expect(pm2.statusCode).toBe(200);
    });

    it('gates a clone the same way (the clone copies volumeMount)', async () => {
      volumeLs(['nd-svc-fresh-copy-data']);
      const db = createFakeDb({
        findFirst: { services: (() => { let n = 0; return () => (n++ === 0 ? svcRow({ id: 1, slug: 'orig', volumeMount: '/data' }) : undefined); })() as never },
        insert: { services: [svcRow({ id: 2, slug: 'fresh-copy' })] },
      });
      const insert = vi.spyOn(db, 'insert');
      const app = await buildTestApp({ db });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser(), payload: { name: 'x', slug: 'fresh-copy' } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('slug_volume_retained');
      expect(insert).not.toHaveBeenCalled();
    });
  });

  it('refuses a clone whose name is no text', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: svcRow({ id: 1 }) } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser(), payload: { name: 123 } });
    expect(res.statusCode).toBe(400);
  });

  it('returns 409-style 400 for a duplicate slug (including project-less rows)', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 9, slug: 'my-app' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('slug_taken');
  });

  it('reuses a matching caller-owned idle service for a Hub retry', async () => {
    const existing = svcRow({
      id: 9,
      ownerUserId: 1,
      name: 'My App',
      slug: 'my-app',
      status: 'idle',
      repoUrl: 'https://github.com/acme/app.git',
      port: 8080,
      serverId: null,
    });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: existing } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { ...validCreate, reuseExisting: true },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 9, slug: 'my-app', status: 'idle' });
  });

  it('repairs an older failed Hub service with the current trusted template database contract', async () => {
    // Registry-controlled fields must match the bundled registry — hardcoding
    // them here drifts whenever the curated template images are bumped.
    const ghost = getBundledTemplates().find((t) => t.id === 'ghost');
    expect(ghost).toBeDefined();
    let updated: Record<string, unknown> | undefined;
    const existing = svcRow({
      id: 17,
      ownerUserId: 1,
      name: 'Ghost',
      slug: 'ghost',
      status: 'error',
      type: 'docker',
      repoUrl: null,
      image: ghost!.image,
      port: ghost!.port,
      volumeMount: ghost!.volumeMount,
      templateDatabaseEnv: null,
      serverId: null,
    });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: existing },
        update: { services: (value) => { updated = value as Record<string, unknown>; return [value as Record<string, unknown>]; } },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: {
        templateId: 'ghost',
        reuseExisting: true,
        name: 'Ghost',
        type: 'docker',
        image: ghost!.image,
        port: ghost!.port,
        volumeMount: ghost!.volumeMount,
        build: { buildPack: 'auto', baseDir: '/' },
      },
    });

    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json()).toMatchObject({ id: 17, status: 'error' });
    expect(updated?.templateId).toBe('ghost');
    expect(updated?.templateDatabaseEnv).toMatchObject({
      database__connection__host: 'host',
      database__connection__password: 'password',
    });
  });

  it('does not reuse another user service or an already deployed service', async () => {
    for (const existing of [
      svcRow({ ownerUserId: 2, slug: 'my-app', repoUrl: 'https://github.com/acme/app.git', port: 8080, serverId: null }),
      svcRow({ ownerUserId: 1, slug: 'my-app', repoUrl: 'https://github.com/acme/app.git', port: 8080, serverId: null, status: 'running' }),
    ]) {
      const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: existing } }) });
      await app.register(servicesRoutes);
      const res = await app.inject({
        method: 'POST',
        url: '/',
        headers: asUser(),
        payload: { ...validCreate, reuseExisting: true },
      });
      expect(res.statusCode).toBe(400);
      await app.close();
    }
  });

  it('creates a service without a port', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ insert: { services: [svcRow({ id: 4, port: null })] } }),
    });
    await app.register(servicesRoutes);
    const { port: _port, ...noPort } = validCreate;
    const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: noPort });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 4, port: null });
  });

  it('creates a service with an explicit slug and publishedPort', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ insert: { services: [svcRow({ id: 4, slug: 'custom', publishedPort: 8080 })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { ...validCreate, slug: 'custom', publishedPort: 8080 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().slug).toBe('custom');
    expect(res.json().publishedPort).toBe(8080);
  });

  it('returns 404 when the service insert fails', async () => {
    const app = await buildTestApp({ db: createFakeDb({ insert: { services: [] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: validCreate });
    expect(res.statusCode).toBe(404);
  });

  it('gets a service by id', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 3 }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/3', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(3);
    expect(res.json().build).toBeNull();
  });

  it('gets a service with its build config', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          services: svcRow({ id: 3 }),
          buildConfigs: {
            serviceId: 3, buildPack: 'dockerfile', baseDir: '/app', installCmd: null,
            buildCmd: 'npm run build', startCmd: 'npm start', dockerfilePath: './Dockerfile',
          },
        },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/3', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json().build).toMatchObject({
      buildPack: 'dockerfile',
      baseDir: '/app',
      installCmd: null,
      buildCmd: 'npm run build',
      startCmd: 'npm start',
      dockerfilePath: './Dockerfile',
    });
  });

  it('returns 404 for a missing service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/99', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('patches the build config alongside the service row', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: {
          services: [svcRow({ id: 1, name: 'renamed' })],
          build_configs: [{ serviceId: 1, buildPack: 'nixpacks' }],
        },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(),
      payload: {
        name: 'renamed',
        build: {
          buildPack: 'nixpacks', baseDir: '/app', installCmd: 'npm ci',
          buildCmd: '', startCmd: 'npm start', dockerfilePath: '',
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 1, name: 'renamed' });
  });

  it('rewrites Traefik immediately when a running service container port is corrected', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'next-app-12', port: null }) },
        update: { services: [svcRow({ id: 1, runtimeId: 'next-app-12', port: 3000 })] },
      }),
    });
    await app.register(servicesRoutes);

    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(), payload: { port: 3000 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().port).toBe(3000);
    expect(proxyMocks.writeDynamicConfig).toHaveBeenCalledWith(app.db);
  });

  it('r182: refuses to rename a service slug (it names the data volume)', async () => {
    const updates: unknown[] = [];
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ slug: 'shop' }) },
        update: {
          services: (v: unknown) => {
            updates.push(v);
            return [svcRow()];
          },
        },
      }),
    });
    await app.register(servicesRoutes);
    const renamed = await app.inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { slug: 'shop-v2' } });
    expect(renamed.statusCode).toBe(400);
    expect(renamed.json().error.code).toBe('slug_immutable');
    expect(updates).toEqual([]);
    // Echoing the current slug back is harmless.
    const same = await app.inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { slug: 'shop' } });
    expect(same.statusCode).toBe(200);
  });

  // r335: the PATCH schema accepted tagProjectIds/tagWorkspaceIds/tagLabelIds
  // and the handler dropped them — a 200 with the tags unchanged.
  it('r335: refuses tag fields on PATCH (400 tags_via_put) instead of silently dropping them', async () => {
    const updates: unknown[] = [];
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: { services: (v: unknown) => { updates.push(v); return [svcRow()]; } },
      }),
    });
    await app.register(servicesRoutes);
    for (const payload of [{ tagProjectIds: [2] }, { name: 'x', tagWorkspaceIds: [] }, { tagLabelIds: [3] }]) {
      const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser(), payload });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe('tags_via_put');
      expect(res.json().error.message).toContain('PUT /v1/services/1/tags');
    }
    // Nothing was half-applied.
    expect(updates).toEqual([]);
  });

  it('patches restart policy and stop grace into the build config', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: { services: [svcRow()], build_configs: [{ serviceId: 1 }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(),
      payload: { build: { restartPolicy: 'on-failure:3', stopGraceSeconds: 20 } },
    });
    expect(res.statusCode).toBe(200);
  });

  it('skips the build config write when the patch carries no build keys', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: { services: [svcRow({ id: 1 })], build_configs: [] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(), payload: { build: {} },
    });
    expect(res.statusCode).toBe(200);
  });

  it('returns 404 when patching a service whose build config row is missing', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: { services: [svcRow({ id: 1 })], build_configs: [] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(), payload: { build: { startCmd: 'npm start' } },
    });
    expect(res.statusCode).toBe(404);
  });

  it('patches a service with and without a build section', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow() },
        update: { services: [svcRow({ id: 1, name: 'renamed' })] },
      }),
    });
    await app.register(servicesRoutes);
    const withBuild = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(),
      payload: {
        name: 'renamed',
        previewDeploymentsEnabled: true,
        previewDomainPattern: 'pr-{{pr}}-{{slug}}.{{domain}}',
        build: {
          buildPack: 'nixpacks',
          preDeployCmd: 'npm run db:migrate',
          postDeployCmd: 'curl http://localhost/warmup',
          preStopCmd: 'npm run drain',
        },
      },
    });
    expect(withBuild.statusCode).toBe(200);
    expect(withBuild.json()).toMatchObject({ id: 1, name: 'renamed' });
    const withoutBuild = await app.inject({
      method: 'PATCH', url: '/1', headers: asUser(), payload: { name: 'renamed' },
    });
    expect(withoutBuild.statusCode).toBe(200);
  });

  it('returns 404 when patching a missing service', async () => {
    const app = await buildTestApp({ db: createFakeDb({ update: { services: [] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/99', headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(404);
  });

  it('patches a service with an empty body', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1 }) }, update: { services: [svcRow({ id: 1 })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 1 });
  });

  /**
   * The FK cascade removes the deployment ROWS but knows nothing about the log
   * FILES on disk, which would otherwise outlive the service they describe by
   * up to the 30-day retention window — and build logs routinely echo
   * configuration.
   */
  it('takes the deploy log files with the service', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'web' }) },
        select: { deployments: [{ id: 41 }, { id: 42 }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    expect(logsMocks.deleteLog).toHaveBeenCalledWith(41);
    expect(logsMocks.deleteLog).toHaveBeenCalledWith(42);
  });

  it('still deletes the service when the log listing fails', async () => {
    // Cleanup is best-effort: a read failure must not block the destructive
    // operation the caller actually asked for. The 30-day sweep is the backstop.
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'web' }) },
        selectError: { deployments: new Error('db locked') },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    expect(logsMocks.deleteLog).not.toHaveBeenCalled();
  });

  it('deletes a service', async () => {
    // No runtime id — covers the "nothing to retire" branch.
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, name: 'web' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    expect(runtimeRunCalls()).toEqual([]);
    // The service is gone, so its private bridge is reaped with it.
    expect(execMocks.run).toHaveBeenCalledWith(
      'docker',
      ['network', 'disconnect', 'nd-svc-web', 'ninedeploy-traefik'],
      {},
      expect.any(Function),
    );
  });

  // X4: the project bridges a deleted service joined go with it — each when
  // nothing else runs on it, after the service's own bridge.
  const deleteWithProjectNetwork = async (members: string) => {
    execMocks.capture.mockImplementation(async (_c: unknown, args: string[]) => {
      if (args[0] === 'network' && args[1] === 'inspect') return '';
      if (args[0] === 'ps' && args.includes('network=nd-proj-shop')) return members;
      return 'line1\nline2';
    });
    try {
      const app = await buildTestApp({
        db: createFakeDb({ findFirst: { services: svcRow({ id: 1, name: 'web' }) }, select: { service_projects: [{ slug: 'shop' }] } }),
      });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
      expect(res.statusCode).toBe(204);
    } finally {
      execMocks.capture.mockImplementation(async () => 'line1\nline2');
    }
    const reaped = execMocks.run.mock.calls.filter((c) => Array.isArray(c[1]) && c[1][0] === 'network' && c[1][1] === 'rm').map((c) => (c[1] as string[])[2]);
    return reaped;
  };

  it('X4: takes the project\'s bridge away with the service when nothing else runs on it', async () => {
    expect(await deleteWithProjectNetwork('')).toEqual(['nd-svc-web', 'nd-proj-shop']);
  });

  it('X4: keeps a project bridge that another container still runs on', async () => {
    expect(await deleteWithProjectNetwork('api-2 ')).toEqual(['nd-svc-web']);
  });

  // F843: an attached database sits on the service's bridge. Left there, the
  // reaper keeps the bridge, and the next service to take the freed slug — in
  // any workspace — deploys onto it next to the deleted service's database.
  it('F843: takes attached databases off the service bridge before reaping it', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'web' }) },
        findMany: { databaseAttachments: [{ serviceId: 1, databaseId: 7, database: { containerName: 'nd-db-web-db' } }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    const disconnectDb = execMocks.capture.mock.calls.findIndex(
      (c) => JSON.stringify((c as unknown[]).slice(0, 2)) === JSON.stringify(['docker', ['network', 'disconnect', 'nd-svc-web', 'nd-db-web-db']]),
    );
    expect(disconnectDb).toBeGreaterThanOrEqual(0);
    const reap = execMocks.run.mock.calls.findIndex(
      (c) => JSON.stringify(c[1]) === JSON.stringify(['network', 'disconnect', 'nd-svc-web', 'ninedeploy-traefik']),
    );
    // Before the reaper counts the bridge's members.
    expect(execMocks.capture.mock.invocationCallOrder[disconnectDb]!).toBeLessThan(execMocks.run.mock.invocationCallOrder[reap]!);
  });

  it('tears a compose project down on delete', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'stack', type: 'compose', runtimeId: 'ndcmp-stack-api-1' }) },
      }),
    });
    // The compose stop path resolves the project from the container's own
    // compose labels (project + config file, tab-separated). The stop path
    // passes only config files that still EXIST — the label records the
    // deploy-time override too, which the pipeline deletes afterwards — so
    // the recorded file here must be a real one on disk.
    const composeFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'nd-svc-stop-')), 'compose.yaml');
    writeFileSync(composeFile, 'services: {}\n');
    execMocks.capture.mockResolvedValueOnce(`ndcmp-stack\t${composeFile}`);
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    const composeCall = execMocks.run.mock.calls.find((c) => (c[1] as string[])[0] === 'compose');
    expect(composeCall).toBeTruthy();
    expect((composeCall![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', '-f', composeFile, 'down', '--remove-orphans']);
    rmSync(path.dirname(composeFile), { recursive: true, force: true });
  });

  it('stops and removes the docker container and rewrites traefik config on delete', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'web', type: 'docker', runtimeId: 'c1' }) },      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    // Batched over the replica generation: primary + -r2..-r10 in one call.
    expect(execMocks.run).toHaveBeenCalledWith(
      'docker',
      ['stop', '-t', '5', 'c1', ...Array.from({ length: 9 }, (_, i) => `c1-r${i + 2}`)],
      {},
      expect.any(Function),
    );
    expect(execMocks.run).toHaveBeenCalledWith(
      'docker',
      ['rm', '-f', 'c1', ...Array.from({ length: 9 }, (_, i) => `c1-r${i + 2}`)],
      {},
      expect.any(Function),
    );
    expect(proxyMocks.writeDynamicConfig).toHaveBeenCalled();
  });

  it('deletes a pm2 service through the pm2 daemon and rewrites traefik config', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'api', type: 'pm2', runtimeId: 'api-1' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    expect(pm2Mocks.delete).toHaveBeenCalledWith('api-1', expect.any(Function));
    expect(proxyMocks.writeDynamicConfig).toHaveBeenCalled();
  });

  it('returns 404 when deleting a missing service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/99', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('deletes the row even when rewriting traefik config fails', async () => {
    proxyMocks.writeDynamicConfig.mockRejectedValueOnce(new Error('yaml write failed'));
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'web', type: 'docker', runtimeId: 'c1' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
  });

  it('updates limits', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1 }) }, update: { services: [svcRow({ id: 1, cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024, liveApplied: false });
  });

  it('does not claim or partially apply live limits when a service has a remote target', async () => {
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 });
    const id = 'a'.repeat(64);
    const inspection = JSON.stringify({ id, name: '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 });
    execMocks.capture.mockResolvedValueOnce(inspection);
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [running] },
      select: { serviceTargets: [{ serverId: 2, runtimeId: 'web-3' }] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ liveApplied: false });
    expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['update']));
  });

  it('does not claim a full live update when a remote target appears during the update', async () => {
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 });
    const id = 'a'.repeat(64);
    const inspection = JSON.stringify({ id, name: '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 });
    execMocks.capture.mockResolvedValueOnce(inspection).mockResolvedValueOnce('').mockResolvedValueOnce(inspection);
    let reads = 0;
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [running] },
      select: { serviceTargets: () => ++reads === 1 ? [] : [{ serverId: 2, runtimeId: 'web-3' }] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ liveApplied: false });
    expect(execMocks.capture).toHaveBeenCalledWith('docker', expect.arrayContaining(['update', id]));
  });

  it('live-applies limits to a running docker container via docker update', async () => {
    const id = 'a'.repeat(64);
    const inspection = JSON.stringify({ id, name: '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 });
    execMocks.capture.mockResolvedValueOnce(inspection).mockResolvedValueOnce('').mockResolvedValueOnce(inspection);
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 }) },
        update: { services: [svcRow({ id: 1, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 1024, liveApplied: true });
    // Swap pinned to memory — a bare --memory would allow 2× via swap.
    expect(execMocks.capture).toHaveBeenCalledWith('docker', [
      'update', '--memory', '1024m', '--memory-swap', '1024m', id,
    ]);
  });

  it('live-applies a memory increase when unchanged unlimited CPU fields are submitted as null', async () => {
    const id = 'a'.repeat(64);
    const inspection = JSON.stringify({ id, name: '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 });
    execMocks.capture.mockResolvedValueOnce(inspection).mockResolvedValueOnce('').mockResolvedValueOnce(inspection);
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [running] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { cpuShares: null, cpuLimitMilli: null, memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200); expect(res.json()).toMatchObject({ liveApplied: true });
    expect(execMocks.capture).toHaveBeenCalledWith('docker', ['update', '--memory', '1024m', '--memory-swap', '1024m', id]);
  });

  it('never applies a node service limit to a same-named panel-host container', async () => {
    const nodeService = svcRow({ id: 1, serverId: 4, status: 'running', runtimeId: 'web-3', memLimitMb: 1024 });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: nodeService }, update: { services: [nodeService] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ memLimitMb: 1024, liveApplied: false });
    expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['update']));
  });

  it('does not report live limits as fully applied when a running replica is omitted', async () => {
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', runtimeReplicas: 2, replicas: 2, memLimitMb: 1024 });
    const ids = ['a'.repeat(64), 'b'.repeat(64)];
    const inspection = ids.map((id, index) => JSON.stringify({ id, name: index ? '/web-3-r2' : '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 })).join('\n');
    execMocks.capture.mockResolvedValueOnce(inspection).mockResolvedValueOnce('').mockResolvedValueOnce(inspection);
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [running] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ liveApplied: true });
    expect(execMocks.capture).toHaveBeenCalledWith('docker', ['update', '--memory', '1024m', '--memory-swap', '1024m', ...ids]);
  });

  it.each(['foreign', 'missing', 'changed-after-update'] as const)('does not claim a live limit update when replica evidence is %s', async mode => {
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', runtimeReplicas: 2, replicas: 2, memLimitMb: 1024 });
    const ids = ['a'.repeat(64), 'b'.repeat(64)];
    const rows = ids.map((id, index) => ({ id, name: index ? '/web-3-r2' : '/web-3', managed: 'service', serviceId: '1', deploymentId: '3', status: 'running', restarts: 0, cpuShares: 0, nanoCpus: 0, cpuQuota: 0, memory: 1_073_741_824, memorySwap: 1_073_741_824 }));
    const before = mode === 'missing' ? rows.slice(0, 1) : mode === 'foreign' ? [rows[0]!, { ...rows[1]!, serviceId: '2' }] : rows;
    execMocks.capture.mockResolvedValueOnce(before.map(row => JSON.stringify(row)).join('\n'));
    if (mode === 'changed-after-update') {
      execMocks.capture.mockResolvedValueOnce('').mockResolvedValueOnce([rows[0]!, { ...rows[1]!, memory: 512 * 1_048_576 }].map(row => JSON.stringify(row)).join('\n'));
    }
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [running] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 } });
    expect(res.statusCode).toBe(200); expect(res.json()).toMatchObject({ liveApplied: false });
    if (mode !== 'changed-after-update') expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['update']));
  });

  it.each([{ cpuLimitMilli: 0 }, { cpuLimitMilli: null }, { cpuShares: 0 }, { memLimitMb: 0 }])('defers a request that clears a limit: %j', async payload => {
    const running = svcRow({ id: 1, status: 'running', runtimeId: 'web-3', cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 });
    const updated = { ...running, ...Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, value ?? 0])) };
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: running }, update: { services: [updated] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ liveApplied: false });
    expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['update']));
  });

  it('skips the live docker update when the container is not running', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, status: 'idle' }) },
        update: { services: [svcRow({ id: 1, memLimitMb: 1024 })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 1024 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 1024, liveApplied: false });
  });

  it('returns 404 when updating limits on a missing service', async () => {
    const app = await buildTestApp({ db: createFakeDb({ update: { services: [] } }) });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH', url: '/99/limits', headers: asUser(), payload: { cpuShares: 128 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('stops a running service', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1', name: 'web' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'stopped' });
    expect(execMocks.capture).toHaveBeenCalledWith('docker', ['stop', '-t', '5', 'c1']);
  });

  it('starts a service', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'running' });
  });

  it('restarts a service', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'running' });
  });

  it('returns 404 when stopping an undeployed service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 when starting an undeployed service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 when restarting an undeployed service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('treats stopping a missing container as success (idempotent)', async () => {
    execMocks.capture.mockRejectedValueOnce(
      new Error('`docker stop c1` exited 1: Error response from daemon: No such container: c1'),
    );
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'stopped' });
  });

  it('reports 503 instead of a fake status when the docker daemon is unreachable during stop', async () => {
    execMocks.capture.mockRejectedValueOnce(
      new Error('`docker stop c1` exited 1: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'),
    );
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(503);
  });

  it('reports 503 when the docker daemon is unreachable during start', async () => {
    execMocks.capture.mockRejectedValueOnce(
      new Error('`docker start c1` exited 1: Cannot connect to the Docker daemon at unix:///var/run/docker.sock'),
    );
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(503);
  });

  it('reports 409 and marks the service errored when the container no longer exists at start', async () => {
    // The batched start AND the primary-only fallback both hit the missing
    // container — the service is genuinely gone, so 409 + status error.
    // (Two One-shots: clearAllMocks cannot reset a persistent implementation.)
    const missing = new Error('`docker start c1` exited 1: Error response from daemon: No such container: c1');
    execMocks.capture.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    const db = createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } });
    const { updates } = trackStatusUpdates(db);
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/no longer exists/i);
    expect(updates).toContainEqual({ status: 'error' });
    // The lying "running" write must never happen after a failed start.
    expect(updates).not.toContainEqual({ status: 'running' });
  });

  it('reports 409 when the container no longer exists at restart', async () => {
    // Batched restart AND the primary-only fallback both hit the missing
    // container (clearAllMocks cannot reset persistent implementations, so
    // two one-shots).
    const missing = new Error('`docker restart c1` exited 1: Error response from daemon: No such container: c1');
    execMocks.capture.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    expect(res.statusCode).toBe(409);
  });

  it('propagates unexpected docker failures instead of claiming success', async () => {
    execMocks.capture.mockRejectedValueOnce(new Error('`docker stop c1` exited 1: driver failure'));
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(500);
  });

  it('returns container logs', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lines: 'line1\nline2' });
  });

  it('returns empty logs when docker fails', async () => {
    execMocks.capture.mockRejectedValueOnce(new Error('no such container'));
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow({ id: 1, runtimeId: 'c1' }) } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lines: '' });
  });

  it('returns 404 for logs of an undeployed service', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an invalid create payload', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('exposes an auto url when a wildcard domain is configured', async () => {
    configMock.wildcardDomain = 'example.com';
    try {
      const app = await buildTestApp({
        db: createFakeDb({ findMany: { services: [svcRow({ id: 1, slug: 'web' })] } }),
      });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
      expect(res.statusCode).toBe(200);
      expect(res.json()[0].autoUrl).toBe('web.example.com');
    } finally {
      configMock.wildcardDomain = '';
    }
  });

  it('stops a pm2 service through the pm2 daemon, not docker', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2', name: 'api' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'stopped' });
    expect(pm2Mocks.stop).toHaveBeenCalledWith('api-1', expect.any(Function));
    expect(execMocks.run).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['stop']));
  });

  it('starts a pm2 service through the pm2 daemon', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'running' });
    expect(pm2Mocks.restart).toHaveBeenCalledWith('api-1', expect.any(Function));
  });

  it('restarts a pm2 service through the pm2 daemon', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'running' });
    expect(pm2Mocks.restart).toHaveBeenCalledWith('api-1', expect.any(Function));
  });

  it('treats stopping a missing pm2 process as success (idempotent)', async () => {
    pm2Mocks.stop.mockImplementationOnce((_n: string, cb: (err?: Error | null) => void) =>
      cb(new Error('process api-1 not found')));
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'stopped' });
  });

  it('propagates unexpected pm2 daemon failures during stop instead of claiming success', async () => {
    pm2Mocks.stop.mockImplementationOnce((_n: string, cb: (err?: Error | null) => void) =>
      cb(new Error('RPC timeout')));
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    expect(res.statusCode).toBe(500);
  });

  it('reports 409 and marks the service errored when the pm2 process no longer exists at start', async () => {
    pm2Mocks.restart.mockImplementationOnce((_n: string, cb: (err?: Error | null) => void) =>
      cb(new Error('process api-1 not found')));
    const db = createFakeDb({
      findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
    });
    const { updates } = trackStatusUpdates(db);
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/start', headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(updates).toContainEqual({ status: 'error' });
    expect(updates).not.toContainEqual({ status: 'running' });
  });

  it('propagates unexpected pm2 daemon failures during restart', async () => {
    pm2Mocks.restart.mockImplementationOnce((_n: string, cb: (err?: Error | null) => void) =>
      cb(new Error('RPC timeout')));
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    expect(res.statusCode).toBe(500);
  });

  it('rejects lifecycle ops for an unsupported service type', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, runtimeId: 'x-1', type: 'k8s' }) },
      }),
    });
    await app.register(servicesRoutes);
    for (const op of ['stop', 'start', 'restart']) {
      const res = await app.inject({ method: 'POST', url: `/1/${op}`, headers: asUser() });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('bad_request');
    }
    // Neither the docker CLI nor the pm2 daemon was touched.
    expect(execMocks.run).not.toHaveBeenCalled();
    expect(pm2Mocks.stop).not.toHaveBeenCalled();
    expect(pm2Mocks.restart).not.toHaveBeenCalled();
  });

  it('deletes a service of an unsupported type without touching its runtime', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 1, name: 'odd', type: 'k8s', runtimeId: 'x-1' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    // An unknown service type has no runtime the panel knows how to retire —
    // but the row, its routing and its bridge still go away.
    expect(runtimeRunCalls()).toEqual([]);
    expect(pm2Mocks.delete).not.toHaveBeenCalled();
    expect(proxyMocks.writeDynamicConfig).toHaveBeenCalled();
  });

  it('returns pm2 process logs from the daemon log files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nd-pm2logs-'));
    const out = path.join(dir, 'out.log');
    const err = path.join(dir, 'err.log');
    writeFileSync(out, 'line1\nline2\nline3\n');
    writeFileSync(err, 'boom\n');
    pm2Mocks.describe.mockImplementationOnce((_n: string, cb: (err: Error | null, desc?: unknown[]) => void) =>
      cb(null, [{ name: 'api-1', pm2_env: { pm_out_log_path: out, pm_err_log_path: err } }]));
    try {
      const app = await buildTestApp({
        db: createFakeDb({
          findFirst: { services: svcRow({ id: 1, runtimeId: 'api-1', type: 'pm2' }) },
        }),
      });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
      expect(res.statusCode).toBe(200);
      // Structural, not exact: the log bus may reorder/tail lines without the
      // test breaking (the join of out+err is an implementation detail).
      const lines = res.json().lines as string;
      expect(lines).toContain('line1');
      expect(lines).toContain('line2');
      expect(lines).toContain('line3');
      expect(lines).toContain('boom');
      expect(lines.split('\n')).toHaveLength(4);
      expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['logs']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('r220: a clone keeps the runtime-defining columns and static build fields', async () => {
    const db = createFakeDb({
      findFirst: {
        services: svcRow({
          id: 1, name: 'ghost', slug: 'ghost', cmd: ['node', 'server.js'], templateId: 'ghost',
          templateDatabaseEnv: { database__connection__host: 'host' }, cpuLimitMilli: 1500, replicas: 3, environmentId: 4,
        }),
        buildConfigs: { serviceId: 1, buildPack: 'static', outputDir: 'dist', staticSpa: true, buildArgs: ['NODE_VERSION'] } as any,
      },
      findMany: { envVars: [] as any },
      insert: {
        services: [svcRow({ id: 2, name: 'ghost (Copy)', slug: 'ghost-copy' })],
        buildConfigs: [{ id: 2, serviceId: 2 }] as any,
      },
    });
    const values: Record<string, unknown>[] = [];
    const insert = db.insert.bind(db);
    (db as { insert: unknown }).insert = (table: unknown) => {
      const q = insert(table as never) as { values: (v: Record<string, unknown>) => unknown };
      const original = q.values.bind(q);
      q.values = (v) => {
        values.push(v);
        return original(v);
      };
      return q;
    };
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(values[0]).toMatchObject({
      cmd: ['node', 'server.js'], templateId: 'ghost', templateDatabaseEnv: { database__connection__host: 'host' },
      cpuLimitMilli: 1500, replicas: 3, environmentId: 4,
    });
    expect(values[1]).toMatchObject({ outputDir: 'dist', staticSpa: true, buildArgs: ['NODE_VERSION'] });
  });

  it('strips the operator-managed sourceId from a member-owned clone (create gate, clone path)', async () => {
    // Same trust boundary as create/patch: the clone belongs to the CALLER,
    // and a copied sourceId would let them retarget repoUrl on their own
    // service and exfiltrate with the operator's decrypted token.
    const insertCalls: Record<string, unknown>[] = [];
    const db = createFakeDb({
      findFirst: {
        // The operator attached their source to a member's service — exactly
        // the state a clone must not spread further.
        services: svcRow({ id: 1, name: 'private', slug: 'private', sourceId: 5, ownerUserId: 7 }),
        buildConfigs: null,
      },
      findMany: { envVars: [] as any },
      insert: { services: [svcRow({ id: 2, name: 'private (Copy)', slug: 'private-copy' })] },
    });
    const insert = db.insert.bind(db);
    (db as { insert: unknown }).insert = (table: unknown) => {
      const q = insert(table as never) as { values: (v: Record<string, unknown>) => unknown };
      const original = q.values.bind(q);
      q.values = (v) => {
        insertCalls.push(v);
        return original(v);
      };
      return q;
    };
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    const member = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser({ id: 7, isOperator: false }) });
    expect(member.statusCode).toBe(200);
    expect(insertCalls[0]).toMatchObject({ ownerUserId: 7, sourceId: null });

    insertCalls.length = 0;
    const op = await app.inject({ method: 'POST', url: '/1/clone', headers: asUser() });
    expect(op.statusCode).toBe(200);
    expect(insertCalls[0]).toMatchObject({ ownerUserId: 1, sourceId: 5 });
  });

  it('clones an existing service with its build configs and env vars', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          services: svcRow({ id: 1, name: 'original-svc', slug: 'orig-svc' }),
          buildConfigs: { serviceId: 1, buildPack: 'nixpacks' } as any,
        },
        findMany: {
          envVars: [{ id: 1, serviceId: 1, key: 'PORT', valueEncrypted: 'enc', scope: 'service', scopeKey: null }] as any,
        },
        insert: {
          services: [svcRow({ id: 2, name: 'original-svc (Copy)', slug: 'orig-svc-copy' })],
          buildConfigs: [{ id: 2, serviceId: 2, buildPack: 'nixpacks' }] as any,
          envVars: [{ id: 2, serviceId: 2, key: 'PORT' }] as any,
        },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/1/clone',
      headers: asUser(),
      payload: { name: 'cloned-app' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 2, name: 'original-svc (Copy)' });

    // 404 for missing service
    const app404 = await buildTestApp({ db: createFakeDb({ findFirst: { services: null } }) });
    await app404.register(servicesRoutes);
    const res404 = await app404.inject({ method: 'POST', url: '/99/clone', headers: asUser() });
    expect(res404.statusCode).toBe(404);
  });
});

/**
 * Inline compose stacks: a compose file pasted into the wizard instead of
 * cloned from a repository. The YAML is stored on the service row and written
 * into the workspace; `composeWorkspace` is mocked so these tests assert the
 * WIRING (was it called, with what) without touching the filesystem — the file
 * itself is covered in test/lib/composeWorkspace.test.ts.
 */
describe('inline compose stacks', () => {
  const STACK = ['services:', '  web:', '    image: nginx:alpine', '  db:', '    image: postgres:16'].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const appWith = async (over: Record<string, unknown> = {}) =>
    buildTestApp({
      db: createFakeDb({
        insert: { services: [svcRow({ id: 4, name: 'Stack', slug: 'stack', type: 'compose', ...over })] },
        findMany: { envVars: [] },
      }),
    });

  it('stores the YAML, derives the routed service and materialises the workspace file', async () => {
    const app = await appWith();
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'Stack', type: 'compose', composeContent: STACK, build: { buildPack: 'auto', baseDir: '/' } },
    });

    expect(res.statusCode).toBe(200);
    expect(composeWorkspaceMocks.materialiseComposeFile).toHaveBeenCalledWith(4, STACK);
    expect(res.json()).toMatchObject({ id: 4, type: 'compose' });
  });

  it('refuses a composeService the file does not declare', async () => {
    const app = await appWith();
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'Stack', type: 'compose', composeContent: STACK, composeService: 'nope' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/not declared in the compose file/);
    expect(composeWorkspaceMocks.materialiseComposeFile).not.toHaveBeenCalled();
  });

  it('refuses a stack the platform cannot run (preflight) before creating anything', async () => {
    const app = await appWith();
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: {
        name: 'Stack',
        type: 'compose',
        composeContent: 'services:\n  web:\n    image: nginx\n    env_file: .env\n',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/env_file is not supported/);
    expect(composeWorkspaceMocks.materialiseComposeFile).not.toHaveBeenCalled();
  });

  it('refuses a stack with no services', async () => {
    // `docker compose up` on such a file succeeds while running nothing — the
    // deploy would go green with no containers.
    const app = await appWith();
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'Stack', type: 'compose', composeContent: 'version: "3"\n' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/no services declared/);
  });

  it('is operator-only, like every other compose deploy', async () => {
    const app = await appWith();
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { name: 'Stack', type: 'compose', composeContent: STACK },
    });

    expect(res.statusCode).toBe(403);
  });

  // F985: create stored these for a compose row that never applies them —
  // held to the same rule as PATCH and /limits (F961). 0/null stay "unset".
  it('F985: refuses a host port and resource limits on a compose create', async () => {
    const inserts: unknown[] = [];
    const app = await buildTestApp({
      db: createFakeDb({
        insert: {
          services: (v: unknown) => {
            inserts.push(v);
            return [svcRow({ id: 4, name: 'Stack', slug: 'stack', type: 'compose' })];
          },
        },
        findMany: { envVars: [] },
      }),
    });
    await app.register(servicesRoutes);
    const create = (extra: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { name: 'Stack', type: 'compose', composeContent: STACK, ...extra } });

    const res = await create({ publishedPort: 18080, memLimitMb: 256 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/^Compose services do not support publishedPort, memLimitMb/);
    expect(inserts).toEqual([]);
    expect(composeWorkspaceMocks.materialiseComposeFile).not.toHaveBeenCalled();

    expect((await create({ publishedPort: null, cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0 })).statusCode).toBe(200);
    expect(inserts).toHaveLength(1);
  });

  it('PATCH rewrites the workspace copy of an existing stack', async () => {
    const next = 'services:\n  web:\n    image: nginx:1.27\n';
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          services: svcRow({ id: 4, slug: 'stack', type: 'compose', composeService: 'web', composeContent: STACK }),
        },
        update: { services: [svcRow({ id: 4, slug: 'stack', type: 'compose', composeContent: next })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/4',
      headers: asUser(),
      payload: { composeContent: next },
    });

    expect(res.statusCode).toBe(200);
    expect(composeWorkspaceMocks.materialiseComposeFile).toHaveBeenCalledWith(4, next);
  });

  it('PATCH refuses compose YAML for a service whose file comes from its repository', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow({ id: 4, slug: 'stack', type: 'compose', repoUrl: 'https://github.com/a/b.git' }) },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/4',
      headers: asUser(),
      payload: { composeContent: STACK },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/no inline compose stack/);
    expect(composeWorkspaceMocks.materialiseComposeFile).not.toHaveBeenCalled();
  });

  // F961: the compose builder publishes no host port and applies no docker
  // resource flags, so these answered 200 and changed nothing (same rule as
  // compose template deploys, F904). 0/null stay "unset".
  it('F961: refuses a host port and resource limits a compose service would ignore', async () => {
    const stack = svcRow({ id: 4, slug: 'stack', type: 'compose', composeService: 'web', composeContent: STACK, status: 'running', runtimeId: 'ndcmp-stack-web-1' });
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: stack }, update: { services: [stack] } }),
    });
    await app.register(servicesRoutes);
    const patch = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url, headers: asUser(), payload });

    const port = await patch('/4', { name: 'Stack', publishedPort: 18080, memLimitMb: 256 });
    expect(port.statusCode).toBe(400);
    expect(port.json().error.message).toMatch(/^Compose services do not support publishedPort, memLimitMb/);
    const limits = await patch('/4/limits', { cpuShares: 512, cpuLimitMilli: 500 });
    expect(limits.statusCode).toBe(400);
    expect(limits.json().error.message).toMatch(/^Compose services do not support cpuShares, cpuLimitMilli/);
    expect(execMocks.capture).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['update']));

    expect((await patch('/4', { publishedPort: null, cpuShares: 0 })).statusCode).toBe(200);
    expect((await patch('/4/limits', { cpuShares: null, memLimitMb: 0 })).statusCode).toBe(200);
    // Switching to docker in the same PATCH makes them real again.
    expect((await patch('/4', { type: 'docker', publishedPort: 18080 })).statusCode).toBe(200);
  });

  it('withholds the YAML from a member — a compose file can carry inline credentials', async () => {
    // Writing it is operator-only (PATCH runs the compose host-privilege
    // gate); reading has to match, or a member reads secrets the Environment
    // tab would never show them.
    // The member OWNS this service — visibility is not the point here, the
    // withheld field is.
    const row = svcRow({ id: 4, slug: 'stack', type: 'compose', ownerUserId: 7, composeContent: STACK });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: row } }) });
    await app.register(servicesRoutes);

    const res = await app.inject({ method: 'GET', url: '/4', headers: asUser({ id: 7, isOperator: false }) });
    expect(res.statusCode).toBe(200);
    expect(res.json().composeContent).toBeNull();
  });

  it('serves the stored YAML on the detail route only', async () => {
    const row = svcRow({ id: 4, slug: 'stack', type: 'compose', composeContent: STACK });
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: row }, findMany: { services: [row] } }),
    });
    await app.register(servicesRoutes);

    const detail = await app.inject({ method: 'GET', url: '/4', headers: asUser() });
    expect(detail.json().composeContent).toBe(STACK);

    // The list ships every service on the host; a 256 KiB YAML per row has no
    // business in it.
    const list = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(list.json()[0]).not.toHaveProperty('composeContent');
  });

  it('previews a pasted file without creating anything', async () => {
    const app = await buildTestApp({ db: createFakeDb({}) });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/compose/preview',
      headers: asUser(),
      payload: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the compose magic-token syntax is the literal under test
        content: 'services:\n  web:\n    image: nginx\n    environment:\n      KEY: ${SERVICE_PASSWORD_32}\n',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      services: ['web'],
      suggestedService: 'web',
      magicTokens: ['SERVICE_PASSWORD_32'],
      release: { recordable: true, blockers: [], dependsOn: [], carries: 0 },
    });
    expect(composeWorkspaceMocks.materialiseComposeFile).not.toHaveBeenCalled();
  });

  it('N14: says from the file whether the next deploy leaves a restorable release record, and what keeps it', async () => {
    const app = await buildTestApp({ db: createFakeDb({}) });
    await app.register(servicesRoutes);
    const preview = (content: string) => app.inject({ method: 'POST', url: '/compose/preview', headers: asUser(), payload: { content } });

    const clean = await preview('services:\n  web:\n    image: nginx\n    volumes:\n      - data:/data\n    environment:\n      - PASS\nvolumes:\n  data: {}\n');
    expect(clean.json().release).toEqual({ recordable: true, blockers: [], dependsOn: ['PASS'], carries: 0 });

    const bound = await preview('services:\n  web:\n    image: nginx\n    volumes:\n      - ./site:/usr/share/nginx/html:ro\n');
    expect(bound.json().release).toEqual({
      recordable: false,
      blockers: [{ service: 'web', field: 'volumes', message: 'Service web mounts a bind or anonymous volume: a recorded release keeps named volumes only' }],
      dependsOn: [],
      carries: 0,
    });

    // An env file is resolved into the model, so it is not what keeps a record; the paste step refuses it all the same.
    const envFile = await preview('services:\n  web:\n    image: nginx\n    env_file: .env\n');
    expect(envFile.json().ok).toBe(false);
    expect(envFile.json().release.recordable).toBe(true);

    // A secret or config read from a file on the host is carried in the record.
    const onHost = await preview('services:\n  web:\n    image: nginx\n    secrets:\n      - cert\nsecrets:\n  cert:\n    file: /etc/stack/cert.pem\n');
    expect(onHost.json()).toMatchObject({ ok: true, release: { recordable: true, blockers: [], dependsOn: [], carries: 1 } });

    // One read from a file next to the Compose file cannot be one here: the panel writes that file and no other,
    // so the deploy is refused while the file can still be changed.
    const beside = await preview('services:\n  web:\n    image: nginx\n    secrets:\n      - cert\n    configs:\n      - nginx\nsecrets:\n  cert:\n    file: ./cert.pem\nconfigs:\n  nginx:\n    file: nginx.conf\n');
    expect(beside.json().ok).toBe(false);
    expect(beside.json().reasons).toEqual([
      'Service web reads the secret cert from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute',
      'Service web reads the config nginx from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute',
    ]);
    expect(beside.json().release).toMatchObject({ recordable: false, carries: 0 });
    expect(beside.json().release.blockers.map((b: { field: string }) => b.field)).toEqual(['secrets', 'configs']);

    // Read from an environment variable: the deploy can run, the record is not made.
    const fromEnv = await preview('services:\n  web:\n    image: nginx\n    secrets:\n      - key\nsecrets:\n  key:\n    environment: KEY_VALUE\n');
    expect(fromEnv.json().ok).toBe(true);
    expect(fromEnv.json().release).toEqual({
      recordable: false,
      blockers: [{ service: 'web', field: 'secrets', message: 'Service web reads the secret key from an environment variable: a recorded release does not carry it' }],
      dependsOn: [],
      carries: 0,
    });
  });

  it('reports why a bad file cannot run instead of failing the request', async () => {
    // The wizard renders `reasons` inline; a 400 here would be a dead end.
    const app = await buildTestApp({ db: createFakeDb({}) });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/compose/preview',
      headers: asUser(),
      payload: { content: 'services: [oops\n' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(false);
    expect(res.json().reasons.join(' ')).toMatch(/unparsable YAML/);
    // Nothing to say of a file that cannot run.
    expect(res.json().release).toEqual({ recordable: false, blockers: [], dependsOn: [], carries: 0 });
  });

  it('refuses the preview to a member (it is the analysis half of a host-privileged deploy)', async () => {
    const app = await buildTestApp({ db: createFakeDb({}) });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/compose/preview',
      headers: asUser({ id: 7, isOperator: false }),
      payload: { content: 'services:\n  web:\n    image: nginx\n' },
    });

    expect(res.statusCode).toBe(403);
  });
});

// G4.4: the paketo and heroku build packs build on the panel host only.
describe('G4.4: buildpacks on a node-built service', () => {
  const operator = asUser({ id: 1, isOperator: true });

  it('refuses switching a node-built service to buildpacks, but not one that builds on the panel', async () => {
    for (const [buildOn, status] of [[null, 400], ['panel', 200]] as const) {
      const pinned = svcRow({ id: 1, ownerUserId: 1, serverId: 3, runtimeId: 'web-9', buildOn });
      const app = await buildTestApp({
        db: createFakeDb({ findFirst: { services: pinned, buildConfigs: { serviceId: 1, buildPack: 'auto' } }, update: { services: [pinned] } }),
      });
      await app.register(servicesRoutes);
      const res = await app.inject({ method: 'PATCH', url: '/1', headers: operator, payload: { build: { buildPack: 'paketo' } } });
      expect(res.statusCode, `buildOn=${buildOn}: ${res.body}`).toBe(status);
      if (status === 400) {
        expect(res.json().error.code).toBe('remote_deploy_unsupported');
        expect(res.json().error.message).toMatch(/build on the panel host only/);
      }
    }
  });
});

// r522: deploy hooks run on the PANEL host (pipeline runHook), so a
// node-pinned service carrying one ran it on the wrong machine. Saving that
// combination is refused where it is introduced; an existing pinned service
// with a hook stays editable (its deploy is refused with the fix named).
describe('r522: deploy hooks on a node-pinned service', () => {
  const operator = asUser({ id: 1, isOperator: true });
  const pinned = svcRow({ id: 1, ownerUserId: 1, serverId: 3, runtimeId: 'web-9' });

  it('refuses setting a hook on a pinned service, and pinning a hook-carrying one', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: pinned, buildConfigs: { serviceId: 1, buildPack: 'auto' } }, update: { services: [pinned] } }),
    });
    await app.register(servicesRoutes);
    const setHook = await app.inject({
      method: 'PATCH', url: '/1', headers: operator, payload: { build: { preDeployCmd: 'npm run migrate' } },
    });
    expect(setHook.statusCode).toBe(400);
    expect(setHook.json().error.code).toBe('remote_deploy_unsupported');
    expect(setHook.json().error.message).toMatch(/pre-deploy hook runs on the panel host/);

    const local = svcRow({ id: 1, ownerUserId: 1, serverId: null, runtimeId: 'web-9' });
    const pinApp = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: local, buildConfigs: { serviceId: 1, buildPack: 'auto', preStopCmd: 'npm run drain' } },
        update: { services: [local] },
      }),
    });
    await pinApp.register(servicesRoutes);
    const pin = await pinApp.inject({ method: 'PATCH', url: '/1', headers: operator, payload: { serverId: 3 } });
    expect(pin.statusCode).toBe(400);
    expect(pin.json().error.message).toMatch(/pre-stop hook/);
  });

  it('keeps an existing pinned service with a hook editable, and lets the hook be cleared', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: pinned, buildConfigs: { serviceId: 1, buildPack: 'auto', preDeployCmd: 'npm run migrate' } },
        update: { services: [pinned], buildConfigs: [{ serviceId: 1 }] },
      }),
    });
    await app.register(servicesRoutes);
    const rename = await app.inject({ method: 'PATCH', url: '/1', headers: operator, payload: { name: 'renamed' } });
    expect(rename.statusCode).toBe(200);
    const clear = await app.inject({ method: 'PATCH', url: '/1', headers: operator, payload: { build: { preDeployCmd: '' } } });
    expect(clear.statusCode).toBe(200);
  });

  it('refuses creating a pinned service with a hook', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ insert: { services: [svcRow({ id: 4, name: 'My App', slug: 'my-app' })] } }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({
      method: 'POST', url: '/', headers: operator,
      payload: { ...validCreate, serverId: 3, build: { buildPack: 'auto', baseDir: '/', postDeployCmd: 'curl -fsS http://x' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/post-deploy hook runs on the panel host/);
  });
});

// F888: the stop route wrote `stopped` only after `docker stop` returned. A
// runtime-reconcile pass inside that window saw a `running` row over an exited
// container and started it again — for good, since the reconcile never visits
// a `stopped` row. Real routes + real reconcile plugin on a migrated SQLite;
// gated (the fake `docker stop` blocks until one interval pass has finished).
describe('F888: stop vs the runtime reconcile (real SQLite, gated)', () => {
  const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const capture = execMocks.capture as unknown as ReturnType<typeof vi.fn>;

  it('cancels a pending routing transition when stopping the live service', async () => {
    const connection = createDb({ url: ':memory:' });
    const { db } = connection;
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [user] = await db.insert(users).values({ email: 'stop-transition@example.test', passwordHash: 'h', isInstanceOperator: true }).returning();
    const [svc] = await db.insert(services).values({ name: 'web', slug: 'web', ownerUserId: user!.id, type: 'docker', status: 'running', runtimeId: 'web-c1' }).returning();
    await db.insert(deployments).values([
      { id: 1, serviceId: svc!.id, status: 'deploying', createdAt: new Date(1000) },
      { id: 2, serviceId: svc!.id, status: 'queued', createdAt: new Date(2000) },
    ]);
    const app = await buildTestApp({ db });
    try {
      await app.register(servicesRoutes);
      const result = await app.inject({ method: 'POST', url: `/${svc!.id}/stop`, headers: asUser({ id: user!.id, isOperator: true }) });
      expect(result.statusCode).toBe(200);
      expect(await db.query.deployments.findFirst({ where: eq(deployments.id, 1) })).toMatchObject({ status: 'cancelled', finishedAt: expect.any(Date) });
      expect(await db.query.deployments.findFirst({ where: eq(deployments.id, 2) })).toMatchObject({ status: 'queued' });
      expect(await db.query.services.findFirst({ where: eq(services.id, svc!.id) })).toMatchObject({ status: 'stopped' });
    } finally { await app.close(); connection.client?.close(); }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    capture.mockImplementation(async () => 'line1\nline2');
  });

  async function setup() {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [u] = await db.insert(users).values({ email: 'op@x', passwordHash: 'h', isInstanceOperator: true }).returning();
    const [svc] = await db
      .insert(services)
      .values({ name: 'web', slug: 'web', ownerUserId: u!.id, type: 'docker', status: 'running', runtimeId: 'web-c1', replicas: 2 })
      .returning();
    const containers = new Map([['web-c1', 'running'], ['web-c1-r2', 'running']]);
    const hooks: { onStop: (() => Promise<void>) | null } = { onStop: null };
    capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'stop') {
        for (const n of args.slice(3)) containers.set(n, 'exited');
        await hooks.onStop?.();
        return '';
      }
      if (args[0] === 'start') {
        for (const n of args.slice(1)) containers.set(n, 'running');
        return '';
      }
      if (args[0] === 'inspect' && args[2] === '{{.State.Status}}') return containers.get(args[3]!) ?? '';
      if (args[0] === 'inspect' && args[2] === '{{.State.OOMKilled}}|{{.State.ExitCode}}') return 'false|0';
      return '';
    });
    // Pass boundaries: the local list query, then the remote one (= the end).
    let pass: { calls: number; done: ReturnType<typeof deferred> } | null = null;
    const q = db.query.services as unknown as { findMany: (...a: unknown[]) => Promise<unknown[]> };
    const findMany = q.findMany.bind(q);
    q.findMany = async (...a: unknown[]) => {
      const rows = await findMany(...a);
      if (pass && ++pass.calls === 2) pass.done.resolve();
      return rows;
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const app = await buildTestApp({ db });
    await app.register(servicesRoutes);
    await app.register(runtimeStatePlugin);
    pass = { calls: 0, done: deferred() };
    await app.ready(); // the onReady pass: everything running, nothing to do
    await pass.done.promise;
    const runPass = async () => {
      pass = { calls: 0, done: deferred() };
      vi.advanceTimersByTime(60_000);
      await pass.done.promise;
    };
    const status = async () => (await db.select({ s: services.status }).from(services).where(eq(services.id, svc!.id)))[0]?.s;
    const stop = () => app.inject({ method: 'POST', url: `/${svc!.id}/stop`, headers: asUser({ id: u!.id, isOperator: true }) });
    const starts = () => capture.mock.calls.filter((c) => (c[1] as string[])[0] === 'start').length;
    return { app, containers, hooks, runPass, status, stop, starts };
  }

  it('a reconcile pass inside the docker-stop window leaves the service stopped', async () => {
    const s = await setup();
    const issued = deferred();
    const release = deferred();
    let rowDuringStop: string | undefined;
    s.hooks.onStop = async () => {
      rowDuringStop = await s.status();
      issued.resolve();
      await release.promise;
    };
    const resP = s.stop();
    await issued.promise;
    await s.runPass();
    release.resolve();
    expect((await resP).statusCode).toBe(200);
    expect(rowDuringStop).toBe('stopped');
    expect(await s.status()).toBe('stopped');
    expect(s.containers.get('web-c1')).toBe('exited');
    expect(s.containers.get('web-c1-r2')).toBe('exited');
    expect(s.starts()).toBe(0);
    await s.app.close();
  });

  it('a failed stop restores the previous status instead of leaving `stopped` over a live container', async () => {
    const s = await setup();
    s.hooks.onStop = async () => {
      s.containers.set('web-c1', 'running');
      s.containers.set('web-c1-r2', 'running');
      throw new Error('`docker stop` exited 1: Cannot connect to the Docker daemon at unix:///var/run/docker.sock');
    };
    expect((await s.stop()).statusCode).toBe(503);
    expect(await s.status()).toBe('running');
    await s.app.close();
  });
});
