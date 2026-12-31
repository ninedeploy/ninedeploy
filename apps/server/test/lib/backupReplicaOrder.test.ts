import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backupDestinations, databases, users, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});

const lib = await import('../../src/lib/backupReplicas.js');
const { encrypt } = await import('../../src/lib/crypto.js');
const { closeMigratedDb, migratedDb } = await import('./githubAppKit.js');

let db: DB;
beforeEach(async () => {
  db = await migratedDb();
  await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
  await db.insert(databases).values({ id: 3, name: 'pg', slug: 'pg', engine: 'postgres', passwordEncrypted: 'v1:x', ownerUserId: 1 } as never);
  await db.insert(backupDestinations).values([
    { id: 2, name: 'eu', endpoint: 'https://s3.b.example', bucket: 'b', prefix: 'nd/', accessKeyId: 'k', secretKeyEncrypted: encrypt('s'), active: false },
  ] as never);
});
afterEach(() => closeMigratedDb(db));

const at = (n: number) => () => new Date(Date.UTC(2026, 9, 1, 0, n));
async function prune(times: number[], retainCount: number) {
  await lib.setBackupReplicas(db, 3, []);
  await lib.setBackupReplicas(db, 3, [{ destinationId: 2, retainCount }]);
  const removed: string[] = [];
  for (const [i, minute] of times.entries()) {
    const made = await lib.replicateBackup(db, 3, `/b/${i}.dump`, () => undefined, {
      put: async () => undefined,
      remove: async (_, key) => { removed.push(key); },
      now: at(minute),
    });
    expect(made).toBe(1);
  }
  return removed;
}

it('keeps the most recently uploaded replica on equal timestamps', async () => {
  expect(await prune([0, 1], 1)).toEqual(['nd/0.dump']);
  const actual = await prune([0, 0], 1);
  expect(actual).toEqual(['nd/0.dump']);
});
