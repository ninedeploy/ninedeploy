/**
 * N17 — a workspace's backup storage budget on a real migrated SQLite. The
 * held figure is one SQL sum over `backups`, and the estimate is the
 * database's newest completed backup, so a fake would only test the test:
 * every case here runs on the engine the panel uses.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backups, createDb, databases as databasesTable, projects, users, workspaces, type DB } from '@ninedeploy/db';
import { HttpError } from '../src/lib/errors.js';
import { assertBackupRoom, assertVolumeBackupRoom, readWorkspaceDefaultLimits, readWorkspaceLimits, saveWorkspaceDefaultLimits } from '../src/lib/workspaceLimits.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

let db: DB;
let close: () => void;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-ws-backup-budget-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  await created.ready;
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
});

afterAll(() => {
  try {
    close();
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the file a moment longer */
  }
});

let n = 0;
/** A user, a workspace with `maxBackupStorageMb`, its project, and one PostgreSQL database filed there. */
async function world(budgetMb = 0): Promise<{ wsId: number; dbId: number; slug: string; volume: string }> {
  const id = ++n;
  const [user] = await db.insert(users).values({ email: `u${id}@x.test`, name: 'u', passwordHash: 'x' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: `Ws ${id}`, slug: `ws-${id}`, ownerId: user!.id, maxBackupStorageMb: budgetMb }).returning();
  const [project] = await db.insert(projects).values({ name: `p${id}`, slug: `p-${id}`, workspaceId: ws!.id }).returning();
  const [database] = await db
    .insert(databasesTable)
    .values({ name: `db${id}`, slug: `db-${id}`, engine: 'postgres', passwordEncrypted: 'x', projectId: project!.id, volumeName: `nd-db-db-${id}-data`, status: 'running' })
    .returning();
  return { wsId: ws!.id, dbId: database!.id, slug: `db-${id}`, volume: `nd-db-db-${id}-data` };
}

const isRefusal = (message: RegExp) => (err: unknown) =>
  err instanceof HttpError && err.statusCode === 409 && err.code === 'workspace_limit_reached' && message.test(err.message);

/** A completed backup row, stamped a minute apart so "the newest" is deterministic (the column keeps the second). */
async function backup(over: Partial<typeof backups.$inferInsert>): Promise<typeof backups.$inferSelect> {
  return (await db
    .insert(backups)
    .values({ scope: 'db', status: 'completed', path: `/tmp/b${++n}.dump`, sizeBytes: 0, createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)), ...over })
    .returning())[0]!;
}

describe('what a workspace\'s backups hold', () => {
  it('is the completed backups of its databases — their dumps and the backups of their volumes, every derived name included', async () => {
    const { wsId, dbId, volume } = await world(0);
    await backup({ databaseId: dbId, sizeBytes: 400 });
    await backup({ databaseId: dbId, sizeBytes: 50, status: 'failed' });
    await backup({ volumeName: volume, scope: 'volumes', sizeBytes: 30 });
    await backup({ volumeName: `${volume}-u2`, scope: 'volumes', sizeBytes: 20 });
    await backup({ volumeName: `${volume}-sb1`, scope: 'volumes', sizeBytes: 10 });
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.backupStorageBytes).toBe(400 + 30 + 20 + 10);
  });

  it('leaves out a preview copy\'s backups, another workspace\'s, and a service volume\'s', async () => {
    const { wsId, dbId } = await world(0);
    const [preview] = await db
      .insert(databasesTable)
      .values({ name: 'fork', slug: 'fork', engine: 'postgres', passwordEncrypted: 'x', projectId: null, volumeName: 'nd-db-fork-data', status: 'running', previewCopyOf: dbId })
      .returning();
    const [other] = await db
      .insert(databasesTable)
      .values({ name: 'peer', slug: 'peer', engine: 'postgres', passwordEncrypted: 'x', projectId: null, volumeName: 'nd-db-peer-data', status: 'running' })
      .returning();
    await backup({ databaseId: dbId, sizeBytes: 100 });
    await backup({ databaseId: dbId, sizeBytes: 5, status: 'running' });
    await backup({ databaseId: preview!.id, sizeBytes: 900 });
    await backup({ databaseId: other!.id, sizeBytes: 800 });
    await backup({ volumeName: 'nd-db-peer-data', scope: 'volumes', sizeBytes: 60 });
    await backup({ volumeName: 'nd-svc-web-data', scope: 'volumes', sizeBytes: 70 });
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.backupStorageBytes).toBe(100);
  });

  it('is on the read with its budget; a workspace that holds nothing reads zero', async () => {
    const { wsId } = await world(512);
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.maxBackupStorageMb).toBe(512);
    expect(view?.backupStorageBytes).toBe(0);
  });
});

describe('assertBackupRoom', () => {
  it('asks nothing of a workspace without a budget, and of a database in no project', async () => {
    const noBudget = await world(0);
    await backup({ databaseId: noBudget.dbId, sizeBytes: 10_000_000 });
    await expect(assertBackupRoom(db, noBudget.dbId)).resolves.toBeUndefined();
    const [orphan] = await db
      .insert(databasesTable)
      .values({ name: 'loose', slug: 'loose', engine: 'postgres', passwordEncrypted: 'x', projectId: null, volumeName: 'nd-db-loose-data', status: 'running' })
      .returning();
    await expect(assertBackupRoom(db, orphan!.id)).resolves.toBeUndefined();
  });

  it('lets a backup through while held and the estimate fit, and refuses with the figures once they do not', async () => {
    const { dbId } = await world(100);
    await backup({ databaseId: dbId, sizeBytes: 30 * 1024 * 1024 });
    // The estimate is the database's newest completed backup: 30 MB held + 30 MB estimated fits 100 MB.
    await expect(assertBackupRoom(db, dbId)).resolves.toBeUndefined();
    await backup({ databaseId: dbId, sizeBytes: 40 * 1024 * 1024 });
    // Now 70 MB held and a 40 MB estimate against 100 MB.
    await expect(assertBackupRoom(db, dbId)).rejects.toSatisfy(
      isRefusal(/no room for this backup in its storage budget.*the budget is 100 MB, its backups hold 70 MB, and the next one would be about 40 MB/),
    );
  });

  it('never refuses a first backup on the estimate alone, but does once the workspace is over — and stays, refusing the next one too', async () => {
    const { dbId, volume } = await world(50);
    await expect(assertBackupRoom(db, dbId)).resolves.toBeUndefined();
    // A safety copy an upgrade takes is never asked, so it can put the workspace over.
    await backup({ databaseId: dbId, label: 'pre-upgrade', sizeBytes: 80 * 1024 * 1024 });
    await expect(assertBackupRoom(db, dbId)).rejects.toSatisfy(isRefusal(/its backups hold 80 MB, and the next one would be about 80 MB/));
    await backup({ volumeName: `${volume}-u2`, scope: 'volumes', sizeBytes: 1 });
    // The estimate now reads the newest completed row of the database's volumes; held grew past the budget for good.
    await expect(assertBackupRoom(db, dbId)).rejects.toSatisfy(isRefusal(/its backups hold 80 MB, and the next one would be about 0 MB/));
  });

  it('counts the backups of the database\'s volumes toward the estimate', async () => {
    const { dbId, volume } = await world(100);
    await backup({ volumeName: volume, scope: 'volumes', sizeBytes: 90 * 1024 * 1024 });
    await expect(assertBackupRoom(db, dbId)).rejects.toSatisfy(isRefusal(/its backups hold 90 MB, and the next one would be about 90 MB/));
  });
});

describe('assertVolumeBackupRoom', () => {
  it('judges a database\'s main volume and its derived ones, and never a service volume or an unknown one', async () => {
    const { dbId, slug, volume } = await world(100);
    await backup({ databaseId: dbId, sizeBytes: 95 * 1024 * 1024 });
    await expect(assertVolumeBackupRoom(db, volume)).rejects.toSatisfy(isRefusal(/storage budget/));
    await expect(assertVolumeBackupRoom(db, `${volume}-u3`)).rejects.toSatisfy(isRefusal(/storage budget/));
    await expect(assertVolumeBackupRoom(db, `nd-svc-${slug}-data`)).resolves.toBeUndefined();
    await expect(assertVolumeBackupRoom(db, 'someone-elses-volume')).resolves.toBeUndefined();
  });
});

describe('the default for new workspaces', () => {
  it('carries the backup storage budget with the rest, and a fresh read is 0', async () => {
    expect((await readWorkspaceDefaultLimits(db)).maxBackupStorageMb).toBe(0);
    await saveWorkspaceDefaultLimits(db, {
      maxServices: 0,
      maxDatabases: 0,
      maxConcurrentDeploys: 0,
      maxCpuMilli: 0,
      maxMemoryMb: 0,
      maxBackupStorageMb: 2048,
      maxVolumeStorageMb: 0,
      requireWorkspace: false,
    });
    expect((await readWorkspaceDefaultLimits(db)).maxBackupStorageMb).toBe(2048);
  });
});

describe('F2005: a database whose slug begins with another one\'s', () => {
  it('is charged for its own volumes only, in the held sum, the estimate and the volume rule', async () => {
    const mine = await world(50);
    const theirs = await world(0);
    const [project] = await db.select().from(projects).where(eq(projects.workspaceId, theirs.wsId));
    // `<slug>-eu` is another workspace's database.
    const longer = `${mine.slug}-eu`;
    await db.insert(databasesTable).values({ name: longer, slug: longer, engine: 'postgres', passwordEncrypted: 'x', projectId: project!.id, volumeName: `nd-db-${longer}-data`, status: 'running' });
    for (const derived of ['', '-u2', '-sb3', '-wal']) await backup({ volumeName: `nd-db-${longer}-data${derived}`, scope: 'volumes', sizeBytes: 20 * 1024 * 1024 });
    expect((await readWorkspaceLimits(db, mine.wsId))?.backupStorageBytes).toBe(0);
    expect((await readWorkspaceLimits(db, theirs.wsId))?.backupStorageBytes).toBe(80 * 1024 * 1024);
    await expect(assertBackupRoom(db, mine.dbId)).resolves.toBeUndefined();
    // Even a slug that ends like a derived name: `<slug>-data-u1`'s main volume is not an upgrade's copy of `<slug>`.
    const odd = `${mine.slug}-data-u1`;
    await db.insert(databasesTable).values({ name: odd, slug: odd, engine: 'postgres', passwordEncrypted: 'x', projectId: project!.id, volumeName: `nd-db-${odd}-data`, status: 'running' });
    await backup({ volumeName: `nd-db-${odd}-data`, scope: 'volumes', sizeBytes: 1024 });
    expect((await readWorkspaceLimits(db, mine.wsId))?.backupStorageBytes).toBe(0);
    // The volume rule finds the database the volume is of: `mine` is full, `theirs` has no budget.
    await backup({ databaseId: mine.dbId, sizeBytes: 60 * 1024 * 1024 });
    await expect(assertVolumeBackupRoom(db, `nd-db-${longer}-data-u4`)).resolves.toBeUndefined();
    await expect(assertVolumeBackupRoom(db, `${mine.volume}-wal`)).rejects.toSatisfy(isRefusal(/storage budget/));
  });
});
