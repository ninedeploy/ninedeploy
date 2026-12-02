import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backups, createDb, type Database, databaseAttachments, databases, type DB, runMigrations, services, users } from '@ninedeploy/db';

/**
 * 0.16.12: a database copy per PR preview — made from the parent database's
 * latest backup (local or remote) or a live dump, attached to the preview
 * under the parent's variable name, and removed with the preview or swept
 * once it is orphaned. Real migrated SQLite; the engine calls are faked.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-preview-db-'));
vi.mock('../../src/config.js', () => ({ config: { paths: { backupsDir: path.join(tmp, 'backups') } } }));
mkdirSync(path.join(tmp, 'backups'), { recursive: true });
vi.mock('../../src/lib/crypto.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/crypto.js')>()),
  encrypt: (v: string) => `enc:${v}`,
}));

const { ensurePreviewDatabaseCopies, isPreviewCopy, previewCopyRefusal, removePreviewDatabaseCopies, sweepOrphanPreviewCopies, previewDatabaseDeps } = await import(
  '../../src/lib/previewDatabases.js'
);
type Deps = typeof previewDatabaseDeps;

let db: DB;
let dbClient: ReturnType<typeof createDb>['client'];

afterEach(() => {
  dbClient?.close();
  dbClient = undefined;
});

beforeEach(async () => {
  ({ db, client: dbClient } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 7, email: 'owner@example.com', passwordHash: 'x' });
  await db.insert(services).values([
    { id: 1, name: 'web', slug: 'web', type: 'docker', branch: 'main', ownerUserId: 7, previewDatabaseCopy: true },
    { id: 2, name: 'web-pr-12', slug: 'web-pr-12', type: 'docker', branch: 'feat', ownerUserId: 7, isEphemeralPreview: true, previewParentServiceId: 1, prNumber: 12 },
  ] as never);
  await db.insert(databases).values([
    { id: 10, ownerUserId: 7, name: 'orders', slug: 'orders', engine: 'postgres', status: 'running', containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data', passwordEncrypted: 'x', username: 'nine', dbName: 'app', memLimitMb: 256 },
    { id: 11, ownerUserId: 7, name: 'cache', slug: 'cache', engine: 'redis', status: 'running', containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data', passwordEncrypted: 'x' },
    { id: 12, ownerUserId: 7, name: 'legacy', slug: 'legacy', engine: 'mysql', status: 'running', containerName: 'nd-db-legacy', volumeName: 'nd-db-legacy-data', passwordEncrypted: 'x' },
    { id: 13, ownerUserId: 7, name: 'nosql', slug: 'nosql', engine: 'mongo', status: 'running', containerName: 'nd-db-nosql', volumeName: 'nd-db-nosql-data', passwordEncrypted: 'x' },
  ] as never);
  await db.insert(databaseAttachments).values([
    { serviceId: 1, databaseId: 10, envAlias: 'DATABASE_URL' },
    { serviceId: 1, databaseId: 11, envAlias: 'REDIS_URL' },
    { serviceId: 1, databaseId: 12, envAlias: 'MYSQL_URL' },
    { serviceId: 1, databaseId: 13, envAlias: 'MONGO_URL' },
  ]);
});

function fakeDeps(over: Partial<Deps> = {}) {
  const calls: string[] = [];
  const deps: Deps = {
    start: vi.fn(async (d: Database) => {
      calls.push(`start ${d.containerName}`);
    }),
    ready: vi.fn(async () => true),
    dump: vi.fn(async (d: Database, file: string) => {
      calls.push(`dump ${d.containerName}`);
      writeFileSync(file, 'live');
    }),
    dumpApplication: vi.fn(async (d: Database, file: string) => {
      calls.push(`dump-application ${d.containerName}`);
      writeFileSync(file, 'application only');
    }),
    restore: vi.fn(async (d: Database, file: string, _log: (line: string) => void, withoutServer?: boolean) => {
      calls.push(`restore ${d.containerName} < ${path.basename(file)}${withoutServer ? ' (without the server)' : ''}`);
    }),
    fetchRemote: vi.fn(async (_db: DB, _b: unknown, file: string) => {
      calls.push('fetch remote');
      writeFileSync(file, 'remote');
      return file;
    }),
    stop: vi.fn(async (d: Database) => {
      calls.push(`stop ${d.containerName}`);
    }),
    removeVolume: vi.fn(async (name: string) => {
      calls.push(`rm volume ${name}`);
    }),
    ...over,
  };
  return { deps, calls };
}

const preview = async () => (await db.query.services.findFirst({ where: (s, { eq }) => eq(s.id, 2) }))!;
const copies = async () => (await db.select().from(databases)).filter((d) => d.previewServiceId != null);

describe('ensurePreviewDatabaseCopies', () => {
  it('copies postgres, redis and mongo from their latest backups, mysql from a dump of the application database whatever backups exist, and attaches them under the parent aliases', async () => {
    const dump = path.join(tmp, 'backups', 'orders-1.dump');
    writeFileSync(dump, 'sql');
    const full = path.join(tmp, 'backups', 'legacy-1.dump');
    writeFileSync(full, 'the server whole, its accounts among it');
    const archive = path.join(tmp, 'backups', 'nosql-1.dump');
    writeFileSync(archive, 'the server whole, every account in admin among it');
    await db.insert(backups).values([
      { databaseId: 10, scope: 'scheduled', status: 'completed', path: path.join(tmp, 'old.dump'), createdAt: new Date(1000) },
      { databaseId: 10, scope: 'scheduled', status: 'completed', path: dump, createdAt: new Date(2000) },
      { databaseId: 10, scope: 'scheduled', status: 'failed', path: dump, createdAt: new Date(3000) },
      // A backup of the MySQL database exists: it is never the copy's source (N13).
      { databaseId: 12, scope: 'scheduled', status: 'completed', path: full, createdAt: new Date(2000) },
      // A backup of the mongo database is the copy's source, restored with the server's databases left out (N13).
      { databaseId: 13, scope: 'scheduled', status: 'completed', path: archive, createdAt: new Date(2000) },
    ] as never);
    const lines: string[] = [];
    const { deps, calls } = fakeDeps();
    expect(await ensurePreviewDatabaseCopies(db, await preview(), (l) => lines.push(l), deps)).toBe(4);
    const made = await copies();
    expect(made.map((c) => [c.name, c.engine, c.status, c.previewCopyOf, c.ownerUserId])).toEqual([
      ['orders · PR #12', 'postgres', 'running', 10, 7],
      ['cache · PR #12', 'redis', 'running', 11, 7],
      ['legacy · PR #12', 'mysql', 'running', 12, 7],
      ['nosql · PR #12', 'mongo', 'running', 13, 7],
    ]);
    expect(made[0]!.slug).toMatch(/^orders-pr12-[a-z0-9]+$/);
    expect(made[0]).toMatchObject({ containerName: `nd-db-${made[0]!.slug}`, volumeName: `nd-db-${made[0]!.slug}-data`, memLimitMb: 256, internalPort: 5432 });
    expect(made[0]!.passwordEncrypted).not.toBe('x');
    expect(made[2]).toMatchObject({ username: 'root', dbName: 'app', internalPort: 3306 });
    expect(made[2]!.passwordEncrypted).not.toBe('x');
    expect(made[3]).toMatchObject({ username: 'nine', dbName: null, internalPort: 27017 });
    expect(made[3]!.passwordEncrypted).not.toBe('x');
    // The postgres copy came from the newest completed backup; redis had none, so a live dump.
    expect(calls).toContain(`restore ${made[0]!.containerName} < orders-1.dump`);
    expect(calls).toContain('dump nd-db-cache');
    // The mysql copy came from a dump of the application database taken now, not from its backup.
    expect(calls).toContain('dump-application nd-db-legacy');
    expect(calls.some((c) => c.startsWith(`restore ${made[2]!.containerName} < preview-copy-`))).toBe(true);
    expect(calls.some((c) => c.endsWith('< legacy-1.dump'))).toBe(false);
    expect(calls).not.toContain('dump nd-db-legacy');
    // The mongo copy came from its newest completed backup, restored with the server's own databases left out; the others as they are.
    expect(calls).toContain(`restore ${made[3]!.containerName} < nosql-1.dump (without the server)`);
    expect(calls.filter((c) => c.includes(' (without the server)'))).toHaveLength(1);
    const att = await db.select().from(databaseAttachments).where((await import('drizzle-orm')).eq(databaseAttachments.serviceId, 2));
    expect(att.map((a) => [a.envAlias, a.databaseId])).toEqual([
      ['DATABASE_URL', made[0]!.id],
      ['REDIS_URL', made[1]!.id],
      ['MYSQL_URL', made[2]!.id],
      ['MONGO_URL', made[3]!.id],
    ]);
    expect(lines.find((l) => l.startsWith('Preview database: nosql copied to nosql · PR #12 from backup #'))).toContain('; the server\u2019s accounts and open sessions are left out; the preview\'s MONGO_URL points at the copy');
    expect(lines).toContain('Preview database: legacy: its backup would carry the server\'s accounts into the copy, so the copy comes from a dump of its application database taken now');
    expect(lines.some((l) => l.startsWith('Preview database: orders copied to orders · PR #12 from backup #'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Preview database: legacy copied to legacy · PR #12 from a dump of the application database taken now'))).toBe(true);
    // The temporary live dump is gone; the backup file is left alone.
    expect(existsSync(dump)).toBe(true);
    expect((await import('node:fs')).readdirSync(path.join(tmp, 'backups')).filter((f) => f.startsWith('preview-copy-'))).toEqual([]);
  });

  it('a database that is not running is left out with the reason in the log, and the preview gets no variable for it', async () => {
    const { eq } = await import('drizzle-orm');
    await db.update(databases).set({ status: 'stopped' }).where(eq(databases.id, 13));
    const { deps, calls } = fakeDeps();
    const lines: string[] = [];
    expect(await ensurePreviewDatabaseCopies(db, await preview(), (l) => lines.push(l), deps)).toBe(3);
    expect(calls.filter((c) => c.includes('nosql'))).toEqual([]);
    expect(lines).toContain('Preview database: nosql is not copied (it is not running); the preview gets no MONGO_URL');
    const attached = await db.select().from(databaseAttachments).where(eq(databaseAttachments.serviceId, 2));
    expect(attached.map((a) => a.envAlias).sort()).toEqual(['DATABASE_URL', 'MYSQL_URL', 'REDIS_URL']);
  });

  it('a mongo database with no backup yet is copied from a dump taken at that moment, restored with the server\'s databases left out', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).eq(databaseAttachments.serviceId, 1));
    await db.insert(databaseAttachments).values({ serviceId: 1, databaseId: 13, envAlias: 'MONGO_URL' });
    const { deps, calls } = fakeDeps();
    const lines: string[] = [];
    expect(await ensurePreviewDatabaseCopies(db, await preview(), (l) => lines.push(l), deps)).toBe(1);
    const [copy] = await copies();
    expect(copy).toMatchObject({ engine: 'mongo', username: 'nine', dbName: null, internalPort: 27017, previewCopyOf: 13 });
    // The panel's own dump (the server whole), not one of the application database: the restore is what leaves the server out.
    expect(calls).toContain('dump nd-db-nosql');
    expect(calls).not.toContain('dump-application nd-db-nosql');
    expect(calls.some((c) => c.startsWith(`restore ${copy!.containerName} < preview-copy-`) && c.endsWith(' (without the server)'))).toBe(true);
    expect(lines).toContain('Preview database: nosql has no backup yet; taking a dump of it now');
    expect(lines).toContain('Preview database: nosql copied to nosql · PR #12 from a dump taken now; the server\u2019s accounts and open sessions are left out; the preview\'s MONGO_URL points at the copy');
  });

  it('fetches a remote-only backup to a temporary file', async () => {
    await db.insert(backups).values({ databaseId: 10, scope: 'db', status: 'completed', path: path.join(tmp, 'gone.dump'), remoteKey: 'k/orders.dump' } as never);
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    const { deps, calls } = fakeDeps();
    await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps);
    expect(calls).toContain('fetch remote');
  });

  it('a later deploy keeps its copy; it is attached again if the attachment went', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    const { deps } = fakeDeps();
    expect(await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps)).toBe(1);
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).eq(databaseAttachments.serviceId, 2));
    expect(await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps)).toBe(0);
    expect(deps.start).toHaveBeenCalledTimes(1);
    expect((await db.select().from(databaseAttachments)).filter((a) => a.serviceId === 2)).toHaveLength(1);
  });

  it('a copy that fails is removed and fails the deploy', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    const { deps, calls } = fakeDeps({ restore: vi.fn(async () => Promise.reject(new Error('psql: syntax error'))) });
    await expect(ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps)).rejects.toThrow(
      'Could not copy database orders for the preview: psql: syntax error',
    );
    expect(await copies()).toEqual([]);
    expect(calls.filter((c) => c.startsWith('stop') || c.startsWith('rm volume'))).toHaveLength(2);
  });

  it('a copy that never accepts its credentials fails too', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    const notReady = fakeDeps({ ready: vi.fn(async () => false) });
    await expect(ensurePreviewDatabaseCopies(db, await preview(), () => undefined, notReady.deps)).rejects.toThrow(/did not start accepting connections/);
    const afterRestore = fakeDeps({ ready: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false) });
    await expect(ensurePreviewDatabaseCopies(db, await preview(), () => undefined, afterRestore.deps)).rejects.toThrow(/does not accept its credentials after the restore/);
  });

  it('does nothing for a service that is not a preview, or a parent with the setting off', async () => {
    const { deps } = fakeDeps();
    const parent = (await db.query.services.findFirst({ where: (s, { eq }) => eq(s.id, 1) }))!;
    expect(await ensurePreviewDatabaseCopies(db, parent, () => undefined, deps)).toBe(0);
    await db.update(services).set({ previewDatabaseCopy: false }).where((await import('drizzle-orm')).eq(services.id, 1));
    expect(await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps)).toBe(0);
    expect(deps.start).not.toHaveBeenCalled();
  });
});

describe('teardown', () => {
  it('removes a preview\'s copies with their backups, and sweeps orphans', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    const { deps, calls } = fakeDeps();
    await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps);
    const [copy] = await copies();
    const copyDump = path.join(tmp, 'copy.dump');
    writeFileSync(copyDump, 'x');
    await db.insert(backups).values({ databaseId: copy!.id, scope: 'db', status: 'completed', path: copyDump } as never);
    expect(await removePreviewDatabaseCopies(db, 2, () => undefined, deps)).toBe(1);
    expect(await copies()).toEqual([]);
    expect(existsSync(copyDump)).toBe(false);
    expect(calls).toContain(`rm volume ${copy!.volumeName}`);

    // An orphan: its preview row went without the teardown (the parent was deleted).
    await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, deps);
    await db.delete(services).where((await import('drizzle-orm')).eq(services.id, 2));
    const orphan = (await db.select().from(databases)).find((d) => d.previewCopyOf === 10)!;
    expect(orphan.previewServiceId).toBeNull();
    expect(await sweepOrphanPreviewCopies(db, () => undefined, deps)).toBe(1);
    expect((await db.select().from(databases)).map((d) => d.id).sort()).toEqual([10, 11, 12, 13]);
  });

  it('a failed stop or volume removal is logged; the row still goes', async () => {
    await db.delete(databaseAttachments).where((await import('drizzle-orm')).ne(databaseAttachments.databaseId, 10));
    await ensurePreviewDatabaseCopies(db, await preview(), () => undefined, fakeDeps().deps);
    const lines: string[] = [];
    const broken = fakeDeps({ stop: vi.fn(async () => Promise.reject('busy')), removeVolume: vi.fn(async () => Promise.reject(new Error('in use'))) });
    expect(await removePreviewDatabaseCopies(db, 2, (l) => lines.push(l), broken.deps)).toBe(1);
    expect(lines.some((l) => l.includes('failed (busy)'))).toBe(true);
    expect(lines.some((l) => l.includes('failed (in use)'))).toBe(true);
    expect(await copies()).toEqual([]);
  });
});

describe('previewCopyRefusal, isPreviewCopy', () => {
  it('names why a database is not copied', () => {
    expect(previewCopyRefusal({ engine: 'postgres', serverId: null, status: 'running' })).toBeNull();
    expect(previewCopyRefusal({ engine: 'postgres', serverId: 3, status: 'running' })).toMatch(/node/);
    expect(previewCopyRefusal({ engine: 'mongo', serverId: null, status: 'running' })).toBeNull();
    expect(previewCopyRefusal({ engine: 'mongo', serverId: 3, status: 'running' })).toMatch(/node/);
    expect(previewCopyRefusal({ engine: 'clickhouse', serverId: null, status: 'running' })).toBe('clickhouse copies are not supported yet (postgres, the redis family, mysql, mariadb and mongodb are)');
    expect(previewCopyRefusal({ engine: 'mysql', serverId: null, status: 'running' })).toBeNull();
    expect(previewCopyRefusal({ engine: 'mariadb', serverId: null, status: 'running' })).toBeNull();
    expect(previewCopyRefusal({ engine: 'mariadb', serverId: 3, status: 'running' })).toMatch(/node/);
    expect(previewCopyRefusal({ engine: 'valkey', serverId: null, status: 'stopped' })).toBe('it is not running');
  });

  it('marks copies', () => {
    expect(isPreviewCopy({ previewCopyOf: null, previewServiceId: null })).toBe(false);
    expect(isPreviewCopy({ previewCopyOf: 1, previewServiceId: null })).toBe(true);
    expect(isPreviewCopy({ previewCopyOf: null, previewServiceId: 2 })).toBe(true);
  });

  it('the default deps call the engine when used', () => {
    expect(Object.keys(previewDatabaseDeps).sort()).toEqual(['dump', 'dumpApplication', 'fetchRemote', 'ready', 'removeVolume', 'restore', 'start', 'stop']);
  });
});
