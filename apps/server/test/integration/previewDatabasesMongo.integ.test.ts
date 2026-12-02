/**
 * N13, integration: a pull request preview's copy of a MongoDB database on
 * real Docker, through the real engine and the real preview flow
 * (lib/previewDatabases.ts with its default hands).
 *
 * What the work item asks to be proved: the preview's copy holds production's
 * data — every database the application made, whatever it named them, and its
 * views and indexes — and its own credentials; production's credentials fail on the copy
 * and the copy's fail in production; what production has beside the data (an
 * extra account) is not on the copy. The copy comes from the backup, whose
 * dump holds every account in `admin`: the restore leaves the server's own
 * databases out (measured on mongo:8.0 and 7.0: a copy restored the usual way
 * takes production's root password at once). And removing the preview removes
 * only the copy.
 *
 * Like the other files here: excluded from the default run, gated on
 * RUN_INTEGRATION=1 + Docker.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { backups, createDb, type Database, databaseAttachments, databases, type DB, runMigrations, services, users } from '@ninedeploy/db';

const ENABLED = process.env.RUN_INTEGRATION === '1';
// Generated per run (test-only, never reused) so no credential is hardcoded.
const PRODUCTION_PASSWORD = `prod-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUG = 'it-pc-mongo';
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-preview-copy-mongo-'));
// The panel creates its backups directory at boot; the backup is written there.
mkdirSync(path.join(tmp, 'backups'), { recursive: true });
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { capture } = await import('../../src/lib/exec.js');
const { decrypt, encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { backupDatabase, probeDatabaseCredentials, startDatabase } = await import('../../src/engine/database.js');
const { dbCommandEnv, mongoshCommand } = await import('../../src/lib/databaseCommands.js');
const { ensurePreviewDatabaseCopies, removePreviewDatabaseCopies } = await import('../../src/lib/previewDatabases.js');

let db: DB;
/** The journal's lines, printed when `ND_TEST_LOG` is set. */
const log: (line: string) => void = process.env['ND_TEST_LOG'] ? (line) => console.log(new Date().toISOString().slice(11, 19), line) : () => undefined;

const until = async (what: string, check: () => Promise<boolean>, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Timed out: ${what}`);
};

/**
 * A mongosh expression as the managed root user, through the panel's own builder (the password in the
 * environment). mongosh awaits promises only at the top level (its async rewriter), so an expression with several
 * steps is a comma expression of top-level calls.
 */
const sh = async (container: string, password: string, expression: string): Promise<string> => {
  const command = mongoshCommand(container, password, expression);
  return (await capture('docker', command.argv, { ...dbCommandEnv(command), timeoutMs: 60_000 })).trim();
};
/** A sign-in as any user on any database (the extra account lives in `app`, not in `admin`). */
const signIn = async (container: string, user: string, password: string, authDb: string): Promise<boolean> => {
  const command = {
    argv: ['exec', '-e', 'ND_PROBE_PW', container, 'mongosh', '--nodb', '--quiet', '--eval', `const c = connect('mongodb://127.0.0.1:27017/${authDb}'); c.auth(${JSON.stringify(user)}, process.env.ND_PROBE_PW); print('ok');`],
    env: { ND_PROBE_PW: password },
  };
  return (await capture('docker', command.argv, { ...dbCommandEnv(command), timeoutMs: 60_000 }).catch(() => '')).trim() === 'ok';
};
const rows = (d: Database, password: string) => sh(d.containerName!, password, 'db.getSiblingDB("app").orders.find().sort({_id:1}).toArray().map(x => x._id + ":" + x.n).join(" ")');
const accountNames = (d: Database, password: string, database: string) => sh(d.containerName!, password, `db.getSiblingDB(${JSON.stringify(database)}).getUsers().users.map(u => u.user).join(",")`);
const indexNames = (d: Database, password: string) => sh(d.containerName!, password, 'db.getSiblingDB("app").orders.getIndexes().map(i => i.name).sort().join(",")');

async function cleanup(slug: string) {
  // Everything that carries the slug: the production database and whatever a test left of a copy.
  // (`volume ls` has no `-a`: a failed listing would leave a retained volume, whose old root password the next start would keep.)
  const listed = async (what: 'ps' | 'volume') => (await capture('docker', what === 'ps' ? ['ps', '-aq', '--filter', `name=nd-db-${slug}`] : ['volume', 'ls', '-q', '--filter', `name=nd-db-${slug}`]).catch(() => '')).trim();
  const containers = await listed('ps');
  if (containers) await capture('docker', ['rm', '-f', '-v', ...containers.split('\n')]).catch(() => undefined);
  const volumes = await listed('volume');
  if (volumes) await capture('docker', ['volume', 'rm', '-f', ...volumes.split('\n')]).catch(() => undefined);
}

const gone = async (what: 'container' | 'volume', name: string): Promise<boolean> => {
  const listed = (await capture('docker', [what === 'container' ? 'ps' : 'volume', '-aq', '--filter', `name=^${name}$`]).catch(() => '')).trim();
  return listed === '';
};

describe.skipIf(!ENABLED)('a preview copy of a MongoDB database (real Docker)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    await cleanup(SLUG);
  }, 300_000);

  afterAll(async () => {
    await cleanup(SLUG);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  it(
    'the copy holds the data and its own credentials, production’s fail on it and its in production, no account of production is on it, and it is removed with the preview',
    async () => {
      // Production: started by the engine as the panel starts it, with rows, a view, an extra account and a second database.
      const [row] = await db
        .insert(databases)
        .values({
          ownerUserId: 1, name: SLUG, slug: SLUG, engine: 'mongo', status: 'running', containerName: `nd-db-${SLUG}`, volumeName: `nd-db-${SLUG}-data`,
          username: 'nine', passwordEncrypted: encryptSecret(PRODUCTION_PASSWORD),
        } as never)
        .returning();
      const production = row!;
      const started = Date.now();
      await startDatabase(production, log);
      await until('production accepts its credentials', () => probeDatabaseCredentials(production, 3, 1_000), 3 * MINUTE);
      const readyAfter = Date.now() - started;
      await sh(
        production.containerName!,
        PRODUCTION_PASSWORD,
        "(db.getSiblingDB('app').orders.insertMany([{_id:1,n:10},{_id:2,n:20},{_id:3,n:30}]), db.getSiblingDB('app').orders.createIndex({n:1}), db.getSiblingDB('app').createView('totals','orders',[{$group:{_id:null,sum:{$sum:'$n'}}}]), db.getSiblingDB('app').createUser({user:'reporter', pwd:'reporter-secret', roles:[{role:'read', db:'app'}]}), db.getSiblingDB('side').t.insertOne({x:1}), 'ok')",
      );
      expect(await rows(production, PRODUCTION_PASSWORD)).toBe('1:10 2:20 3:30');
      expect(await accountNames(production, PRODUCTION_PASSWORD, 'app')).toBe('reporter');
      expect(await indexNames(production, PRODUCTION_PASSWORD)).toBe('_id_,n_1');

      // A completed backup of production exists: the copy comes from it.
      const dump = path.join(tmp, 'backups', `${SLUG}-backup.dump`);
      await backupDatabase(production, dump, log);
      await db.insert(backups).values({ databaseId: production.id, scope: 'db', status: 'completed', path: dump } as never);

      // The parent service with the setting on, its preview, and the attachment.
      const [parent] = await db.insert(services).values({ id: 1, name: 'web-mongo', slug: 'web-mongo', type: 'docker', branch: 'main', ownerUserId: 1, previewDatabaseCopy: true } as never).returning();
      const [preview] = await db
        .insert(services)
        .values({ id: 2, name: 'web-mongo-pr-7', slug: 'web-mongo-pr-7', type: 'docker', branch: 'feat', ownerUserId: 1, isEphemeralPreview: true, previewParentServiceId: parent!.id, prNumber: 7 } as never)
        .returning();
      await db.insert(databaseAttachments).values({ serviceId: parent!.id, databaseId: production.id, envAlias: 'MONGO_URL' });

      // The copy, through the real flow and the real engine.
      const lines: string[] = [];
      const copying = Date.now();
      expect(await ensurePreviewDatabaseCopies(db, preview!, (line) => lines.push(line))).toBe(1);
      const copiedAfter = Date.now() - copying;
      const copy = await db.query.databases.findFirst({ where: eq(databases.previewServiceId, preview!.id) });
      expect(copy).toMatchObject({ engine: 'mongo', status: 'running', previewCopyOf: production.id, username: 'nine', dbName: null, internalPort: 27017 });
      expect(copy!.passwordEncrypted).not.toBe(production.passwordEncrypted);
      const copied = lines.find((line) => line.startsWith(`Preview database: ${SLUG} copied to ${copy!.name} from backup #`));
      expect(copied).toContain('; the server\u2019s accounts and open sessions are left out; the preview\'s MONGO_URL points at the copy');

      // The data is on the copy: every database the application made, whatever it named them, its view and its index.
      const copyPassword = decrypt(copy!.passwordEncrypted);
      expect(await rows(copy!, copyPassword)).toBe('1:10 2:20 3:30');
      expect(await sh(copy!.containerName!, copyPassword, 'String(db.getSiblingDB("app").totals.findOne().sum)')).toBe('60');
      expect(await indexNames(copy!, copyPassword)).toBe('_id_,n_1');
      expect(await sh(copy!.containerName!, copyPassword, 'String(db.getSiblingDB("side").t.countDocuments())')).toBe('1');

      // No account of production is on the copy: its root user is its own, and the extra account did not come.
      expect(await accountNames(copy!, copyPassword, 'admin')).toBe('nine');
      expect(await accountNames(copy!, copyPassword, 'app')).toBe('');
      expect(await accountNames(production, PRODUCTION_PASSWORD, 'app')).toBe('reporter');

      // Credentials: the copy's work on the copy and nowhere else; production's work on production and nowhere else.
      expect(await probeDatabaseCredentials(copy!, 3, 500)).toBe(true);
      expect(await probeDatabaseCredentials({ ...copy!, passwordEncrypted: production.passwordEncrypted }, 3, 500)).toBe(false);
      expect(await probeDatabaseCredentials({ ...production, passwordEncrypted: copy!.passwordEncrypted }, 3, 500)).toBe(false);
      expect(await probeDatabaseCredentials(production, 3, 500)).toBe(true);
      // The extra account of production is refused on the copy, and works on production.
      expect(await signIn(copy!.containerName!, 'reporter', 'reporter-secret', 'app')).toBe(false);
      expect(await signIn(production.containerName!, 'reporter', 'reporter-secret', 'app')).toBe(true);

      // A write on the copy stays on the copy; the copy's credentials survive its restart.
      await sh(copy!.containerName!, copyPassword, 'String(db.getSiblingDB("app").orders.insertOne({_id:99,n:990}).acknowledged)');
      expect(await rows(production, PRODUCTION_PASSWORD)).toBe('1:10 2:20 3:30');
      await capture('docker', ['restart', copy!.containerName!]);
      await until('the copy answers again', () => probeDatabaseCredentials(copy!, 30, 1_000), MINUTE);
      expect(await rows(copy!, copyPassword)).toBe('1:10 2:20 3:30 99:990');
      expect(await probeDatabaseCredentials({ ...copy!, passwordEncrypted: production.passwordEncrypted }, 2, 500)).toBe(false);

      // The preview's variable points at the copy.
      const attached = await db.select().from(databaseAttachments).where(eq(databaseAttachments.serviceId, preview!.id));
      expect(attached.map((a) => [a.envAlias, a.databaseId])).toEqual([['MONGO_URL', copy!.id]]);

      // Removed with the preview: the copy's container and volume go, and nothing else.
      expect(await removePreviewDatabaseCopies(db, preview!.id, log)).toBe(1);
      expect(await gone('container', copy!.containerName!)).toBe(true);
      expect(await gone('volume', copy!.volumeName!)).toBe(true);
      expect(await gone('container', production.containerName!)).toBe(false);
      expect(await probeDatabaseCredentials(production, 3, 1_000)).toBe(true);
      console.log(`mongo: production ready in ${readyAfter} ms; the copy made in ${copiedAfter} ms`);
    },
    10 * MINUTE,
  );
});
