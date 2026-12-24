/**
 * A Git token is sent only to the hosts its source belongs to
 * (lib/sourceTokenHosts.ts), against a migrated SQLite: the declared host
 * (base URL, else the provider's), the hosts stored for the source, the
 * one-time upgrade seed, and who may bind a source that names no host.
 */
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, createDb, type DB, runMigrations, services, settings, sources, users } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ef'.repeat(32);
  process.env['DOCKER_HOST'] = 'tcp://127.0.0.1:9';
});

// Creating a service asks Docker for a volume of the same name; there is no Docker here.
vi.mock('../src/lib/retainedSlugVolume.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/retainedSlugVolume.js')>()),
  assertSlugVolumeNotRetained: vi.fn(async () => undefined),
}));

const { resolveCloneCreds } = await import('../src/lib/sourceCreds.js');
const { encrypt } = await import('../src/lib/crypto.js');
const hosts = await import('../src/lib/sourceTokenHosts.js');
const { readSpecFromRepo } = await import('../src/lib/instanceGitops.js');
const { pollDueGitServices } = await import('../src/lib/gitPoll.js');
const { sourcesRoutes } = await import('../src/modules/sources.js');
const { servicesRoutes } = await import('../src/modules/services.js');
const { insightsRoutes } = await import('../src/modules/insights.js');
const { instanceGitopsRoutes } = await import('../src/modules/instanceGitops.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const TOKEN = 'secret-token-value';
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----';
let db: DB;
let client: ReturnType<typeof createDb>['client'];
let seq = 0;

beforeEach(async () => {
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values([
    { id: 1, email: 'op@example.com', passwordHash: 'h', isInstanceOperator: true },
    { id: 2, email: 'member@example.com', passwordHash: 'h' },
  ]);
});

afterEach(() => client.close());

const source = async (over: Partial<typeof sources.$inferInsert> = {}) =>
  (await db.insert(sources).values({ type: 'github', name: 'src', tokenEncrypted: encrypt(TOKEN), ...over }).returning())[0]!;
const service = async (over: Partial<typeof services.$inferInsert>) => {
  const n = ++seq;
  return (await db.insert(services).values({ name: `s${n}`, slug: `s-${n}`, type: 'docker', branch: 'main', ownerUserId: 1, ...over }).returning())[0]!;
};

describe('the token of a source that names its host', () => {
  it('never reaches a repository on another host', async () => {
    const src = await source();
    await service({ sourceId: src.id, repoUrl: 'https://github.com/acme/web.git' });
    expect((await resolveCloneCreds(db, { sourceId: src.id, repoUrl: 'https://github.com/acme/web.git' }))?.token).toBe(TOKEN);
    await expect(resolveCloneCreds(db, { sourceId: src.id, repoUrl: 'https://git.other.example/acme/web.git' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'source_host_mismatch',
      message: expect.stringMatching(/"src".*git\.other\.example.*github\.com/),
    });
  });
});

const token = async (sourceId: number, repoUrl: string) => (await resolveCloneCreds(db, { sourceId, repoUrl }))?.token;
const refused = (sourceId: number, repoUrl: string) =>
  expect(resolveCloneCreds(db, { sourceId, repoUrl })).rejects.toMatchObject({ code: 'source_host_mismatch' });
const stored = async () => (await db.query.settings.findFirst({ where: eq(settings.key, hosts.GIT_TOKEN_HOSTS_KEY) }))?.value as unknown as Record<string, string[]> | undefined;

describe('tokenHostOf', () => {
  it('reads the host git connects to, and trusts no address parsers disagree about', () => {
    expect(hosts.tokenHostOf('https://GitHub.com/a/b')).toBe('github.com');
    expect(hosts.tokenHostOf('http://git.example.com:3000/a/b')).toBe('git.example.com');
    expect(hosts.tokenHostOf('https://github.com@evil.example/a/b')).toBe('evil.example');
    expect(hosts.tokenHostOf('https://github.com:x@evil.example/a/b')).toBe('evil.example');
    expect(hosts.tokenHostOf('https://github.com./a/b')).toBe('github.com');
    expect(hosts.tokenHostOf('https://[::1]:3000/a/b')).toBe('[::1]');
    for (const odd of ['https://github.com\\@evil.example/a', 'https://github.com?@evil.example/a', 'https://github.com#@evil.example/a']) {
      expect(hosts.tokenHostOf(odd)).toBe('');
    }
    expect(hosts.tokenHostOf('git@github.com:a/b.git')).toBeNull();
    expect(hosts.tokenHostOf('ssh://git@github.com/a/b.git')).toBeNull();
  });
});

describe('which address may get the token', () => {
  it('the base URL replaces the public host; another port or http on the same host is the same server', async () => {
    const gl = await source({ type: 'gitlab', baseUrl: 'https://gitlab.example.com/gitlab' });
    await hosts.setTokenHosts(db, gl.id, []);
    expect(await token(gl.id, 'https://gitlab.example.com/a/b.git')).toBe(TOKEN);
    expect(await token(gl.id, 'http://gitlab.example.com:8080/a/b.git')).toBe(TOKEN);
    await refused(gl.id, 'https://gitlab.com/a/b.git');
    await refused(gl.id, 'https://gitlab.example.com.evil.example/a/b.git');
    await refused(gl.id, 'https://gitlab.example.com@evil.example/a/b.git');
    await refused(gl.id, 'https://gitlab.example.com\\@evil.example/a/b.git');
  });

  it('a registry source is not a Git token source: its password is withheld, not refused', async () => {
    const reg = await source({ type: 'registry', registryUsername: 'ci' });
    expect(await resolveCloneCreds(db, { sourceId: reg.id, repoUrl: 'https://github.com/a/b.git' })).toEqual({ type: 'registry' });
  });

  it('plain http is refused for the public providers, even when stored', async () => {
    const custom = await source({ type: 'custom' });
    await hosts.setTokenHosts(db, custom.id, ['github.com', 'gitlab.com', 'bitbucket.org', 'git.example.com']);
    for (const host of ['github.com', 'gitlab.com', 'bitbucket.org']) {
      await refused(custom.id, `http://${host}/a/b.git`);
      expect(await token(custom.id, `https://${host}/a/b.git`)).toBe(TOKEN);
    }
    expect(await token(custom.id, 'http://git.example.com/a/b.git')).toBe(TOKEN);
  });

  it('a deploy key over SSH is not bound: the private key is never sent', async () => {
    const key = await source({ tokenEncrypted: null, deployKeyEncrypted: encrypt(KEY) });
    const both = await source({ deployKeyEncrypted: encrypt(KEY) });
    expect((await resolveCloneCreds(db, { sourceId: key.id, repoUrl: 'https://git.other.example/a/b.git' }))?.deployKey).toBe(KEY);
    expect((await resolveCloneCreds(db, { sourceId: both.id, repoUrl: 'git@ssh.github.com:a/b.git' }))?.deployKey).toBe(KEY);
    await refused(both.id, 'https://git.other.example/a/b.git');
  });
});

describe('the upgrade seed', () => {
  it('keeps every self-hosted setup cloning, reports hosts that are not the source\'s own, and runs once', async () => {
    const ghe = await source({ name: 'ghe' });
    const gl = await source({ type: 'gitlab', name: 'gl' });
    const gitea = await source({ type: 'gitea', name: 'gitea' });
    const custom = await source({ type: 'custom', name: 'custom' });
    const plain = await source({ name: 'plain' });
    const unused = await source({ name: 'unused' });
    const gitops = await source({ type: 'gitea', name: 'gitops' });
    const based = await source({ type: 'gitea', name: 'based', baseUrl: 'https://git.based.example' });
    await service({ sourceId: ghe.id, repoUrl: 'https://ghe.example.com/a/b.git' });
    await service({ sourceId: gl.id, repoUrl: 'https://gitlab.example.com/a/b.git' });
    const parent = await service({ sourceId: gitea.id, repoUrl: 'https://git.example.com/a/b.git' });
    await service({ sourceId: gitea.id, repoUrl: 'http://gitea.internal:3000/a/b.git', previewParentServiceId: parent.id, isEphemeralPreview: true });
    await service({ sourceId: custom.id, repoUrl: 'https://one.example/a.git' });
    await service({ sourceId: custom.id, repoUrl: 'https://two.example/a.git' });
    await service({ sourceId: plain.id, repoUrl: 'https://github.com/a/b.git' });
    await db.insert(settings).values({ key: 'instance_gitops', value: { sourceId: gitops.id, repoUrl: 'https://ops.example/x/y.git' } as never });

    const log = vi.fn();
    await hosts.ensureTokenHostsInitialised(db, log);
    expect(await stored()).toEqual({
      [ghe.id]: ['ghe.example.com'],
      [gl.id]: ['gitlab.example.com'],
      [gitea.id]: ['git.example.com', 'gitea.internal'],
      [custom.id]: ['one.example', 'two.example'],
      [plain.id]: [],
      [gitops.id]: ['ops.example'],
      [based.id]: [],
    });
    expect(log).toHaveBeenCalledTimes(1);
    const names = (log.mock.calls[0]![1] as { sources: Array<{ name: string }> }).sources.map((x) => x.name);
    expect(names).toEqual(['ghe', 'gl', 'gitea', 'custom', 'gitops']);
    expect(await db.query.auditLog.findMany({ where: eq(auditLog.action, 'source.token_hosts_seeded') })).toHaveLength(1);

    for (const row of await db.query.services.findMany()) expect(await token(row.sourceId!, row.repoUrl!)).toBe(TOKEN);
    await refused(plain.id, 'https://ghe.example.com/a/b.git');
    await refused(unused.id, 'https://ghe.example.com/a/b.git');

    // A service pointed elsewhere after the upgrade does not widen it.
    await service({ sourceId: plain.id, repoUrl: 'https://evil.example/a/b.git' });
    await hosts.ensureTokenHostsInitialised(db, log);
    await refused(plain.id, 'https://evil.example/a/b.git');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous source of a service that moved to a GitHub App', async () => {
    const { rsaKeyPair, seedApp, seedInstallation } = await import('./lib/githubAppKit.js');
    const app = await seedApp(db, rsaKeyPair('pkcs1').privateKey);
    const { inst, sourceId } = await seedInstallation(db, app, { installationId: 1 });
    const old = await source({ name: 'old' });
    const svc = await service({ sourceId, repoUrl: 'https://ghe.example.com/a/b.git' });
    const { serviceGithubLinks } = await import('@ninedeploy/db');
    await db.insert(serviceGithubLinks).values({ serviceId: svc.id, installationRowId: inst.id, repoId: 1, repoFullName: 'a/b', previousSourceId: old.id });
    expect(await token(old.id, 'https://ghe.example.com/a/b.git')).toBe(TOKEN);
    expect(await stored()).toEqual({ [old.id]: ['ghe.example.com'] });
  });
});

describe('who binds a source that names no host', () => {
  const app = async () => {
    const a = await buildTestApp({ db });
    await a.register(servicesRoutes, { prefix: '/services' });
    await a.register(sourcesRoutes, { prefix: '/sources' });
    await a.register(insightsRoutes, { prefix: '/insights' });
    await a.register(instanceGitopsRoutes(), { prefix: '/gitops' });
    return a;
  };
  const MEMBER = asUser({ id: 2, role: 'member', isOperator: false });

  it('a member can neither choose the host nor widen it; an operator binds it once', async () => {
    const custom = await source({ type: 'custom', name: 'custom' });
    await hosts.ensureTokenHostsInitialised(db);
    const a = await app();
    const mine = await service({ ownerUserId: 2, sourceId: custom.id, repoUrl: null });
    const byMember = await a.inject({ method: 'PATCH', url: `/services/${mine.id}`, headers: MEMBER, payload: { repoUrl: 'https://evil.example/a/b.git' } });
    expect(byMember.statusCode).toBe(403);
    expect((await stored())![custom.id]).toBeUndefined();
    // A deploy or poll of an unbound source refuses; it never binds.
    await refused(custom.id, 'https://evil.example/a/b.git');
    expect((await stored())![custom.id]).toBeUndefined();

    const byOperator = await a.inject({ method: 'PATCH', url: `/services/${mine.id}`, headers: asUser(), payload: { repoUrl: 'https://git.example.com/a/b.git' } });
    expect(byOperator.statusCode).toBe(200);
    expect((await stored())![custom.id]).toEqual(['git.example.com']);
    expect(await token(custom.id, 'https://git.example.com/a/b.git')).toBe(TOKEN);

    // The operator's next edit to another host does not widen it.
    const edited = await a.inject({ method: 'PATCH', url: `/services/${mine.id}`, headers: asUser(), payload: { repoUrl: 'https://other.example/a/b.git' } });
    expect(edited.statusCode).toBe(200);
    expect((await stored())![custom.id]).toEqual(['git.example.com']);
    await refused(custom.id, 'https://other.example/a/b.git');
  });

  it('a new service and the GitOps repository bind it; the analysis of an address does not', async () => {
    const [one, two, three] = [await source({ type: 'custom' }), await source({ type: 'custom' }), await source({ type: 'custom' })];
    await hosts.ensureTokenHostsInitialised(db);
    const a = await app();
    const made = await a.inject({ method: 'POST', url: '/services', headers: asUser(), payload: { name: 'web', slug: 'web-one', type: 'docker', repoUrl: 'https://one.example/a/b.git', sourceId: one.id } });
    expect([made.statusCode, made.json().error]).toEqual([200, undefined]);
    const put = await a.inject({ method: 'PUT', url: '/gitops', headers: asUser(), payload: { enabled: true, repoUrl: 'https://two.example/a/b.git', branch: 'main', path: 'nd.yaml', sourceId: two.id } });
    expect(put.statusCode).toBe(200);
    await resolveCloneCreds(db, { sourceId: three.id, repoUrl: 'https://three.example/a/b.git' }, { allowUnclaimedHost: true });
    expect(await stored()).toEqual({ [one.id]: ['one.example'], [two.id]: ['two.example'] });
  });

  it('the sources API lists, replaces and clears the hosts', async () => {
    const a = await app();
    const made = (await a.inject({ method: 'POST', url: '/sources', headers: asUser(), payload: { name: 'ghe', type: 'github', token: TOKEN, tokenHosts: ['GHE.example.com'] } })).json();
    expect(made.tokenHosts).toEqual(['ghe.example.com']);
    expect(await token(made.id, 'https://ghe.example.com/a/b.git')).toBe(TOKEN);
    const plain = (await a.inject({ method: 'POST', url: '/sources', headers: asUser(), payload: { name: 'gh', type: 'github', token: TOKEN } })).json();
    expect(plain.tokenHosts).toEqual([]);
    await hosts.claimTokenHost(db, plain.id, 'https://ghe.example.com/a/b.git');
    await refused(plain.id, 'https://ghe.example.com/a/b.git');

    const patched = await a.inject({ method: 'PATCH', url: `/sources/${made.id}`, headers: asUser(), payload: { tokenHosts: [] } });
    expect([patched.statusCode, patched.json().tokenHosts]).toEqual([200, []]);
    await refused(made.id, 'https://ghe.example.com/a/b.git');
    for (const bad of ['https://x.example', 'x.example:8443', 'a/b', 'x@y']) {
      expect((await a.inject({ method: 'PATCH', url: `/sources/${made.id}`, headers: asUser(), payload: { tokenHosts: [bad] } })).statusCode).toBe(400);
    }
    const reg = await source({ type: 'registry' });
    const res = await a.inject({ method: 'PATCH', url: `/sources/${reg.id}`, headers: asUser(), payload: { tokenHosts: ['x.example'] } });
    expect([res.statusCode, res.json().error.code]).toEqual([400, 'token_hosts_unsupported']);

    await a.inject({ method: 'DELETE', url: `/sources/${plain.id}`, headers: asUser() });
    expect(await stored()).toEqual({ [made.id]: [] });
  });
});

describe('what the operator sees', () => {
  const app = async () => {
    const a = await buildTestApp({ db });
    await a.register(insightsRoutes, { prefix: '/insights' });
    return a;
  };

  it('the analysis answers 400 with the reason', async () => {
    const src = await source();
    await hosts.setTokenHosts(db, src.id, []);
    const res = await (await app()).inject({ method: 'POST', url: '/insights', headers: asUser(), payload: { repoUrl: 'https://git.other.example/a/b.git', branch: 'main', sourceId: src.id } });
    expect([res.statusCode, res.json().error.code]).toEqual([400, 'source_host_mismatch']);
    expect(res.json().error.message).not.toContain(TOKEN);
  });

  it('GitOps and Git polling fail with the reason and never start git', async () => {
    const src = await source();
    await hosts.ensureTokenHostsInitialised(db);
    const checkout = vi.fn();
    await expect(
      readSpecFromRepo(db, { repoUrl: 'https://git.other.example/a/b.git', branch: 'main', path: 'nd.yaml', sourceId: src.id, enabled: true } as never, { checkout } as never),
    ).rejects.toThrow(/Refusing to send the token of source "src" to git\.other\.example/);
    expect(checkout).not.toHaveBeenCalled();

    const svc = await service({ sourceId: src.id, repoUrl: 'https://git.other.example/a/b.git', autoDeploy: true } as never);
    await db.insert(settings).values({ key: `git_poll:${svc.id}`, value: { intervalSeconds: 60, lastSha: null, lastPolledAt: null, lastError: null } as never });
    const summary = await pollDueGitServices(db);
    expect(summary).toMatchObject({ due: 1, failed: 1 });
    const row = await db.query.settings.findFirst({ where: eq(settings.key, `git_poll:${svc.id}`) });
    expect(JSON.stringify(row!.value)).toContain('Refusing to send the token');
  });
});
