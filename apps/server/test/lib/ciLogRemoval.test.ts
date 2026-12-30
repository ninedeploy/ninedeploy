import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ciAttempts, ciJobs, services } from '@ninedeploy/db';
import { appendLog, logFile, removeCiLogs } from '../../src/lib/ci.js';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';

it('does not recreate a removed job log from a delayed attempt lookup', async () => {
  const db = await migratedDb();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  try {
    await db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker' });
    await db.insert(ciJobs).values({ id: 870001, serviceId: 1, image: 'alpine', script: 'true' });
    const [attempt] = await db.insert(ciAttempts).values({
      id: 1, jobId: 870001, number: 1, leaseHash: 'fixture', leaseExpiresAt: 1_800_000_000_000,
    }).returning();
    const original = db.query.ciAttempts.findFirst.bind(db.query.ciAttempts);
    vi.spyOn(db.query.ciAttempts, 'findFirst').mockImplementationOnce((...args) => (async () => {
      const row = await original(...args);
      entered.resolve();
      await release.promise;
      return row;
    })() as ReturnType<typeof original>);
    pending = appendLog(db, attempt!, 1, 'data\n').catch((err: unknown) => err);
    await entered.promise;
    await db.delete(ciJobs);
    removeCiLogs([870001]);
    release.resolve();
    expect(await pending).toMatchObject({ status: 409 });
    expect(existsSync(dirname(logFile(870001, 1)))).toBe(false);
  } finally {
    release.resolve();
    await pending;
    vi.restoreAllMocks();
    closeMigratedDb(db);
  }
});
