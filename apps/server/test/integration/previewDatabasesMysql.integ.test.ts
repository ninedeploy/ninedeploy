/**
 * N13, integration: a pull request preview's copy of a MySQL or MariaDB
 * database on real Docker, through the real engine and the real preview flow
 * (lib/previewDatabases.ts with its default hands).
 *
 * What the work item asks to be proved, per engine: the preview's copy holds
 * production's data and its own credentials; production's credentials fail on
 * the copy and the copy's fail in production; what production has beside the
 * application database (an extra account, an extra database) is not on the
 * copy; the copy never comes from the backup (whose dump is the server whole,
 * accounts among it), even when one exists; and removing the preview removes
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
const SLUGS = { mysql: 'it-pc-mysql', mariadb: 'it-pc-mariadb' } as const;
type Engine = keyof typeof SLUGS;
/** The server answers within it after its start (MariaDB's first start is the slower one: measured 48 s). */
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-preview-copy-'));
// The panel creates its backups directory at boot; a backup and the preview's temporary dump are written there.
mkdirSync(path.join(tmp, 'backups'), { recursive: true });
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { capture } = await import('../../src/lib/exec.js');
const { decrypt, encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { backupDatabase, probeDatabaseCredentials, startDatabase } = await import('../../src/engine/database.js');
const { dbCommandEnv, mysqlCommand } = await import('../../src/lib/databaseCommands.js');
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

/** Statements through the client, the password in the option file the panel's builder writes; the tuples only. */
const sql = async (container: string, engine: Engine, password: string, statements: string, database: string | null = 'app'): Promise<string> => {
  const command = mysqlCommand(container, engine === 'mysql' ? 'mysql' : 'mariadb', password, ['-uroot', '--batch', '--skip-column-names', ...(database === null ? [] : [database])]);
  // `-i`: the statements travel on stdin (the panel's own calls put them in the argv, or read a file inside the container).
  return (await capture('docker', ['exec', '-i', ...command.argv.slice(1)], { ...dbCommandEnv(command), timeoutMs: 60_000 }, Buffer.from(statements))).trim();
};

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

describe.skipIf(!ENABLED)('a preview copy of a MySQL or MariaDB database (real Docker)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    for (const slug of Object.values(SLUGS)) await cleanup(slug);
  }, 300_000);

  afterAll(async () => {
    for (const slug of Object.values(SLUGS)) await cleanup(slug);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  for (const engine of ['mysql', 'mariadb'] as const) {
    it(
      `${engine}: the copy holds the data and its own credentials, production's fail on it and its in production, and it is removed with the preview`,
      async () => {
        const slug = SLUGS[engine];
        // Production: started by the engine as the panel starts it, with rows, an extra account and an extra database.
        const [row] = await db
          .insert(databases)
          .values({
            ownerUserId: 1, name: slug, slug, engine, status: 'running', containerName: `nd-db-${slug}`, volumeName: `nd-db-${slug}-data`,
            username: 'root', dbName: 'app', passwordEncrypted: encryptSecret(PRODUCTION_PASSWORD),
          } as never)
          .returning();
        const production = row!;
        const started = Date.now();
        await startDatabase(production, log);
        await until('production accepts its credentials', () => probeDatabaseCredentials(production, 3, 1_000), 3 * MINUTE);
        const readyAfter = Date.now() - started;
        await sql(production.containerName!, engine, PRODUCTION_PASSWORD, "CREATE TABLE orders (id int primary key, n int); INSERT INTO orders VALUES (1,10),(2,20),(3,30); CREATE USER 'reporter'@'%' IDENTIFIED BY 'reporter-secret'; GRANT SELECT ON app.* TO 'reporter'@'%'; CREATE DATABASE side; CREATE TABLE side.t (x int); INSERT INTO side.t VALUES (1);");
        expect(await sql(production.containerName!, engine, PRODUCTION_PASSWORD, 'SELECT count(*), sum(n) FROM app.orders')).toBe('3\t60');

        // A completed backup of production exists: the copy must not come from it.
        const dump = path.join(tmp, 'backups', `${slug}-backup.dump`);
        await backupDatabase(production, dump, log);
        await db.insert(backups).values({ databaseId: production.id, scope: 'db', status: 'completed', path: dump } as never);

        // The parent service with the setting on, its preview, and the attachment.
        const [parent] = await db.insert(services).values({ id: engine === 'mysql' ? 1 : 3, name: `web-${engine}`, slug: `web-${engine}`, type: 'docker', branch: 'main', ownerUserId: 1, previewDatabaseCopy: true } as never).returning();
        const [preview] = await db
          .insert(services)
          .values({ id: engine === 'mysql' ? 2 : 4, name: `web-${engine}-pr-7`, slug: `web-${engine}-pr-7`, type: 'docker', branch: 'feat', ownerUserId: 1, isEphemeralPreview: true, previewParentServiceId: parent!.id, prNumber: 7 } as never)
          .returning();
        await db.insert(databaseAttachments).values({ serviceId: parent!.id, databaseId: production.id, envAlias: 'DATABASE_URL' });

        // The copy, through the real flow and the real engine.
        const lines: string[] = [];
        const copying = Date.now();
        expect(await ensurePreviewDatabaseCopies(db, preview!, (line) => lines.push(line))).toBe(1);
        const copiedAfter = Date.now() - copying;
        const copy = await db.query.databases.findFirst({ where: eq(databases.previewServiceId, preview!.id) });
        expect(copy).toMatchObject({ engine, status: 'running', previewCopyOf: production.id, username: 'root', dbName: 'app', internalPort: 3306 });
        expect(copy!.passwordEncrypted).not.toBe(production.passwordEncrypted);
        expect(lines.some((line) => line.includes(`Preview database: ${slug}: its backup would carry the server's accounts into the copy`))).toBe(true);
        expect(lines.some((line) => line.includes(`copied to ${copy!.name} from a dump of the application database taken now`))).toBe(true);
        expect(lines.some((line) => line.includes('from backup #'))).toBe(false);

        // The data is on the copy; what production has beside the application database is not.
        const copyPassword = decrypt(copy!.passwordEncrypted);
        expect(await sql(copy!.containerName!, engine, copyPassword, 'SELECT count(*), sum(n) FROM app.orders')).toBe('3\t60');
        expect(await sql(copy!.containerName!, engine, copyPassword, "SELECT count(*) FROM mysql.user WHERE user = 'reporter'", null)).toBe('0');
        expect(await sql(production.containerName!, engine, PRODUCTION_PASSWORD, "SELECT count(*) FROM mysql.user WHERE user = 'reporter'", null)).toBe('1');
        expect(await sql(copy!.containerName!, engine, copyPassword, "SHOW DATABASES LIKE 'side'", null)).toBe('');

        // Credentials: the copy's work on the copy and nowhere else; production's work on production and nowhere else.
        expect(await probeDatabaseCredentials(copy!, 3, 500)).toBe(true);
        expect(await probeDatabaseCredentials({ ...copy!, passwordEncrypted: production.passwordEncrypted }, 3, 500)).toBe(false);
        expect(await probeDatabaseCredentials({ ...production, passwordEncrypted: copy!.passwordEncrypted }, 3, 500)).toBe(false);
        expect(await probeDatabaseCredentials(production, 3, 500)).toBe(true);
        // The extra account of production is refused on the copy.
        await expect(sql(copy!.containerName!, engine, 'reporter-secret', 'SELECT 1')).rejects.toThrow();

        // A write on the copy stays on the copy; the copy's credentials survive its restart (its grant tables are its own).
        await sql(copy!.containerName!, engine, copyPassword, 'INSERT INTO orders VALUES (99, 990)');
        expect(await sql(production.containerName!, engine, PRODUCTION_PASSWORD, 'SELECT count(*) FROM app.orders')).toBe('3');
        await capture('docker', ['restart', copy!.containerName!]);
        await until('the copy answers again', () => probeDatabaseCredentials(copy!, 30, 1_000), MINUTE);
        expect(await sql(copy!.containerName!, engine, copyPassword, 'SELECT count(*) FROM app.orders')).toBe('4');
        expect(await probeDatabaseCredentials({ ...copy!, passwordEncrypted: production.passwordEncrypted }, 2, 500)).toBe(false);

        // The preview's variable points at the copy.
        const attached = await db.select().from(databaseAttachments).where(eq(databaseAttachments.serviceId, preview!.id));
        expect(attached.map((a) => [a.envAlias, a.databaseId])).toEqual([['DATABASE_URL', copy!.id]]);

        // Removed with the preview: the copy's container and volume go, and nothing else.
        expect(await removePreviewDatabaseCopies(db, preview!.id, log)).toBe(1);
        expect(await gone('container', copy!.containerName!)).toBe(true);
        expect(await gone('volume', copy!.volumeName!)).toBe(true);
        expect(await gone('container', production.containerName!)).toBe(false);
        expect(await probeDatabaseCredentials(production, 3, 1_000)).toBe(true);
        console.log(`${engine}: production ready in ${readyAfter} ms; the copy made in ${copiedAfter} ms`);
      },
      10 * MINUTE,
    );
  }
});
