/**
 * N13, integration: a pull request preview's copy of a database that runs on
 * a NODE, on real Docker, with the node's agent in this process.
 *
 * The agent's own code runs here — its typed ops through `runOp` (agent.ts),
 * the registry, the capability ping, the dump kind's `prepare` — so the node
 * database is started by the node's own start path on its bridge, its
 * readiness is the node's probe (`db.exec`), and its dump crosses as the
 * agent's stream makes it (the file inside the container, `cat`), encrypted
 * on the panel's side as every backup is. Only the sealed transport is
 * replaced (by a function call); it has its own tests. The copy is made on
 * the panel host, where previews run, by the real preview flow with its
 * default hands.
 *
 * What the work item asks to be proved: a MySQL database on a node is copied
 * from its application database alone (the agent's `scope: 'application'`),
 * with the copy's own credentials and none of production's accounts; a
 * PostgreSQL and a MongoDB database on a node are copied from a dump taken
 * now, and a PostgreSQL one from its backup too; the node is asked for what
 * the copy needs (an agent without `db.dump.scope` is named in the log and
 * the MySQL database is left out, while the PostgreSQL one is still copied);
 * and removing the preview removes the copy alone, the node's database
 * staying.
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
import { backups, createDb, type Database, databaseAttachments, databases, type DB, runMigrations, servers, services, users } from '@ninedeploy/db';
import { MULTI_NODE_CAPABILITIES } from '@ninedeploy/schemas';
import type { AgentStreamHandle, AgentStreamKind } from '../../src/lib/agentStream.js';

const ENABLED = process.env.RUN_INTEGRATION === '1';
// Generated per run (test-only, never reused) so no credential is hardcoded.
const PASSWORD = `integ-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUGS = { mysql: 'it-pn-mysql', postgres: 'it-pn-pg', mongo: 'it-pn-mongo' } as const;
const ALIASES = { mysql: 'MYSQL_URL', postgres: 'DATABASE_URL', mongo: 'MONGO_URL' } as const;
type Engine = keyof typeof SLUGS;
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-preview-copy-node-'));
// The panel creates its backups directory at boot; the dump the node streams lands there.
mkdirSync(path.join(tmp, 'backups'), { recursive: true });
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
/** What the panel's caller answers for `agent.ping`: nothing, the agent's own answer; a line, that one (an older agent). */
const ping = vi.hoisted(() => ({ old: null as string | null }));
vi.mock('../../src/lib/agentClient.js', async (original) => ({
  ...(await original<typeof import('../../src/lib/agentClient.js')>()),
  agentTransportSealed: async () => true,
  agentOp: async (_db: unknown, _id: number, op: string, params: Record<string, unknown>, sink: (line: string) => void, opts?: { tolerateExit?: boolean; timeoutMs?: number }) => {
    if (op === 'agent.ping' && ping.old !== null) {
      sink(ping.old);
      return { exitCode: 0, lines: [ping.old] };
    }
    return baseAgent(op, params, sink, opts);
  },
}));
vi.mock('../../src/lib/agentStream.js', async (original) => ({
  ...(await original<typeof import('../../src/lib/agentStream.js')>()),
  openAgentStream: async (_db: DB, _serverId: number, kind: AgentStreamKind, params: Record<string, unknown>) => inProcessStream(kind, params),
}));

const { runOp } = await import('../../src/agent.js');
const { dbDumpKind } = await import('../../src/agentOps/databases.js');
const { resetNodeCapabilityCache } = await import('../../src/lib/agentCapabilities.js');
const { capture } = await import('../../src/lib/exec.js');
const { decrypt, encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { dbCommandEnv, mongoshCommand, mysqlCommand } = await import('../../src/lib/databaseCommands.js');
const { probeDatabaseCredentials } = await import('../../src/engine/database.js');
const { nodeDatabaseRuntime } = await import('../../src/lib/nodeDatabase.js');
const { ensurePreviewDatabaseCopies, removePreviewDatabaseCopies } = await import('../../src/lib/previewDatabases.js');

let db: DB;
/** The journal's lines, printed when `ND_TEST_LOG` is set. */
const log: (line: string) => void = process.env['ND_TEST_LOG'] ? (line) => console.log(new Date().toISOString().slice(11, 19), line) : () => undefined;

/** The node's agent, in this process: every op is the agent's own `runOp`, sealed. */
const baseAgent = async (op: string, params: Record<string, unknown>, sink: (line: string) => void, opts?: { tolerateExit?: boolean; timeoutMs?: number }) => {
  const lines: string[] = [];
  const exitCode = await runOp(op, params, (line) => { lines.push(line); sink(line); }, { sealed: true, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
  return { exitCode, lines };
};
/** The sealed stream channel, in this process: the panel's side calls the agent's dump kind directly. */
const inProcessStream = async (kind: AgentStreamKind, params: Record<string, unknown>): Promise<AgentStreamHandle> => {
  if (kind !== 'db.dump') throw new Error(`this test opens no ${kind} stream`);
  const prepared = await dbDumpKind.prepare(params, { maxBytes: 64 * 1024 * 1024 });
  if (prepared.direction !== 'agent-to-panel') throw new Error('db.dump answered the wrong direction');
  const source = await prepared.start();
  return { kind, direction: 'agent-to-panel', readable: source.stream, done: source.done.then((result) => ({ bytes: 0, sha256: '', result })), abort: () => source.abort() };
};

const until = async (what: string, check: () => Promise<boolean>, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Timed out: ${what}`);
};

/** Statements through the MySQL client of a container of this host (the node is this host), the password in the option file the panel's builder writes. */
const sql = async (container: string, password: string, statements: string, database: string | null = 'app'): Promise<string> => {
  const command = mysqlCommand(container, 'mysql', password, ['-uroot', '--batch', '--skip-column-names', ...(database === null ? [] : [database])]);
  return (await capture('docker', ['exec', '-i', ...command.argv.slice(1)], { ...dbCommandEnv(command), timeoutMs: 60_000 }, Buffer.from(statements))).trim();
};
const psql = async (container: string, password: string, statement: string): Promise<string> =>
  (await capture('docker', ['exec', '-e', 'PGPASSWORD', container, 'psql', '-U', 'nine', '-d', 'app', '-tAc', statement], { env: { PGPASSWORD: password }, timeoutMs: 60_000 })).trim();
/** A mongosh expression as the managed root user, through the panel's own builder. */
const sh = async (container: string, password: string, expression: string): Promise<string> => {
  const command = mongoshCommand(container, password, expression);
  return (await capture('docker', command.argv, { ...dbCommandEnv(command), timeoutMs: 60_000 })).trim();
};

async function cleanup(slug: string) {
  // Everything that carries the slug: the node's database, its bridge, and whatever a test left of a copy on the panel host.
  const listed = async (what: 'ps' | 'volume') => (await capture('docker', what === 'ps' ? ['ps', '-aq', '--filter', `name=nd-db-${slug}`] : ['volume', 'ls', '-q', '--filter', `name=nd-db-${slug}`]).catch(() => '')).trim();
  const containers = await listed('ps');
  if (containers) await capture('docker', ['rm', '-f', '-v', ...containers.split('\n')]).catch(() => undefined);
  await capture('docker', ['network', 'rm', `nd-dbnet-${slug}`]).catch(() => undefined);
  const volumes = await listed('volume');
  if (volumes) await capture('docker', ['volume', 'rm', '-f', ...volumes.split('\n')]).catch(() => undefined);
}
const gone = async (what: 'container' | 'volume', name: string): Promise<boolean> =>
  (await capture('docker', [what === 'container' ? 'ps' : 'volume', '-aq', '--filter', `name=^${name}$`]).catch(() => '')).trim() === '';

/** A database row on node #3, started by the node's own path, waited for by the node's own probe. */
async function nodeDatabase(engine: Engine): Promise<Database> {
  const slug = SLUGS[engine];
  const [row] = await db
    .insert(databases)
    .values({
      ownerUserId: 1, name: slug, slug, engine, status: 'running', serverId: 3,
      containerName: null, volumeName: null, internalHost: `nd-db-${slug}`,
      passwordEncrypted: encryptSecret(PASSWORD), username: engine === 'mysql' ? 'root' : 'nine', dbName: engine === 'mongo' ? null : 'app',
    } as never)
    .returning();
  const runtime = nodeDatabaseRuntime(db, row!);
  const started = Date.now();
  await runtime.start(log);
  await until(`${slug} accepts its credentials`, () => runtime.probeCredentials(3, 1_000), 3 * MINUTE);
  console.log(`${engine} on the node: ready in ${Date.now() - started} ms`);
  return row!;
}

let nextService = 1;
/** The parent service with the setting on, a preview of it, and the attachment; returns the preview. */
async function previewOf(production: Database, engine: Engine, pr: number): Promise<Database> {
  const parentId = nextService++;
  const [parent] = await db.insert(services).values({ id: parentId, name: `web-node-${parentId}`, slug: `web-node-${parentId}`, type: 'docker', branch: 'main', ownerUserId: 1, previewDatabaseCopy: true } as never).returning();
  const [preview] = await db
    .insert(services)
    .values({ id: nextService++, name: `web-node-${parentId}-pr-${pr}`, slug: `web-node-${parentId}-pr-${pr}`, type: 'docker', branch: 'feat', ownerUserId: 1, isEphemeralPreview: true, previewParentServiceId: parent!.id, prNumber: pr } as never)
    .returning();
  await db.insert(databaseAttachments).values({ serviceId: parent!.id, databaseId: production.id, envAlias: ALIASES[engine] });
  return preview!;
}

/** The copy, through the real flow with its default hands; the journal's lines. */
async function copyFor(preview: Database, production: Database): Promise<{ copy: Database; lines: string[]; ms: number }> {
  const lines: string[] = [];
  const copying = Date.now();
  expect(await ensurePreviewDatabaseCopies(db, preview, (line) => lines.push(line))).toBe(1);
  const copy = await db.query.databases.findFirst({ where: eq(databases.previewServiceId, preview.id) });
  expect(copy).toMatchObject({ engine: production.engine, status: 'running', serverId: null, previewCopyOf: production.id });
  // The copy is the panel host's, a database of its own.
  expect(copy!.containerName).toMatch(new RegExp(`^nd-db-${SLUGS[production.engine as Engine]}-pr\\d+-[a-z0-9]+$`));
  expect(copy!.passwordEncrypted).not.toBe(production.passwordEncrypted);
  return { copy: copy!, lines, ms: Date.now() - copying };
}

describe.skipIf(!ENABLED)('a preview copy of a database that runs on a node (real Docker, the agent in this process)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online', agentVersion: '0.21.1', agentCaps: [], agentCheckedAt: new Date() } as never);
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

  it(
    'mysql on a node: the application database alone crosses, the copy keeps its own credentials and none of production\'s accounts; an agent without db.dump.scope is named and the database left out',
    async () => {
      const production = await nodeDatabase('mysql');
      const node = `nd-db-${SLUGS.mysql}`;
      await sql(node, PASSWORD, "CREATE TABLE orders (id int primary key, n int); INSERT INTO orders VALUES (1,10),(2,20),(3,30); CREATE USER 'reporter'@'%' IDENTIFIED BY 'reporter-secret'; GRANT SELECT ON app.* TO 'reporter'@'%'");
      expect(await sql(node, PASSWORD, 'SELECT count(*), sum(n) FROM app.orders')).toBe('3\t60');

      // No backup exists: the copy comes from a dump the node takes now, of the application database alone.
      const { copy, lines, ms } = await copyFor(await previewOf(production, 'mysql', 7), production);
      const copyPassword = decrypt(copy.passwordEncrypted);
      console.log(`mysql: the copy made in ${ms} ms`);
      expect(lines).toContain(`Preview database: ${SLUGS.mysql}: its backup would carry the server's accounts into the copy, so the copy comes from a dump of its application database taken now on node #3`);
      expect(lines).toContain(`Preview database: ${SLUGS.mysql} copied to ${copy.name} from a dump of the application database taken now on node #3 (the backup holds the server\u2019s accounts); the preview's MYSQL_URL points at the copy`);
      // The rows are on the copy; production's extra account is not.
      expect(await sql(copy.containerName!, copyPassword, 'SELECT count(*), sum(n) FROM app.orders')).toBe('3\t60');
      expect(await sql(copy.containerName!, copyPassword, "SELECT count(*) FROM mysql.user WHERE user = 'reporter'", null)).toBe('0');
      expect(await sql(node, PASSWORD, "SELECT count(*) FROM mysql.user WHERE user = 'reporter'", null)).toBe('1');
      // Credentials: each side's work on its own side and nowhere else.
      expect(await probeDatabaseCredentials(copy, 3, 500)).toBe(true);
      expect(await probeDatabaseCredentials({ ...copy, passwordEncrypted: production.passwordEncrypted }, 3, 500)).toBe(false);
      await expect(sql(node, copyPassword, 'SELECT 1')).rejects.toThrow();
      // A write on the copy stays there.
      await sql(copy.containerName!, copyPassword, 'INSERT INTO orders VALUES (99, 990)');
      expect(await sql(node, PASSWORD, 'SELECT count(*) FROM app.orders')).toBe('3');

      // An agent without `db.dump.scope`: the node is asked, the answer names it, nothing is dumped and the preview gets no variable.
      ping.old = `ND-AGENT ${JSON.stringify({ version: '0.21.1', caps: MULTI_NODE_CAPABILITIES.filter((cap) => cap !== 'db.dump.scope') })}`;
      resetNodeCapabilityCache();
      const old = await previewOf(production, 'mysql', 8);
      const refused: string[] = [];
      expect(await ensurePreviewDatabaseCopies(db, old, (line) => refused.push(line))).toBe(0);
      expect(await db.query.databases.findFirst({ where: eq(databases.previewServiceId, old.id) })).toBeUndefined();
      expect(refused).toEqual([
        `Preview database: ${SLUGS.mysql} is not copied (The agent on node "edge-1" (#3) (version 0.21.1) cannot copy its mysql database for a pull request preview. Update the node agent to v0.22.0 or newer (re-run the node's bootstrap from the Servers page, or pull and restart the matching ninedeploy agent image on the node).); the preview gets no MYSQL_URL`,
      ]);
      expect(await db.select().from(databaseAttachments).where(eq(databaseAttachments.serviceId, old.id))).toEqual([]);
      ping.old = null;
      resetNodeCapabilityCache();
    },
    10 * MINUTE,
  );

  it(
    'postgres on a node: copied from a dump taken now, and from its backup; still copied with an agent that lacks db.dump.scope',
    async () => {
      const production = await nodeDatabase('postgres');
      const node = `nd-db-${SLUGS.postgres}`;
      await psql(node, PASSWORD, 'CREATE TABLE orders (id int primary key, n int); INSERT INTO orders VALUES (1,10),(2,20),(3,30)');
      const first = await copyFor(await previewOf(production, 'postgres', 7), production);
      console.log(`postgres: the copy made in ${first.ms} ms`);
      expect(first.lines).toContain(`Preview database: ${SLUGS.postgres} has no backup yet; taking a dump of it now`);
      expect(first.lines).toContain(`Preview database: ${SLUGS.postgres} copied to ${first.copy.name} from a dump taken now on node #3; the preview's DATABASE_URL points at the copy`);
      expect(await psql(first.copy.containerName!, decrypt(first.copy.passwordEncrypted), 'SELECT count(*), sum(n) FROM orders')).toBe('3|60');
      expect(await probeDatabaseCredentials(first.copy, 3, 500)).toBe(true);

      // A backup the node streamed before: the next copy comes from it.
      const file = path.join(tmp, 'backups', `${SLUGS.postgres}-backup.dump`);
      await nodeDatabaseRuntime(db, production).backup(file, log);
      const [backup] = await db.insert(backups).values({ databaseId: production.id, scope: 'db', status: 'completed', path: file } as never).returning();
      const second = await copyFor(await previewOf(production, 'postgres', 8), production);
      expect(second.lines.some((line) => line.startsWith(`Preview database: ${SLUGS.postgres} copied to ${second.copy.name} from backup #${backup!.id} of `))).toBe(true);
      expect(await psql(second.copy.containerName!, decrypt(second.copy.passwordEncrypted), 'SELECT count(*), sum(n) FROM orders')).toBe('3|60');

      // The scope is a MySQL thing: an agent without `db.dump.scope` still gives a PostgreSQL copy.
      ping.old = `ND-AGENT ${JSON.stringify({ version: '0.21.1', caps: MULTI_NODE_CAPABILITIES.filter((cap) => cap !== 'db.dump.scope') })}`;
      resetNodeCapabilityCache();
      const third = await copyFor(await previewOf(production, 'postgres', 9), production);
      expect(await psql(third.copy.containerName!, decrypt(third.copy.passwordEncrypted), 'SELECT count(*) FROM orders')).toBe('3');
      ping.old = null;
      resetNodeCapabilityCache();
    },
    10 * MINUTE,
  );

  it(
    'mongo on a node: whole, with the server\'s own databases left out; removing the preview removes the copy and nothing of the node',
    async () => {
      const production = await nodeDatabase('mongo');
      const node = `nd-db-${SLUGS.mongo}`;
      await sh(
        node,
        PASSWORD,
        "(db.getSiblingDB('app').orders.insertMany([{_id:1,n:10},{_id:2,n:20}]), db.getSiblingDB('app').createUser({user:'reporter', pwd:'reporter-secret', roles:[{role:'read', db:'app'}]}), db.getSiblingDB('side').t.insertOne({x:1}), 'ok')",
      );
      const preview = await previewOf(production, 'mongo', 7);
      const { copy, lines, ms } = await copyFor(preview, production);
      console.log(`mongo: the copy made in ${ms} ms`);
      const copyPassword = decrypt(copy.passwordEncrypted);
      expect(lines).toContain(`Preview database: ${SLUGS.mongo} copied to ${copy.name} from a dump taken now on node #3; the server\u2019s accounts and open sessions are left out; the preview's MONGO_URL points at the copy`);
      expect(await sh(copy.containerName!, copyPassword, 'db.getSiblingDB("app").orders.find().sort({_id:1}).toArray().map(x => x._id + ":" + x.n).join(" ")')).toBe('1:10 2:20');
      expect(await sh(copy.containerName!, copyPassword, 'String(db.getSiblingDB("side").t.countDocuments())')).toBe('1');
      expect(await sh(copy.containerName!, copyPassword, 'db.getSiblingDB("admin").getUsers().users.map(u => u.user).join(",")')).toBe('nine');
      expect(await sh(node, PASSWORD, 'db.getSiblingDB("app").getUsers().users.map(u => u.user).join(",")')).toBe('reporter');
      expect(await probeDatabaseCredentials(copy, 3, 500)).toBe(true);
      expect(await probeDatabaseCredentials({ ...copy, passwordEncrypted: production.passwordEncrypted }, 3, 500)).toBe(false);

      // Removed with the preview: the copy's container and volume on the panel host go; the node's database stays.
      expect(await removePreviewDatabaseCopies(db, preview.id, log)).toBe(1);
      expect(await gone('container', copy.containerName!)).toBe(true);
      expect(await gone('volume', copy.volumeName!)).toBe(true);
      expect(await gone('container', node)).toBe(false);
      expect(await nodeDatabaseRuntime(db, production).probeCredentials(3, 1_000)).toBe(true);
    },
    10 * MINUTE,
  );
});
