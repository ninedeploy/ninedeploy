/**
 * What a plan must not lose or leak on its way from the source: credentials in
 * a URL, lines of a multi-line secret, the settings an adapter reads from a
 * field of its own per provider, and what NineDeploy would run differently.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImportPlan } from '@ninedeploy/schemas';
import { applyPlan, renderApplyPreview, type ApplyClient } from '../src/commands/importApply.js';
import { importPlanAction } from '../src/commands/importPlan.js';
import { planFromCoolify } from '../src/lib/importers/coolify.js';
import { planFromDokploy } from '../src/lib/importers/dokploy.js';
import { planFromHeroku } from '../src/lib/importers/heroku.js';
import { envNames, stripUserinfo } from '../src/lib/importers/plan.js';

const get = (map: Record<string, unknown>) => async (p: string) => {
  if (!(p in map)) throw new Error(`unexpected GET ${p}`);
  return map[p];
};
const dokploy = (app: object) =>
  planFromDokploy(get({
    '/api/project.all': [{ environments: [{ applications: [{ applicationId: 'a' }] }] }],
    '/api/application.one?applicationId=a': { name: 'web', sourceType: 'github', owner: 'o', repository: 'r', branch: 'main', ...app },
    '/api/settings.getDokployVersion': 'v0.31.0',
  }), 'https://d.test').then((p) => p.services[0]!);
const coolify = (app: object) =>
  planFromCoolify(get({
    '/api/v1/version': '4', '/api/v1/services': [], '/api/v1/databases': [],
    '/api/v1/applications': [{ uuid: 'u', name: 'api', build_pack: 'dockerfile', git_repository: 'https://github.com/o/r', git_branch: 'main', ...app }],
    '/api/v1/applications/u/envs': [], '/api/v1/applications/u/storages': {},
  }), 'https://c.test').then((p) => p.services[0]!);

afterEach(() => vi.restoreAllMocks());

describe('credentials', () => {
  it('F2020: the token in a Heroku app\'s repository URL is in no part of the plan, and the reconnection is named', () => {
    const plan = planFromHeroku({ procfile: 'web: node .' }, { repoUrl: 'https://x-access-token:s3cret@github.com/acme/shop.git', branch: 'main', dirName: 'shop' });
    expect(JSON.stringify(plan)).not.toContain('s3cret');
    expect(plan.services[0]!.create.repoUrl).toBe('https://github.com/acme/shop.git');
    expect(plan.services[0]!.issues.some((i) => i.level === 'manual' && i.option === 'source')).toBe(true);
    const open = planFromHeroku({ procfile: 'web: node .' }, { repoUrl: 'https://github.com/acme/shop.git', branch: 'main', dirName: 'shop' });
    expect(open.services[0]!.issues.some((i) => i.option === 'source')).toBe(false);
  });

  it('F2029: a URL that does not parse loses its userinfo as well', () => {
    expect(stripUserinfo('ssh://ci:p4ss@host:acme/b.git')).toBe('ssh://host:acme/b.git');
    expect(stripUserinfo('https://ci:p4#ss@host/b.git')).toBe('https://host/b.git');
    expect(stripUserinfo('ssh://host:acme/b@c.git')).toBe('ssh://host:acme/b@c.git');
  });

  it('F2021: the lines inside a quoted value are no variable names', () => {
    const names = (blob: string) => envNames(blob).map((e) => e.key);
    expect(names('KEY="-----BEGIN\nabcDEF\nghi==\n-----END"\nMODE=prod')).toEqual(['KEY', 'MODE']);
    expect(names("A='x\nB=1'\nC=2")).toEqual(['A', 'C']);
    // Nothing is swallowed where no value is open.
    expect(names('A="x" # note\nB=it\'s\nC="never closed\nD=1')).toEqual(['A', 'B', 'C', 'D']);
  });
});

describe('two items of one name', () => {
  const item = (ref: string, name: string) => ({ ref, name, kind: 'image', create: { name, type: 'docker', image: 'nginx:1' }, domains: [], env: [], volumes: [], issues: [] });
  const plan = (services: string[], databases: string[]) => ({
    planVersion: 1, source: { kind: 'dokploy', url: 'https://d.test', version: null, scope: '' }, generatedAt: '', notes: [],
    services: services.map((n, i) => item(`s${i}`, n)), databases: databases.map((n, i) => ({ ref: `d${i}`, name: n, engine: 'postgres', image: null, issues: [] })),
  }) as unknown as ImportPlan;

  it('F2022: apply refuses them before anything is created, and the preview says so', async () => {
    const create = vi.fn(async () => ({ id: 1 }));
    const client = { services: { create }, databases: { create } } as unknown as ApplyClient;
    const apply = (p: ImportPlan) => applyPlan(p, {}, { client, panel: 'p', receipt: null, save: () => undefined });
    await expect(apply(plan(['web', 'Web'], []))).rejects.toThrow(/services.*web/);
    await expect(apply(plan([], ['orders', 'orders']))).rejects.toThrow(/databases.*orders/);
    expect(create).not.toHaveBeenCalled();
    expect(renderApplyPreview(plan(['web', 'Web'], []), null, {})).toMatch(/services.*web/);
    // A service and a database may share a name.
    await expect(apply(plan(['orders'], ['orders']))).resolves.toBeDefined();
  });
});

describe('settings the source keeps under another name', () => {
  it.each([['gitlab', 'gitlabBuildPath'], ['bitbucket', 'bitbucketBuildPath'], ['gitea', 'giteaBuildPath'], ['git', 'customGitBuildPath'], ['github', 'buildPath']])(
    'F2023: the build directory of a Dokploy %s app is its %s', async (sourceType, field) => {
      expect((await dokploy({ sourceType, buildPath: '/', [field]: '/svc/api' })).create.build?.baseDir).toBe('/svc/api');
    });

  it('F2024: the stage of a multi-stage Dockerfile is carried', async () => {
    expect((await dokploy({ buildType: 'dockerfile', dockerBuildStage: 'prod' })).create.build?.buildTarget).toBe('prod');
    expect((await coolify({ dockerfile_target_build: 'prod' })).create.build?.buildTarget).toBe('prod');
    expect((await dokploy({ buildType: 'nixpacks', dockerBuildStage: 'prod' })).create.build).not.toHaveProperty('buildTarget');
  });

  it('F2025: a password in front of the app is named: the new route has none', async () => {
    const said = (s: { issues: Array<{ level: string; option: string }> }) => s.issues.filter((i) => i.level === 'manual' && i.option === 'httpAuth').length;
    expect(said(await dokploy({ security: [{ username: 'admin' }] }))).toBe(1);
    expect(said(await dokploy({ security: [] }))).toBe(0);
    expect(said(await coolify({ is_http_basic_auth_enabled: true }))).toBe(1);
    expect(said(await coolify({ is_http_basic_auth_enabled: false }))).toBe(0);
  });

  it('F2026: a domain the cutover would route differently is left to a person', async () => {
    const d = await dokploy({ domains: [{ host: 'a.test', https: true, path: '/' }, { host: 'b.test', path: '/api' }, { host: 'c.test', enabled: false }] });
    expect(d.domains.map((x) => x.host)).toEqual(['a.test']);
    expect(d.issues.filter((i) => i.option === 'domain').map((i) => i.detail).join()).toMatch(/b\.test\/api.*c\.test/);
    const c = await coolify({ fqdn: 'https://a.test,https://b.test/api' });
    expect(c.domains.map((x) => x.host)).toEqual(['a.test']);
    expect(c.issues.filter((i) => i.option === 'domain')).toHaveLength(1);
  });
});

describe('import plan --json --out', () => {
  it('F2028: prints the JSON and nothing else on stdout', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nd-plan-'));
    try {
      const out: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
      vi.spyOn(console, 'log').mockImplementation((s) => { out.push(`${String(s)}\n`); });
      const file = path.join(dir, 'plan.json');
      await importPlanAction('coolify', { url: 'https://c.test', json: true, out: file }, {
        env: { NINEDEPLOY_IMPORT_TOKEN: 't' }, fetch: async (u: string | URL | Request) => new Response(JSON.stringify(String(u).endsWith('version') ? '4' : [])),
      } as never);
      expect(JSON.parse(out.join(''))).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
