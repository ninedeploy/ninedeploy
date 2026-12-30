import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { ciJobs, services } from '@ninedeploy/db';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';
const git = vi.hoisted(() => ({ checkoutCommit: vi.fn() }));
vi.mock('../../src/lib/git.js', async (original) => ({ ...await original<typeof import('../../src/lib/git.js')>(), checkoutCommit: git.checkoutCommit }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));
const { buildSourceArchive } = await import('../../src/lib/ciSource.js');
async function exercise(different: boolean) {
  const db = await migratedDb();
  const early = Promise.withResolvers<string>();
  const late = Promise.withResolvers<string>();
  const a = 'a'.repeat(40), b = different ? 'b'.repeat(40) : a;
  git.checkoutCommit.mockReset().mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
  try {
    const [service] = await db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker', repoUrl: 'https://example.test/a.git', previewFromFork: true }).returning();
    const [job] = await db.insert(ciJobs).values({ id: 1, serviceId: 1, image: 'alpine', script: 'true' }).returning();
    const first = buildSourceArchive(db, service!, job!).then(r => { r.cleanup(); return 'served'; }, () => 'refused');
    const second = buildSourceArchive(db, service!, job!);
    late.resolve(b);
    const result = await second;
    expect(result.sha).toBe(b);
    result.cleanup();
    early.resolve(a);
    const outcome = await first;
    return [(await db.query.ciJobs.findFirst())!.commitSha, outcome];
  } finally { closeMigratedDb(db); }
}
it('F2397 preserves the first completed source pin across overlapping checkouts', async () => {
  expect(await exercise(false)).toEqual(['a'.repeat(40), 'served']);
  console.log('CONTROL OK');
  const actual = await exercise(true);
  const expected = ['b'.repeat(40), 'refused'];
  console.log('EXPECTED:', expected, 'ACTUAL:', actual);
  console.log(JSON.stringify(actual) === JSON.stringify(expected) ? 'PROBLEM NOT REPRODUCED' : 'PROBLEM CONFIRMED');
  expect(actual).toEqual(expected);
});
