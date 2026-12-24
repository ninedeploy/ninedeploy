/**
 * A registry source holds the password of an image registry. Attached to a
 * service that builds from a repository it may log in to that registry
 * (r592), but no path that reads the repository may hand it to a Git host,
 * unless that host is the same provider as a registry the source is bound to.
 * Against a migrated SQLite; only the two git calls are stubbed, so each test
 * sees exactly the credential git would have been given. The deploy
 * pipeline's own cases are in pipeline.test.ts.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, deployments, runMigrations, services, settings, sources, users } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ef'.repeat(32);
  process.env['DOCKER_HOST'] = 'tcp://127.0.0.1:9';
});

const git = vi.hoisted(() => ({
  checkoutCommit: vi.fn<(...args: any[]) => Promise<string>>(),
  remoteBranchHead: vi.fn<(...args: any[]) => Promise<string | null>>(),
}));
vi.mock('../src/lib/git.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/lib/git.js')>()), ...git }));

const { resolveCloneCreds } = await import('../src/lib/sourceCreds.js');
const { classifyCloneFailure } = await import('../src/lib/cloneFailure.js');
const { encrypt } = await import('../src/lib/crypto.js');
const { readSpecFromRepo } = await import('../src/lib/instanceGitops.js');
const { pollDueGitServices } = await import('../src/lib/gitPoll.js');
const { buildSourceArchive } = await import('../src/lib/ciSource.js');
const { nodeGitCredentialSource } = await import('../src/lib/nodeGitCredential.js');
const { ensureRegistryBindingsInitialised, registryCredentialForSourceBuild, setBoundRegistryHosts } = await import('../src/lib/registryBinding.js');
const { commitStatusDeps, deployingCommitStatus, setCommitStatusSetting } = await import('../src/lib/gitCommitStatus.js');
const { insightsRoutes, serviceInsightsRoutes } = await import('../src/modules/insights.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const PASSWORD = 'registry-password-value';
const REPO = 'https://github.com/acme/web.git';
const PRIVATE = new Error("Cloning into 'x'...\nfatal: could not read Username for 'https://github.com': terminal prompts disabled\n");
const SELECT_GIT_SOURCE = /registry credential.*select a Git source/;
let db: DB;
let client: ReturnType<typeof createDb>['client'];
let seq = 0;

beforeEach(async () => {
  git.checkoutCommit.mockReset().mockRejectedValue(PRIVATE);
  git.remoteBranchHead.mockReset().mockRejectedValue(PRIVATE);
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'h', isInstanceOperator: true });
});

afterEach(() => client.close());

const registry = async (over: Partial<typeof sources.$inferInsert> = {}) =>
  (await db.insert(sources).values({ type: 'registry', name: 'ghcr', registryUsername: 'ci', tokenEncrypted: encrypt(PASSWORD), ...over }).returning())[0]!;
const service = async (sourceId: number, over: Partial<typeof services.$inferInsert> = {}) => {
  const n = ++seq;
  return (await db.insert(services).values({ name: `s${n}`, slug: `s-${n}`, type: 'docker', branch: 'main', ownerUserId: 1, repoUrl: REPO, sourceId, ...over }).returning())[0]!;
};
/** Git was called once, and nothing it was given holds the password. */
const calledWithoutPassword = (call: { mock: { calls: unknown[][] } }) => {
  expect(call.mock.calls).toHaveLength(1);
  expect(JSON.stringify(call.mock.calls[0])).not.toContain(PASSWORD);
};

describe('the password of a registry source never reaches the Git host', () => {
  it('CI source checkout', async () => {
    const svc = await service((await registry()).id);
    const failed = await buildSourceArchive(db, svc, { id: 1, commitSha: null, ref: null } as never).catch((err: Error) => err);
    calledWithoutPassword(git.checkoutCommit);
    expect((failed as Error).message).toMatch(SELECT_GIT_SOURCE);
  });

  it('Git polling', async () => {
    const svc = await service((await registry()).id);
    await db.insert(settings).values({ key: `git_poll:${svc.id}`, value: { intervalSeconds: 60, lastSha: null, lastPolledAt: null, lastError: null } as never });
    expect(await pollDueGitServices(db)).toMatchObject({ due: 1, failed: 1 });
    calledWithoutPassword(git.remoteBranchHead);
    const row = await db.query.settings.findFirst({ where: eq(settings.key, `git_poll:${svc.id}`) });
    expect((row!.value as unknown as { lastError: string }).lastError).toMatch(SELECT_GIT_SOURCE);
  });

  it('GitOps read', async () => {
    const src = await registry();
    const checkout = vi.fn(async () => Promise.reject(PRIVATE));
    const cfg = { repoUrl: REPO, branch: 'main', path: 'nd.yaml', sourceId: src.id, enabled: true };
    const failed = await readSpecFromRepo(db, cfg as never, { checkout } as never).catch((err: Error) => err);
    calledWithoutPassword(checkout);
    expect((failed as Error).message).toMatch(SELECT_GIT_SOURCE);
  });

  it('repository analysis, before and after the service exists', async () => {
    const src = await registry();
    const svc = await service(src.id);
    const app = await buildTestApp({ db });
    await app.register(insightsRoutes, { prefix: '/insights' });
    await app.register(serviceInsightsRoutes, { prefix: '/services' });
    for (const req of [
      { url: '/insights', payload: { repoUrl: REPO, branch: 'main', sourceId: src.id } },
      { url: `/services/${svc.id}/insights/refresh`, payload: {} },
    ]) {
      git.checkoutCommit.mockClear();
      const res = await app.inject({ method: 'POST', headers: asUser(), ...req });
      calledWithoutPassword(git.checkoutCommit);
      expect([res.statusCode, res.json().error.code]).toEqual([400, 'repo_unreachable']);
      expect(res.json().error.message).toMatch(SELECT_GIT_SOURCE);
    }
  });

  it('a node job clones without a credential', async () => {
    const svc = await service((await registry()).id);
    const agent = vi.fn(async () => ({ exitCode: 0, lines: [] as string[] }));
    const session = await nodeGitCredentialSource(db, svc)(agent as never, { label: 'n1', serverId: 1 });
    await session.git('git.ensure', { workspace: 'w', url: REPO }, () => undefined);
    calledWithoutPassword(agent);
    expect(JSON.stringify(await resolveCloneCreds(db, svc, { perJob: true }))).not.toContain(PASSWORD);
  });

  it('a commit status is not sent', async () => {
    const svc = await service((await registry()).id);
    await setCommitStatusSetting(db, svc.id, { enabled: true });
    const fetch = vi.spyOn(commitStatusDeps, 'fetch').mockResolvedValue(new Response('{}'));
    const dep = (await db.insert(deployments).values({ serviceId: svc.id, commitSha: 'a'.repeat(40), status: 'building' }).returning())[0]!;
    const log = { warn: vi.fn(), info: vi.fn() } as never;
    await deployingCommitStatus(db, log, svc.id, dep.id);
    expect(fetch).not.toHaveBeenCalled();
    // The same service with a GitLab source does report, so the check above can fail.
    const gitlab = await registry({ type: 'gitlab', name: 'gl', baseUrl: 'https://github.com' });
    await db.update(services).set({ sourceId: gitlab.id }).where(eq(services.id, svc.id));
    await deployingCommitStatus(db, log, svc.id, dep.id);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockRestore();
  });
});

describe('what a registry source on a repository build still does', () => {
  it('a public repository is read without a credential', async () => {
    const svc = await service((await registry()).id);
    await db.insert(settings).values({ key: `git_poll:${svc.id}`, value: { intervalSeconds: 60, lastSha: 'b'.repeat(40), lastPolledAt: null, lastError: null } as never });
    git.remoteBranchHead.mockResolvedValue('b'.repeat(40));
    expect(await pollDueGitServices(db)).toMatchObject({ due: 1, unchanged: 1, failed: 0 });
    calledWithoutPassword(git.remoteBranchHead);
  });

  it('logs in to its registry for the build (r592)', async () => {
    const src = await registry();
    await setBoundRegistryHosts(db, src.id, ['ghcr.io']);
    expect(await registryCredentialForSourceBuild(db, await service(src.id))).toEqual({ username: 'ci', password: PASSWORD, server: 'ghcr.io' });
  });

  it('keeps a deploy key the API let it store: an SSH clone goes on working, and the key is never sent', async () => {
    const both = await registry({ deployKeyEncrypted: encrypt('KEY') });
    expect(await resolveCloneCreds(db, { sourceId: both.id, repoUrl: 'git@github.com:acme/web.git' })).toEqual({ type: 'registry', deployKey: 'KEY' });
    // Over https the password used to win; now nothing is sent, so a public repository still clones.
    expect(await resolveCloneCreds(db, { sourceId: both.id, repoUrl: REPO })).toEqual({ type: 'registry' });
    const keyOnly = await registry({ tokenEncrypted: null, deployKeyEncrypted: encrypt('KEY') });
    expect(await resolveCloneCreds(db, { sourceId: keyOnly.id, repoUrl: REPO })).toEqual({ type: 'registry', deployKey: 'KEY' });
  });
});

describe('a registry whose provider also hosts the repository', () => {
  const given = async (bound: string[], repoUrl: string) => {
    const src = await registry();
    await setBoundRegistryHosts(db, src.id, bound);
    return resolveCloneCreds(db, { sourceId: src.id, repoUrl });
  };

  it.each([
    [['ghcr.io'], 'https://github.com/acme/web.git'],
    [['docker.io', 'ghcr.io'], 'https://GitHub.com/acme/web'],
    [['registry.gitlab.com'], 'https://gitlab.com/acme/web.git'],
    [['git.example.com'], 'https://git.example.com/acme/web.git'],
    [['git.example.com:5050'], 'https://git.example.com:8443/acme/web.git'],
  ])('%j gives its token to %s', async (bound, repoUrl) => {
    expect(await given(bound, repoUrl)).toEqual({ type: 'registry', token: PASSWORD });
  });

  it.each([
    [['ghcr.io'], 'https://gitlab.com/acme/web.git'],
    [['ghcr.io'], 'https://evil.example/acme/web.git'],
    [['ghcr.io'], 'https://github.com.evil.example/acme/web.git'],
    [['ghcr.io'], 'https://github.com@evil.example/acme/web.git'],
    [['ghcr.io'], 'https://github.com\\@evil.example/acme/web.git'],
    [['ghcr.io'], 'https://gist.github.com/acme/web.git'],
    [['ghcr.io'], 'http://github.com/acme/web.git'],
    [['ghcr.io'], 'git@github.com:acme/web.git'],
    [['registry.gitlab.com'], 'https://github.com/acme/web.git'],
    [['registry.example.com'], 'https://example.com/acme/web.git'],
    [['registry.example.com'], 'https://git.example.com/acme/web.git'],
    [['git.example.com'], 'http://git.example.com/acme/web.git'],
    [['docker.io'], 'https://github.com/acme/web.git'],
    [['github.com.evil.example'], 'https://github.com/acme/web.git'],
    [[], 'https://github.com/acme/web.git'],
  ])('%j gives nothing to %s', async (bound, repoUrl) => {
    expect(await given(bound, repoUrl)).toEqual({ type: 'registry' });
  });

  it('polls a private GitHub repository with the GHCR token, as before the update', async () => {
    const src = await registry();
    await setBoundRegistryHosts(db, src.id, ['ghcr.io']);
    const svc = await service(src.id);
    await db.insert(settings).values({ key: `git_poll:${svc.id}`, value: { intervalSeconds: 60, lastSha: 'b'.repeat(40), lastPolledAt: null, lastError: null } as never });
    git.remoteBranchHead.mockImplementation(async (_url, _branch, creds) => {
      if (creds?.token !== PASSWORD) throw PRIVATE;
      return 'b'.repeat(40);
    });
    expect(await pollDueGitServices(db)).toMatchObject({ due: 1, unchanged: 1, failed: 0 });
  });

  it('never goes to a node, whatever it is bound to', async () => {
    const src = await registry({ allowOnNodes: true });
    await setBoundRegistryHosts(db, src.id, ['ghcr.io']);
    expect(await resolveCloneCreds(db, await service(src.id), { perJob: true })).toEqual({ type: 'registry' });
  });

  it('the first start binds the hosts of images only: a repository address never binds one', async () => {
    const pulls = await registry({ name: 'pulls' });
    const builds = await registry({ name: 'builds' });
    await service(pulls.id, { image: 'ghcr.io/acme/web:1', repoUrl: null });
    await service(pulls.id, { repoUrl: 'https://git.other.example/a/b.git' });
    await service(builds.id, { repoUrl: 'https://git.other.example/a/b.git' });
    expect(await ensureRegistryBindingsInitialised(db)).toEqual({ [pulls.id]: ['ghcr.io'], [builds.id]: [] });
    expect(await resolveCloneCreds(db, { sourceId: pulls.id, repoUrl: REPO })).toEqual({ type: 'registry', token: PASSWORD });
    expect(await resolveCloneCreds(db, { sourceId: builds.id, repoUrl: 'https://git.other.example/a/b.git' })).toEqual({ type: 'registry' });
  });
});

describe('what the failed clone of a private repository tells the operator', () => {
  const advice = async (repoUrl: string) => {
    const src = await registry();
    const creds = await resolveCloneCreds(db, { sourceId: src.id, repoUrl });
    return classifyCloneFailure(PRIVATE, 'main', creds, repoUrl)!.advice;
  };

  it.each([
    ['https://github.com/acme/web.git', 'ghcr.io', 'github.com'],
    ['https://gitlab.com/acme/web.git', 'registry.gitlab.com', 'gitlab.com'],
  ])('%s: select a Git source, or bind the source to %s', async (repoUrl, registryHost, host) => {
    const text = await advice(repoUrl);
    expect(text).toMatch(SELECT_GIT_SOURCE);
    expect(text).toContain(`If this credential is also valid for ${host}, you can instead add ${registryHost} to the source's registry hosts (System → Sources).`);
  });

  it.each(['https://git.example.com/acme/web.git', 'https://github.com.evil.example/acme/web.git', 'http://github.com/acme/web.git', 'git@github.com:acme/web.git'])(
    '%s: select a Git source, and nothing else',
    async (repoUrl) => {
      const text = await advice(repoUrl);
      expect(text).toMatch(SELECT_GIT_SOURCE);
      expect(text).not.toContain('registry hosts');
    },
  );
});
