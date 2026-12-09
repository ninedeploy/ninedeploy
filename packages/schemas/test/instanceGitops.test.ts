// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal secret references under test, not templates
import { describe, expect, it } from 'vitest';
import { instanceSpec } from '../src/instanceGitops.js';

describe('instanceSpec: databases and attachments (N14)', () => {
  const project = (over: Record<string, unknown>) => ({ slug: 'shop', name: 'Shop', ...over });
  const parse = (over: Record<string, unknown>) => instanceSpec.parse({ version: '1', projects: [project(over)] }).projects[0]!;

  it('reads a database with what the file names, and an attachment as a bare slug or with its alias', () => {
    const spec = parse({
      databases: [{ slug: 'orders', engine: 'postgres', version: '17', node: 'edge-1', extensions: ['pgvector'] }],
      services: [{ slug: 'api', databases: ['orders', { slug: 'cache', alias: 'CACHE_URL' }] }],
    });
    expect(spec.databases).toEqual([{ slug: 'orders', engine: 'postgres', version: '17', node: 'edge-1', extensions: ['pgvector'] }]);
    expect(spec.services[0]!.databases).toEqual([{ slug: 'orders' }, { slug: 'cache', alias: 'CACHE_URL' }]);
    // What the file leaves out: no node, the engine's release, no extensions; and no list at all.
    expect(parse({ databases: [{ slug: 'a', engine: 'redis' }] }).databases).toEqual([{ slug: 'a', engine: 'redis', extensions: [] }]);
    expect(parse({})).not.toHaveProperty('databases');
    expect(parse({}).services).toEqual([]);
  });

  it('refuses what is not a database or an attachment', () => {
    for (const bad of [
      { slug: 'orders' },
      { slug: 'orders', engine: 'oracle' },
      { slug: 'orders', engine: 'postgres', version: '17 beta' },
      { slug: 'orders', engine: 'postgres', version: '' },
      { slug: 'orders', engine: 'postgres', node: ' ' },
      { slug: 'orders', engine: 'postgres', extensions: [''] },
      { slug: 'orders', engine: 'postgres', extensions: Array.from({ length: 21 }, (_, i) => `x${i}`) },
      { slug: 'orders', engine: 'postgres', password: 'x' },
      { slug: 'Orders', engine: 'postgres' },
    ]) {
      expect(instanceSpec.safeParse({ version: '1', projects: [project({ databases: [bad] })] }).success, JSON.stringify(bad)).toBe(false);
    }
    for (const bad of [{ slug: 'orders', alias: 'MY ALIAS' }, { slug: 'orders', env: 'x' }, { alias: 'X' }, 7, null]) {
      expect(instanceSpec.safeParse({ version: '1', projects: [project({ services: [{ slug: 'api', databases: [bad] }] })] }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(instanceSpec.safeParse({ version: '1', projects: [project({ services: [{ slug: 'api', databases: Array.from({ length: 21 }, () => 'orders') }] })] }).success).toBe(false);
    expect(instanceSpec.safeParse({ version: '1', projects: Array.from({ length: 201 }, (_, i) => ({ slug: `p${i}`, name: 'P', databases: [{ slug: 'orders', engine: 'redis' }] })) }).success).toBe(false);
  });
});

describe('instanceSpec: build, storage and secret references (N14)', () => {
  const project = (over: Record<string, unknown>) => ({ slug: 'shop', name: 'Shop', ...over });
  const parse = (over: Record<string, unknown>) => instanceSpec.parse({ version: '1', projects: [project(over)] }).projects[0]!;
  const service = (over: Record<string, unknown>) => parse({ services: [{ slug: 'api', ...over }] }).services[0]!;
  const ok = (over: Record<string, unknown>) => instanceSpec.safeParse({ version: '1', projects: [project({ services: [{ slug: 'api', ...over }] })] }).success;

  it('reads where a service mounts its own data volume, its build as it is named, a volume by its label or by its name, and secret references', () => {
    expect(service({ volumeMount: '/data' })).toMatchObject({ volumeMount: '/data' });
    // What the file leaves out is not there at all.
    for (const key of ['volumeMount', 'build', 'secrets', 'volumes']) expect(service({}), key).not.toHaveProperty(key);
    const build = { buildPack: 'dockerfile', baseDir: '/app', installCmd: 'pnpm i', buildCmd: 'pnpm build', startCmd: 'node .', dockerfilePath: 'Dockerfile', outputDir: 'dist', staticSpa: false, buildTarget: 'runner', buildArgs: ['A', 'B'], preDeployCmd: null, postDeployCmd: 'echo', preStopCmd: null, restartPolicy: 'on-failure:3', stopGraceSeconds: 10 };
    expect(service({ build }).build).toEqual(build);
    for (const pack of ['auto', 'nixpacks', 'dockerfile', 'railpack', 'static', 'paketo', 'heroku']) expect(ok({ build: { buildPack: pack } }), pack).toBe(true);
    expect(service({ volumes: [{ create: 'uploads', path: '/app/uploads' }, { name: 'nd-db-orders-data', path: '/mnt/orders', readOnly: true }] }).volumes).toEqual([
      { create: 'uploads', path: '/app/uploads' },
      { name: 'nd-db-orders-data', path: '/mnt/orders', readOnly: true },
    ]);
    const secrets = { API_KEY: '${{vault:prod/api#key}}', AWS: '${{aws:prod/aws#key}}', OP: '${{op:Vault/Item/Section/Field}}' };
    expect(service({ secrets }).secrets).toEqual(secrets);
    // As long as the env route takes a value: a reference the panel holds longer than most is still the file's.
    const long = `\${{vault:${'a'.repeat(3000)}#key}}`;
    expect(service({ secrets: { LONG: long } }).secrets).toEqual({ LONG: long });
  });

  it('refuses what is not a build setting, a volume or one secret reference', () => {
    for (const bad of [
      { buildPack: 'herokuish' }, { baseDir: '../x' }, { baseDir: 'C:\\x' }, { dockerfilePath: 'a/../b' }, { outputDir: '..' }, { buildTarget: '1stage' }, { buildTarget: '' },
      { buildArgs: ['BAD NAME'] }, { buildArgs: Array.from({ length: 101 }, (_, i) => `A${i}`) }, { restartPolicy: 'sometimes' }, { stopGraceSeconds: 301 }, { stopGraceSeconds: -1 }, { staticSpa: 'yes' }, { installCmd: null }, { dockerfile: 'x' },
    ]) {
      expect(ok({ build: bad }), JSON.stringify(bad)).toBe(false);
    }
    expect(ok({ build: {} })).toBe(true);
    for (const bad of [
      { path: '/x' }, { create: 'a', name: 'nd-svc-web-data', path: '/x' }, { name: 'random-vol', path: '/x' }, { create: 'Uploads', path: '/x' }, { create: '', path: '/x' }, { create: 'a' },
      { create: 'a', path: 'data' }, { create: 'a', path: '/a/../b' }, { create: 'a', path: '//x' }, { create: 'a', path: '/x', size: 3 }, { name: `nd-svc-${'a'.repeat(64)}`, path: '/x' },
    ]) {
      expect(ok({ volumes: [bad] }), JSON.stringify(bad)).toBe(false);
    }
    expect(ok({ volumes: Array.from({ length: 21 }, (_, i) => ({ create: `v${i}`, path: `/v${i}` })) })).toBe(false);
    for (const bad of [{ API_KEY: 'hunter2' }, { API_KEY: 'prefix-${{vault:a#b}}' }, { API_KEY: '${{a}}${{b}}' }, { API_KEY: '' }, { API_KEY: `\${{vault:${'a'.repeat(32 * 1024)}#k}}` }, { 'MY KEY': '${{vault:a#b}}' }, { '1KEY': '${{vault:a#b}}' }, { API_KEY: 7 }]) {
      expect(ok({ secrets: bad }), JSON.stringify(bad)).toBe(false);
    }
    for (const bad of ['data', '/a/../b', '//x', '']) expect(ok({ volumeMount: bad }), bad).toBe(false);
  });
});
