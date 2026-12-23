/** The lease of a job that ended while its log is still being sent. */
import { expect, it, vi } from 'vitest';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { ciAttempts, ciJobs } from '@ninedeploy/db';
import { runRunner } from '../src/ciRunner.js';
import * as ci from '../src/lib/ci.js';
import { ciRunnerProtocolRoutes } from '../src/modules/ci.js';
import { buildTestApp } from './helpers.js';
import { freshDb, svc } from './lib/caseKit.js';
const stand = fileURLToPath(new URL('./fixtures/ciDocker.mjs', import.meta.url));
/**
 * The real runner against the real runner routes and the real lease sweep. The job prints 1.3 MB and exits 0;
 * the panel takes 100 ms per log chunk, so a backlog is left when it ends. Clock scaled down: heartbeats every 50 ms
 * instead of 15 s, and what is left of the lease when the job ends is `left` ms. Any renewal by the panel gives its full 60 s.
 */
async function job(left: number) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nd-run-')); writeFileSync(path.join(dir, 'big'), '');
  const db = await freshDb(); const s = await svc(db, null, { image: 'nginx' });
  const { token } = await ci.createRunner(db, { name: 'r', labels: [], capacity: 1 }, 1);
  const j = await ci.createJob(db, s, { image: 'alpine', script: 'true', labels: [], secrets: [], timeoutMinutes: 5, maxAttempts: 2, requireApproval: false, runOnPush: false, gateDeploys: false }, { trigger: 'manual', userId: 1 });
  const app = await buildTestApp({ db }); const stop = new AbortController(); let ended = false; let chunksAfterEnd = 0; let claims = 0;
  await app.register(async (api) => {
    api.addHook('preHandler', async (req, reply) => {
      if (req.url.endsWith('/claim') && ++claims > 1) { stop.abort(); return reply.code(204).send(); }
      if (!req.url.endsWith('/log')) return;
      if (existsSync(path.join(dir, 'script-finished'))) { chunksAfterEnd++;
        if (!ended && chunksAfterEnd === 2) { // the docker client has exited for sure by now
          ended = true; await db.update(ciAttempts).set({ leaseExpiresAt: Date.now() + left }).where(eq(ciAttempts.jobId, j.id)); } }
      await new Promise((r) => setTimeout(r, 100)); await ci.sweepLostAttempts(db);
    });
    api.addHook('preSerialization', async (req, _r, body) => (req.url.endsWith('/claim') && body ? { ...(body as object), heartbeatSeconds: 0.05 } : body));
    await api.register(ciRunnerProtocolRoutes, { prefix: '/v1/ci/runner' });
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  await runRunner({ url, token, capacity: 1, pollMs: 20, memory: '1g', cpus: '1', pidsLimit: 10, docker: process.execPath, dockerPrefix: [stand, dir], workDir: dir, version: 't', log: () => undefined }, stop.signal);
  if (chunksAfterEnd < 5) throw new Error(`setup: no backlog (${chunksAfterEnd})`);
  return (await db.query.ciJobs.findFirst({ where: eq(ciJobs.id, j.id) }))!.status;
}
it('is renewed until the last log line is delivered', async () => {
  const c = await job(60_000); expect(c === 'succeeded', JSON.stringify(c)).toBe(true);
  expect({ job: await job(350) }).toEqual({ job: 'succeeded' });
});
