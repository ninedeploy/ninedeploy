/** A replica list that names the destination the backups already go to. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { backups } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
import { databaseBackupPolicyRoutes } from '../src/modules/backupPolicy.js';
import { uploadBackup } from '../src/lib/backupRemote.js';
import { replicateBackup } from '../src/lib/backupReplicas.js';
import { encrypt } from '../src/lib/crypto.js';
import { asUser, buildTestApp } from './helpers.js';
import { dbRow, dest, fakeS3, freshDb } from './lib/caseKit.js';
it('never deletes the object a backup row points at', async () => {
  const db = await freshDb(); const dir = mkdtempSync(path.join(tmpdir(), 'nd-f2161-')); const s3 = fakeS3();
  const main = await dest(db, 'main', encrypt); const other = await dest(db, 'other', encrypt);
  const app = await buildTestApp({ db }); await app.register(databaseBackupPolicyRoutes, { prefix: '/databases' });
  // The scheduler's order (plugins/backupScheduler.ts dumpOne): row, uploadBackup, replicateBackup.
  const run = async (slug: string, replica: number) => {
    const d = await dbRow(db, slug, null);
    const put = await app.inject({ method: 'PUT', url: `/databases/${d.id}/backup-replicas`, headers: asUser({ id: 1, isOperator: true }), payload: { replicas: [{ destinationId: replica, retainCount: 1 }] } });
    for (let i = 0; i < 3; i++) {
      const file = path.join(dir, `${slug}-${i}.dump`); writeFileSync(file, slug);
      const [row] = await db.insert(backups).values({ databaseId: d.id, scope: 'scheduled', status: 'completed', path: file, sizeBytes: 1 }).returning();
      await uploadBackup(db, row!.id, file, () => undefined);
      await replicateBackup(db, d.id, file, () => undefined, { now: () => new Date(Date.UTC(2026, 0, 1, i)) });
    }
    const rows = await db.select().from(backups).where(eq(backups.databaseId, d.id));
    // Either answer keeps the contract: refuse the list, or never delete the object a backup row records.
    return { put: put.statusCode, rowsWhoseRecordedRemoteObjectIsGone: rows.filter((r) => r.remoteKey && !s3.has(`s3.test/main/${r.remoteKey}`)).length };
  };
  const good = await run('good', other.id);
  expect(good.put === 200 && good.rowsWhoseRecordedRemoteObjectIsGone === 0, JSON.stringify(good)).toBe(true);
  const bad = await run('bad', main.id);
  expect({ rowsWhoseRecordedRemoteObjectIsGone: bad.rowsWhoseRecordedRemoteObjectIsGone }).toEqual({ rowsWhoseRecordedRemoteObjectIsGone: 0 });
});
