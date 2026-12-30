import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ciAttempts, ciJobs, createDb, runMigrations, services } from '@ninedeploy/db';
import { expect, it, vi } from 'vitest';
import { appendLog, extendLeasesAfterRestart, logFile } from '../../src/lib/ci.js';

it.each([0, 2, 5])('recovers a committed log reservation with %i bytes already written', async (written) => {
  const dir = mkdtempSync(path.join(process.env['NINEDEPLOY_DATA_DIR']!, 'log-restart-'));
  const url = `file:${path.join(dir, 'ci.db')}`;
  const jobId = 810_000 + written;
  const file = logFile(jobId, 1);
  const data = '🙂\n';
  const first = createDb({ url });
  try {
    await first.ready;
    await runMigrations(first.db);
    await first.db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker' });
    await first.db.insert(ciJobs).values({ id: jobId, serviceId: 1, image: 'alpine', script: 'true', status: 'running', attempts: 1, currentAttemptId: 1 });
    const [attempt] = await first.db.insert(ciAttempts).values({
      id: 1, jobId, number: 1, leaseHash: 'fixture', leaseExpiresAt: 1_800_000_000_000,
    }).returning();
    await appendLog(first.db, attempt!, 1, 'first\n');
    const client = first.client!;
    const execute = client.execute.bind(client);
    let interrupted = false;
    const spy = vi.spyOn(client, 'execute').mockImplementation((async (...args: Parameters<typeof execute>) => {
      const result = await execute(...args);
      const stmt = args[0];
      if (!interrupted && /update "ci_attempts" set "log_/i.test(typeof stmt === 'string' ? stmt : stmt.sql)) {
        interrupted = true;
        throw new Error('interrupted after SQLite commit');
      }
      return result;
    }) as typeof execute);
    await expect(appendLog(first.db, attempt!, 2, data)).rejects.toThrow();
    spy.mockRestore();
    expect(interrupted).toBe(true);
    if (written) appendFileSync(file, Buffer.from(data).subarray(0, written));
  } finally {
    first.client!.close();
  }

  const reopened = createDb({ url });
  try {
    await reopened.ready;
    await extendLeasesAfterRestart(reopened.db, 1_800_000_000_000);
    const attempt = (await reopened.db.query.ciAttempts.findFirst())!;
    expect(attempt).toMatchObject({ logSeq: 2, logBytes: 11 });
    await appendLog(reopened.db, attempt, 2, data);
    await appendLog(reopened.db, attempt, 2, data);
    await appendLog(reopened.db, attempt, 3, 'last\n');
    expect(readFileSync(file, 'utf8')).toBe('first\n🙂\nlast\n');
    expect(await reopened.db.query.ciAttempts.findFirst()).toMatchObject({ logSeq: 3, logBytes: 16 });
  } finally {
    reopened.client!.close();
  }
});
