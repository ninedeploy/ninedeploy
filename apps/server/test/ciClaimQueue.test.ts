/** A runner is offered its job however many wait for another one. */
import { expect, it } from 'vitest';
import * as ci from '../src/lib/ci.js';
import { freshDb, svc } from './lib/caseKit.js';
it('offers a job behind a page of jobs no runner here can take', async () => {
  const run = async (waitingForAnotherRunner: number) => {
    const db = await freshDb(); const s = await svc(db, null);
    const p = { image: 'alpine', script: 'true', labels: [] as string[], secrets: [], timeoutMinutes: 5, maxAttempts: 2, requireApproval: false, runOnPush: true, gateDeploys: false };
    for (let i = 0; i < waitingForAnotherRunner; i++) await ci.createJob(db, s, { ...p, labels: ['gpu'] }, { trigger: 'push', userId: null });
    const mine = await ci.createJob(db, s, p, { trigger: 'push', userId: null });
    const { runner } = await ci.createRunner(db, { name: 'r', labels: ['linux'], capacity: 1 }, 1);
    return (await ci.claimJob(db, runner, { running: 0 }))?.jobId === mine.id;
  };
  expect(await run(49)).toBe(true);
  expect({ offered: await run(50) }).toEqual({ offered: true });
});
