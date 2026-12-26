import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { asUser, buildTestApp, createFakeDb, NOW, svcRow } from './helpers.js';

/**
 * Route-level tests for `/v1/volumes/:name/backups`. These used to be omitted
 * because `loadServiceForUser` reached for the `service_workspaces` table from
 * an unmerged branch; that branch has since landed, so the routes are covered
 * here directly.
 */
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-vol-backup-routes-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const configMock = vi.hoisted(() => ({
  wildcardDomain: '',
  isProd: false,
  publicUrl: 'http://localhost:3000',
  paths: { dataDir: '/tmp', backupsDir: '', masterKeyFile: '/tmp/master.key' },
  jwt: { secret: 'x', accessTtl: '15m', refreshTtl: '7d' },
}));
vi.mock('../src/config.js', () => ({ config: configMock }));
configMock.paths.backupsDir = tmp;

const auditMocks = vi.hoisted(() => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/audit.js', () => auditMocks);

const remoteMocks = vi.hoisted(() => ({
  uploadBackup: vi.fn(async () => undefined),
  fetchRemoteBackup: vi.fn(async () => undefined),
  deleteRemoteBackup: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/backupRemote.js', () => remoteMocks);

const engineMocks = vi.hoisted(() => ({
  backupVolume: vi.fn(async (_name: string, _file: string) => undefined),
  restoreVolume: vi.fn(async () => undefined),
  volumeExists: vi.fn(async () => true),
}));
vi.mock('../src/engine/database.js', async () => {
  const actual = await vi.importActual<typeof import('../src/engine/database.js')>('../src/engine/database.js');
  return { ...actual, ...engineMocks };
});

const inventoryMocks = vi.hoisted(() => ({
  listManagedVolumeNames: vi.fn(async () => ['nd-svc-web-data']),
  containerRunning: vi.fn(async () => false),
  resolveVolumeOwnerWithSharing: vi.fn(() => ({
    owner: { kind: 'service' as const, refId: 1, name: 'web' },
    sharedWith: 0,
  })),
}));
vi.mock('../src/lib/inventory.js', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/inventory.js')>('../src/lib/inventory.js');
  return { ...actual, ...inventoryMocks };
});

// F183: the restore guard probes `docker ps` directly (fail closed) instead of
// inventory.containerRunning. This fake answers that probe from the same
// `inventoryMocks.containerRunning` table the cases below declare; set
// `dockerPs.fail` to make the probe itself fail.
const dockerPs = vi.hoisted(() => ({ fail: false }));
vi.mock('../src/lib/exec.js', () => ({
  capture: vi.fn(async (_cmd: string, args: string[]) => {
    const m = args[0] === 'ps' ? /^name=\^(.*)\$$/.exec(args[2] ?? '') : null;
    if (!m) return '';
    if (dockerPs.fail) throw new Error('error during connect: EOF');
    return (await inventoryMocks.containerRunning(m[1])) ? 'f00dcafe' : '';
  }),
  run: vi.fn(async () => undefined),
  sleep: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/serviceAccess.js', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/serviceAccess.js')>('../src/lib/serviceAccess.js');
  return { ...actual, loadServiceForUser: vi.fn(async () => svcRow({ id: 1 })) };
});

const { volumeBackupRoutes } = await import('../src/modules/volumeBackups.js');

const VOLUME = 'nd-svc-web-data';

const backupRow = (over: Record<string, unknown> = {}) => ({
  id: 10,
  databaseId: 1,
  volumeName: VOLUME,
  scope: 'volumes',
  status: 'completed',
  sizeBytes: 2048,
  path: path.join(tmp, 'existing.tar.gz'),
  remoteKey: null,
  createdAt: NOW,
  ...over,
});

async function appWith(fixtures: Record<string, unknown>) {
  const app = await buildTestApp({ db: createFakeDb(fixtures as never) });
  await app.register(volumeBackupRoutes, { prefix: '/volumes' });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  inventoryMocks.listManagedVolumeNames.mockResolvedValue([VOLUME]);
  inventoryMocks.containerRunning.mockResolvedValue(false);
  inventoryMocks.resolveVolumeOwnerWithSharing.mockReturnValue({
    owner: { kind: 'service', refId: 1, name: 'web' },
    sharedWith: 0,
  });
  engineMocks.volumeExists.mockResolvedValue(true);
});

describe('volume backup routes', () => {
  it('requires authentication', async () => {
    const app = await appWith({});
    expect((await app.inject({ method: 'GET', url: `/volumes/${VOLUME}/backups` })).statusCode).toBe(401);
  });

  it('lists a volume backups newest-first', async () => {
    const app = await appWith({ select: { backups: [backupRow(), backupRow({ id: 11, remoteKey: 'r/1' })] } });
    const res = await app.inject({ method: 'GET', url: `/volumes/${VOLUME}/backups`, headers: asUser() });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({ id: 10, hasRemoteCopy: false, sizeBytes: 2048 }),
      expect.objectContaining({ id: 11, hasRemoteCopy: true }),
    ]);
  });

  it('rejects a name that is not a managed volume', async () => {
    const app = await appWith({});
    const res = await app.inject({ method: 'GET', url: '/volumes/etc-passwd/backups', headers: asUser() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('not a managed volume');
  });

  it('404s a managed volume that is not on this host', async () => {
    inventoryMocks.listManagedVolumeNames.mockResolvedValue([]);
    const app = await appWith({});
    const res = await app.inject({ method: 'GET', url: `/volumes/${VOLUME}/backups`, headers: asUser() });
    expect(res.statusCode).toBe(404);
  });

  it('refuses a member whose volume has no owning service', async () => {
    inventoryMocks.resolveVolumeOwnerWithSharing.mockReturnValue(null as never);
    const app = await appWith({});
    const res = await app.inject({
      method: 'GET',
      url: `/volumes/${VOLUME}/backups`,
      headers: asUser({ id: 7, isOperator: false }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('Volume has no owning service');
  });

  it('creates a backup, records its size and pushes it off-site', async () => {
    engineMocks.backupVolume.mockImplementation(async (...args: unknown[]) => {
      writeFileSync(String(args[1]), 'tarball');
    });
    const app = await appWith({
      insert: { backups: [backupRow({ id: 20, status: 'running' })] },
      findFirst: { backups: backupRow({ id: 20 }) },
      select: { backups: [] },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: { label: 'pre upgrade/../etc' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(expect.objectContaining({ id: 20, status: 'completed' }));
    // The label is sanitised into the filename.
    const file = String(engineMocks.backupVolume.mock.calls[0]![1]);
    expect(path.basename(file)).toMatch(/^nd-svc-web-data-.*-pre_upgrade_.._etc\.tar\.gz$/);
    expect(remoteMocks.uploadBackup).toHaveBeenCalled();
    expect(auditMocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      1,
      'volume.backup.create',
      expect.stringContaining(VOLUME),
    );
  });

  it('N17: refuses a backup of a database volume its workspace storage budget is full of, and never asks a service volume', async () => {
    inventoryMocks.listManagedVolumeNames.mockResolvedValue([VOLUME, 'nd-db-orders-data']);
    const app = await appWith({
      select: {
        // `assertVolumeBackupRoom`: the volume names database 7; the workspace
        // behind it is over its budget with a 95 MB dump, and the estimate is
        // 10 MB — the two reads of `databases` answer the same rows.
        databases: [{ id: 7, volumeName: 'nd-db-orders-data', slug: 'orders' }],
        workspaces: [{ workspaceId: 1, workspace: 'Acme', budgetMb: 100, held: 95 * 1024 * 1024 }],
        backups: [{ size: 10 * 1024 * 1024 }],
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/volumes/nd-db-orders-data/backups',
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {},
    });
    if (res.statusCode !== 409) console.log('BODY:', res.statusCode, res.payload.slice(0, 500));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'workspace_limit_reached' });
    expect(res.json().error.message).toContain('the budget is 100 MB, its backups hold 95 MB, and the next one would be about 10 MB');
    expect(engineMocks.backupVolume).not.toHaveBeenCalled();
  });

  it('names the file without a label when none is given', async () => {
    const app = await appWith({
      insert: { backups: [backupRow({ id: 21 })] },
      findFirst: { backups: backupRow({ id: 21 }) },
      select: { backups: [] },
    });
    await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {},
    });
    const file = String(engineMocks.backupVolume.mock.calls[0]![1]);
    expect(path.basename(file)).toMatch(/^nd-svc-web-data-[\dTZ.:-]+\.tar\.gz$/);
  });

  it('keeps the completed snapshot when retention fails', async () => {
    const updates: Array<Record<string, unknown>> = [];
    let written = '';
    engineMocks.backupVolume.mockImplementationOnce(async (_name: string, file: string) => {
      written = file;
      writeFileSync(file, 'snapshot');
    });
    const app = await appWith({
      insert: { backups: [backupRow({ id: 25, status: 'running' })] },
      findFirst: { backups: backupRow({ id: 25 }) },
      update: { backups: (v: Record<string, unknown>) => { updates.push(v); return [backupRow()]; } },
      selectError: { backups: new Error('retention query failed') },
    });
    const res = await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups`, headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('completed');
    expect(updates).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(existsSync(written)).toBe(true);
  });

  // F180: uploadBackup throws when the destination secret cannot be decrypted
  // ("Unknown master key version N"). That throw used to land in the snapshot
  // catch, flipping the completed row to `failed` and unlinking the finished
  // snapshot — a good recovery point destroyed and reported as a failure.
  it('F180: an upload failure keeps the completed snapshot and its file', async () => {
    const updates: Array<Record<string, unknown>> = [];
    let written = '';
    engineMocks.backupVolume.mockImplementationOnce(async (_name: string, file: string) => {
      written = file;
      writeFileSync(file, 'snapshot');
    });
    remoteMocks.uploadBackup.mockRejectedValueOnce(new Error('Unknown master key version 99'));
    const app = await appWith({
      insert: { backups: [backupRow({ id: 26, status: 'running' })] },
      findFirst: { backups: backupRow({ id: 26 }) },
      update: { backups: (v: Record<string, unknown>) => { updates.push(v); return [backupRow()]; } },
      select: { backups: [] },
    });
    const res = await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups`, headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(existsSync(written)).toBe(true);
    expect(auditMocks.audit).toHaveBeenCalledWith(expect.anything(), 1, 'volume.backup.create', expect.stringContaining(VOLUME));
  });

  it('404s when the volume disappears between the check and the snapshot', async () => {
    engineMocks.volumeExists.mockResolvedValue(false);
    const app = await appWith({});
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('marks the row failed and reports the reason when the snapshot fails', async () => {
    engineMocks.backupVolume.mockRejectedValue(new Error('disk full'));
    const updates: Array<Record<string, unknown>> = [];
    const app = await appWith({
      insert: { backups: [backupRow({ id: 22, status: 'running' })] },
      update: { backups: (v: Record<string, unknown>) => { updates.push(v); return [backupRow()]; } },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('Backup failed: disk full');
    expect(updates.at(-1)).toEqual({ status: 'failed' });
  });

  it('stringifies a non-Error snapshot failure', async () => {
    engineMocks.backupVolume.mockRejectedValue('kaboom');
    const app = await appWith({ insert: { backups: [backupRow({ id: 23 })] } });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.json().error.message).toBe('Backup failed: kaboom');
  });

  it('restores a local backup while the service is stopped', async () => {
    const file = path.join(tmp, 'restore-me.tar.gz');
    writeFileSync(file, 'tarball');
    const app = await appWith({
      findFirst: { backups: backupRow({ path: file }), services: svcRow({ id: 1, runtimeId: 'c1' }) },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(engineMocks.restoreVolume).toHaveBeenCalledWith(VOLUME, file, expect.any(Function));
  });

  it('refuses to restore while the owning service is running', async () => {
    inventoryMocks.containerRunning.mockResolvedValue(true);
    const app = await appWith({
      findFirst: { backups: backupRow(), services: svcRow({ id: 1, name: 'web', runtimeId: 'c1' }) },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/stop the service before restoring/);
  });

  it('r164: refuses to restore a database volume while the database runs', async () => {
    inventoryMocks.listManagedVolumeNames.mockResolvedValue(['nd-db-pg-data']);
    inventoryMocks.resolveVolumeOwnerWithSharing.mockReturnValue({
      owner: { kind: 'database', refId: 4, name: 'pg', containerName: 'nd-db-pg' },
      sharedWith: 0,
    } as never);
    inventoryMocks.containerRunning.mockImplementation(async (name: string | null | undefined) => name === 'nd-db-pg');
    const app = await appWith({ findFirst: { backups: backupRow({ volumeName: 'nd-db-pg-data' }) } });
    const res = await app.inject({ method: 'POST', url: '/volumes/nd-db-pg-data/backups/10/restore', headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
  });

  it('R3: refuses to restore the data or archive volume of a database with point-in-time recovery on', async () => {
    for (const volume of ['nd-db-pg-data', 'nd-db-pg-data-wal']) {
      inventoryMocks.listManagedVolumeNames.mockResolvedValue([volume]);
      inventoryMocks.resolveVolumeOwnerWithSharing.mockReturnValue({
        owner: { kind: 'database', refId: 4, name: 'pg', containerName: 'nd-db-pg' },
        sharedWith: 0,
      } as never);
      // Stopped, as a volume restore requires: the archive would still disagree.
      const app = await appWith({
        findFirst: { backups: backupRow({ volumeName: volume }) },
        select: { databases: [{ id: 4, name: 'pg', pitrEnabled: true }] },
      });
      const res = await app.inject({ method: 'POST', url: `/volumes/${volume}/backups/10/restore`, headers: asUser() });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: 'pitr_volume_restore_refused', message: expect.stringMatching(/Point-in-time recovery is on for "pg"/) });
    }
    expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
  });

  it('r164: refuses to restore while a service that SHARES the volume runs', async () => {
    inventoryMocks.containerRunning.mockImplementation(async (name: string | null | undefined) => name === 'c-worker');
    const app = await appWith({
      findFirst: {
        backups: backupRow(),
        // Checked in order: the owner (web, stopped), then the sharer (worker).
        services: (() => {
          let call = 0;
          return () => (call++ === 0 ? svcRow({ id: 1, name: 'web', runtimeId: 'c-web' }) : svcRow({ id: 2, name: 'worker', runtimeId: 'c-worker' }));
        })(),
      },
      select: {
        service_volume_attachments: [
          { id: 1, serviceId: 2, volumeName: VOLUME, containerPath: '/shared', readOnly: false, createdAt: NOW, updatedAt: NOW },
        ],
      },
    });
    const res = await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups/10/restore`, headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
  });

  // F182: replicas (`<runtimeId>-r2..-rN`) mount the volume too. Only the
  // primary container used to be probed, so with the primary exited and the
  // replicas still serving, the restore swapped files under live processes.
  // F183: inventory.containerRunning maps a failed `docker ps` to "not
  // running", so a probe failure let the restore swap files under a live
  // service. The guard now fails closed.
  it('F183: refuses to restore when the running-container probe fails', async () => {
    dockerPs.fail = true;
    try {
      const app = await appWith({
        findFirst: { backups: backupRow(), services: svcRow({ id: 1, name: 'web', runtimeId: 'c1' }) },
      });
      const res = await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups/10/restore`, headers: asUser() });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('runtime_daemon_unavailable');
      expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
    } finally {
      dockerPs.fail = false;
    }
  });

  it('F182: refuses to restore while a replica runs and the primary is down', async () => {
    inventoryMocks.containerRunning.mockImplementation(async (name: string | null | undefined) => name === 'c1-r2');
    const app = await appWith({
      findFirst: { backups: backupRow(), services: svcRow({ id: 1, name: 'web', runtimeId: 'c1', replicas: 2 }) },
    });
    const res = await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups/10/restore`, headers: asUser() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/stop the service before restoring/);
    expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
  });

  it('404s a restore for an unknown backup', async () => {
    const app = await appWith({ findFirst: { backups: undefined } });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });
    expect(res.statusCode).toBe(404);
  });

  it('restores a remote-only backup after host loss and removes the temp copy', async () => {
    const missing = path.join(tmp, 'lost-host', 'backups', 'volumes', VOLUME, 'gone.tar.gz');
    expect(existsSync(path.dirname(missing))).toBe(false);
    remoteMocks.fetchRemoteBackup.mockImplementation(async (...args: unknown[]) => {
      writeFileSync(String(args[2]), 'tarball');
    });
    const app = await appWith({
      findFirst: { backups: backupRow({ path: missing, remoteKey: 'r/10' }), services: undefined },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });

    expect(res.statusCode).toBe(200);
    // r647: a unique temp name per request (concurrent restores of one backup
    // shared `<file>.remote` before the operation lock).
    const temp = String(remoteMocks.fetchRemoteBackup.mock.calls[0]?.[2]);
    expect(path.dirname(temp)).toBe(tmp);
    expect(path.basename(temp)).toMatch(/^gone\.tar\.gz\.[a-f0-9-]{36}\.remote$/);
    expect(remoteMocks.fetchRemoteBackup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ remoteKey: 'r/10' }), temp);
    expect(engineMocks.restoreVolume).toHaveBeenCalledWith(VOLUME, temp, expect.any(Function));
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(path.dirname(missing))).toBe(false);
  });

  it('404s a restore whose file is gone locally and remotely', async () => {
    const app = await appWith({
      findFirst: { backups: backupRow({ path: path.join(tmp, 'nope.tar.gz'), remoteKey: null }) },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });
    expect(res.statusCode).toBe(404);
  });

  it('reports a failed restore', async () => {
    const file = path.join(tmp, 'broken.tar.gz');
    writeFileSync(file, 'tarball');
    engineMocks.restoreVolume.mockRejectedValue(new Error('bad archive'));
    const app = await appWith({ findFirst: { backups: backupRow({ path: file }) } });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('Restore failed: bad archive');
  });

  it('stringifies a non-Error restore failure', async () => {
    const file = path.join(tmp, 'broken2.tar.gz');
    writeFileSync(file, 'tarball');
    engineMocks.restoreVolume.mockRejectedValue('kaboom');
    const app = await appWith({ findFirst: { backups: backupRow({ path: file }) } });
    const res = await app.inject({
      method: 'POST',
      url: `/volumes/${VOLUME}/backups/10/restore`,
      headers: asUser(),
    });
    expect(res.json().error.message).toBe('Restore failed: kaboom');
  });

  it('streams the tarball on download', async () => {
    const file = path.join(tmp, 'download.tar.gz');
    writeFileSync(file, 'tarball');
    const app = await appWith({ findFirst: { backups: backupRow({ path: file }) } });
    // Assert the route hands Fastify a stream rather than buffering an entire
    // potentially multi-GB archive before sending its first byte.
    let downloadPayload: unknown;
    app.addHook('onSend', async (_request, _reply, payload) => {
      downloadPayload = payload;
      return payload;
    });
    const res = await app.inject({
      method: 'GET',
      url: `/volumes/${VOLUME}/backups/10/download`,
      headers: asUser(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/gzip');
    expect(res.headers['content-disposition']).toContain('download.tar.gz');
    expect(res.body).toBe('tarball');
    expect(downloadPayload).toBeInstanceOf(Readable);
  });

  it('404s a download whose file is missing', async () => {
    const app = await appWith({ findFirst: { backups: backupRow({ path: path.join(tmp, 'absent.tar.gz') }) } });
    const res = await app.inject({
      method: 'GET',
      url: `/volumes/${VOLUME}/backups/10/download`,
      headers: asUser(),
    });
    expect(res.statusCode).toBe(404);
  });

  it('refuses restore and download for running or failed backups (F2283)', async () => {
    const file = path.join(tmp, 'incomplete.tar.gz');
    writeFileSync(file, 'partial');
    for (const status of ['running', 'failed'] as const) {
      const app = await appWith({ findFirst: { backups: backupRow({ status, path: file }) } });
      expect((await app.inject({ method: 'POST', url: `/volumes/${VOLUME}/backups/10/restore`, headers: asUser() })).statusCode).toBe(409);
      expect((await app.inject({ method: 'GET', url: `/volumes/${VOLUME}/backups/10/download`, headers: asUser() })).statusCode).toBe(409);
      await app.close();
    }
    expect(engineMocks.restoreVolume).not.toHaveBeenCalled();
  });
});
