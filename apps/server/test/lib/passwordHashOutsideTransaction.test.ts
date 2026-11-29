/**
 * A password hash is never awaited inside a transaction that has already read (lib/crypto.ts, hashPassword).
 * On the database file a transaction that has read keeps the read lock until it ends. A writer that starts
 * in the meantime — the metrics collector's sweep — takes the write lock and cannot commit, the transaction
 * cannot take that lock from it, and both wait out the whole busy timeout. On a first run (2026-11-29) that
 * failed the sweep and answered POST /v1/setup with 500, "database is locked". So each caller is held at its
 * hash here, on a migrated database file, and a write like the sweep's must go through while it waits.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, metrics, oidcProviders, users, type DB } from '@ninedeploy/db';
import { createFirstAdmin, registerAccount } from '../../src/modules/auth.js';
import { consumeResetToken, issueResetToken } from '../../src/lib/passwordReset.js';
import { resolveOAuthIdentity } from '../../src/lib/oauthIdentity.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
/** The sweep's write takes milliseconds; this only bounds a wait that must not happen. */
const SWEEP_LIMIT_MS = 1500;

/** Holds the next password hash where it is called until the test lets it go. */
const gate = vi.hoisted(() => {
  let armed = false;
  let reached: (() => void) | undefined;
  let release: (() => void) | undefined;
  return {
    hold: () => new Promise<void>((resolve) => {
      armed = true;
      reached = resolve;
    }),
    enter: async () => {
      if (!armed) return;
      armed = false;
      reached?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    letGo: () => {
      release?.();
    },
  };
});
vi.mock('../../src/lib/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/crypto.js')>();
  return {
    ...actual,
    hashPassword: async (password: string) => {
      await gate.enter();
      return actual.hashPassword(password);
    },
  };
});

let db: DB;
let close: () => void;
let dir: string;

// A file, not :memory:: the panel's handle needs a second connection for the sweep while one is a transaction's.
beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-hash-lock-'));
  const url = `file:${path.join(dir, 'panel.db').split(path.sep).join('/')}`;
  const handle = createDb({ url });
  await handle.ready;
  await migrate(handle.db, { migrationsFolder: MIGRATIONS });
  db = handle.db;
  close = () => handle.client?.close();
}, 120_000);
afterAll(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

/** A write like the collector's sweep: a statement of its own, through the same handle. */
const sweep = () => db.delete(metrics).where(sql`1 = 0`);

/**
 * Calls `call`, holds it at its password hash and, while it waits, starts the sweep and runs `there`.
 * Answers what became of the sweep and what the caller returned.
 */
async function whileHeldAtTheHash<T>(call: () => Promise<T>, there: () => Promise<void> = async () => {}) {
  const atHash = gate.hold();
  const pending = call();
  // A caller that finishes before it hashes is a failure to report, not a hang.
  let timer: NodeJS.Timeout | undefined;
  const outcome = pending.then(
    () => undefined,
    () => undefined,
  );
  const where = await Promise.race([atHash.then(() => 'at the hash'), outcome.then(() => 'finished without a hash')]);
  if (where !== 'at the hash') throw new Error(`the caller ${where}`);
  const swept = await Promise.race([
    sweep().then(
      () => 'done',
      (error: unknown) => `failed: ${String(error)}`,
    ),
    new Promise<'pending'>((resolve) => {
      timer = setTimeout(() => resolve('pending'), SWEEP_LIMIT_MS);
    }),
  ]);
  clearTimeout(timer);
  await there();
  gate.letGo();
  return { swept, result: await pending };
}

const emails = async () => (await db.select({ email: users.email }).from(users).orderBy(users.id)).map((row) => row.email);

describe('a password hash is taken outside the transaction', () => {
  it('createFirstAdmin: the sweep goes through while the first admin is at its hash', async () => {
    const { swept, result } = await whileHeldAtTheHash(() =>
      createFirstAdmin(db, { email: 'owner@example.com', password: 'a-first-password', name: 'Owner' }),
    );
    expect(swept).toBe('done');
    expect(result.user.email).toBe('owner@example.com');
    expect(await emails()).toEqual(['owner@example.com']);
  }, 60_000);

  it('registerAccount: the sweep goes through while a registration is at its hash', async () => {
    const { swept, result } = await whileHeldAtTheHash(() =>
      registerAccount(db, { email: 'second@example.com', password: 'a-second-password' }),
    );
    expect(swept).toBe('done');
    expect(result.user.email).toBe('second@example.com');
    expect(await emails()).toEqual(['owner@example.com', 'second@example.com']);
  }, 60_000);

  it('consumeResetToken: the sweep goes through while a reset is at its hash, and the password is the new one', async () => {
    const [owner] = await db.select().from(users).where(eq(users.email, 'owner@example.com'));
    const { token } = await issueResetToken(db, owner, null);
    const { swept, result } = await whileHeldAtTheHash(() => consumeResetToken(db, token, 'a-fresh-password'));
    expect(swept).toBe('done');
    expect(result.passwordHash).not.toBe(owner.passwordHash);
    expect(result.tokenVersion).toBe(owner.tokenVersion + 1);
  }, 60_000);

  it('resolveOAuthIdentity: an enrollment is decided first, and the sweep goes through while its hash is taken', async () => {
    // The identity row names a provider that exists: the database keeps its foreign keys.
    const [provider] = await db
      .insert(oidcProviders)
      .values({ name: 'Example IdP', slug: 'example-idp', issuerUrl: 'https://idp.example.com', clientId: 'client', clientSecretEncrypted: 'not-used-here' })
      .returning();
    const info = { sub: 'stable-subject', email: 'sso@example.com', emailVerified: true };
    const { swept, result } = await whileHeldAtTheHash(
      () => resolveOAuthIdentity(db, provider, info),
      // The first pass only read: nothing of the account exists before the hash.
      async () => {
        expect(await db.select().from(users).where(eq(users.email, 'sso@example.com'))).toEqual([]);
      },
    );
    expect(swept).toBe('done');
    expect(result).toMatchObject({ created: true, firstUser: false, user: { email: 'sso@example.com' } });
    expect(await emails()).toEqual(['owner@example.com', 'second@example.com', 'sso@example.com']);
  }, 60_000);
});
