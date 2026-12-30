import { afterEach, beforeEach, expect, it } from 'vitest';
import { ciAttempts, ciJobs, ciRunners, services, type DB } from '@ninedeploy/db';
import { claimJob, extendLeasesAfterRestart, sweepLostAttempts } from '../../src/lib/ci.js';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';

let db: DB;
const now = 1_800_000_000_000;
const job = { id: 1, serviceId: 1, image: 'alpine', script: 'true', status: 'running' as const, attempts: 1 };
const attempt = {
  id: 1, jobId: 1, runnerId: 1, number: 1, leaseHash: 'fixture', leaseExpiresAt: now - 1, finishedAt: new Date(now - 1000),
};

beforeEach(async () => {
  db = await migratedDb();
  await db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker' });
  await db.insert(ciRunners).values({ id: 1, name: 'runner', tokenHash: 'fixture' });
});
afterEach(() => closeMigratedDb(db));

it('returns a reservation interrupted before attempt insertion without spending a try', async () => {
  await db.insert(ciJobs).values({ ...job, maxAttempts: 1, startedAt: new Date(now) });
  await extendLeasesAfterRestart(db, now);
  expect(await db.query.ciJobs.findFirst()).toMatchObject({ status: 'queued', attempts: 0, startedAt: null });
  const runner = (await db.query.ciRunners.findFirst())!;
  expect(await claimJob(db, runner, { running: 0 }, now)).toMatchObject({ number: 1 });
});

it.each([1, 2])('settles an interrupted loss against a limit of %i attempts', async (maxAttempts) => {
  await db.insert(ciJobs).values({ ...job, currentAttemptId: 1, maxAttempts });
  await db.insert(ciAttempts).values({ ...attempt, status: 'lost', error: 'Lease expired' });
  await extendLeasesAfterRestart(db, now);
  expect(await db.query.ciJobs.findFirst()).toMatchObject(maxAttempts === 1
    ? { status: 'failed', attempts: 1, error: 'Lease expired; no attempts left' }
    : { status: 'queued', attempts: 1, currentAttemptId: null });
});

it.each(['succeeded', 'failed'] as const)('finishes the job from its persisted %s result exactly once', async (status) => {
  await db.insert(ciJobs).values({ ...job, currentAttemptId: 1 });
  await db.insert(ciAttempts).values({ ...attempt, status, exitCode: status === 'failed' ? 2 : 0 });
  await extendLeasesAfterRestart(db, now);
  await extendLeasesAfterRestart(db, now + 1000);
  expect(await sweepLostAttempts(db, now + 120_000)).toBe(0);
  expect(await db.query.ciJobs.findFirst()).toMatchObject({
    status, finishedAt: attempt.finishedAt, attempts: 1, error: status === 'failed' ? 'Exited with 2' : null,
  });
});
