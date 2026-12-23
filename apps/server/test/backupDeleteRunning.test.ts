/** Deleting a backup while its dump is written. */
import { mkdirSync, readdirSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { backups } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const gate = vi.hoisted(() => ({ entered: () => {}, wait: Promise.resolve() as Promise<void> }));
vi.mock('../src/lib/databaseRuntime.js', async () => {
  const { writeFileSync } = await import('node:fs');
  return { isNodeDatabase: () => false, databaseRuntime: () => ({ backup: async (f: string) => { gate.entered(); await gate.wait; writeFileSync(f, 'dump'); } }) };
});
import { backupRoutes, databaseBackupRoutes } from '../src/modules/backups.js';
import { config } from '../src/config.js';
import { asUser, buildTestApp } from './helpers.js';
import { dbRow, freshDb } from './lib/caseKit.js';
it('leaves no dump file without a row', async () => {
  const dir = config.paths.backupsDir; mkdirSync(dir, { recursive: true });
  const db = await freshDb(); const headers = asUser({ id: 1, isOperator: true });
  const app = await buildTestApp({ db }); await app.register(databaseBackupRoutes, { prefix: '/databases' }); await app.register(backupRoutes, { prefix: '/backups' });
  const orphans = async (slug: string) => { const known = new Set((await db.select().from(backups)).map((b) => b.path)); return readdirSync(dir).filter((f) => f.startsWith(slug) && ![...known].some((p) => p.endsWith(f))).length; };
  const a = await dbRow(db, 'aaa', null);
  const made = await app.inject({ method: 'POST', url: `/databases/${a.id}/backups`, headers });
  const del = await app.inject({ method: 'DELETE', url: `/backups/${made.json().id}`, headers });
  expect(made.statusCode === 200 && del.statusCode === 200 && (await orphans('aaa')) === 0, 'deleting a finished backup removes its file').toBe(true);
  const b = await dbRow(db, 'bbb', null);
  let release!: () => void; gate.wait = new Promise((r) => { release = r; }); const entered = new Promise<void>((r) => { gate.entered = r; });
  const creating = app.inject({ method: 'POST', url: `/databases/${b.id}/backups`, headers }); void creating.then(() => undefined);
  await entered;
  const running = (await db.select().from(backups)).find((r) => r.databaseId === b.id)!;
  await app.inject({ method: 'DELETE', url: `/backups/${running.id}`, headers }); // refused or accepted: both are fine below
  release(); await creating;
  expect({ dumpFilesNoRowPointsAt: await orphans('bbb') }).toEqual({ dumpFilesNoRowPointsAt: 0 });
});
