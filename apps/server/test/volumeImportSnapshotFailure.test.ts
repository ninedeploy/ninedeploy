/** The safety snapshot of a volume import that fails half-way. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { backups, volumeImports } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/dockerPull.js', () => ({ ensureDockerImage: vi.fn(async () => undefined) }));
const plan = vi.hoisted(() => ({ cpOutFails: false }));
/** docker: `cp <cid>:… <dest>` writes the host file; when the disk fills it leaves what it had written and exits 1. */
vi.mock('../src/lib/exec.js', async (orig) => {
  const { writeFileSync } = await import('node:fs');
  return { ...(await orig() as object), capture: vi.fn(async () => 'cid'), run: vi.fn(async (_c: string, a: string[]) => {
    if (a[0] === 'cp' && a[1]!.startsWith('cid:')) { writeFileSync(a[2]!, 'PLAINTEXT volume bytes'); if (plan.cpOutFails) throw new Error('no space left on device'); }
  }) };
});
import { runVolumeImportJob, safetySnapshotFile } from '../src/lib/volumeImport.js';
import { sha256File } from '../src/lib/databaseImport.js';
import { backupVolume, restoreVolume } from '../src/engine/database.js';
import { config } from '../src/config.js';
import { freshDb, svc } from './lib/caseKit.js';
it('leaves no unencrypted archive on disk', async () => {
  mkdirSync(config.paths.backupsDir, { recursive: true }); const dir = mkdtempSync(path.join(tmpdir(), 'nd-f2166-')); const db = await freshDb();
  const run = async (fails: boolean) => {
    plan.cpOutFails = fails; const s = await svc(db, null, { volumeMount: '/data' }); const staging = path.join(dir, `${s.id}.part`); writeFileSync(staging, gzipSync('x'));
    const [imp] = await db.insert(volumeImports).values({ serviceId: s.id, volumeName: `nd-svc-${s.slug}-data`, status: 'running', sizeBytes: 1, receivedBytes: 1, chunkSize: 1, sha256: await sha256File(staging), stagingPath: staging, createdByUserId: 1 } as never).returning();
    await runVolumeImportJob(db, imp!.id, { actorId: 1 }, { sha256File, volumeExists: async () => true, backupVolume, restoreVolume, snapshotFile: safetySnapshotFile, isRunning: async () => false });
    const b = (await db.select().from(backups)).find((r) => r.volumeName === `nd-svc-${s.slug}-data`)!;
    return { status: b.status, onDisk: !existsSync(b.path) ? 'no file' : readFileSync(b.path, 'latin1').startsWith('NDBK1:') ? 'encrypted' : 'plaintext' };
  };
  const ok = await run(false); expect(ok.status === 'completed' && ok.onDisk === 'encrypted', JSON.stringify(ok)).toBe(true);
  expect(await run(true)).toEqual({ status: 'failed', onDisk: 'no file' });
});
