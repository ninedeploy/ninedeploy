/**
 * A rotation reads a table, then writes its rows one by one, while the panel
 * goes on serving. A secret that is changed between the read and the write must
 * stay changed, and whatever is left of the row must still reach the active key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { eq, getTableName } from 'drizzle-orm';
import { configEntries, createDb, type DB, primaryTransitions, runMigrations, settings, users } from '@ninedeploy/db';

const migrationsFolder = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
const OLD_KEY = 'ab'.repeat(32);
const NEW_KEY = 'cd'.repeat(32);

let client: ReturnType<typeof createDb>['client'];
let db: DB;
let old: typeof import('../../src/lib/crypto.js');
let now: typeof import('../../src/lib/crypto.js');
/** How many times a change went in before a write: a test whose change never ran proves nothing. */
let changes = 0;
let rotateSecrets: typeof import('../../src/lib/keyRotation.js').rotateSecrets;

beforeEach(async () => {
  changes = 0;
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, migrationsFolder);
  vi.stubEnv('NINEDEPLOY_MASTER_KEYS', `0:${OLD_KEY}`);
  vi.resetModules();
  old = await import('../../src/lib/crypto.js');
  vi.stubEnv('NINEDEPLOY_MASTER_KEYS', `0:${OLD_KEY},1:${NEW_KEY}`);
  vi.resetModules();
  now = await import('../../src/lib/crypto.js');
  ({ rotateSecrets } = await import('../../src/lib/keyRotation.js'));
});
afterEach(() => {
  client.close();
  vi.unstubAllEnvs();
});

/**
 * The database, with `change` run just before the rotation's writes to `table`
 * (the first one, or each). Tables are compared by name: the rotation is
 * imported anew for its key ring, and its table objects are not the test's.
 */
function changedBeforeWrite(table: typeof users | typeof settings | typeof configEntries, change: () => Promise<unknown>, times = 1): DB {
  let left = times;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== 'update') return typeof value === 'function' ? value.bind(target) : value;
      return (t: never) => ({
        set: (patch: never) => ({
          where: async (condition: never) => {
            if (getTableName(t) === getTableName(table) && left > 0) {
              left--;
              changes++;
              await change();
            }
            return target.update(t).set(patch).where(condition);
          },
        }),
      });
    },
  });
}

const addUser = async (values: Partial<typeof users.$inferInsert>) =>
  (await db.insert(users).values({ email: 'a@example.com', passwordHash: 'x', ...values } as typeof users.$inferInsert).returning())[0]!;
const readUser = async (id: number) => (await db.select().from(users).where(eq(users.id, id)))[0]!;

describe('a secret changed while the keys are rotated', () => {
  it('keeps the authenticator app that was confirmed meanwhile', async () => {
    const user = await addUser({ totpEnabled: true, totpSecretEncrypted: old.encrypt('OLD-APP'), totpPendingSecretEncrypted: old.encrypt('NEW-APP') });
    await rotateSecrets(
      changedBeforeWrite(users, () =>
        db.update(users).set({ totpSecretEncrypted: now.encrypt('NEW-APP'), totpPendingSecretEncrypted: null }).where(eq(users.id, user.id)),
      ),
    );
    const after = await readUser(user.id);
    expect(now.decrypt(after.totpSecretEncrypted!)).toBe('NEW-APP');
    expect(after.totpPendingSecretEncrypted).toBeNull();
    expect(changes).toBe(1);
  });

  it('still moves the rest of the row onto the active key', async () => {
    const user = await addUser({ totpEnabled: true, totpSecretEncrypted: old.encrypt('OLD-APP') });
    await rotateSecrets(
      changedBeforeWrite(users, () =>
        db.update(users).set({ totpPendingSecretEncrypted: now.encrypt('NEW-APP') }).where(eq(users.id, user.id)),
      ),
    );
    const after = await readUser(user.id);
    expect(after.totpSecretEncrypted).toMatch(/^v1:/);
    expect(now.decrypt(after.totpSecretEncrypted!)).toBe('OLD-APP');
    expect(now.decrypt(after.totpPendingSecretEncrypted!)).toBe('NEW-APP');
    expect(changes).toBe(1);
  });

  it('keeps a changed setting and a config entry that stopped being a secret', async () => {
    await db.insert(settings).values({ key: 'vault_token_encrypted', value: old.encrypt('before') });
    await db.insert(configEntries).values({ key: 'k', value: old.encrypt('before'), isSecret: true } as typeof configEntries.$inferInsert);
    await rotateSecrets(
      changedBeforeWrite(settings, () => db.update(settings).set({ value: now.encrypt('after') }).where(eq(settings.key, 'vault_token_encrypted'))),
    );
    await db.update(configEntries).set({ value: old.encrypt('before') }).where(eq(configEntries.key, 'k'));
    await rotateSecrets(
      changedBeforeWrite(configEntries, () => db.update(configEntries).set({ value: 'plain', isSecret: false }).where(eq(configEntries.key, 'k'))),
    );
    const setting = (await db.select().from(settings).where(eq(settings.key, 'vault_token_encrypted')))[0]!;
    expect(now.decrypt(String(setting.value))).toBe('after');
    expect((await db.select().from(configEntries).where(eq(configEntries.key, 'k')))[0]!.value).toBe('plain');
    expect(changes).toBe(2);
  });

  it('does not count a row that was deleted meanwhile', async () => {
    const user = await addUser({ totpSecretEncrypted: old.encrypt('OLD-APP') });
    const rotated = await rotateSecrets(changedBeforeWrite(users, () => db.delete(users).where(eq(users.id, user.id))));
    expect(await db.select().from(users)).toEqual([]);
    expect(rotated).toBe(0);
  });

  it('says so when a row never stops changing, instead of reporting it as moved', async () => {
    const user = await addUser({ totpSecretEncrypted: old.encrypt('0') });
    let n = 0;
    const busy = changedBeforeWrite(
      users,
      () => db.update(users).set({ totpSecretEncrypted: old.encrypt(String(++n)) }).where(eq(users.id, user.id)),
      Number.POSITIVE_INFINITY,
    );
    await expect(rotateSecrets(busy)).rejects.toThrow(/users/);
    expect(now.decrypt((await readUser(user.id)).totpSecretEncrypted!)).toBe(String(n));
  });
});

it('moves a JSON snapshot whose stored text is spaced differently', async () => {
  await client.execute('PRAGMA foreign_keys = OFF');
  const columns = (await client.execute('PRAGMA table_info(primary_transitions)')).rows;
  const snapshot = `{ "runtimeId": "web",  "containers": [], "native": ${JSON.stringify(old.encrypt('native'))} }`;
  const needed = columns.filter((c) => c['name'] === 'previous' || (Number(c['notnull']) === 1 && c['dflt_value'] === null));
  await client.execute({
    sql: `INSERT INTO primary_transitions (${needed.map((c) => String(c['name'])).join(', ')}) VALUES (${needed.map(() => '?').join(', ')})`,
    args: needed.map((c) => (c['name'] === 'previous' ? snapshot : 1)),
  });
  await rotateSecrets(db);
  const row = (await db.select({ v: primaryTransitions.previous }).from(primaryTransitions))[0]!;
  expect(row.v!.native).toMatch(/^v1:/);
  expect(now.decrypt(row.v!.native!)).toBe('native');
});
