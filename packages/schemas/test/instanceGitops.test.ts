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
