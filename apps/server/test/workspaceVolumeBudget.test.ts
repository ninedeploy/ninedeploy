/**
 * N17 — a workspace's volume storage budget on a real migrated SQLite. The
 * held figure is one SQL sum over the hourly disk samples (metrics, kind
 * `disk`), and "unknown" is the sampled services without a fresh sample, so a
 * fake would only test the test: every case here runs on the engine the panel
 * uses. The budget is soft — nothing is refused; the Doctor is the alarm.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, metrics, services, serviceVolumeAttachments, serviceWorkspaces, users, workspaces, type DB } from '@ninedeploy/db';
import { readWorkspaceDefaultLimits, readWorkspaceLimits, saveWorkspaceDefaultLimits, VOLUME_SAMPLE_FRESH_SECONDS } from '../src/lib/workspaceLimits.js';
import { replaceServiceTags } from '../src/modules/serviceTags.js';
import { workspaceVolumeBudgetFinding } from '../src/engine/doctor.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

let db: DB;
let close: () => void;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-ws-volume-budget-'));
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
/** A user who owns a fresh workspace with the given budget. */
async function world(maxVolumeStorageMb = 0): Promise<{ wsId: number }> {
  const id = ++n;
  const [user] = await db.insert(users).values({ email: `u${id}@x.test`, name: 'u', passwordHash: 'x' }).returning();
  const [ws] = await db.insert(workspaces).values({ name: `Ws ${id}`, slug: `ws-${id}`, ownerId: user!.id, maxVolumeStorageMb }).returning();
  return { wsId: ws!.id };
}

type ServiceRow = typeof services.$inferSelect;
/** A Docker service mounting its primary data volume unless said otherwise, joined into the workspace. */
async function sampled(wsId: number, over: Partial<typeof services.$inferInsert> = {}): Promise<ServiceRow> {
  const slug = `svc-${++n}`;
  const row = (await db.insert(services).values({ name: slug, slug, type: 'docker', volumeMount: `/data`, ...over }).returning())[0]!;
  await replaceServiceTags(db, row.id, [], [wsId], []);
  return row;
}

/** One hourly disk sample, stamped a minute apart so "the newest" is deterministic (the column keeps the second). */
const diskSample = (serviceId: number, value: number, minutesAgo = 0) =>
  db.insert(metrics).values({ serviceId, kind: 'disk', value, ts: new Date(Date.now() - minutesAgo * 60_000) });

describe('what a workspace\'s services\' volumes hold', () => {
  it('is the newest fresh disk sample of each member service', async () => {
    const { wsId } = await world(0);
    const a = await sampled(wsId);
    const b = await sampled(wsId);
    await diskSample(a.id, 100, 90);
    await diskSample(a.id, 150, 30); // the newest of a's samples
    await diskSample(b.id, 70, 10);
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.volumeStorageBytes).toBe(150 + 70);
    expect(view?.volumeStorageUnknown).toBe(0);
  });

  it('counts neither a stale sample nor a service of another workspace, and names the stale one unknown', async () => {
    const { wsId } = await world(0);
    const stale = await sampled(wsId);
    const fresh = await sampled(wsId);
    const elsewhere = await sampled((await world(0)).wsId);
    await diskSample(stale.id, 500, VOLUME_SAMPLE_FRESH_SECONDS / 60 + 120); // older than the window
    await diskSample(fresh.id, 40, 5);
    await diskSample(elsewhere.id, 999, 5);
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.volumeStorageBytes).toBe(40);
    expect(view?.volumeStorageUnknown).toBe(1);
  });

  it('a sampled service without any sample is unknown, and a service that mounts nothing is neither held nor unknown', async () => {
    const { wsId } = await world(0);
    await sampled(wsId); // mounts a volume, never sampled
    await sampled(wsId, { volumeMount: null }); // nothing the sampler measures
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.volumeStorageBytes).toBe(0);
    expect(view?.volumeStorageUnknown).toBe(1);
  });

  it('is on the read with its budget; a workspace that holds nothing reads zero and nothing unknown', async () => {
    const { wsId } = await world(2048);
    const view = await readWorkspaceLimits(db, wsId);
    expect(view?.maxVolumeStorageMb).toBe(2048);
    expect(view?.volumeStorageBytes).toBe(0);
    expect(view?.volumeStorageUnknown).toBe(0);
  });
});

describe('the Doctor finding', () => {
  it('says which workspace is over, by how much, and what is not counted; none while under and none without a budget', () => {
    const MB = 1024 * 1024;
    const over = workspaceVolumeBudgetFinding({ id: 7, name: 'Acme', budgetMb: 10 * 1024 }, { volumeStorageBytes: 11.5 * 1024 * MB, volumeStorageUnknown: 2 });
    expect(over?.id).toBe('workspace_volume_budget:7');
    expect(over?.severity).toBe('warn');
    expect(over?.target).toEqual({ type: 'workspace', name: 'Acme', id: 7 });
    expect(over?.action).toBeNull();
    expect(over?.sizeBytes).toBe(11.5 * 1024 * MB);
    expect(over?.title).toContain('11.5 GB');
    expect(over?.detail).toContain('2 of its services have no fresh sample');
    expect(workspaceVolumeBudgetFinding({ id: 7, name: 'Acme', budgetMb: 12 * 1024 }, { volumeStorageBytes: 11.5 * 1024 * MB, volumeStorageUnknown: 0 })).toBeNull();
    expect(workspaceVolumeBudgetFinding({ id: 8, name: 'Zero', budgetMb: 0 }, { volumeStorageBytes: 0, volumeStorageUnknown: 0 })).toBeNull();
    const noUnknown = workspaceVolumeBudgetFinding({ id: 9, name: 'Solo', budgetMb: 1 }, { volumeStorageBytes: 2 * MB, volumeStorageUnknown: 0 });
    expect(noUnknown?.detail).not.toContain('no fresh sample');
  });
});

describe('the default for new workspaces', () => {
  it('carries the volume storage budget with the rest, and a fresh read is 0', async () => {
    expect((await readWorkspaceDefaultLimits(db)).maxVolumeStorageMb).toBe(0);
    await saveWorkspaceDefaultLimits(db, {
      maxServices: 0,
      maxDatabases: 0,
      maxConcurrentDeploys: 0,
      maxCpuMilli: 0,
      maxMemoryMb: 0,
      maxBackupStorageMb: 0,
      maxVolumeStorageMb: 4096,
      requireWorkspace: false,
    });
    expect((await readWorkspaceDefaultLimits(db)).maxVolumeStorageMb).toBe(4096);
  });
});

describe('F2008: a service whose only volumes are attached ones', () => {
  it('is unknown without a fresh sample, as the sampler measures it', async () => {
    const { wsId } = await world(0);
    const svc = await sampled(wsId, { volumeMount: null });
    await db.insert(serviceVolumeAttachments).values({ serviceId: svc.id, volumeName: 'nd-svc-files-data', containerPath: '/files' });
    expect((await readWorkspaceLimits(db, wsId))?.volumeStorageUnknown).toBe(1);
    await diskSample(svc.id, 30, 5);
    expect(await readWorkspaceLimits(db, wsId)).toMatchObject({ volumeStorageUnknown: 0, volumeStorageBytes: 30 });
  });
});
