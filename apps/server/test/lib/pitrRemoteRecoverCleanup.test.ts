/**
 * r21 regression: a failed disaster-recovery import keeps its own diagnostic
 * and cleans its scratch directory.
 *
 * `recoverRemotePitrCheckpoint` marks `imported = true` BEFORE
 * `importPitrCheckpoint` runs, and its `finally` removed the staging volume
 * BEFORE the scratch directory. When the import failed before the staging
 * volume existed — `Staging archive already exists` from a stale prior
 * attempt, or any import error — `docker volume rm` removed a volume that was
 * not there and threw INSIDE the `finally`: that throw replaced the
 * operator's real diagnostic (the one thing a disaster recovery needs), and
 * the `rm(dir)` after it never ran, so the unpacked checkpoint leaked under
 * `pitr-checkpoints/restore-*` with nothing to sweep it. The staging-volume
 * removal is now best-effort like every other cleanup on these paths
 * (startPitrRecovery's own removeVolume).
 *
 * Only a real migrated checkpoint exercises this end to end: the S3 fetch and
 * panel decrypt are boundary mocks, while unpackCheckpoint, validateCheckpoint
 * and packCheckpoint run for real; `capture` is a recorded boundary mock whose
 * volume-rm fails, as a docker daemon hiccup would.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CheckpointManifest } from '../../src/engine/pitrCheckpoint.js';

const mockState = vi.hoisted(() => ({
  capture: [] as string[][],
  packed: Buffer.alloc(0),
  stagingExists: true,
}));

vi.mock('../../src/lib/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/exec.js')>()),
  capture: vi.fn(async (_cmd: string, args: string[]) => {
    mockState.capture.push(args);
    if (args[0] === 'volume' && args[1] === 'rm') throw new Error('mocked docker volume rm failed');
    return '';
  }),
}));

vi.mock('../../src/engine/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/engine/database.js')>()),
  // The target volume is new and absent; a stale staging volume from an earlier
  // attempt is exactly the "import fails before its volume exists" trigger.
  volumeExists: vi.fn(async (name: string) => name.startsWith('nd-pitr-remote-') ? mockState.stagingExists : false),
}));

vi.mock('../../src/lib/s3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/s3.js')>()),
  s3GetToFile: vi.fn(async (_cfg: unknown, _key: string, output: string) => {
    await writeFile(output, mockState.packed);
  }),
}));

vi.mock('../../src/lib/panelBackup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/panelBackup.js')>()),
  decryptPanelBackupFile: vi.fn(async (sealed: string, plain: string, _passphrase: string) => {
    await copyFile(sealed, plain);
  }),
}));

import { recoverRemotePitrCheckpoint } from '../../src/lib/pitrRemote.js';
import { hashCheckpointFile, packCheckpoint } from '../../src/engine/pitrCheckpoint.js';
import { config } from '../../src/config.js';

const scratch = path.join(config.paths.dataDir, 'pitr-checkpoints');
const restoreDirs = async () => (await readdir(scratch).catch(() => [] as string[])).filter((n) => n.startsWith('restore-'));

/** A minimal valid NDPITR1 checkpoint, packed by the real packCheckpoint. */
const buildCheckpoint = async (): Promise<Buffer> => {
  const work = await mkdtemp(path.join(tmpdir(), 'ndpit-regression-'));
  const label = 'nd-20260101T000000000Z';
  const segment = '000000010000000000000001';
  const historyFile = `${segment}.00000001.backup`;
  const make = async (name: string, content: string) => {
    const file = path.join(work, name);
    await writeFile(file, content);
    return file;
  };
  const baseTar = await make('base.tar.gz', 'base-bytes');
  const backupManifest = await make('backup_manifest', '{"Files":[]}');
  const history = await make('history.gz', 'history-bytes');
  const wal = await make('wal.gz', 'wal-bytes');
  const entries: CheckpointManifest['files'] = [];
  const names = [`base/${label}/base.tar.gz`, `base/${label}/backup_manifest`, `wal/${historyFile}.gz`, `wal/${segment}.gz`];
  for (const [i, file] of [baseTar, backupManifest, history, wal].entries()) {
    entries.push({ name: names[i]!, size: (await stat(file)).size, sha256: await hashCheckpointFile(file) });
  }
  const manifest = {
    format: 'NDPITR1', createdAt: '2026-01-01T00:00:00.000Z',
    source: { slug: 'shop', version: '16', username: 'nine', dbName: 'app' },
    base: { label, startSegment: segment, historyFile, timeline: 1, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', sizeBytes: entries[0]!.size },
    segments: [{ name: segment, archivedAt: '2026-01-01T00:05:00.000Z', sizeBytes: entries[3]!.size }],
    files: entries,
  } as unknown as CheckpointManifest;
  const packed = path.join(work, 'packed.ndpc');
  await packCheckpoint(manifest, [baseTar, backupManifest, history, wal], packed);
  const bytes = await stat(packed).then(async () => {
    const { readFile } = await import('node:fs/promises');
    return readFile(packed);
  });
  await rm(work, { recursive: true, force: true });
  return bytes;
};

const attempt = () => recoverRemotePitrCheckpoint({
  cfg: { endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'dr-bucket', accessKeyId: 'k', secretAccessKey: 's' },
  key: 'disaster/pitr-checkpoints/2026.ndpc',
  passphrase: 'operator-held-passphrase',
  target: { id: 77, slug: 'recovered', name: 'recovered', engine: 'postgres', version: '16', username: 'nine', dbName: 'app', serverId: null, volumeName: 'nd-db-recovered-data', containerName: null } as object,
  targetTime: null,
}, () => undefined);

describe('a failed disaster-recovery import keeps its diagnostic and cleans up (r21)', () => {
  beforeEach(() => {
    // The recorder is module-level; a leaked count from a previous test would
    // make the volume-rm assertions read someone else's calls.
    mockState.capture.length = 0;
    mockState.stagingExists = true;
  });

  it('control: a failure before the staging import leaves nothing behind', async () => {
    mockState.packed = Buffer.from('not-a-checkpoint');
    mockState.stagingExists = false;
    // unpackCheckpoint refuses the bogus container; imported never became true,
    // so no staging volume removal is attempted and the scratch dir still goes.
    await expect(attempt()).rejects.toThrow(/Not a PITR checkpoint|Checkpoint/);
    expect(mockState.capture.filter((args) => args[0] === 'volume' && args[1] === 'rm')).toEqual([]);
    expect(await restoreDirs()).toEqual([]);
  });

  it('an import that fails before its staging volume exists says why and cleans up', async () => {
    mockState.packed = await buildCheckpoint();
    mockState.stagingExists = true;

    await expect(attempt()).rejects.toThrow('Staging archive already exists');
    expect(mockState.capture.some((args) => args[0] === 'volume' && args[1] === 'rm')).toBe(true);
    expect(await restoreDirs(), 'the scratch directory must not leak').toEqual([]);
  });
});
