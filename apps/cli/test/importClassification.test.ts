import { expect, it } from 'vitest';
import { planFromDokploy } from '../src/lib/importers/dokploy.js';
import { planFromCaprover } from '../src/lib/importers/caprover.js';
import { memToMb } from '../src/lib/importers/plan.js';
it.each(['constructor', 'toString', '__proto__'])('falls back for unknown Dokploy build type %s', async (buildType) => {
  const plan = await planFromDokploy(async url => {
    if (url.includes('Version')) return '1';
    if (url === '/api/project.all') return [{ environments: [{ applications: [{ applicationId: 'one' }] }] }];
    return { name: 'web', sourceType: 'git', customGitUrl: 'https://example.test/repo', buildType };
  }, 'http://test');
  expect(plan.services[0]!.create.build?.buildPack).toBe('auto');
  expect(plan.services[0]!.issues.some(i => i.option === 'buildType')).toBe(true);
});
it.each(['constructor', 'toString', '__proto__'])('does not classify a CapRover app by its custom tag %s', async (tagName) => {
  const plan = await planFromCaprover(async url => url.includes('appDefinitions')
    ? { appDefinitions: [{ appName: 'web', tags: [{ tagName }], versions: [] }] } : {}, 'http://test');
  expect(plan.services).toHaveLength(1);
  expect(plan.databases).toEqual([]);
});
it('honors explicit byte units even when plain numbers are MB', () => {
  expect(memToMb('1048576B', 'mb')).toBe(1);
  expect(memToMb('1048576', 'mb')).toBe(1048576);
  expect(memToMb('1MB', 'mb')).toBe(1);
});
