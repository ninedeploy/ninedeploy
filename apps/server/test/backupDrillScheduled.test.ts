/** Restore verification of the backups the scheduler makes. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { backups } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/dockerPull.js', () => ({ ensureDockerImage: vi.fn(async () => undefined) }));
vi.mock('../src/lib/backupRestoreVerification.js', async (orig) => ({ ...(await orig() as object), verifyRestore: vi.fn(async () => ({ status: 'passed', error: null })) }));
import { databaseBackupRoutes } from '../src/modules/backups.js';
import { encryptBackupFile } from '../src/lib/backupCrypto.js';
import { asUser, buildTestApp } from './helpers.js';
import { dbRow, freshDb } from './lib/caseKit.js';
it('verifies a scheduled dump as it does a manual one', async () => {
  const db = await freshDb(); const dir = mkdtempSync(path.join(tmpdir(), 'nd-f2167-')); const headers = asUser({ id: 1, isOperator: true });
  const app = await buildTestApp({ db }); await app.register(databaseBackupRoutes, { prefix: '/databases' }); const d = await dbRow(db, 'pg', null);
  const verify = async (scope: 'db' | 'scheduled') => {
    const file = path.join(dir, `${scope}.dump`); writeFileSync(file, 'dump'); await encryptBackupFile(file);
    const [b] = await db.insert(backups).values({ databaseId: d.id, scope, status: 'completed', path: file, sizeBytes: 1 }).returning();
    const res = await app.inject({ method: 'POST', url: `/databases/${d.id}/backups/drill`, headers, payload: { backupId: b!.id, restore: { query: 'SELECT 1', expected: '1' } } });
    if (res.statusCode !== 202) return `${res.statusCode} ${res.json().error?.message}`;
    for (;;) { const v = (await app.inject({ method: 'GET', url: `/databases/${d.id}/drills/${res.json().drillId}`, headers })).json(); if (v.status !== 'running') return `202 ${v.status}`; await new Promise<void>((r) => setImmediate(r)); }
  };
  const manual = await verify('db'); expect(manual === '202 passed', JSON.stringify(manual)).toBe(true);
  for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r)); // the one-at-a-time slot is free again
  expect(await verify('scheduled')).toEqual('202 passed');
});
