import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ciAttempts, ciJobs, ciRunners, services, type DB } from '@ninedeploy/db';
import { cancelJob, finishAttempt, heartbeat, sweepLostAttempts } from '../../src/lib/ci.js';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';
let db: DB;
const NOW = 1_800_000_000_000;
beforeEach(async () => {
  db = await migratedDb();
  await db.insert(services).values({ id: 1, name: 'finish fixture', slug: 'finish-fixture', type: 'docker' });
  await db.insert(ciRunners).values({ id: 1, name: 'runner', tokenHash: 'fixture' });
  await db.insert(ciJobs).values({ id: 1, serviceId: 1, image: 'alpine', script: 'true', status: 'running', attempts: 1, currentAttemptId: 1 });
  await db.insert(ciAttempts).values({ id: 1, jobId: 1, runnerId: 1, number: 1, leaseHash: 'fixture', leaseExpiresAt: NOW + 60_000 });
});
afterEach(() => closeMigratedDb(db));
function holdAfter(pattern: RegExp) {
  let enter!: () => void; let release!: () => void; let used = false;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = db.$client.execute.bind(db.$client);
  const spy = vi.spyOn(db.$client, 'execute').mockImplementation((async (...args: Parameters<typeof original>) => {
    const statement = args[0]; const sql = typeof statement === 'string' ? statement : statement.sql;
    const held = !used && pattern.test(sql); if (held) used = true;
    const result = await original(...args); if (held) { enter(); await gate; } return result;
  }) as typeof original);
  return { ready, release, close: () => { release(); spy.mockRestore(); } };
}
async function snapshots() { return { attempt: (await db.query.ciAttempts.findFirst())!, job: (await db.query.ciJobs.findFirst())! }; }
const result = { status: 'succeeded' as const, exitCode: 0 };

it('keeps the later renewal when two heartbeats complete out of order', async () => {
  const runner = (await db.query.ciRunners.findFirst())!;
  const { attempt, job } = await snapshots();
  const gate = holdAfter(/update "ci_runners"/i);
  const older = heartbeat(db, runner, attempt, job, NOW + 15_000);
  try {
    await gate.ready;
    expect(await heartbeat(db, runner, attempt, job, NOW + 30_000)).toEqual({ action: 'continue' });
    gate.release();
    expect(await older).toEqual({ action: 'continue' });
    expect((await snapshots()).attempt.leaseExpiresAt).toBe(NOW + 90_000);
    expect(await sweepLostAttempts(db, NOW + 75_001)).toBe(0);
  } finally {
    gate.close();
    await older;
  }
});

it('stops a stale heartbeat after cancellation commits but before the attempt closes', async () => {
  const runner = (await db.query.ciRunners.findFirst())!;
  const { attempt, job } = await snapshots();
  const gate = holdAfter(/update "ci_jobs" set "status".*"cancelled_by"/i);
  const cancellation = cancelJob(db, job.id, null);
  try {
    await gate.ready;
    expect((await heartbeat(db, runner, attempt, job, NOW + 15_000)).action).toBe('stop');
    expect((await snapshots()).attempt.leaseExpiresAt).toBe(attempt.leaseExpiresAt);
  } finally {
    gate.close();
    await cancellation;
  }
});

it('accepts a finish when a heartbeat renewed the lease during the attempt lookup', async () => {
  const runner = (await db.query.ciRunners.findFirst())!;
  const { attempt, job } = await snapshots();
  const gate = holdAfter(/select .*from "ci_attempts"/i);
  const reading = snapshots();
  try {
    await gate.ready;
    expect(await heartbeat(db, runner, attempt, job, NOW + 59_000)).toEqual({ action: 'continue' });
    gate.release();
    const snapshot = await reading;
    await finishAttempt(db, snapshot.attempt, snapshot.job, result, NOW + 60_001);
    expect((await snapshots()).job.status).toBe('succeeded');
  } finally {
    gate.close();
    await reading;
  }
});

it('a completed finish stays terminal and cannot be cancelled', async () => {
  const { attempt, job } = await snapshots(); await finishAttempt(db, attempt, job, result, NOW);
  expect(await cancelJob(db, 1, null)).toBe(false);
  expect(await db.query.ciJobs.findFirst()).toMatchObject({ status: 'succeeded' });
  expect(await db.query.ciAttempts.findFirst()).toMatchObject({ status: 'succeeded' });
});
for (const order of ['cancel-first', 'attempt-result-first'] as const) it(`${order}: cancellation winning the job rejects the finish`, async () => {
  const { attempt, job } = await snapshots();
  const gate = holdAfter(order === 'cancel-first' ? /update "ci_jobs" set "status".*"cancelled_by"/i : /update "ci_attempts" set "status".*"exit_code"/i);
  let cancellation: Promise<boolean> | undefined;
  let finish: Promise<string> | undefined;
  const finishNow = () => finishAttempt(db, attempt, job, result, NOW).then(() => 'accepted', (err: unknown) => {
    if ((err as { status?: number }).status === 409) return 'conflict'; throw err;
  });
  try {
    if (order === 'cancel-first') {
      cancellation = cancelJob(db, 1, null); await gate.ready;
      finish = finishNow();
    } else {
      finish = finishNow(); await gate.ready;
      cancellation = cancelJob(db, 1, null); expect(await cancellation).toBe(true); gate.release();
    }
    const outcome = await finish;
    console.log('EXPECTED: conflict; ACTUAL:', outcome);
    console.log(outcome === 'conflict' ? 'PROBLEM NOT REPRODUCED' : 'PROBLEM CONFIRMED');
    gate.release(); expect(await cancellation).toBe(true);
    console.log('EXPECTED: cancelled job/attempt; ACTUAL:', (await db.query.ciJobs.findFirst())?.status, '/', (await db.query.ciAttempts.findFirst())?.status);
    expect(outcome).toBe('conflict');
    expect(await db.query.ciJobs.findFirst()).toMatchObject({ status: 'cancelled' });
    expect(await db.query.ciAttempts.findFirst()).toMatchObject({ status: 'cancelled' });
  } finally { gate.release(); await cancellation?.catch(() => undefined); await finish?.catch(() => undefined); gate.close(); }
});
