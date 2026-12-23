/** What Gitea and GitLab send for pushes and pull requests, through the real webhook route. */
import { expect, it, vi } from 'vitest';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true), logBus: { publish: vi.fn(), end: vi.fn(), on: vi.fn() } }));
vi.mock('../src/lib/serviceBridge.js', () => ({ removeServiceBridgeIfEmpty: vi.fn(async () => undefined) }));
vi.mock('../src/engine/builders/docker.js', () => ({ dockerBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/pm2.js', () => ({ pm2Builder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/builders/compose.js', () => ({ composeBuilder: { stop: vi.fn(async () => undefined) } }));
vi.mock('../src/engine/proxy.js', async (o) => ({ ...(await o<object>()), writeDynamicConfig: vi.fn(async () => undefined) }));
import { eq } from 'drizzle-orm';
import { deployments, services } from '@ninedeploy/db';
import { hookReceiveRoutes } from '../src/modules/hooks.js';
import { buildTestApp } from './helpers.js';
import { fileDb, gitea, gitlab, mr, parentWithHook, pr, sha } from './lib/caseKit.js';
const setup = async (over = {}, hook = {}) => {
  const db = await fileDb(); await parentWithHook(db, over, hook);
  const app = await buildTestApp({ db, rawBody: true }); await app.register(hookReceiveRoutes, { prefix: '/hooks' });
  const previews = () => db.query.services.findMany({ where: eq(services.previewParentServiceId, 5) });
  return { db, app: app as never, previews };
};
it('Gitea names a pushed-to pull request "synchronized"', async () => {
  const { db, app, previews } = await setup();
  await gitea(app, 'pull_request', pr('opened', sha('a')));
  const [p] = await previews(); expect(p?.commitSha === sha('a'), JSON.stringify(p)).toBe(true);
  await gitea(app, 'pull_request', pr('synchronized', sha('b')));
  const deps = await db.query.deployments.findMany({ where: eq(deployments.serviceId, p!.id) });
  expect(deps.map((d) => d.commitSha)).toEqual([sha('a'), sha('b')]);
});
it('Gitea lists only the newest commits of a push and says how many there were', async () => {
  const { db, app } = await setup({}, { watchPaths: 'apps/web/**' });
  const commit = (c: string, file: string) => ({ id: sha(c), message: 'm', added: [], removed: [], modified: [file] });
  const push = (head: string, total: number, commits: object[]) => ({ ref: 'refs/heads/main', after: sha(head), total_commits: total, commits, head_commit: commits[0], repository: { clone_url: 'https://git.acme.test/acme/app.git' } });
  const five = ['1', '2', '3', '4', '5'].map((c) => commit(c, 'docs/x.md'));
  const whole = await gitea(app, 'push', push('1', 5, five)); expect(whole['reason'] === 'watch_paths', JSON.stringify(whole)).toBe(true);
  // Seven commits; the two oldest (one of them touched apps/web) are left out of the payload.
  const cut = await gitea(app, 'push', push('6', 7, [commit('6', 'docs/y.md'), ...five.slice(0, 4)]));
  expect({ ok: cut['ok'], deployments: (await db.query.deployments.findMany()).length }).toEqual({ ok: true, deployments: 1 });
});
it('a label edit on a merged GitLab merge request', async () => {
  const { app, previews } = await setup();
  await gitlab(app, 'Merge Request Hook', mr('open', 'opened', sha('a'))); const opened = (await previews()).length;
  await gitlab(app, 'Merge Request Hook', mr('merge', 'merged', sha('a'))); const merged = (await previews()).length;
  expect(opened === 1 && merged === 0, JSON.stringify({ opened, merged })).toBe(true);
  await gitlab(app, 'Merge Request Hook', { ...mr('update', 'merged', sha('a')), changes: { labels: {} } });
  expect({ previewsOfTheMergedRequest: (await previews()).length }).toEqual({ previewsOfTheMergedRequest: 0 });
});
it('a pull request closed after previews were turned off', async () => {
  const run = async (enabled: boolean) => { const { db, app, previews } = await setup();
    await gitea(app, 'pull_request', pr('opened', sha('a')));
    await db.update(services).set({ previewDeploymentsEnabled: enabled }).where(eq(services.id, 5));
    await gitea(app, 'pull_request', pr('closed', sha('a'))); return (await previews()).length; };
  expect((await run(true)) === 0).toBe(true);
  expect({ previewsLeft: await run(false) }).toEqual({ previewsLeft: 0 });
});
