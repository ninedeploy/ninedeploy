/**
 * r656: bundle import against a migrated SQLite — the transaction, the owner
 * and the domain claim rules are database behaviour a fake cannot show.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildConfigs, createDb, databaseAttachments, databases, domains, services, users, webhooks, type DB } from '@ninedeploy/db';

// The retained-volume probe asks Docker.
vi.mock('../src/lib/retainedSlugVolume.js', () => ({ assertSlugVolumeNotRetained: vi.fn(async () => undefined) }));

const { serviceMigrationRoutes } = await import('../src/modules/serviceMigration.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

let db: DB;
let close: () => void;
let dir: string;
let opId: number;

// A file database: the import runs a transaction, and an in-memory libsql
// client has a single connection that a transaction holds.
beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-import-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  const [op] = await db.insert(users).values({ email: 'op@x', passwordHash: 'h', isInstanceOperator: true }).returning();
  opId = op!.id;
});

afterEach(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

const bundle = (over: Record<string, unknown> = {}) => ({
  version: '1.0.0',
  exportedAt: '2026-01-01T00:00:00.000Z',
  service: { name: 'Imported', type: 'docker', repoUrl: null, branch: 'main', image: 'nginx:1', port: 80, volumeMount: null, healthPath: '/', cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0 },
  buildConfig: null,
  envVars: [{ key: 'PORT', value: '80', isSecret: false }],
  domains: [{ hostname: 'shop.example.com', path: '/', ssl: true }],
  webhooks: [{ branch: 'main', events: ['push'], secret: 's3cret' }],
  attachments: [],
  ...over,
});

async function importBundle(payload: unknown) {
  const app = await buildTestApp({ db });
  await app.register(serviceMigrationRoutes, { prefix: '/services' });
  const res = await app.inject({ method: 'POST', url: '/services/import', headers: asUser({ id: opId }), payload: payload as object });
  await app.close();
  return res;
}

describe('POST /services/import (r656)', () => {
  it('the importing operator owns the new service and its domain goes live', async () => {
    const res = await importBundle(bundle());
    expect(res.statusCode).toBe(200);
    const [svc] = await db.select().from(services);
    expect(svc!.ownerUserId).toBe(opId);
    const [d] = await db.select().from(domains);
    expect(d).toMatchObject({ serviceId: svc!.id, hostname: 'shop.example.com', status: 'active' });
  });

  it('refuses a hostname another service routes with a 409 naming it, and writes nothing', async () => {
    const [other] = await db.insert(services).values({ name: 'shop', slug: 'shop', ownerUserId: opId }).returning();
    await db.insert(domains).values({ serviceId: other!.id, hostname: 'shop.example.com', path: '/', status: 'active' });
    const res = await importBundle(bundle());
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain(`shop.example.com is already routed by service #${other!.id}`);
    expect(await db.select().from(services)).toHaveLength(1);
  });

  it('refuses stacking a longer path onto another service\u2019s hostname', async () => {
    const [other] = await db.insert(services).values({ name: 'shop', slug: 'shop', ownerUserId: opId }).returning();
    await db.insert(domains).values({ serviceId: other!.id, hostname: 'shop.example.com', path: '/', status: 'active' });
    const res = await importBundle(bundle({ domains: [{ hostname: 'Shop.Example.com', path: '/admin', ssl: true }] }));
    expect(res.statusCode).toBe(409);
    expect(await db.select().from(domains)).toHaveLength(1);
  });

  it('rolls the whole import back when a later write fails', async () => {
    // Any failure after the service row: simulated with a trigger on webhooks.
    await db.run(sql`CREATE TRIGGER fail_webhooks BEFORE INSERT ON webhooks BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const res = await importBundle(bundle());
    expect(res.statusCode).toBe(500);
    expect(await db.select().from(services)).toHaveLength(0);
    expect(await db.select().from(domains)).toHaveLength(0);
    expect(await db.select().from(webhooks)).toHaveLength(0);
  });

  it('rejects a malformed webhook or domain with a 400 before writing anything', async () => {
    const bad = await importBundle(bundle({ webhooks: [{ branch: 'main', events: ['push'], secret: 42 }] }));
    expect(bad.statusCode).toBe(400);
    const badDomain = await importBundle(bundle({ domains: [{ hostname: 'x.example.com', path: 'no-slash', ssl: true }] }));
    expect(badDomain.statusCode).toBe(400);
    expect(await db.select().from(services)).toHaveLength(0);
  });

  it('F192: refuses an attachment env alias that would inject lines into the deploy env-file', async () => {
    await db.insert(databases).values({ name: 'pg', slug: 'pg', engine: 'postgres', status: 'running', passwordEncrypted: 'x', ownerUserId: opId });
    const res = await importBundle(bundle({ attachments: [{ envAlias: 'X\nLD_PRELOAD=/tmp/evil.so\nY', databaseName: 'pg', databaseEngine: 'postgres' }] }));
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(services)).toHaveLength(0);
    expect(await db.select().from(databaseAttachments)).toHaveLength(0);
  });

  it('F194: refuses a leading-dash branch or a file:// repo the create path refuses, writing nothing', async () => {
    const repo = { image: null, repoUrl: 'https://github.com/acme/web.git' };
    const dash = await importBundle(bundle({ service: { ...bundle().service, ...repo, branch: '--pathspec-from-file=/etc/passwd' } }));
    const file = await importBundle(bundle({ service: { ...bundle().service, ...repo, repoUrl: 'file:///var/lib/ninedeploy/repos/12' } }));
    expect([dash.statusCode, file.statusCode]).toEqual([400, 400]);
    expect(await db.select().from(services)).toHaveLength(0);
  });

  it('F193: a webhook path filter survives export -> import', async () => {
    const first = await importBundle(bundle({ webhooks: [{ branch: 'main', events: ['push'], secret: 's3cret', watchPaths: 'apps/web/**' }] }));
    expect(first.statusCode).toBe(200);
    const app = await buildTestApp({ db });
    await app.register(serviceMigrationRoutes, { prefix: '/services' });
    const exp = await app.inject({ method: 'GET', url: `/services/${first.json().serviceId}/export`, headers: asUser({ id: opId }) });
    await app.close();
    const second = await importBundle({ ...exp.json(), domains: [] });
    expect(second.statusCode).toBe(200);
    const hooks = await db.select().from(webhooks);
    expect(hooks.map((w) => w.watchPaths)).toEqual(['apps/web/**', 'apps/web/**']);
  });

  it('rejects invalid volumeMount, port, webhook branch, and duplicate envVars with 400 before writing (F2281)', async () => {
    const cases = [
      bundle({ domains: [], service: { ...bundle().service, volumeMount: '../../etc/passwd' } }),
      bundle({ domains: [], service: { ...bundle().service, port: -1 } }),
      bundle({ domains: [], webhooks: [{ branch: '--upload-pack=evil', events: ['push'], secret: 's3cret' }] }),
      bundle({ domains: [], envVars: [{ key: 'PORT', value: '80', isSecret: false }, { key: 'PORT', value: '81', isSecret: false }] }),
    ];
    for (const c of cases) expect((await importBundle(c)).statusCode).toBe(400);
    expect(await db.select().from(services)).toHaveLength(0);
  });
});

describe('what a bundle carries of a service', () => {
  const roundTrip = async (id: number) => {
    const app = await buildTestApp({ db });
    await app.register(serviceMigrationRoutes, { prefix: '/services' });
    const exported = (await app.inject({ method: 'GET', url: `/services/${id}/export`, headers: asUser({ id: opId }) })).json();
    await app.close();
    await db.delete(services);
    return { exported, res: await importBundle(exported) };
  };

  it('F2067: a domain keeps its allowlist, password, headers, rate limit and redirects; the www redirect is named', async () => {
    const [s] = await db.insert(services).values({ name: 'admin', slug: 'admin', ownerUserId: opId }).returning();
    const kept = { ipAllowlist: '10.0.0.0/8', headers: '[{"name":"X-Frame-Options","value":"DENY"}]', rateLimitAverage: 10, rateLimitBurst: 20, redirects: [{ regex: '^/old$', replacement: '/new', permanent: true }] };
    // A password stored before passwords were hashed leaves the panel hashed.
    await db.insert(domains).values({ serviceId: s!.id, hostname: 'admin.example.com', path: '/', status: 'active', basicAuth: '["ops:legacy-plain"]', redirectWww: true, ...kept });
    const { exported, res } = await roundTrip(s!.id);
    expect(JSON.stringify(exported)).not.toContain('legacy-plain');
    expect(res.statusCode).toBe(200);
    const [d] = await db.select().from(domains);
    expect(d).toMatchObject({ status: 'active', redirectWww: false, ...kept });
    expect(d!.basicAuth).toMatch(/^\["ops:\$apr1\$/);
    expect(res.json().settings.skipped).toEqual([{ setting: 'admin.example.com www redirect', reason: expect.stringContaining('turn it on') }]);
    for (const routing of [{ ipAllowlist: '10.0.0.0/33' }, { basicAuth: 'admin:' }]) {
      const refused = await importBundle(bundle({ domains: [{ hostname: 'x.example.com', path: '/', ssl: true, routing }] }));
      expect(refused.statusCode, refused.body).toBe(400);
    }
    const bad = await importBundle(bundle({ domains: [{ hostname: 'x.example.com', path: '/', ssl: true, routing: { ipAllowlist: 5 } }] }));
    expect(bad.statusCode).toBe(400);
  });

  it('F2066: its build, health check, command, labels and replicas arrive; container options of the operator are named', async () => {
    const own = { healthCheck: 'command' as const, healthCommand: 'pg_isready', healthTimeoutSeconds: 60, replicas: 3, cmd: ['serve', '--port', '80'], dockerLabels: { team: 'web' }, gitLfs: true };
    const [s] = await db.insert(services).values({ name: 'site', slug: 'site', ownerUserId: opId, dockerSocket: true, ...own }).returning();
    const build = { buildPack: 'static' as const, outputDir: 'build/client', staticSpa: false, buildArgs: ['API_BASE'], buildTarget: 'web', restartPolicy: 'on-failure:3', stopGraceSeconds: 60, preDeployCmd: 'a', postDeployCmd: 'b', preStopCmd: 'drain' };
    await db.insert(buildConfigs).values({ serviceId: s!.id, ...build });
    const { res } = await roundTrip(s!.id);
    expect(res.statusCode).toBe(200);
    expect((await db.select().from(services))[0]).toMatchObject({ ...own, dockerSocket: false });
    expect((await db.select().from(buildConfigs))[0]).toMatchObject(build);
    expect(res.json().notCarried.join()).toContain('Docker socket');
    // What the ordinary routes refuse, a bundle cannot bring.
    for (const over of [{ buildConfig: { buildPack: 'auto', restartPolicy: 'x; rm' } }, { service: { name: 'x', type: 'docker', branch: 'main', replicas: 99 } }, { service: { name: 'x', type: 'docker', branch: 'main', cmd: 'sh' } }]) {
      expect((await importBundle(bundle({ domains: [], ...over }))).statusCode).toBe(400);
    }
    // A bundle of an older panel names none of it.
    expect((await importBundle(bundle({ domains: [], buildConfig: { buildPack: 'auto', baseDir: '/', installCmd: null, buildCmd: null, startCmd: null, dockerfilePath: null } }))).statusCode).toBe(200);
  });

  it('F2068: an inline Dockerfile the panel would refuse is skipped with its reason', async () => {
    for (const [content, ok] of [['FROM nginx:1\n', true], ['not a Dockerfile', false], [`FROM nginx\n${'#'.repeat(300_000)}`, false]] as const) {
      const res = await importBundle(bundle({ domains: [], settings: { inlineDockerfile: content } }));
      expect(res.json().settings.applied.includes('inline Dockerfile')).toBe(ok);
      expect(res.json().settings.skipped).toHaveLength(ok ? 0 : 1);
    }
  });
});

// ── 0.16 T6 node databases ──
describe('T6: an imported service attaches only databases on its own host (design §5.5)', () => {
  it('a same-named database on a node is not attached to the (panel-host) imported service; a panel one is', async () => {
    const { servers } = await import('@ninedeploy/db');
    const { encrypt } = await import('../src/lib/crypto.js');
    const [node] = await db.insert(servers).values({ name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: encrypt('t'), status: 'online' }).returning();
    await db.insert(databases).values({ name: 'orders', slug: 'orders', engine: 'postgres', status: 'running', passwordEncrypted: 'x', ownerUserId: opId, serverId: node!.id, nodeContainerName: 'nd-db-orders' });
    await db.insert(databases).values({ name: 'pg', slug: 'pg', engine: 'postgres', status: 'running', passwordEncrypted: 'x', ownerUserId: opId, containerName: 'nd-db-pg' });
    const res = await importBundle(
      bundle({
        domains: [],
        attachments: [
          { envAlias: 'ORDERS_URL', databaseName: 'orders', databaseEngine: 'postgres' },
          { envAlias: 'DATABASE_URL', databaseName: 'pg', databaseEngine: 'postgres' },
        ],
      }),
    );
    expect(res.statusCode).toBe(200);
    expect((await db.select().from(databaseAttachments)).map((a) => a.envAlias)).toEqual(['DATABASE_URL']);
  });
});
// ── end 0.16 T6 ──
