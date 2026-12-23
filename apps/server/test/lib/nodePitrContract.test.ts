/**
 * N12: the operands of a node's archive operations as the panel builds them
 * (lib/nodePitrContract.ts) and the adapter's prune (lib/nodePitr.ts): the
 * archive a promoted standby's database keeps travels by name, and what a
 * live standby replays from is passed to the node's retention.
 */
import { eq } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databases, runMigrations, servers, users, type Database, type DB } from '@ninedeploy/db';

const h = vi.hoisted(() => ({ calls: [] as Array<{ op: string; params: Record<string, unknown> }> }));
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentCapabilities.js', async (original) => ({ ...await original<typeof import('../../src/lib/agentCapabilities.js')>(), assertNodeCapability: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentClient.js', async (original) => ({
  ...await original<typeof import('../../src/lib/agentClient.js')>(),
  agentTransportSealed: async () => true,
  agentOp: async (_db: unknown, _id: number, op: string, params: Record<string, unknown>) => {
    h.calls.push({ op, params });
    const value = params['action'] === 'prune' ? { removedBases: [] } : params['action'] === 'inventory' ? { inventory: { segments: [], baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0 } } : { label: 'nd-20261128T110000000Z' };
    return { exitCode: 0, lines: [`ND-PITR ${JSON.stringify(value)}`] };
  },
}));

import { nodePitrDeps } from '../../src/lib/nodePitr.js';
import { nodeArchiveOf, nodePitrIdentity, nodePitrRequest, nodePitrTarget } from '../../src/lib/nodePitrContract.js';
import { PITR_ARCHIVE_MOUNT, pitrServerArgs } from '../../src/engine/pitrArchive.js';
import { resolveVolumePath } from '../../src/engine/database.js';
import { ENGINES } from '../../src/engine/database.js';

let db: DB;
let client: ReturnType<typeof createDb>['client'] | undefined;
let nextId = 40;
const BASE = 'nd-20261128T110000000Z';

/** A PostgreSQL database on node #3 with point-in-time recovery on; a promoted one keeps the archive its primary wrote. */
async function insertNodeDb(over: Partial<typeof databases.$inferInsert> = {}): Promise<Database> {
  const id = nextId++;
  const slug = `pitr${id}`;
  await db.insert(databases).values({
    id, ownerUserId: 1, name: slug, slug, engine: 'postgres', status: 'running', version: '18', pitrEnabled: true, serverId: 3,
    containerName: null, volumeName: null, nodeContainerName: `nd-db-${slug}`, nodeVolumeName: `nd-db-${slug}-data`,
    username: 'nine', passwordEncrypted: 'x', dbName: 'app', ...over,
  } as never);
  return (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
}

beforeEach(async () => {
  h.calls = [];
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' } as never);
});
afterEach(() => client?.close());

describe('the operands of a node’s archive operations', () => {
  it('name the data volume, the container, the version and the account; the archive only when the row names one', async () => {
    const plain = await insertNodeDb();
    const target = nodePitrTarget(plain);
    expect(target).toEqual({ databaseId: plain.id, slug: plain.slug, container: `nd-db-${plain.slug}`, volume: `nd-db-${plain.slug}-data`, version: '18', username: 'nine', dbName: 'app' });
    // An agent older than N12 takes no `archive`: nothing is sent for a database that never was a standby.
    expect('archive' in target).toBe(false);
    expect(nodeArchiveOf(plain)).toBe(`nd-db-${plain.slug}-data-wal`);
    // A database promoted from a standby: its archive stays where its primary wrote it.
    const promoted = await insertNodeDb({ pitrArchiveVolume: `nd-db-${plain.slug}-data-wal` });
    expect(nodePitrTarget(promoted)).toMatchObject({ archive: `nd-db-${plain.slug}-data-wal` });
    expect(nodeArchiveOf(promoted)).toBe(`nd-db-${plain.slug}-data-wal`);
    // In the reading shape too (lib/databaseUpgradeNames.ts `hostView`): the node columns are what is read.
    expect(nodePitrTarget({ ...promoted, containerName: 'x', volumeName: 'y' })).toMatchObject({ container: `nd-db-${promoted.slug}`, volume: `nd-db-${promoted.slug}-data` });
    // Only a node's PostgreSQL database has these.
    expect(() => nodePitrTarget({ ...promoted, serverId: null })).toThrow('Not a node PostgreSQL database');
    expect(() => nodePitrTarget({ ...promoted, engine: 'mysql' })).toThrow('Not a node PostgreSQL database');
  });

  it('are closed: the archive is a managed volume’s name, and nothing else is taken', () => {
    const base = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', version: '18', username: 'nine', dbName: 'app' };
    expect(nodePitrIdentity.safeParse({ ...base, archive: 'nd-db-main-data-sb7-wal' }).success).toBe(true);
    expect(nodePitrIdentity.safeParse({ ...base, archive: 'nd-db-main-data-sb7-wal', password: 'x' }).success).toBe(false);
    for (const bad of ['/var/lib/postgresql', 'nd-db-main-data-wal; rm -rf /', 'nd-svc-x', '']) expect(nodePitrIdentity.safeParse({ ...base, archive: bad }).success, bad).toBe(false);
    expect(nodePitrIdentity.safeParse({ ...base, username: 'nine\nPOSTGRES_PASSWORD=x' }).success).toBe(false);
    // F2108: the version a database with pgvector has.
    for (const version of ['vector', 'pgvector', '16.4', '18-alpine']) expect(nodePitrIdentity.safeParse({ ...base, version }).success, version).toBe(true);
    for (const version of ['vectors', 'latest', 'vector;x', '']) expect(nodePitrIdentity.safeParse({ ...base, version }).success, version).toBe(false);
  });

  it('take `keepBases` with `prune` only, with its retention, and nothing else', () => {
    const database = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', version: '18', username: 'nine', dbName: 'app' };
    expect(nodePitrRequest.safeParse({ database, action: 'prune', retentionDays: 7, keepBases: [BASE] }).success).toBe(true);
    expect(nodePitrRequest.safeParse({ database, action: 'prune', retentionDays: 7 }).success).toBe(true);
    expect(nodePitrRequest.safeParse({ database, action: 'prune', keepBases: [BASE] }).success).toBe(false);
    expect(nodePitrRequest.safeParse({ database, action: 'inventory', keepBases: [BASE] }).success).toBe(false);
    expect(nodePitrRequest.safeParse({ database, action: 'prune', retentionDays: 7, keepBases: ['base.tar.gz; rm -rf /'] }).success).toBe(false);
    expect(nodePitrRequest.safeParse({ database, action: 'prune', retentionDays: 7, keepBases: [BASE], sql: 'SELECT 1' }).success).toBe(false);
  });

  it('the node’s retention is told what a live standby still replays from; without a standby nothing extra is sent', async () => {
    const d = await insertNodeDb();
    const deps = nodePitrDeps(db, d);
    await deps.prune(d, 7, () => undefined);
    expect(h.calls.at(-1)).toEqual({ op: 'db.pitr', params: { database: nodePitrTarget(d), action: 'prune', retentionDays: 7 } });
    await deps.prune(d, 7, () => undefined, [BASE]);
    expect(h.calls.at(-1)).toMatchObject({ op: 'db.pitr', params: { action: 'prune', retentionDays: 7, keepBases: [BASE] } });
    // The rest of the adapter reads the same target, archive included.
    const promoted = await insertNodeDb({ pitrArchiveVolume: `nd-db-${d.slug}-data-wal` });
    await nodePitrDeps(db, promoted).inventory(promoted);
    await nodePitrDeps(db, promoted).baseBackup(promoted, () => undefined);
    expect(h.calls.slice(-2).map((c) => [c.params['action'], (c.params['database'] as { archive?: string }).archive])).toEqual([['inventory', `nd-db-${d.slug}-data-wal`], ['baseBackup', `nd-db-${d.slug}-data-wal`]]);
  });

  it('the standby’s server flags and mount, as the panel host runs them, are what the node’s binding expects', () => {
    // Shared constants: the agent compares a container's command with these, and its archive mount with this path.
    expect(pitrServerArgs()).toEqual(['-c', 'archive_mode=on', '-c', expect.stringContaining('archive_command='), '-c', 'archive_timeout=60']);
    expect(PITR_ARCHIVE_MOUNT).toBe('/nd-wal-archive');
    expect(resolveVolumePath(ENGINES.postgres!, '18')).toBe('/var/lib/postgresql');
  });
});
