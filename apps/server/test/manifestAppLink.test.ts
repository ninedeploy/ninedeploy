/** A manifest applied to a real service row, and the services the GitHub App deploys. */
import { expect, it, vi } from 'vitest';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true), logBus: { publish: vi.fn(), end: vi.fn(), on: vi.fn() } }));
vi.mock('../src/lib/serviceBridge.js', () => ({ removeServiceBridgeIfEmpty: vi.fn(async () => undefined) }));
vi.mock('../src/engine/builders/docker.js', () => ({ dockerBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/pm2.js', () => ({ pm2Builder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/compose.js', () => ({ composeBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/proxy.js', async (o) => ({ ...(await o<object>()), writeDynamicConfig: vi.fn(async () => undefined) }));
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { scheduledJobs, serviceGithubLinks, services, webhooks } from '@ninedeploy/db';
import { ninedeployManifest } from '@ninedeploy/schemas';
import { applyManifestToService } from '../src/lib/applyManifestToService.js';
import { encrypt } from '../src/lib/crypto.js';
import { handlePush } from '../src/lib/webhookDispatch.js';
import { githubAppHookRoutes } from '../src/modules/githubAppHooks.js';
import jobScheduler from '../src/plugins/jobScheduler.js';
import { buildTestApp } from './helpers.js';
import { rsaKeyPair, seedApp, seedInstallation } from './lib/githubAppKit.js';
import { fileDb, githubApp, parentWithHook, pr, sha } from './lib/caseKit.js';
it('a backup schedule with a seconds field', async () => {
  const run = async (schedule: string) => {
    const db = await fileDb(); await parentWithHook(db);
    const m = ninedeployManifest.safeParse({ version: '1', volume: { backups: { schedule } } });
    const said = m.success ? (await applyManifestToService(db, 5, m.data, 1)).volumeBackupSchedule : null;
    const lines: string[] = []; const app = Fastify({ logger: { level: 'warn', stream: { write: (l: string) => { lines.push(l); } } } });
    app.decorate('db', db as never); await app.register(jobScheduler); await app.ready(); await app.close();
    const saved = (await db.query.scheduledJobs.findMany({ where: eq(scheduledJobs.serviceId, 5) })).length;
    return { reportedAsScheduled: said !== null, schedulerRefusesIt: saved > 0 && lines.some((l) => l.includes('invalid cron')) };
  };
  const five = await run('0 3 * * *'); const none = await run('not a cron');
  expect(five.reportedAsScheduled && !five.schedulerRefusesIt && !none.reportedAsScheduled, JSON.stringify({ five, none })).toBe(true);
  const six = await run('0 0 3 * * *');
  expect({ reportedAsScheduledButNeverRuns: six.reportedAsScheduled && six.schedulerRefusesIt }).toEqual({ reportedAsScheduledButNeverRuns: false });
});
it('a manifest with more than 32 watch paths', async () => {
  const run = async (before: number) => {
    const db = await fileDb(); await parentWithHook(db);
    const m = ninedeployManifest.safeParse({ version: '1', watch: { paths: [...Array.from({ length: before }, (_, i) => `pkg${i}/**`), 'web/**'] } });
    if (!m.success) return 'deployed'; // refused up front: nothing is silently dropped
    const r = await applyManifestToService(db, 5, m.data, 1); if (r.warnings.length) return 'deployed'; // said so
    const hook = (await db.query.webhooks.findFirst({ where: eq(webhooks.id, 1) }))!;
    const res = await handlePush(db, 5, { branch: 'main', sha: sha('a'), message: 'm', author: '', changedFiles: ['web/a.ts'], commitsListed: 1 }, { branch: 'main', watchPaths: hook.watchPaths, provider: 'github' });
    return res['ok'] === true ? 'deployed' : res['reason'];
  };
  expect((await run(31)) === 'deployed').toBe(true);
  expect(await run(32)).toEqual('deployed');
});
const viaApp = async () => {
  const db = await fileDb(); await parentWithHook(db, { repoUrl: 'https://github.com/acme/app.git' });
  const gh = await seedApp(db, rsaKeyPair().privateKey, { webhookSecretEncrypted: encrypt('s') }); const { inst } = await seedInstallation(db, gh);
  await db.insert(serviceGithubLinks).values({ serviceId: 5, installationRowId: inst.id, repoId: 555, repoFullName: 'acme/app', watchPaths: 'old/**' } as never);
  const app = await buildTestApp({ db, rawBody: true }); await app.register(githubAppHookRoutes, { prefix: '/hooks/github-app' });
  const send = (event: string, body: object, name = 'app') => githubApp(app as never, gh.hookKey, event, { ...body, installation: { id: 9001 }, repository: { id: 555, full_name: `acme/${name}`, clone_url: `https://github.com/acme/${name}.git` } }, 's');
  const push = async (c: string, file: string) => { const commit = { id: sha(c), message: 'm', modified: [file] }; const r = await send('push', { ref: 'refs/heads/main', after: sha(c), commits: [commit], head_commit: commit }); return (r['results'] as Array<Record<string, unknown>>)[0]!; };
  return { db, send, push };
};
it('the manifest watch section on a service the GitHub App deploys', async () => {
  const { db, push } = await viaApp();
  const c = [(await push('a', 'web/x.ts'))['reason'], (await push('b', 'old/x.ts'))['ok']]; expect(c[0] === 'watch_paths' && c[1] === true, JSON.stringify(c)).toBe(true);
  const r = await applyManifestToService(db, 5, ninedeployManifest.parse({ version: '1', watch: { paths: ['web/**'] } }), 1);
  const web = await push('c', 'web/x.ts'); const warned = r.warnings.some((w) => w.includes('watch'));
  expect({ appliedOrSaidSo: web['ok'] === true || warned }).toEqual({ appliedOrSaidSo: true });
});
it('an open preview after its repository was renamed', async () => {
  const { db, send } = await viaApp(); const url = (n: string) => `https://github.com/acme/${n}.git`;
  await send('pull_request', pr('opened', sha('a'), url('app')));
  await send('pull_request', pr('synchronize', sha('b'), url('renamed')), 'renamed');
  const row = async (w: ReturnType<typeof eq>) => (await db.query.services.findFirst({ where: w }))!;
  const p = await row(eq(services.previewParentServiceId, 5)); const parent = await row(eq(services.id, 5));
  expect(parent.repoUrl === url('renamed') && p.commitSha === sha('b'), JSON.stringify({ parent: parent.repoUrl, sha: p.commitSha })).toBe(true);
  expect({ previewClones: p.repoUrl }).toEqual({ previewClones: url('renamed') });
});
