import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databaseAttachments, databases, runMigrations, servers, services, users } from '@ninedeploy/db';
import { attachmentRoutes, databasesRoutes } from '../src/modules/databases.js';
import { encrypt } from '../src/lib/crypto.js';
import { studioCookieValid } from '../src/modules/studioProxy.js';
import { asUser, attachmentRow, backupRow, buildTestApp, createFakeDb, dbRow, svcRow } from './helpers.js';

const engineMocks = vi.hoisted(() => ({
  startDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('starting'); }),
  stopDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('stopping'); }),
  restartDatabase: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('restarting'); }),
  databaseLogs: vi.fn(async (_d: unknown, _lines?: number) => ['log line 1', 'log line 2']),
  connectionString: vi.fn(() => 'postgres://conn'),
  defaultPort: vi.fn((_engine: string) => 5432),
  startDatabaseStudio: vi.fn(async (_d: unknown, _port: number, log: (l: string) => void) => { log('studio starting'); }),
  stopDatabaseStudio: vi.fn(async (_d: unknown, log: (l: string) => void) => { log('studio stopping'); }),
  adoptRetainedVolume: vi.fn(async () => ({ action: 'fresh' as const })),
  // Default: no volume of that name on the host. Never the real docker probe.
  volumeExists: vi.fn(async (_name: string) => false),
}));

// Partial ENGINES: `mysql` is a valid schema enum value but intentionally
// missing here so the "Unknown engine" branch of the create route is reachable.
vi.mock('../src/engine/database.js', async (importOriginal) => {
  // The real module is imported for its pure helpers (needsVolumeAdoption —
  // the adopted/retried gate under test); everything that touches docker or
  // the DB driver is stubbed below. The ENGINES override stays partial:
  // `mysql` is a valid schema enum value but intentionally missing here so
  // the "Unknown engine" branch of the create route is reachable.
  const actual = await importOriginal<typeof import('../src/engine/database.js')>();
  return {
    ...actual,
    ENGINES: {
      postgres: { username: () => 'nine', dbName: () => 'app' },
      redis: { username: () => undefined, dbName: () => undefined },
    },
    startDatabase: engineMocks.startDatabase,
    stopDatabase: engineMocks.stopDatabase,
    restartDatabase: engineMocks.restartDatabase,
    databaseLogs: engineMocks.databaseLogs,
    connectionString: engineMocks.connectionString,
    defaultPort: engineMocks.defaultPort,
    startDatabaseStudio: engineMocks.startDatabaseStudio,
    stopDatabaseStudio: engineMocks.stopDatabaseStudio,
    adoptRetainedVolume: engineMocks.adoptRetainedVolume,
    volumeExists: engineMocks.volumeExists,
  };
});

// F890: detach shells out to `docker network disconnect`. Pass-through to the
// real exec unless a test installs a fake, so every other test is unchanged.
const execHook = vi.hoisted(() => ({ capture: null as null | ((cmd: string, args: string[]) => Promise<string>) }));
vi.mock('../src/lib/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/exec.js')>();
  return {
    ...actual,
    capture: (...a: Parameters<typeof actual.capture>) => (execHook.capture ? execHook.capture(a[0], a[1]) : actual.capture(...a)),
  };
});

const pgbouncerMocks = vi.hoisted(() => ({ disablePgbouncer: vi.fn(async () => undefined) }));
vi.mock('../src/lib/pgbouncer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/pgbouncer.js')>()),
  disablePgbouncer: pgbouncerMocks.disablePgbouncer,
}));

// r646: the off-site copies of a deleted database's backups are removed too —
// the real lib/backupRemote runs, only the S3 transport is stubbed.
const s3Mocks = vi.hoisted(() => ({ s3Delete: vi.fn(async () => undefined) }));
vi.mock('../src/lib/s3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/s3.js')>()),
  s3Delete: s3Mocks.s3Delete,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('databases routes', () => {
  it('lists databases', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findMany: {
          databases: [
            { ...dbRow({ id: 1, status: 'running' }), attachments: [{ id: 1, service: { id: 10, name: 'web', slug: 'web' } }, { id: 2, service: null }] },
            dbRow({ id: 2, status: 'stopped', engine: 'redis' }),
          ],
        },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows[0]).toMatchObject({ id: 1, host: 'nd-db-pg', port: 5432, username: 'nine', database: 'app', connectionString: 'postgres://conn' });
    expect(rows[1]).toMatchObject({ id: 2, status: 'stopped', connectionString: null, username: null, database: null });
    // Optional project scoping (?projectId=); a malformed one is refused, not ignored (F2309).
    const scoped = await app.inject({ method: 'GET', url: '/?projectId=2', headers: asUser() });
    expect(scoped.statusCode).toBe(200);
    const malformed = await app.inject({ method: 'GET', url: '/?projectId=abc', headers: asUser() });
    expect(malformed.statusCode).toBe(400);
  });

  it('creates and starts a database', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { databases: [dbRow({ id: 5, status: 'creating' })] },
        findFirst: { databases: dbRow({ id: 5, status: 'running' }) },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'My DB', engine: 'postgres', version: '16' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 5, slug: 'pg', status: 'running' });
    expect(engineMocks.startDatabase).toHaveBeenCalled();
    expect(engineMocks.defaultPort).toHaveBeenCalledWith('postgres');
  });

  it('refuses a retained volume before writing an empty database row for an operator', async () => {
    const insert = vi.fn(() => [dbRow({ id: 5, status: 'creating' })]);
    engineMocks.volumeExists.mockResolvedValueOnce(true);
    const app = await buildTestApp({ db: createFakeDb({
      insert: { databases: insert as never }, findFirst: { databases: dbRow({ id: 5, status: 'running' }) },
    }) });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'POST', url: '/empty', headers: asUser(), payload: {
      name: 'Imported DB', engine: 'postgres',
    } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('fresh_volume_required');
    expect(engineMocks.volumeExists).toHaveBeenCalledWith('nd-db-imported-db-data');
    expect(insert).not.toHaveBeenCalled();
    expect(engineMocks.adoptRetainedVolume).not.toHaveBeenCalled();
    expect(engineMocks.startDatabase).not.toHaveBeenCalled();
    await app.close();
  });

  it('stores the default tag for a database created without a version, so a later default never moves it', async () => {
    const { defaultVersionTag } = await import('../src/engine/database.js');
    const inserted: Array<Record<string, unknown>> = [];
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { databases: ((values: Record<string, unknown>) => { inserted.push(values); return [dbRow({ id: 5, status: 'creating' })]; }) as never },
        findFirst: { databases: dbRow({ id: 5, status: 'running' }) },
      }),
    });
    await app.register(databasesRoutes);
    for (const version of [undefined, '', '  ', '16']) {
      const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { name: 'My DB', engine: 'postgres', ...(version === undefined ? {} : { version }) } });
      expect(res.statusCode).toBe(200);
    }
    expect(defaultVersionTag('postgres')).toBe('18');
    expect(inserted.map((v) => v.version)).toEqual(['18', '18', '18', '16']);
  });

  it('a retry without a version resumes the pinned row; a retry naming another version is a different database', async () => {
    const existing = dbRow({ id: 9, ownerUserId: 1, name: 'directus-db', slug: 'directus-db', status: 'stopped', version: '16', containerName: 'nd-db-directus-db', initializedAt: new Date('2026-08-30T00:00:00Z') });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: existing } }) });
    await app.register(databasesRoutes);
    const retry = (extra: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { name: 'directus-db', engine: 'postgres', reuseExisting: true, ...extra } });
    expect((await retry({})).statusCode).toBe(200);
    expect((await retry({ version: '16' })).statusCode).toBe(200);
    expect((await retry({ version: '17' })).statusCode).toBe(400);
  });

  it('creates a database reusing an existing retained volume', async () => {
    const fakeDb = createFakeDb({
      // The INSERT stub mirrors what the route actually writes: a fresh row is
      // 'creating' with no marker yet, so the adoption gate fires.
      insert: { databases: [dbRow({ id: 8, volumeName: 'nd-db-old-data', status: 'creating' })] },
      findFirst: { databases: dbRow({ id: 8, volumeName: 'nd-db-old-data', status: 'running' }) },
    });    const app = await buildTestApp({ db: fakeDb });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'reconnected-db', engine: 'postgres', existingVolume: 'nd-db-old-data' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 8 });
    // A fresh row over a retained volume must go through adoption: the volume
    // may hold credentials from the deleted database that created it.
    expect(engineMocks.adoptRetainedVolume).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent creates on the same existingVolume (only one wins)', async () => {
    // The volume-clash check and the row insert are separated by awaits: two
    // concurrent creates with the SAME `existingVolume` could both pass the
    // check, both insert, and both mount one data directory — the loser's
    // stored password would no longer match the volume's real credentials.
    // Stateful fake that models a REAL async DB: the SELECT captures its
    // snapshot at EXECUTION time, but the result only resolves 25ms later —
    // after the OTHER request's insert has committed. That is exactly the
    // check-then-act window a naive implementation loses.
    const rows: Array<Record<string, unknown>> = [];
    let checks = 0;
    let releaseChecks: (() => void) | undefined;
    const _bothExecuted = new Promise<void>((resolve) => { releaseChecks = resolve; });
    const fakeDb = createFakeDb({
      select: {
        databases: () => {
          const snapshot = rows.slice(); // read at execution time
          checks += 1;
          if (checks === 2) releaseChecks?.();
          return new Promise((resolve) => setTimeout(() => resolve(snapshot), 25));
        },
      },
      insert: {
        databases: ((values: Record<string, unknown>) => {
          const row = { ...values, id: rows.length + 1 };
          rows.push(row);
          return [row];
        }) as never,
      },
      findFirst: { databases: dbRow({ id: 1, status: 'running' }) },
    });
    const app = await buildTestApp({ db: fakeDb });
    await app.register(databasesRoutes);

    const [a, b] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/',
        headers: asUser(),
        payload: { name: 'DB A', engine: 'postgres', existingVolume: 'nd-shared-data' },
      }),
      app.inject({
        method: 'POST',
        url: '/',
        headers: asUser(),
        payload: { name: 'DB B', engine: 'postgres', existingVolume: 'nd-shared-data' },
      }),
    ]);

    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 400]);
    expect(rows).toHaveLength(1);
  });

  describe('unclaimed volumes are operator-only (r096)', () => {
    // Tenant A deletes database `billing`; its volume is retained. Before r096
    // any member could re-create `billing` (or name the volume) and adoption
    // re-keyed A's data onto a row the member owns.
    const member = () => asUser({ id: 7, isOperator: false });
    const appFor = async () => {
      const app = await buildTestApp({
        db: createFakeDb({
          insert: { databases: [dbRow({ id: 9, status: 'creating' })] },
          findFirst: { databases: dbRow({ id: 9, status: 'running' }) },
        }),
      });
      await app.register(databasesRoutes);
      return app;
    };

    it('refuses existingVolume for a non-operator', async () => {
      const app = await appFor();
      const res = await app.inject({
        method: 'POST',
        url: '/',
        headers: member(),
        payload: { name: 'x', engine: 'postgres', existingVolume: 'nd-db-billing-data' },
      });
      expect(res.statusCode).toBe(403);
      expect(engineMocks.adoptRetainedVolume).not.toHaveBeenCalled();
      expect(engineMocks.startDatabase).not.toHaveBeenCalled();
    });

    it('refuses a default name whose retained volume already exists on the host', async () => {
      engineMocks.volumeExists.mockResolvedValueOnce(true);
      const app = await appFor();
      const res = await app.inject({
        method: 'POST',
        url: '/',
        headers: member(),
        payload: { name: 'billing', engine: 'postgres' },
      });
      expect(res.statusCode).toBe(403);
      expect(engineMocks.volumeExists).toHaveBeenCalledWith('nd-db-billing-data');
      expect(engineMocks.adoptRetainedVolume).not.toHaveBeenCalled();
    });

    it('still lets a member create a database whose volume is fresh', async () => {
      const app = await appFor();
      const res = await app.inject({
        method: 'POST',
        url: '/',
        headers: member(),
        payload: { name: 'fresh', engine: 'postgres' },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  it('refuses a volume already owned by another database row', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: { databases: [dbRow({ id: 77, name: 'Other DB', volumeName: 'nd-db-old-data' })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'thief-db', engine: 'postgres', existingVolume: 'nd-db-old-data' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { message: expect.stringContaining('already belongs to database "Other DB"') } });
    expect(engineMocks.startDatabase).not.toHaveBeenCalled();
  });

  it('surfaces adoption refusal as a failed create (volume kept, row marked error)', async () => {
    engineMocks.adoptRetainedVolume.mockRejectedValueOnce(
      new Error('Retained volume "nd-db-mysql-data" still holds mysql data whose credentials NineDeploy cannot re-key automatically'),
    );
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'mysql-db', engine: 'redis' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { message: expect.stringContaining('cannot re-key') } });
    expect(engineMocks.startDatabase).not.toHaveBeenCalled();
  });

  it('resumes a matching caller-owned database for retryable Hub provisioning', async () => {
    const existing = dbRow({
      id: 9,
      ownerUserId: 1,
      name: 'directus-db',
      slug: 'directus-db',
      status: 'error',
      version: null,
      containerName: 'nd-db-directus-db',
    });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: existing } }) });
    await app.register(databasesRoutes);

    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'directus-db', engine: 'postgres', reuseExisting: true },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 9, status: 'running', host: 'nd-db-directus-db', port: 5432 });
    expect(engineMocks.startDatabase).toHaveBeenCalledWith(existing, expect.any(Function));
    // The retry of a FAILED first attempt is exactly where the retained-volume
    // trap re-opens: the row is 'error' with no marker, so its volume may hold
    // the deleted installation's credentials. Adoption must run again.
    expect(engineMocks.adoptRetainedVolume).toHaveBeenCalledTimes(1);
    expect(engineMocks.adoptRetainedVolume).toHaveBeenCalledWith(existing, expect.any(Function));
  });

  it('skips adoption for a row whose volume was already initialized under its own credentials', async () => {
    const existing = dbRow({
      id: 11,
      ownerUserId: 1,
      name: 'directus-db',
      slug: 'directus-db',
      status: 'stopped',
      version: null,
      containerName: 'nd-db-directus-db',
      initializedAt: new Date('2026-08-30T00:00:00Z'),
    });
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: existing } }) });
    await app.register(databasesRoutes);

    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'directus-db', engine: 'postgres', reuseExisting: true },
    });

    expect(res.statusCode).toBe(200);
    expect(engineMocks.adoptRetainedVolume).not.toHaveBeenCalled();
    expect(engineMocks.startDatabase).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a same-name database owned by another user', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ ownerUserId: 2, slug: 'directus-db', name: 'directus-db', version: null }) },
      }),
    });
    await app.register(databasesRoutes);

    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'directus-db', engine: 'postgres', reuseExisting: true },
    });

    expect(res.statusCode).toBe(400);
    expect(engineMocks.startDatabase).not.toHaveBeenCalled();
  });

  it('rejects an unknown engine', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'x', engine: 'mysql' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Unknown engine');
  });

  it('returns 400 when the insert fails', async () => {
    const app = await buildTestApp({ db: createFakeDb({ insert: { databases: [] } }) });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'x', engine: 'postgres' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('marks the database errored when startup fails', async () => {
    engineMocks.startDatabase.mockRejectedValueOnce(new Error('oom'));
    const app = await buildTestApp({
      db: createFakeDb({ insert: { databases: [dbRow({ id: 5 })] } }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'x', engine: 'postgres' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Failed to start database: oom');
  });

  it('formats non-Error startup failures', async () => {
    engineMocks.startDatabase.mockRejectedValueOnce('boom');
    const app = await buildTestApp({
      db: createFakeDb({ insert: { databases: [dbRow({ id: 5 })] } }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'x', engine: 'postgres' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Failed to start database: boom');
  });

  it('creates a redis database with nullable username and dbName', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { databases: [dbRow({ id: 5, engine: 'redis', status: 'creating' })] },
        findFirst: { databases: dbRow({ id: 5, engine: 'redis', status: 'running' }) },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'cache', engine: 'redis' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 5, engine: 'redis', username: null, database: null });
  });

  it('gets a database by id', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { databases: dbRow({ id: 7 }) } }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'GET', url: '/7', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 7 });
  });

  it('returns 404 for a missing database', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'GET', url: '/99', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('deletes a database and unlinks its backup files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nd-dbdel-'));
    const dump = path.join(dir, 'backup.dump');
    writeFileSync(dump, 'data');
    try {
      const app = await buildTestApp({
        db: createFakeDb({
          findFirst: { databases: dbRow({ id: 7 }) },
          findMany: { backups: [backupRow({ id: 1, path: dump })] },
        }),
      });
      await app.register(databasesRoutes);
      const res = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(engineMocks.stopDatabase).toHaveBeenCalled();
      // r183: the credential-holding sidecars go with it.
      expect(engineMocks.stopDatabaseStudio).toHaveBeenCalled();
      expect(pgbouncerMocks.disablePgbouncer).toHaveBeenCalled();
      // The orphaned backup FILE is gone, not just the row.
      expect(existsSync(dump)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('r646: deletes the remote copies from the destination each backup recorded', async () => {
    const destination = {
      id: 3, name: 'b2', endpoint: 'https://s3.example.com', region: 'eu', bucket: 'old-bucket', prefix: 'nd',
      accessKeyId: 'ak', secretKeyEncrypted: encrypt('sk'), active: false, createdAt: new Date(), updatedAt: new Date(),
    };
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 7 }) },
        findMany: {
          backups: [
            backupRow({ id: 1, path: '/tmp/nd-gone-1.dump', remoteKey: 'nd/db-1.dump', destinationId: 3 }),
            // Destination unknown (pre-0062 row): left alone rather than
            // deleted from whatever bucket is active now.
            backupRow({ id: 2, path: '/tmp/nd-gone-2.dump', remoteKey: 'nd/db-2.dump', destinationId: null }),
            backupRow({ id: 3, path: '/tmp/nd-gone-3.dump', remoteKey: null }),
          ],
          backupDestinations: [destination, { ...destination, id: 4, bucket: 'active-bucket', active: true }],
        },
      }),
    });
    await app.register(databasesRoutes);
    s3Mocks.s3Delete.mockRejectedValueOnce(new Error('transient 503'));
    const failing = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
    // Best-effort after commit: a remote failure never fails the delete.
    expect(failing.statusCode).toBe(200);
    const res = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(s3Mocks.s3Delete).toHaveBeenCalledTimes(2);
    expect(s3Mocks.s3Delete).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'old-bucket' }), 'nd/db-1.dump');
    expect(s3Mocks.s3Delete).not.toHaveBeenCalledWith(expect.anything(), 'nd/db-2.dump');
  });

  it('tolerates backup files that are missing or cannot be unlinked', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nd-dbdel-'));
    const locked = path.join(dir, 'not-a-file'); // a directory — unlink throws EISDIR
    mkdirSync(locked);
    try {
      const app = await buildTestApp({
        db: createFakeDb({
          findFirst: { databases: dbRow({ id: 7 }) },
          findMany: {
            backups: [
              backupRow({ id: 1, path: '/tmp/does-not-exist.dump' }),
              backupRow({ id: 2, path: locked }),
            ],
          },
        }),
      });
      await app.register(databasesRoutes);
      const res = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects deleting an in-use database unless force=true is passed', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          databases: {
            ...dbRow({ id: 7, name: 'prod-pg' }),
            attachments: [
              { service: { id: 1, name: 'api-svc', slug: 'api-svc' } },
              { service: null },
            ],
          },
        },
      }),
    });
    await app.register(databasesRoutes);

    // Blocked by default
    const resBlocked = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
    expect(resBlocked.statusCode).toBe(400);
    expect(resBlocked.json().error.message).toContain('locked');
    expect(resBlocked.json().error.message).toContain('api-svc');

    // Allowed with force=true
    const resForce = await app.inject({ method: 'DELETE', url: '/7?force=true', headers: asUser() });
    expect(resForce.statusCode).toBe(200);
    expect(resForce.json()).toEqual({ ok: true });
  });

  it('r237: a plugin veto on database:before_delete stops the delete', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: dbRow({ id: 7, name: 'prod-pg' }) } }) });
    app.kernel.hooks.tap('database:before_delete', async (p) => ({ ...p, allowOrAbort: false, reason: 'protected' }));
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/7', headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain('protected');
    expect(engineMocks.stopDatabase).not.toHaveBeenCalled();
  });

  it('returns 404 when deleting a missing database', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/99', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('applies limits and restarts a running database', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 7, status: 'running' }) },
        update: { databases: [dbRow({ id: 7, status: 'running', cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/7/limits',
      headers: asUser(),
      payload: { cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 1024 });
    expect(engineMocks.stopDatabase).toHaveBeenCalled();
    expect(engineMocks.startDatabase).toHaveBeenCalled();
  });

  it('starts and stops Web Studio for a database', async () => {
    const operatorRow = { id: 1, tokenVersion: 3, isInstanceOperator: true, deactivatedAt: null };
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: {
          databases: dbRow({ id: 10, name: 'pg-prod', slug: 'pg-prod', engine: 'postgres', webGuiPort: null }),
          users: operatorRow,
        },
      }),
    });
    await app.register(databasesRoutes);

    // Start with custom port
    const resCustom = await app.inject({
      method: 'POST',
      url: '/10/studio',
      headers: asUser(),
      payload: { port: 18055 },
    });
    expect(resCustom.statusCode).toBe(200);
    expect(resCustom.json()).toMatchObject({ ok: true, port: 18055 });
    expect(engineMocks.startDatabaseStudio).toHaveBeenCalledWith(expect.anything(), 18055, expect.anything());
    // r560: the minted cookie is bound to the calling operator's tokenVersion —
    // a later bump (logout) no longer verifies.
    const minted = String(resCustom.headers['set-cookie']).split(';')[0];
    expect(minted).toMatch(/^nd-studio-10=\d+\.1\.[0-9a-f]{64}$/);
    expect(studioCookieValid(10, minted, operatorRow)).toBe(true);
    expect(studioCookieValid(10, minted, { ...operatorRow, tokenVersion: 4 })).toBe(false);

    // Start with default calculated port
    const resDefault = await app.inject({
      method: 'POST',
      url: '/10/studio',
      headers: asUser(),
    });
    expect(resDefault.statusCode).toBe(200);
    expect(resDefault.json()).toMatchObject({ ok: true, port: 18010 });

    // Stop studio
    const resStop = await app.inject({
      method: 'DELETE',
      url: '/10/studio',
      headers: asUser(),
    });
    expect(resStop.statusCode).toBe(200);
    expect(resStop.json()).toEqual({ ok: true });
    expect(engineMocks.stopDatabaseStudio).toHaveBeenCalled();

    // 404 for missing database on start / stop
    const appEmpty = await buildTestApp({ db: createFakeDb({ findFirst: { databases: null } }) });
    await appEmpty.register(databasesRoutes);
    const resNotFound1 = await appEmpty.inject({ method: 'POST', url: '/999/studio', headers: asUser() });
    expect(resNotFound1.statusCode).toBe(404);
    const resNotFound2 = await appEmpty.inject({ method: 'DELETE', url: '/999/studio', headers: asUser() });
    expect(resNotFound2.statusCode).toBe(404);

    // r560: no backing user row (deleted mid-request) → nothing is started.
    engineMocks.startDatabaseStudio.mockClear();
    const appNoUser = await buildTestApp({
      db: createFakeDb({ findFirst: { databases: dbRow({ id: 10, engine: 'postgres' }), users: null } }),
    });
    await appNoUser.register(databasesRoutes);
    const resNoUser = await appNoUser.inject({ method: 'POST', url: '/10/studio', headers: asUser() });
    expect(resNoUser.statusCode).toBe(401);
    expect(engineMocks.startDatabaseStudio).not.toHaveBeenCalled();
  });

  it('creates a postgres database with pgvector extension and vector version', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        insert: { databases: [dbRow({ id: 8, engine: 'postgres', version: 'vector', extensions: ['pgvector'] })] },
        findFirst: { databases: dbRow({ id: 8, engine: 'postgres', version: 'vector', extensions: ['pgvector'] }) },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'vector-db', engine: 'postgres', extensions: ['pgvector'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 8, version: 'vector', extensions: ['pgvector'] });
  });

  it('does not restart a non-running database on limit changes', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 7, status: 'stopped' }) },
        update: { databases: [dbRow({ id: 7, status: 'stopped', cpuShares: 128, memLimitMb: 0 })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/7/limits',
      headers: asUser(),
      payload: { cpuShares: 128 },
    });
    expect(res.statusCode).toBe(200);
    expect(engineMocks.stopDatabase).not.toHaveBeenCalled();
  });

  it('returns 404 when updating limits on a missing database', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(databasesRoutes);
    const res = await app.inject({
      method: 'PATCH',
      url: '/99/limits',
      headers: asUser(),
      payload: { cpuShares: 128 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('restarts a database', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 3, name: 'pg-restart', status: 'running' }) },
        update: { databases: [dbRow({ id: 3, status: 'running' })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'POST', url: '/3/restart', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(engineMocks.restartDatabase).toHaveBeenCalled();

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(databasesRoutes);
    const notFoundRes = await emptyApp.inject({ method: 'POST', url: '/99/restart', headers: asUser() });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('says that a stopped database is to be started, not restarted', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: dbRow({ id: 3, name: 'pg-off', status: 'stopped' }) } }) });
    await app.register(databasesRoutes);
    engineMocks.restartDatabase.mockClear();
    const res = await app.inject({ method: 'POST', url: '/3/restart', headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('pg-off is stopped. Start it instead.');
    expect(engineMocks.restartDatabase).not.toHaveBeenCalled();
  });

  it.each([
    ['restart', 'error', 'restartDatabase', 'pg-bad could not be restarted: `docker restart nd-db-x` exited with code 1: Error response from daemon: No such container: nd-db-x. Start it instead.'],
    ['start', 'error', 'startDatabase', 'Failed to start database: `docker restart nd-db-x` exited with code 1: Error response from daemon: No such container: nd-db-x'],
    ['stop', 'running', 'stopDatabase', 'pg-bad could not be stopped: `docker restart nd-db-x` exited with code 1: Error response from daemon: No such container: nd-db-x'],
  ] as const)('says why a %s failed', async (action, status, engine, message) => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { databases: dbRow({ id: 3, name: 'pg-bad', status, initializedAt: new Date() }) } }) });
    await app.register(databasesRoutes);
    engineMocks[engine].mockImplementationOnce(async (_d: unknown, log: (l: string) => void) => {
      log('Error response from daemon: No such container: nd-db-x');
      throw new Error('`docker restart nd-db-x` exited with code 1');
    });
    const res = await app.inject({ method: 'POST', url: `/3/${action}`, headers: asUser() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(message);
  });

  it('stops a database', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 3, name: 'pg-stop', status: 'running' }) },
        update: { databases: [dbRow({ id: 3, status: 'stopped' })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'POST', url: '/3/stop', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(engineMocks.stopDatabase).toHaveBeenCalled();

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(databasesRoutes);
    const notFoundRes = await emptyApp.inject({ method: 'POST', url: '/99/stop', headers: asUser() });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('starts a database', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 3, name: 'pg-start', status: 'stopped' }) },
        update: { databases: [dbRow({ id: 3, status: 'running' })] },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'POST', url: '/3/start', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(engineMocks.startDatabase).toHaveBeenCalled();

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(databasesRoutes);
    const notFoundRes = await emptyApp.inject({ method: 'POST', url: '/99/start', headers: asUser() });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('retrieves database logs', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 3, name: 'pg-logs' }) },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'GET', url: '/3/logs?lines=50', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json().logs).toEqual(['log line 1', 'log line 2']);

    const defaultLinesRes = await app.inject({ method: 'GET', url: '/3/logs', headers: asUser() });
    expect(defaultLinesRes.statusCode).toBe(200);
    expect(engineMocks.databaseLogs).toHaveBeenLastCalledWith(expect.anything(), 100);

    // r218: clamped to 1..5000; junk falls back to the default.
    await app.inject({ method: 'GET', url: '/3/logs?lines=1000000000', headers: asUser() });
    expect(engineMocks.databaseLogs).toHaveBeenLastCalledWith(expect.anything(), 5000);
    await app.inject({ method: 'GET', url: '/3/logs?lines=-5', headers: asUser() });
    expect(engineMocks.databaseLogs).toHaveBeenLastCalledWith(expect.anything(), 100);

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(databasesRoutes);
    const notFoundRes = await emptyApp.inject({ method: 'GET', url: '/99/logs', headers: asUser() });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('retrieves database credentials', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 3, name: 'pg-creds', engine: 'postgres', passwordEncrypted: '' }) },
      }),
    });
    await app.register(databasesRoutes);
    const res = await app.inject({ method: 'GET', url: '/3/credentials', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      engine: 'postgres',
      username: 'nine',
      database: 'app',
      connectionString: 'postgres://conn',
    });

    const redisApp = await buildTestApp({
      db: createFakeDb({
        findFirst: { databases: dbRow({ id: 4, name: 'redis-creds', engine: 'redis', username: 'rd-user', dbName: 'rd-db', passwordEncrypted: encrypt('enc-pass') }) },
      }),
    });
    await redisApp.register(databasesRoutes);
    const redisRes = await redisApp.inject({ method: 'GET', url: '/4/credentials', headers: asUser() });
    expect(redisRes.statusCode).toBe(200);

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(databasesRoutes);
    const notFoundRes = await emptyApp.inject({ method: 'GET', url: '/99/credentials', headers: asUser() });
    expect(notFoundRes.statusCode).toBe(404);
  });
});

describe('attachment routes', () => {
  it('lists attachments with resolved databases', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findMany: {
          databaseAttachments: [
            attachmentRow({ id: 1, databaseId: 2 }),
            attachmentRow({ id: 2, databaseId: 99 }),
          ],
        },
        // First lookup (databaseId 2) resolves; second (databaseId 99) is missing.
        findFirst: {
          services: svcRow(),
          databases: (() => {
            let n = 0;
            return () => (n++ === 0 ? dbRow({ id: 2, name: 'pg', engine: 'postgres' }) : undefined);
          })(),
        },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({ method: 'GET', url: '/1/attachments', headers: asUser() });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows[0]).toMatchObject({ id: 1, databaseId: 2, database: { name: 'pg', engine: 'postgres', status: 'running' } });
    expect(rows[1]).toMatchObject({ id: 2, databaseId: 99, database: null });
  });

  it('requires a databaseId when attaching', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(attachmentRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/attachments', headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an attach request without a body', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(attachmentRoutes);
    const res = await app.inject({ method: 'POST', url: '/1/attachments', headers: asUser() });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 when the service is missing', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/99/attachments', headers: asUser(), payload: { databaseId: 2 },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.message).toBe('Service not found');
  });

  it('returns 404 when the service or database is missing', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: svcRow() } }) });
    await app.register(attachmentRoutes);
    const noDb = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2 },
    });
    expect(noDb.statusCode).toBe(404);
    expect(noDb.json().error.message).toBe('Database not found');
  });

  it('attaches a database with the default env alias', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow({ id: 2, engine: 'postgres' }) },
        insert: { database_attachments: [attachmentRow({ id: 9, databaseId: 2, envAlias: 'DATABASE_URL' })] },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 9, databaseId: 2, envAlias: 'DATABASE_URL' });
  });

  it('uses REDIS_URL for redis and a custom alias when provided', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow({ id: 2, engine: 'redis' }) },
        insert: { database_attachments: [attachmentRow({ id: 9, databaseId: 2, envAlias: 'REDIS_URL' })] },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2, envAlias: '  CACHE_URL  ' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ envAlias: 'CACHE_URL' });
  });

  it('rejects an env alias whose charset would break docker --env-file', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow({ id: 2 }) },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2, envAlias: 'MY ALIAS' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('defaults the redis alias to REDIS_URL', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow({ id: 2, engine: 'redis' }) },
        insert: { database_attachments: [attachmentRow({ id: 9, databaseId: 2, envAlias: 'REDIS_URL' })] },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ envAlias: 'REDIS_URL' });
  });

  it('returns 400 when the attachment already exists', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow() },
        insert: { database_attachments: () => { throw new Error('UNIQUE constraint failed: database_attachments_service_database_idx'); } },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('Already attached');
  });

  it('reuses an existing attachment for a retryable Hub deploy', async () => {
    const existing = attachmentRow({ id: 12, serviceId: 1, databaseId: 2, envAlias: 'DATABASE_URL' });
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svcRow(), databases: dbRow({ id: 2 }), databaseAttachments: existing },
      }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({
      method: 'POST', url: '/1/attachments', headers: asUser(), payload: { databaseId: 2, reuseExisting: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 12, databaseId: 2, envAlias: 'DATABASE_URL' });
  });

  it('detaches a database', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: svcRow() } }) });
    await app.register(attachmentRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1/attachments/5', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('404s when detaching an unknown attachment', async () => {
    const app = await buildTestApp({
      db: createFakeDb({ findFirst: { services: svcRow() }, delete: { database_attachments: [] } }),
    });
    await app.register(attachmentRoutes);
    const res = await app.inject({ method: 'DELETE', url: '/1/attachments/99', headers: asUser() });
    expect(res.statusCode).toBe(404);
  });
});

// F138 / F137 — against a real migrated SQLite: the alias collision and the
// unique-index error shape (drizzle wraps it, the text lives on `cause`) are
// behaviour the fake db above cannot reproduce.
describe('attachment env aliases (real SQLite)', () => {
  const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

  async function setup() {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [u] = await db.insert(users).values({ email: 'op@x', passwordHash: 'h', isInstanceOperator: true }).returning();
    const [svc] = await db.insert(services).values({ name: 'api', slug: 'api', ownerUserId: u!.id }).returning();
    const mk = async (slug: string) =>
      (await db.insert(databases).values({ name: slug, slug, ownerUserId: u!.id, engine: 'postgres', status: 'running', passwordEncrypted: 'x' }).returning())[0]!;
    const primary = await mk('primary');
    const reports = await mk('reports');
    const app = await buildTestApp({ db });
    await app.register(attachmentRoutes);
    const attach = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/${svc!.id}/attachments`, headers: asUser({ id: u!.id, isOperator: true }), payload });
    const bound = async (alias: string) =>
      (await db.select().from(databaseAttachments).where(and(eq(databaseAttachments.serviceId, svc!.id), eq(databaseAttachments.envAlias, alias)))).map((r) => r.databaseId);
    return { primary, reports, attach, bound };
  }

  it('refuses a second database under an alias the service already injects (it would repoint DATABASE_URL)', async () => {
    const s = await setup();
    expect((await s.attach({ databaseId: s.primary.id })).statusCode).toBe(200);
    // The web form sends no alias when the field is empty → engine default.
    const clash = await s.attach({ databaseId: s.reports.id });
    expect(clash.statusCode).toBe(409);
    expect(await s.bound('DATABASE_URL')).toEqual([s.primary.id]);
    expect((await s.attach({ databaseId: s.reports.id, envAlias: 'REPORTS_URL' })).statusCode).toBe(200);
  });

  it('maps a repeated attach of the same database to 400 "Already attached", not 500', async () => {
    const s = await setup();
    expect((await s.attach({ databaseId: s.primary.id })).statusCode).toBe(200);
    const dup = await s.attach({ databaseId: s.primary.id });
    expect(dup.statusCode).toBe(400);
    expect(dup.json().error.message).toBe('Already attached');
  });

  // F890: the attachment is what put the database on the service's private
  // bridge. Left there, the network path outlived the detach — and the
  // service's delete (F843 reads attachment rows, none left), so the next
  // service to take the slug in any workspace joined the database's bridge.
  it('detaching takes the database container off that service bridge only', async () => {
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [u] = await db.insert(users).values({ email: 'op@x', passwordHash: 'h', isInstanceOperator: true }).returning();
    const [api] = await db.insert(services).values({ name: 'api', slug: 'api', ownerUserId: u!.id }).returning();
    const [web] = await db.insert(services).values({ name: 'web', slug: 'web', ownerUserId: u!.id }).returning();
    const [shared] = await db
      .insert(databases)
      .values({ name: 'main', slug: 'main', ownerUserId: u!.id, engine: 'postgres', status: 'running', containerName: 'nd-db-main', passwordEncrypted: 'x' })
      .returning();
    const [att] = await db.insert(databaseAttachments).values({ serviceId: api!.id, databaseId: shared!.id, envAlias: 'DATABASE_URL' }).returning();
    await db.insert(databaseAttachments).values({ serviceId: web!.id, databaseId: shared!.id, envAlias: 'DATABASE_URL' });
    const docker: string[][] = [];
    execHook.capture = async (_cmd, args) => {
      docker.push(args);
      return '';
    };
    try {
      const app = await buildTestApp({ db });
      await app.register(attachmentRoutes);
      const res = await app.inject({ method: 'DELETE', url: `/${api!.id}/attachments/${att!.id}`, headers: asUser({ id: u!.id, isOperator: true }) });
      expect(res.statusCode).toBe(200);
      expect(docker).toEqual([['network', 'disconnect', 'nd-svc-api', 'nd-db-main']]);
    } finally {
      execHook.capture = null;
    }
  });
});

// r19 — against a real migrated SQLite: a name that is already taken must be
// refused with the same clean 400 the node path (databases.ts:309-320) and the
// reuse path (:422) give. The volume-clash check cannot see a node row (its
// volume_name is NULL by design) or one that adopted a differently named
// volume, so only the INSERT itself can turn the databases_slug_idx UNIQUE
// constraint into that refusal — the fake db above cannot reproduce a raw
// constraint surfacing as a 500.
describe('a database name that is already taken (real SQLite)', () => {
  const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

  async function appWith(taken: 'node' | 'adopted') {
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);
    await db.insert(users).values({ id: 1, email: 'op@example.test', passwordHash: 'x' });
    if (taken === 'node') {
      await db.insert(servers).values({ id: 1, name: 'node-1', host: '203.0.113.10', tokenEncrypted: 'sealed' });
      await db.insert(databases).values({
        id: 9, ownerUserId: 1, name: 'shop', slug: 'shop', engine: 'postgres', version: '16', status: 'running',
        containerName: null, volumeName: null, serverId: 1,
        nodeContainerName: 'nd-db-shop', nodeVolumeName: 'nd-db-shop-data',
        username: 'nine', passwordEncrypted: 'enc', dbName: 'app',
      });
    } else {
      await db.insert(databases).values({
        id: 9, ownerUserId: 1, name: 'legacy', slug: 'legacy', engine: 'postgres', version: '16', status: 'running',
        containerName: 'nd-db-legacy', volumeName: 'nd-db-old-data',
        username: 'nine', passwordEncrypted: 'enc', dbName: 'app',
      });
    }
    const app = await buildTestApp({ db });
    await app.register(databasesRoutes);
    return app;
  }

  const post = (app: Awaited<ReturnType<typeof buildTestApp>>, payload: object) =>
    app.inject({ method: 'POST', url: '/', headers: asUser(), payload });

  it('control: an unused name still creates and starts the database', async () => {
    const app = await appWith('node');
    const res = await post(app, { name: 'fresh-db', engine: 'postgres', version: '16' });
    expect(res.statusCode, res.body).toBe(200);
    await app.close();
  });

  it('a name taken by a database on a node is refused with 400, not the constraint as 500', async () => {
    const app = await appWith('node');
    const res = await post(app, { name: 'shop', engine: 'postgres', version: '16' });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ error: { message: expect.stringContaining('already uses this name') } });
    await app.close();
  });

  it('a name taken by a database that adopted a differently named volume is refused with 400 too', async () => {
    const app = await appWith('adopted');
    const res = await post(app, { name: 'legacy', engine: 'postgres', version: '16' });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ error: { message: expect.stringContaining('already uses this name') } });
    await app.close();
  });
});
