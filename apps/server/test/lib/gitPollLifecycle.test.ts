import { expect, it } from 'vitest';
import { services } from '@ninedeploy/db';
import { setGitPoll, getGitPoll, pollDueGitServices } from '../../src/lib/gitPoll.js';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';

it.each([null, { intervalSeconds: 120 }])('preserves changed polling settings while a head read is pending %j', async (setting) => {
  const db = await migratedDb();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let pushes = 0;
  let poll: Promise<unknown> | undefined;
  try {
    await db.insert(services).values({ id: 1, name: 'svc', slug: 'svc', type: 'docker', repoUrl: 'https://example.test/repo', branch: 'main' });
    await setGitPoll(db, 1, { intervalSeconds: 60 });
    poll = pollDueGitServices(db, { now: 1_800_000_000_000, head: async () => {
      entered.resolve(); await gate.promise; return 'a'.repeat(40);
    }, push: async () => { pushes++; return { ok: true, deploymentId: 1 }; } });
    await entered.promise;
    await setGitPoll(db, 1, setting);
    gate.resolve();
    await poll;
    expect(pushes).toBe(0);
    const saved = await getGitPoll(db, 1);
    if (setting === null) expect(saved).toBeNull();
    else expect(saved?.intervalSeconds).toBe(120);
  } finally {
    gate.resolve(); await poll; closeMigratedDb(db);
  }
});
