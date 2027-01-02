/** r23: a volume import's background job swaps the service's data volume with
 *  no apply-time service check. The route's stop-first checks run once at claim
 *  time (modules/volumeImports.ts), the verify + snapshot phase sits between
 *  them and the swap, and nothing on the deploy side blocks a start during it
 *  (modules/deploys.ts's trigger route has no volume-import check). A service
 *  started meanwhile must not get the staged swap run under a live process —
 *  the same corruption F183's fail-closed probe prevents on the volume-backup
 *  restore and the volume.import stream kind. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { services, volumeImports } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
import { runVolumeImportJob } from '../src/lib/volumeImport.js';
import { sha256File } from '../src/lib/databaseImport.js';
import { freshDb, svc } from './lib/caseKit.js';

const scratch = mkdtempSync(path.join(tmpdir(), 'nd-r23-'));

async function seeded(db: Awaited<ReturnType<typeof freshDb>>, over: Record<string, unknown> = {}) {
  const s = await svc(db, null, { volumeMount: '/data', ...over });
  const staging = path.join(scratch, `${s.id}.part`);
  const bytes = 'NDREGRESSION archive bytes';
  writeFileSync(staging, bytes);
  const [imp] = await db
    .insert(volumeImports)
    .values({
      serviceId: s.id, volumeName: `nd-svc-${s.slug}-data`, status: 'running',
      sizeBytes: Buffer.byteLength(bytes), receivedBytes: Buffer.byteLength(bytes), chunkSize: 1024,
      sha256: createHash('sha256').update(bytes).digest('hex'), stagingPath: staging, createdByUserId: 1,
    } as never)
    .returning();
  return { s, imp: imp! };
}

it('refuses the swap when the service started after the import was claimed', async () => {
  const db = await freshDb();
  const { s, imp } = await seeded(db);
  let releaseSnapshot!: () => void;
  const held = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  let snapshotStarted = false;
  const restoreVolume = vi.fn(async () => undefined);
  const job = runVolumeImportJob(db, imp.id, { actorId: 1 }, {
    sha256File, volumeExists: async () => true,
    backupVolume: () => { snapshotStarted = true; return held; },
    snapshotFile: () => path.join(scratch, 'snap-1.tar.gz'), restoreVolume,
    isRunning: async () => true,
  });
  await vi.waitFor(() => expect(snapshotStarted).toBe(true));
  await db.update(services).set({ status: 'running' }).where(eq(services.id, s.id));
  releaseSnapshot();
  await job;
  const [after] = await db.select().from(volumeImports).where(eq(volumeImports.id, imp.id));
  expect(restoreVolume).not.toHaveBeenCalled();
  expect(after!.status).toBe('failed');
  expect(after!.error).toContain('started while the import was being verified');
});

it('refuses the swap when a replica container answers running', async () => {
  const db = await freshDb();
  const { imp } = await seeded(db, { runtimeId: 'svc-rt' });
  const restoreVolume = vi.fn(async () => undefined);
  await runVolumeImportJob(db, imp.id, { actorId: 1 }, {
    sha256File, volumeExists: async () => true, backupVolume: async () => undefined,
    snapshotFile: () => path.join(scratch, 'snap-2.tar.gz'), restoreVolume,
    isRunning: async () => true,
  });
  const [after] = await db.select().from(volumeImports).where(eq(volumeImports.id, imp.id));
  expect(restoreVolume).not.toHaveBeenCalled();
  expect(after!.status).toBe('failed');
  expect(after!.error).toContain('is running');
});

it('completes when the service stays stopped (the control)', async () => {
  const db = await freshDb();
  const { imp } = await seeded(db, { runtimeId: 'svc-rt' });
  const restoreVolume = vi.fn(async () => undefined);
  await runVolumeImportJob(db, imp.id, { actorId: 1 }, {
    sha256File, volumeExists: async () => true, backupVolume: async () => undefined,
    snapshotFile: () => path.join(scratch, 'snap-3.tar.gz'), restoreVolume,
    isRunning: async () => false,
  });
  const [after] = await db.select().from(volumeImports).where(eq(volumeImports.id, imp.id));
  expect(restoreVolume).toHaveBeenCalledTimes(1);
  expect(after!.status).toBe('completed');
});
