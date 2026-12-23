/** What a preview reports, what it leaves behind, and a branch put back while a newer commit builds. */
import { expect, it, vi } from 'vitest';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true), logBus: { publish: vi.fn(), end: vi.fn(), on: vi.fn() } }));
vi.mock('../src/lib/serviceBridge.js', () => ({ removeServiceBridgeIfEmpty: vi.fn(async () => undefined) }));
vi.mock('../src/engine/builders/docker.js', () => ({ dockerBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/pm2.js', () => ({ pm2Builder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/compose.js', () => ({ composeBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/proxy.js', async (o) => ({ ...(await o<object>()), writeDynamicConfig: vi.fn(async () => undefined) }));
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { ciAttempts, ciJobs, deployments, domains, services, sources } from '@ninedeploy/db';
import * as ci from '../src/lib/ci.js';
import { encrypt } from '../src/lib/crypto.js';
import { commitStatusDeps, outcomeCommitStatus, setCommitStatusSetting } from '../src/lib/gitCommitStatus.js';
import { pollDueGitServices, setGitPoll } from '../src/lib/gitPoll.js';
import { destroyPreviewService, handlePullRequest, handlePush } from '../src/lib/webhookDispatch.js';
import { fileDb, parentWithHook, quiet, sha } from './lib/caseKit.js';
const opened = { action: 'opened' as const, prNumber: 7, branch: 'feature', sha: sha('a'), title: 't', author: 'dev', repoUrl: 'https://git.acme.test/acme/app.git' };
it('the address a preview reports', async () => {
  const db = await fileDb();
  await db.insert(sources).values({ id: 3, name: 'g', type: 'gitea', tokenEncrypted: encrypt('tok') } as never);
  const parent = await parentWithHook(db, { sourceId: 3 }); await setCommitStatusSetting(db, 5, { enabled: true });
  await db.insert(domains).values({ serviceId: 5, hostname: 'app.acme.test', ssl: true, status: 'active' } as never);
  const sent: string[] = []; commitStatusDeps.fetch = (async (_u: string, i: RequestInit) => { sent.push(JSON.parse(String(i.body)).target_url); return new Response('{}', { status: 201 }); }) as never;
  const report = async (serviceId: number) => { const [d] = await db.insert(deployments).values({ serviceId, commitSha: sha('a') } as never).returning(); await outcomeCommitStatus(db, quiet, d!.id, 'success');
    const dom = (await db.query.domains.findFirst({ where: eq(domains.serviceId, serviceId) }))!; return { servedOver: dom.ssl ? 'https:' : 'http:', reported: new URL(sent.at(-1)!).protocol, host: new URL(sent.at(-1)!).hostname === dom.hostname }; };
  const own = await report(5); expect(own.servedOver === own.reported && own.host, JSON.stringify(own)).toBe(true);
  const r = await handlePullRequest(db, parent, opened, 'gitea', quiet);
  const p = await report(r['previewServiceId'] as number); if (!p.host) throw new Error('setup');
  // engine/proxy.ts routes a domain on one entry point only: websecure with ssl, web without.
  expect({ reportedAsServed: p.servedOver === p.reported }).toEqual({ reportedAsServed: true });
});
it('CI logs of a removed preview', async () => {
  const db = await fileDb(); await parentWithHook(db);
  const [p] = await db.insert(services).values({ name: 'p', slug: 'web-pr-7', type: 'docker', isEphemeralPreview: true, previewParentServiceId: 5, prNumber: 7 } as never).returning();
  const old = new Date(Date.now() - 40 * 86_400_000);
  const job = async (serviceId: number) => { const [j] = await db.insert(ciJobs).values({ serviceId, status: 'succeeded', image: 'a', script: 'x', timeoutSeconds: 60, trigger: 'deploy', finishedAt: old } as never).returning();
    await db.insert(ciAttempts).values({ jobId: j!.id, number: 1, status: 'succeeded', leaseHash: `h${j!.id}`, leaseExpiresAt: 0 } as never);
    const f = ci.logFile(j!.id, 1); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, 'log'); return f; };
  const kept = await job(5); const gone = await job(p!.id);
  await destroyPreviewService(db, quiet, p!); await ci.pruneCiJobs(db, 30);
  expect(!existsSync(kept)).toBe(true);
  expect({ logStillOnDisk: existsSync(gone) }).toEqual({ logStillOnDisk: false });
});
it('a branch put back to the commit that still serves while a newer one builds', async () => {
  const run = async (how: 'push' | 'poll', newer: 'building' | 'running') => {
    const db = await fileDb(); await parentWithHook(db, { commitSha: newer === 'running' ? sha('b') : sha('a') });
    await db.insert(deployments).values([{ serviceId: 5, status: newer === 'running' ? 'superseded' : 'running', commitSha: sha('a') }, { serviceId: 5, status: newer, commitSha: sha('b') }] as never);
    if (how === 'push') await handlePush(db, 5, { branch: 'main', sha: sha('a'), message: 'back', author: '', changedFiles: [], commitsListed: 0 }, { branch: 'main', watchPaths: null, provider: 'gitea' });
    else { await setGitPoll(db, 5, { intervalSeconds: 60 });
      // The head stays at A: the first poll sees it during the build of B, the second after B went live.
      await pollDueGitServices(db, { now: 1e12, head: async () => sha('a') });
      if (newer === 'building') { await db.update(deployments).set({ status: 'superseded' }).where(and(eq(deployments.serviceId, 5), eq(deployments.commitSha, sha('a')), eq(deployments.status, 'running')));
        await db.update(deployments).set({ status: 'running' }).where(eq(deployments.status, 'building')); await db.update(services).set({ commitSha: sha('b') }).where(eq(services.id, 5)); }
      await pollDueGitServices(db, { now: 1e12 + 120_000, head: async () => sha('a') }); }
    const last = (await db.query.deployments.findMany()).filter((d) => ['queued', 'building', 'running'].includes(d.status)).sort((a, b) => b.id - a.id)[0]!;
    return last.commitSha!.slice(0, 1);
  };
  expect((await run('push', 'running')) === 'a' && (await run('poll', 'running')) === 'a').toBe(true);
  expect({ branchHead: 'a', endsUpServingAfterPush: await run('push', 'building'), endsUpServingAfterPoll: await run('poll', 'building') }).toEqual({ branchHead: 'a', endsUpServingAfterPush: 'a', endsUpServingAfterPoll: 'a' });
});
it('a branch put back while a newer commit waits for approval is deployed once', async () => {
  const db = await fileDb(); await parentWithHook(db, { commitSha: sha('a') });
  await db.insert(deployments).values([{ serviceId: 5, status: 'running', commitSha: sha('a') }, { serviceId: 5, status: 'awaiting_approval', commitSha: sha('b') }] as never);
  await setGitPoll(db, 5, { intervalSeconds: 60 });
  const back = () => handlePush(db, 5, { branch: 'main', sha: sha('a'), message: 'back', author: '', changedFiles: [], commitsListed: 0 }, { branch: 'main', watchPaths: null, provider: 'gitea' });
  const seen: number[] = [];
  for (let i = 0; i < 4; i++) { await pollDueGitServices(db, { now: 1e12 + i * 120_000, head: async () => sha('a') }); seen.push((await db.query.deployments.findMany()).length); }
  for (let i = 0; i < 2; i++) expect(await back()).toMatchObject({ ok: 'skipped', reason: 'duplicate' });
  seen.push((await db.query.deployments.findMany()).length);
  expect(seen).toEqual([3, 3, 3, 3, 3]);
});
