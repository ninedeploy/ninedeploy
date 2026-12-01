/**
 * N12, integration: a standby of a NODE's Redis database on real Docker.
 *
 * The agent's own code runs in this process — its typed ops through `runOp`
 * (agent.ts), the registry, the binding by labels, the commands built by
 * name from the catalogue, the password in the environment of its docker
 * client — so everything between the replica's journal (lib/cacheStandby.ts
 * over lib/nodeCacheStandby.ts) and Docker is the real thing on the node's
 * side too: the database started by the node's own start path on its bridge,
 * the replica's volume and container through `docker.volumeCreate` and
 * `docker.runSpec`, the servers asked through `db.standby` `command`, the
 * promotion's steps, and the promoted volume started under the database's
 * name by the node's runtime. Only the sealed transport is replaced (by a
 * function call); it has its own tests.
 *
 * What the work item asks to be proved: the replica is on the database's own
 * bridge with the database's own command and the replication ones; its data
 * is the database's and it refuses writes; a planned promotion loses nothing;
 * the row's volume is switched in the column a node keeps, the other two
 * untouched; and nothing of a node row touches the panel host's Docker
 * through the journal's own hands (the node's hands are the only ones here).
 *
 * Like the other files here: excluded from the default run, gated on
 * RUN_INTEGRATION=1 + Docker.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, type Database, databases, databaseStandbys, type DB, runMigrations, servers, users } from '@ninedeploy/db';
import type { NodeCacheStandbyAgent } from '../../src/lib/nodeCacheStandby.js';

const ENABLED = process.env.RUN_INTEGRATION === '1';
// Generated per run (test-only, never reused) so no credential is hardcoded.
const PASSWORD = `integ-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUG = 'it-rn-cache';
const PRIMARY = `nd-db-${SLUG}`;
const STANDBY = `nd-db-${SLUG}-standby`;
const NETWORK = `nd-dbnet-${SLUG}`;
/** The server answers within it; the replica links within it after its start. */
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-node-cache-standby-'));
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentCapabilities.js', async (original) => ({ ...(await original<typeof import('../../src/lib/agentCapabilities.js')>()), assertNodeCapability: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentClient.js', async (original) => ({
  ...(await original<typeof import('../../src/lib/agentClient.js')>()),
  agentTransportSealed: async () => true,
  agentOp: async (_db: unknown, _id: number, op: string, params: Record<string, unknown>, sink: (line: string) => void, opts?: { tolerateExit?: boolean; timeoutMs?: number }) => baseAgent(op, params, sink, opts),
}));

const { runOp } = await import('../../src/agent.js');
const { capture } = await import('../../src/lib/exec.js');
const { encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { replicaState } = await import('../../src/engine/redisStandby.js');
const { standbyVolumeName } = await import('../../src/engine/standbySpec.js');
const { configureFailover, createStandby, finalizeStandby, promoteStandby, standbyStatus, standbyTick } = await import('../../src/lib/databaseStandby.js');
const { nodeDatabaseRuntime } = await import('../../src/lib/nodeDatabase.js');

let db: DB;
/** The journal's lines, printed when `ND_TEST_LOG` is set (where a run on real Docker stands). */
const log: (line: string) => void = process.env['ND_TEST_LOG'] ? (line) => console.log(new Date().toISOString().slice(11, 19), line) : () => undefined;
const quiet = () => undefined;
const noCap = { assertCapable: async () => undefined };

/** The node's agent, in this process: every op is the agent's own `runOp`, sealed. */
const baseAgent: NodeCacheStandbyAgent = async (op, params, sink, opts) => {
  const lines: string[] = [];
  const exitCode = await runOp(op, params, (line) => { lines.push(line); sink(line); }, { sealed: true, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
  return { exitCode, lines };
};
/** The node's runtime for a node row, with the node's agent in this process. */
const runtime = (row: Database) => nodeDatabaseRuntime(db, row, { agent: (op, params, opts) => baseAgent(op, params, quiet, opts), ...noCap });

const until = async (what: string, check: () => Promise<boolean>, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Timed out: ${what}`);
};

/** How many keys `k:<i>` a server holds (1 to `n`), and what their sum is: the data, in two numbers. From the host, as an operator would. */
const data = (n: number) => `${n} ${(n * (n + 1)) / 2}`;
const cli = (container: string, ...command: string[]) => capture('docker', ['exec', '-e', `REDISCLI_AUTH=${PASSWORD}`, container, 'redis-cli', '--no-raw', ...command], { timeoutMs: 30_000 });
const digest = async (container: string) => String((await cli(container, 'EVAL', "local n, s = 0, 0 for _, k in ipairs(redis.call('KEYS', 'k:*')) do n = n + 1 s = s + tonumber(redis.call('GET', k)) end return n .. ' ' .. s", '0')).trim().replace(/^.|.$/g, ''));
const keys = async (container: string, from: number, to: number): Promise<void> => {
  for (let at = from; at <= to; at += 100) {
    const pairs: string[] = [];
    for (let i = at; i <= Math.min(at + 99, to); i++) pairs.push(`k:${i}`, String(i));
    await cli(container, 'MSET', ...pairs);
  }
};
type Inspected = Record<string, any>;
const inspect = async (container: string): Promise<Inspected> => (JSON.parse(await capture('docker', ['inspect', container], { timeoutMs: 15_000 })) as Inspected[])[0]!;

const rowOf = async () => (await db.query.databases.findFirst({ where: eq(databases.id, 40) }))!;
const standby = (id: number) => db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) });

async function cleanup() {
  for (const name of [PRIMARY, STANDBY]) await capture('docker', ['rm', '-f', '-v', name]).catch(() => undefined);
  const volumes = (await capture('docker', ['volume', 'ls', '-q', '--filter', `name=nd-db-${SLUG}-data`]).catch(() => '')).split('\n').map((l) => l.trim()).filter((l) => l !== '');
  for (const volume of volumes) await capture('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
  await capture('docker', ['network', 'rm', NETWORK]).catch(() => undefined);
}

describe.skipIf(!ENABLED)('a standby of a node’s Redis database (real Docker, the agent in this process)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    // The node's agent, as the panel last heard it: new enough for a standby of these engines.
    await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online', agentVersion: '0.22.0', agentCaps: [], agentCheckedAt: new Date() } as never);
    await cleanup();
    await capture('docker', ['pull', 'redis:8.8']);
  }, 600_000);

  afterAll(async () => {
    await cleanup();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  it(
    'is built on the node’s Docker through the agent, a replica on the database’s own bridge; a promotion with the handover switches the row’s volume and starts it under the database’s name',
    async () => {
      // The row as a node's: its names in the node's columns, the others NULL. Started by the node's own start path.
      await db.insert(databases).values({
        id: 40, ownerUserId: 1, name: SLUG, slug: SLUG, engine: 'redis', status: 'stopped', version: '8.8', serverId: 3,
        containerName: null, volumeName: null, nodeContainerName: PRIMARY, nodeVolumeName: `nd-db-${SLUG}-data`, passwordEncrypted: encryptSecret(PASSWORD),
      } as never);
      await runtime(await rowOf()).start(log);
      await db.update(databases).set({ status: 'running' }).where(eq(databases.id, 40));
      const d = await rowOf();
      await until('the database answers its probe', () => runtime(d).probeCredentials(5, 1_000), MINUTE);
      await keys(PRIMARY, 1, 800);
      expect(Object.keys((await inspect(PRIMARY)).NetworkSettings.Networks)).toEqual([NETWORK]);

      // Built: the journal's hands are the node's, and every step is an op of the agent in this process.
      const s = await createStandby(db, d, 1, log);
      expect(s).toMatchObject({ status: 'building', phase: 'start', containerName: STANDBY, volumeName: standbyVolumeName(SLUG, s.id), baseBackup: '' });
      await until(`standby #${s.id} is ready`, async () => {
        const row = await standby(s.id);
        if (row?.status === 'failed') throw new Error(`standby #${s.id} failed: ${row.error}`);
        return row?.status === 'ready';
      }, 3 * MINUTE);
      const ready = (await standby(s.id))!;
      expect(ready).toMatchObject({ status: 'ready', volumeName: standbyVolumeName(SLUG, s.id), lagBytes: 0, streaming: true, baseBackup: '' });
      // The replica's container, as the node started it: on the database's own bridge alone, its own volume at the data path, the database's command and the replication ones, labelled.
      const c = await inspect(STANDBY);
      expect(Object.keys(c.NetworkSettings.Networks)).toEqual([NETWORK]);
      expect(c.Config.Labels).toMatchObject({
        'ninedeploy.managed': 'database', 'ninedeploy.database.id': '40', 'ninedeploy.database.slug': SLUG, 'ninedeploy.database.standby': String(s.id), 'ninedeploy.database.volume': ready.volumeName, 'ninedeploy.database.container': STANDBY,
      });
      expect(c.Config.Cmd).toEqual(['--requirepass', PASSWORD, '--replicaof', PRIMARY, '6379', '--masterauth', PASSWORD]);
      expect(c.Mounts.map((m) => `${m.Name}=${m.Destination}${m.RW ? '' : ' (ro)'}`)).toEqual([`${ready.volumeName}=/data`]);
      expect((await replicaState('redis', STANDBY, PASSWORD))).toMatchObject({ role: 'slave', linked: true, syncing: false });
      expect(await digest(STANDBY)).toBe(data(800));
      expect((await cli(STANDBY, 'SET', 'never-written', '1')).trim()).toMatch(/^\(error\) READONLY You can't write against a read only replica\.$/);
      // A write is on it within seconds.
      // Outside the counted keys: the last write before the handover, not yet saved anywhere.
      await cli(PRIMARY, 'SET', 'last:write', '1');
      await until('the write is on the replica', async () => (await cli(STANDBY, 'GET', 'last:write')).trim() === '"1"', 15_000);

      // Synchronous replication, through the agent: the catalogue's commands by name. On, the database refuses a write with the replica away (measured on the image: at once);
      // the pass finds the standby not linked and lifts it; linked again, the pass sets it again.
      const setting = async () => (await cli(PRIMARY, 'CONFIG', 'GET', 'min-replicas-to-write')).trim();
      await configureFailover(db, d, 1, { synchronous: true }, log);
      expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "1"');
      expect((await cli(PRIMARY, 'SET', 'sync:write', '1')).trim()).toBe('OK');
      await capture('docker', ['stop', STANDBY]);
      expect((await cli(PRIMARY, 'SET', 'refused', '1')).trim()).toMatch(/^\(error\) NOREPLICAS Not enough good replicas to write\.$/);
      await standbyTick(db, log);
      expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
      expect((await cli(PRIMARY, 'SET', 'refused', '1')).trim()).toBe('OK');
      await capture('docker', ['start', STANDBY]);
      await until(
        'the database refuses writes without its replica again',
        async () => {
          await standbyTick(db, log);
          return (await setting()) === '1) "min-replicas-to-write"\n2) "1"';
        },
        MINUTE,
      );
      expect((await cli(STANDBY, 'GET', 'refused')).trim()).toBe('"1"');

      // A promotion with the handover: the writes held, the replica caught up, the database's container removed, the replica promoted and saved, the row switched, the volume started under the database's name.
      await promoteStandby(db, d, { handover: 'planned' }, 1, log);
      await until(`standby #${s.id} is promoted`, async () => {
        const row = await standby(s.id);
        if (row?.status === 'failed') throw new Error(`standby #${s.id} failed: ${row.error}`);
        return row?.status === 'promoted' && row.phase === null;
      }, 3 * MINUTE);
      const after = await rowOf();
      // The column a node keeps, and only it.
      expect(after).toMatchObject({ nodeVolumeName: ready.volumeName, nodeContainerName: PRIMARY, containerName: null, volumeName: null, status: 'running' });
      expect(await standby(s.id)).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: `nd-db-${SLUG}-data`, phase: null, error: null });
      expect((await standbyStatus(db, after)).previous).toMatchObject({ volumeName: `nd-db-${SLUG}-data`, automatic: false });
      // The database answers under its own name: the promoted volume, on its bridge, a master with everything, taking writes.
      const p = await inspect(PRIMARY);
      expect(p.Mounts.map((m) => m.Name)).toEqual([ready.volumeName]);
      expect(Object.keys(p.NetworkSettings.Networks)).toEqual([NETWORK]);
      expect((await replicaState('redis', PRIMARY, PASSWORD))?.role).toBe('master');
      expect(await digest(PRIMARY)).toBe(data(800));
      expect((await cli(PRIMARY, 'GET', 'last:write')).trim()).toBe('"1"');
      expect((await cli(PRIMARY, 'SET', 'after:write', '1')).trim()).toBe('OK');
      // The new container has no setting of synchronous replication: it lived in the old one's memory.
      expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
      await expect(capture('docker', ['inspect', STANDBY])).rejects.toThrow(/No such object/i);
      expect(await runtime(after).probeCredentials(10, 1_000)).toBe(true);

      // The previous volume is deleted where it is, on the node, through the agent.
      await finalizeStandby(db, after, 1, log);
      await expect(capture('docker', ['volume', 'inspect', `nd-db-${SLUG}-data`])).rejects.toThrow(/no such volume/i);
      expect((await capture('docker', ['volume', 'inspect', ready.volumeName, '--format', '{{.Name}}'])).trim()).toBe(ready.volumeName);
    },
    300_000,
  );
});
