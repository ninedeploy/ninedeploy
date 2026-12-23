/** A backup download the client drops. */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, type ReadStream } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { backups } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const opened = vi.hoisted(() => [] as ReadStream[]);
vi.mock('node:fs', async (orig) => {
  const fs = await orig() as typeof import('node:fs');
  return { ...fs, createReadStream: (...a: Parameters<typeof fs.createReadStream>) => { const s = fs.createReadStream(...a); opened.push(s); return s; } };
});
import { backupRoutes } from '../src/modules/backups.js';
import { encryptBackupFile } from '../src/lib/backupCrypto.js';
import { asUser, buildTestApp } from './helpers.js';
import { dbRow, freshDb } from './lib/caseKit.js';
it('closes the backup file', async () => {
  const db = await freshDb(); const d = await dbRow(db, 'pg', null);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'nd-f2169-')), 'a.dump'); writeFileSync(file, randomBytes(32 * 1024 * 1024)); await encryptBackupFile(file);
  const [b] = await db.insert(backups).values({ databaseId: d.id, scope: 'db', status: 'completed', path: file, sizeBytes: 1 }).returning();
  const app = await buildTestApp({ db }); await app.register(backupRoutes, { prefix: '/backups' });
  let responseClosed!: () => void; let closed = new Promise<void>((r) => { responseClosed = r; });
  app.server.on('request', (_q, res) => res.on('close', () => responseClosed()));
  await app.listen({ port: 0, host: '127.0.0.1' }); const port = (app.server.address() as AddressInfo).port;
  const start = () => new Promise<IncomingMessage>((r, j) => { get({ port, host: '127.0.0.1', path: `/backups/${b!.id}/download`, headers: asUser({ id: 1, isOperator: true }) as never }, r).on('error', j); });
  const settle = async () => { for (let i = 0; i < 2000; i++) await new Promise<void>((r) => setImmediate(r)); };
  opened.length = 0;
  const full = await start(); full.resume(); await closed; await settle();
  expect(full.statusCode === 200 && opened.length === 1 && opened[0]!.closed, 'a finished download closes the backup file').toBe(true);
  opened.length = 0; closed = new Promise<void>((r) => { responseClosed = r; });
  const cut = await start(); await new Promise<void>((r) => cut.once('data', () => r())); cut.on('error', () => undefined); cut.destroy(); // the client goes away
  await closed; await settle();
  const leaked = opened.filter((s) => !s.closed).length; for (const s of opened) s.destroy(); await app.close();
  expect({ backupFilesStillOpen: leaked }).toEqual({ backupFilesStillOpen: 0 });
});
it('streams a volume snapshot from before encryption as it is, and a new one decrypted', async () => {
  const db = await freshDb(); const plain = randomBytes(4096); const dir = mkdtempSync(path.join(tmpdir(), 'nd-vol-'));
  const app = await buildTestApp({ db }); await app.register(backupRoutes, { prefix: '/backups' });
  for (const encrypted of [false, true]) {
    const file = path.join(dir, `${encrypted}.tar.gz`); writeFileSync(file, plain); if (encrypted) await encryptBackupFile(file);
    const [b] = await db.insert(backups).values({ databaseId: null, volumeName: 'v', scope: 'volumes', status: 'completed', path: file, sizeBytes: 1 }).returning();
    const res = await app.inject({ method: 'GET', url: `/backups/${b!.id}/download`, headers: asUser({ id: 1, isOperator: true }) });
    expect([res.statusCode, res.headers['content-type'], res.rawPayload.equals(plain)]).toEqual([200, 'application/gzip', true]);
  }
  await app.close();
});
