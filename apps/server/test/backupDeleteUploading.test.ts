/** Deleting a backup while it is uploaded. */
import { mkdirSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { backups } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/databaseRuntime.js', async () => {
  const { writeFileSync } = await import('node:fs');
  return { isNodeDatabase: () => false, databaseRuntime: () => ({ backup: async (f: string) => { writeFileSync(f, 'dump'); } }) };
});
import { backupRoutes, databaseBackupRoutes } from '../src/modules/backups.js';
import { config } from '../src/config.js';
import { encrypt } from '../src/lib/crypto.js';
import { asUser, buildTestApp } from './helpers.js';
import { dbRow, dest, fakeS3, freshDb } from './lib/caseKit.js';
it('leaves no remote object without a row', async () => {
  mkdirSync(config.paths.backupsDir, { recursive: true });
  let onPut: () => Promise<void> = async () => undefined;
  const db = await freshDb(); const s3 = fakeS3(() => onPut()); await dest(db, 'main', encrypt); const headers = asUser({ id: 1, isOperator: true });
  const app = await buildTestApp({ db }); await app.register(databaseBackupRoutes, { prefix: '/databases' }); await app.register(backupRoutes, { prefix: '/backups' });
  const orphans = async () => { const known = new Set((await db.select().from(backups)).map((b) => `s3.test/main/${b.remoteKey}`)); return [...s3.keys()].filter((k) => !known.has(k)).length; };
  const d = await dbRow(db, 'pg', null); const create = () => app.inject({ method: 'POST', url: `/databases/${d.id}/backups`, headers });
  const made = await create(); const uploaded = s3.size;
  await app.inject({ method: 'DELETE', url: `/backups/${made.json().id}`, headers });
  expect(uploaded === 1 && s3.size === 0, 'deleting an uploaded backup removes the remote object').toBe(true);
  let release!: () => void, entered!: () => void; const wait = new Promise<void>((r) => { release = r; }); const uploading = new Promise<void>((r) => { entered = r; });
  onPut = async () => { entered(); await wait; };
  const creating = create(); void creating.then(() => undefined); await uploading;
  const [row] = await db.select().from(backups);
  if (row!.status !== 'completed') throw new Error('setup: the row is not completed while its upload runs');
  await app.inject({ method: 'DELETE', url: `/backups/${row!.id}`, headers });
  release(); await creating;
  expect({ remoteObjectsNoRowPointsAt: await orphans() }).toEqual({ remoteObjectsNoRowPointsAt: 0 });
});
