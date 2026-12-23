/**
 * N12: the standby journal (lib/databaseStandby.ts) for a database on a NODE.
 * Real migrated SQLite; the real node hands (lib/nodeDatabaseStandby.ts) and
 * the real node runtime (lib/nodeDatabase.ts); only the agent is a fake, and
 * it is asked for `db.standby` actions and statement NAMES — a request that
 * would carry SQL has nowhere to go here. The panel host's own Docker throws
 * in this file: nothing about a node row may touch it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, databases, databaseStandbys, servers, users, type Database, type DB } from '@ninedeploy/db';

const h = vi.hoisted(() => ({
  /** What the panel asked the node, in order, in words a reader can check. */
  trace: [] as string[],
  containers: new Map<string, { status: string; restartCount: number; startedAt: string; answers: boolean; inRecovery: boolean; replay: string | null; streams: boolean }>(),
  volumes: new Map<string, Record<string, string>>(),
  /** The node cannot be reached at all. */
  unreachable: false,
  /** The node answers, but its Docker cannot say. */
  dockerDown: false,
  /** The agent is too old for `db.standby`. */
  outdated: false,
  baseBackups: 0,
  /** Whether the primary's `pg_hba.conf` has the rule already (the agent says `added` once, `present` after). */
  rule: false,
  /** The agent cannot add the rule. */
  ruleFails: false,
  /** The agent's rewind of the previous volume fails. */
  rewindFails: false,
}));

vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentCapabilities.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agentCapabilities.js')>()),
  assertNodeCapability: vi.fn(async () => {
    if (h.outdated) throw new HttpError(422, 'node_agent_outdated', 'The agent on node "edge-1" (version 0.20.4) cannot build a standby replica of a database. Update the node agent to v0.21.0 or newer.');
  }),
}));
vi.mock('../../src/lib/agentClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agentClient.js')>()),
  agentTransportSealed: async () => true,
  agentOp: async (_db: unknown, _id: number, op: string, params: Record<string, unknown>, _sink: unknown, opts?: { tolerateExit?: boolean }) => fakeAgent(op, params, opts),
}));

// The panel host must never be touched for a node database.
const forbidden = (what: string) => () => {
  throw new Error(`local docker must not run: ${what}`);
};
vi.mock('../../src/lib/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/exec.js')>()),
  run: async (cmd: string, args: string[]) => forbidden(`${cmd} ${args.join(' ')}`)(),
  capture: async (cmd: string, args: string[]) => forbidden(`${cmd} ${args.join(' ')}`)(),
}));

import { HttpError } from '../../src/lib/errors.js';
import { encrypt } from '../../src/lib/crypto.js';
import { ENGINES } from '../../src/engine/database.js';
import { configureFailover, createStandby, discardStandby, finalizeStandby, liveStandby, promoteStandby, recoverInterruptedStandbys, removeStandby, rewindStandby, standbyDepsFor, standbyStatus, standbyTick } from '../../src/lib/databaseStandby.js';
import { nodeDatabaseStandbyDeps } from '../../src/lib/nodeDatabaseStandby.js';
import { nodeArchiveOf, nodePitrTarget } from '../../src/lib/nodePitrContract.js';

type Container = { status: string; restartCount: number; startedAt: string; answers: boolean; inRecovery: boolean; replay: string | null; streams: boolean; /** What the server holds for `synchronous_standby_names`. */ sync: boolean };
const primary = (): Container => ({ status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00Z', answers: true, inRecovery: false, replay: null, streams: false, sync: false });
const standbyContainer = (streams: boolean): Container => ({ status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00Z', answers: true, inRecovery: true, replay: null, streams, sync: false });

type Opts = { tolerateExit?: boolean };
type Reply = { exitCode: number; lines: string[] };
type Answer = (exitCode: number, lines?: string[]) => Reply;

/** The fake node's agent: it knows ops, actions and statement names, nothing else. */
async function fakeAgent(op: string, params: Record<string, unknown>, opts?: Opts): Promise<Reply> {
  if (h.unreachable) throw new Error('connect ECONNREFUSED 10.0.0.5:4600');
  const answer: Answer = (exitCode, lines = []) => {
    if (exitCode !== 0 && !opts?.tolerateExit) throw new Error(`agent ${op} exited with ${exitCode}: ${lines.join(' ')}`);
    return { exitCode, lines };
  };
  const name = params['name'] as string;
  switch (op) {
    case 'agent.ping':
      return answer(0);
    case 'docker.inspect': {
      const c = h.containers.get(name);
      return c ? answer(0, [`${c.status}|172.20.0.2`]) : answer(1, ['Error: No such object']);
    }
    case 'docker.networkCreate':
      return answer(0);
    case 'docker.volumeInspect':
      return answer(h.volumes.has(name) ? 0 : 1);
    case 'docker.volumeCreate': {
      if (h.volumes.has(name)) return answer(3, [`ND-VOLUME-EXISTS ${name}`]);
      const labels = (params['labels'] as Record<string, string>) ?? {};
      h.volumes.set(name, labels);
      h.trace.push(`volume+ ${name} standby=${labels['ninedeploy.database.standby'] ?? '-'} of=${labels['ninedeploy.database.id']}`);
      return answer(0, [name]);
    }
    case 'docker.volumeRm':
      if (!h.volumes.delete(name)) return answer(1, ['Error: No such volume']);
      h.trace.push(`volume- ${name}`);
      return answer(0);
    case 'docker.pull':
      h.trace.push(`pull ${params['image']}`);
      return answer(0);
    case 'docker.rm':
      h.containers.delete(name);
      return answer(0);
    case 'file.writeEnv':
      // Keys only: a password is never written into a trace.
      h.trace.push(`env ${name}: ${Object.keys(params['env'] as Record<string, string>).sort().join(',')}`);
      return answer(0, [`wrote .agent-env/${name}.env`]);
    case 'file.deleteEnv':
      return answer(0);
    case 'docker.runSpec': {
      const spec = params as { name: string; volumes: Array<{ name: string; mount: string }>; network: string; cmd?: string[] };
      const standby = spec.cmd?.includes('archive_mode=always') === true;
      // The standby streams when its command says where the primary is.
      const streams = spec.cmd?.some((arg) => arg.startsWith('primary_conninfo=')) === true;
      h.containers.set(spec.name, standby ? standbyContainer(streams) : primary());
      h.trace.push(`run ${spec.name} [${spec.volumes.map((v) => `${v.name}>${v.mount}`).join(' ')}] on ${spec.network}${streams ? ' streaming' : ''}`);
      return answer(0, ['cid']);
    }
    case 'db.exec':
      h.trace.push(`probe ${params['container']}`);
      return answer(0, ['1']);
    case 'db.pitr':
      return pitrOp(params, answer);
    case 'db.standby':
      return standbyOp(params, answer);
    default:
      throw new Error(`agent ${op} failed (400): {"error":{"code":"unknown_op"}}`);
  }
}

async function pitrOp(params: Record<string, unknown>, answer: Answer) {
  const id = params['database'] as { volume: string; archive?: string };
  const reply = (value: unknown) => [`ND-PITR ${JSON.stringify(value)}`];
  const where = `${id.volume} archive=${id.archive ?? '-'}`;
  switch (params['action']) {
    case 'prepare':
      h.trace.push(`pitr prepare of ${where}`);
      return answer(0, reply({ prepared: true }));
    case 'verify':
      return answer(0, reply({ verified: true }));
    case 'baseBackup': {
      h.baseBackups++;
      h.trace.push(`base-backup of ${where}`);
      return answer(0, reply({ label: BASE_BACKUPS[h.baseBackups - 1] }));
    }
    case 'inventory':
      h.trace.push(`inventory of ${where}`);
      return answer(0, reply({ inventory: { segments: [{ name: '000000010000000000000004', timeline: 1, ordinal: 4, sizeBytes: 1, archivedAt: '2026-11-28T11:00:00.000Z' }], baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0 } }));
    case 'prune':
      h.trace.push(`prune keep=${(params['keepBases'] as string[] | undefined)?.join(',') ?? ''}`);
      return answer(0, reply({ removedBases: [] }));
    default:
      throw new Error(`unknown db.pitr action ${String(params['action'])}`);
  }
}

async function standbyOp(params: Record<string, unknown>, answer: Answer) {
  const id = params['database'] as { databaseId: number; slug: string; container: string; volume: string; archive: string };
  const target = params['target'] as 'database' | 'standby';
  const where = target === 'standby' ? `nd-db-${id.slug}-standby` : id.container;
  const reply = (value: unknown) => [`ND-DB-STANDBY ${JSON.stringify(value)}`];
  const fail = (code: string, message: string) => answer(1, reply({ error: { status: 502, code, message } }));
  switch (params['action']) {
    case 'facts': {
      if (h.dockerDown) return fail('node_standby_failed', 'Could not inspect container: Cannot connect to the Docker daemon');
      h.trace.push(`facts ${target}`);
      const c = h.containers.get(where);
      return answer(0, reply({ facts: c ? { status: c.status, restartCount: c.restartCount, startedAt: c.startedAt, streaming: c.streams } : null }));
    }
    case 'replicationRule': {
      h.trace.push(`rule ${id.container}`);
      if (h.ruleFails) return fail('node_standby_failed', 'The primary did not say whether it admits a replication connection: psql: error: connection refused');
      const rule = h.rule ? 'present' : 'added';
      h.rule = true;
      return answer(0, reply({ rule }));
    }
    case 'sql': {
      const statement = params['statement'] as string;
      h.trace.push(`sql ${statement}@${target}`);
      const c = h.containers.get(where);
      if (!c?.answers) return fail('node_standby_statement_failed', `The statement ${statement} failed in ${where}: psql: error: connection refused`);
      switch (statement) {
        case 'standby.replayState':
          return answer(0, reply({ out: `${c.inRecovery ? 't' : 'f'}|${c.replay ?? ''}|${c.streams ? 'streaming' : ''}\n` }));
        case 'standby.currentLsn':
          return answer(0, reply({ out: '0/5000000\n' }));
        case 'standby.switchWal':
          for (const [n, s] of h.containers) if (n.endsWith('-standby')) s.replay = '0/4000000';
          return answer(0, reply({ out: '0/4000000\n' }));
        case 'standby.promote':
          c.inRecovery = false;
          return answer(0, reply({ out: 't\n' }));
        case 'standby.ping':
          return answer(0, reply({ out: '1\n' }));
        case 'standby.syncState':
          return answer(0, reply({ out: `${c.sync ? 'FIRST 1 (walreceiver)' : ''}\n` }));
        case 'standby.syncOn':
        case 'standby.syncOff':
          c.sync = statement === 'standby.syncOn';
          return answer(0, reply({ out: '' }));
        default:
          return answer(0, reply({ out: '' }));
      }
    }
    case 'measure':
      h.trace.push(`measure ${params['what']}`);
      return answer(0, reply({ lines: params['what'] === 'size' ? ['1048576\t/var/lib/postgresql/18/docker'] : ['Filesystem 1-blocks Used Available', '/dev/vda1 1000 500 2147483648 1%'] }));
    case 'prepare':
      h.trace.push(`prepare sb${params['standbyId']} from ${params['label']} via ${id.archive}`);
      return answer(0, reply({ prepared: true }));
    case 'rewind': {
      // Keys only: a password is never written into a trace.
      h.trace.push(`rewind ${params['volume']} of ${id.volume} archive=${id.archive} env=${Object.keys(params['env'] as Record<string, string>).sort().join(',')}`);
      if (h.rewindFails) return fail('node_standby_failed', `The rewind of ${String(params['volume'])} failed (exit 1): pg_rewind: error: target server must be shut down cleanly`);
      return answer(0, reply({ rewound: true }));
    }
    case 'stop': {
      const c = h.containers.get(where);
      h.containers.delete(where);
      h.trace.push(`stop ${where}${c ? '' : ' (gone already)'}`);
      return answer(0, reply({ stopped: c !== undefined }));
    }
    default:
      throw new Error(`unknown db.standby action ${String(params['action'])}`);
  }
}

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
const BASE = 'nd-20261128T110000000Z';
const BASE_BACKUPS = [BASE, 'nd-20261128T120000000Z'];
const IMAGE = ENGINES.postgres!.image('18');
const PRIMARY = 'nd-db-orders';
const STANDBY = 'nd-db-orders-standby';
const SB_VOLUME = 'nd-db-orders-data-sb1';
const DATA = 'nd-db-orders-data';
const ARCHIVE = 'nd-db-orders-data-wal';
/** PostgreSQL 18's volume mount; its data directory is `/var/lib/postgresql/18/docker` inside it. */
const DATA_MOUNT = '/var/lib/postgresql';
/** The world's clock for the tests that wait; a sleep moves it. */
const T0 = Date.UTC(2026, 10, 28, 11, 0);

let db: DB;
let close: () => void;
let dir: string;
let seq = 0;
const logs: string[] = [];
const log = (line: string) => {
  logs.push(line);
};

/** A running PostgreSQL database on node #3, with point-in-time recovery on: its names are in the node columns, the others are NULL. */
async function insertNodeDb(over: Partial<typeof databases.$inferInsert> = {}): Promise<Database> {
  const slug = ++seq === 1 ? 'orders' : `orders${seq}`;
  const [row] = await db
    .insert(databases)
    .values({
      name: 'orders', slug, engine: 'postgres', status: 'running', version: '18', pitrEnabled: true, serverId: 3,
      containerName: null, volumeName: null, nodeContainerName: `nd-db-${slug}`, nodeVolumeName: `nd-db-${slug}-data`,
      username: 'nine', passwordEncrypted: encrypt('not-a-real-password'), dbName: 'app', ...over,
    })
    .returning();
  return row!;
}
const rowOf = async (id: number) => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
const live = (id: number) => liveStandby(db, id);
const standbyRow = async (id: number) => (await db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) }))!;
const settled = async (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code] as const);
const until = (check: () => Promise<unknown>) => vi.waitFor(check, { timeout: 4000 });
/** A standby that was built and is ready; `s` is its row. */
async function readyStandby(opts: { autoFailover?: boolean } = {}) {
  const d = await insertNodeDb();
  const created = await createStandby(db, d, 7, log, undefined, opts);
  await until(async () => expect((await live(d.id))?.status).toBe('ready'));
  return { d, s: await standbyRow(created.id) };
}

/** The node's hands with a clock of their own, for the tests that wait. */
function hands(row: Database) {
  const clock = { now: T0 };
  const deps = nodeDatabaseStandbyDeps(db, row, { agent: (op, params, _sink, opts) => fakeAgent(op, params, opts), assertCapable: async () => undefined, assertHost: async () => undefined, wait: async (ms) => { clock.now += ms; }, now: () => clock.now });
  return { deps, clock };
}

beforeEach(async () => {
  h.trace.length = 0;
  h.containers.clear();
  h.volumes.clear();
  h.unreachable = false;
  h.dockerDown = false;
  h.outdated = false;
  h.baseBackups = 0;
  h.rule = false;
  h.ruleFails = false;
  h.rewindFails = false;
  seq = 0;
  logs.length = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-node-standby-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  await db.insert(users).values({ id: 7, email: 'op@example.com', passwordHash: 'x', isOperator: true } as never);
  // The node's agent, as the panel last heard it: new enough for a standby, and to stream one.
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: encrypt('t'), status: 'online', agentVersion: '0.21.1', agentCaps: [], agentCheckedAt: new Date('2026-11-28T11:00:00Z') } as never);
  await recoverInterruptedStandbys(db, log);
  h.containers.set(PRIMARY, primary());
  h.volumes.set(DATA, { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '1', 'ninedeploy.database.slug': 'orders' });
});
afterEach(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

describe('a standby of a database on a node', () => {
  it('is built there through the agent: a base backup, a volume of its own filled from it, a container on the database’s bridge', async () => {
    const d = await insertNodeDb();
    const s = await createStandby(db, d, 7, log);
    expect(s).toMatchObject({ status: 'building', phase: 'backup', containerName: STANDBY, volumeName: SB_VOLUME });
    await until(async () => expect((await live(d.id))?.status).toBe('ready'));
    expect(h.trace).toEqual([
      'measure size', 'measure free', `base-backup of ${DATA} archive=-`,
      `volume+ ${SB_VOLUME} standby=1 of=1`, `prepare sb1 from ${BASE} via ${ARCHIVE}`,
      // The primary admits its standby's connection (the agent's own script), and the standby streams: the primary's address in its command, the password in its env file.
      `rule ${PRIMARY}`, `pull ${IMAGE}`, `env ${STANDBY}: PGPASSWORD,POSTGRES_DB,POSTGRES_PASSWORD,POSTGRES_USER`,
      `run ${STANDBY} [${SB_VOLUME}>${DATA_MOUNT} ${ARCHIVE}>/nd-wal-archive] on nd-dbnet-orders streaming`,
      'sql standby.ping@standby', 'sql standby.replayState@standby', 'sql standby.replayState@standby', 'sql standby.replayState@standby',
    ]);
    // The volume is the database's own by its labels, and says which standby it is.
    expect(h.volumes.get(SB_VOLUME)).toMatchObject({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '1', 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.engine': 'postgres', 'ninedeploy.database.standby': '1', 'ninedeploy.database.container': STANDBY });
    expect(await live(d.id)).toMatchObject({ status: 'ready', phase: null, baseBackup: BASE, replayLsn: null, lagBytes: null, streaming: true });
    // The row is left as a node keeps it.
    expect(await rowOf(d.id)).toMatchObject({ serverId: 3, containerName: null, volumeName: null, nodeVolumeName: DATA });
  });

  it('refuses to build one on a node whose agent is too old, before a row is written; and the page is told why', async () => {
    const d = await insertNodeDb();
    h.outdated = true;
    expect(await settled(createStandby(db, d, 7, log))).toEqual([422, 'node_agent_outdated']);
    expect(await live(d.id)).toBeNull();
    const status = await standbyStatus(db, d);
    expect(status.refusal).toMatchObject({ code: 'node_agent_outdated', message: expect.stringContaining('cannot build a standby replica of a database') });
    expect(h.trace).toEqual([]);
    h.outdated = false;
    expect((await standbyStatus(db, d)).refusal).toBeNull();
  });

  it('a node whose agent can build a standby but is too old to stream one gets it on the archive alone; the page says why, and nothing is asked of the primary', async () => {
    await db.update(servers).set({ agentVersion: '0.21.0' }).where(eq(servers.id, 3));
    const { d, s } = await readyStandby();
    expect(h.trace.some((line) => line.startsWith('rule ') || line.endsWith(' streaming'))).toBe(false);
    expect(h.trace).toContain(`env ${STANDBY}: POSTGRES_DB,POSTGRES_PASSWORD,POSTGRES_USER`);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', streaming: false });
    const refusal = (await standbyStatus(db, d)).streamingRefusal!;
    expect(refusal.code).toBe('standby_agent_streams');
    expect(refusal.message).toContain('0.21.1 or newer');
    expect(h.rule).toBe(false);
  });

  it('once that agent is updated, the standby is started again with streaming on the next pass, and streams', async () => {
    await db.update(servers).set({ agentVersion: '0.21.0' }).where(eq(servers.id, 3));
    const { d, s } = await readyStandby();
    await db.update(servers).set({ agentVersion: '0.21.1' }).where(eq(servers.id, 3));
    h.trace.length = 0;
    await standbyTick(db, log);
    expect(h.trace).toEqual([
      // Measured as it is (it has replayed nothing yet, so the primary is not asked), then the primary is made to admit the connection and the standby is started again with it.
      'facts standby', 'sql standby.replayState@standby',
      `rule ${PRIMARY}`, `pull ${IMAGE}`, `env ${STANDBY}: PGPASSWORD,POSTGRES_DB,POSTGRES_PASSWORD,POSTGRES_USER`,
      `run ${STANDBY} [${SB_VOLUME}>${DATA_MOUNT} ${ARCHIVE}>/nd-wal-archive] on nd-dbnet-orders streaming`, 'sql standby.ping@standby',
      // Synchronous replication is off: the primary is asked whether its commits still wait for this standby.
      'sql standby.syncState@database',
    ]);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', streaming: false });
    expect(logs).toContain('Standby nd-db-orders-standby is started again, streaming from the primary.');
    // The next pass finds it streaming; the rule is already in the primary's file.
    h.trace.length = 0;
    await standbyTick(db, log);
    expect(h.trace).toEqual(['facts standby', 'sql standby.replayState@standby', 'sql standby.syncState@database']);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', streaming: true });
    expect((await standbyStatus(db, await rowOf(d.id))).streamingRefusal).toBeNull();
  });

  it('a rule the agent cannot add fails the build, and the standby goes', async () => {
    const d = await insertNodeDb();
    h.ruleFails = true;
    const created = await createStandby(db, d, 7, log);
    await until(async () => expect((await standbyRow(created.id)).status).toBe('failed'));
    expect((await standbyRow(created.id)).error).toContain('admits a replication connection');
    expect(h.trace.some((line) => line.startsWith('run ') || line.startsWith('env '))).toBe(false);
    expect(h.volumes.has(SB_VOLUME)).toBe(false);
  });

  it('says of a live standby on a node that cannot be reached that the node is unreachable, not that the primary is down', async () => {
    const { d } = await readyStandby();
    h.unreachable = true;
    const status = await standbyStatus(db, d);
    expect(status.promoteRefusal).toMatchObject({ code: 'node_unreachable' });
    expect(status.standby).toMatchObject({ status: 'ready' });
  });

  it('is promoted with the handover on the node: the row points at the standby’s volume in its own column, and names the archive the primary wrote', async () => {
    const { d, s } = await readyStandby();
    h.trace.length = 0;
    await promoteStandby(db, d, { handover: 'planned' }, 7, log);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    expect(h.trace).toEqual([
      'facts database', 'facts database',
      'sql standby.readOnlyOn@database', 'sql standby.switchWal@database', 'sql standby.replayState@standby',
      `stop ${PRIMARY}`, `inventory of ${DATA} archive=-`,
      'sql standby.replayState@standby', 'sql standby.replayState@standby', 'sql standby.promote@standby', 'sql standby.replayState@standby',
      `stop ${STANDBY}`,
      // The promoted volume starts the way the node starts the database, and the archive is the row's.
      `pull ${IMAGE}`, `pitr prepare of ${SB_VOLUME} archive=${ARCHIVE}`, `env ${PRIMARY}: POSTGRES_DB,POSTGRES_PASSWORD,POSTGRES_USER`,
      `run ${PRIMARY} [${SB_VOLUME}>${DATA_MOUNT} ${ARCHIVE}>/nd-wal-archive] on nd-dbnet-orders`,
      'sql standby.ping@database', `probe ${PRIMARY}`, 'sql standby.resetRestoreSetting@database', 'sql standby.syncOff@database',
      `base-backup of ${SB_VOLUME} archive=${ARCHIVE}`,
    ]);
    expect(await rowOf(d.id)).toMatchObject({ status: 'running', serverId: 3, containerName: null, volumeName: null, nodeVolumeName: SB_VOLUME, pitrArchiveVolume: ARCHIVE });
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', phase: null, previousVolume: DATA, volumeName: SB_VOLUME });
    expect(h.containers.has(STANDBY)).toBe(false);
    // From now on the archive travels by name: it is not `<data volume>-wal` any more.
    expect(nodePitrTarget(await rowOf(d.id))).toMatchObject({ volume: SB_VOLUME, archive: ARCHIVE });
    expect(nodeArchiveOf(await rowOf(d.id))).toBe(ARCHIVE);

    // The finalize deletes the previous volume, on the node.
    h.trace.length = 0;
    await finalizeStandby(db, await rowOf(d.id), 7, log);
    expect(h.trace).toEqual([`volume- ${DATA}`]);
    expect(h.volumes.has(DATA)).toBe(false);
    expect((await standbyStatus(db, await rowOf(d.id))).previous).toBeNull();
  });

  /** A node database whose standby was promoted with the handover: it runs on the standby's volume, and the volume it ran on before is kept on the node. */
  async function promotedOnNode() {
    const { d, s } = await readyStandby();
    await promoteStandby(db, d, { handover: 'planned' }, 7, log);
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', previousVolume: DATA, volumeName: SB_VOLUME });
    return { d: await rowOf(d.id), s };
  }

  it('the previous volume is brought back as the standby on the node, through the agent: the rule, the rewind with the password in the sealed request, and the standby started on that volume', async () => {
    const { d } = await promotedOnNode();
    expect(await standbyStatus(db, d)).toMatchObject({ previous: { volumeName: DATA }, rewindRefusal: null });
    h.trace.length = 0;
    const back = await rewindStandby(db, d, 7, log);
    expect(back).toMatchObject({ status: 'building', phase: 'rewind', containerName: STANDBY, volumeName: DATA, baseBackup: '' });
    // No copy on the node: no measurement, no base backup, no volume.
    await until(async () => expect((await standbyRow(back.id)).status).toBe('ready'));
    expect(h.trace).toEqual([
      `rule ${PRIMARY}`, `rewind ${DATA} of ${SB_VOLUME} archive=${ARCHIVE} env=PGPASSWORD`,
      `pull ${IMAGE}`, `env ${STANDBY}: PGPASSWORD,POSTGRES_DB,POSTGRES_PASSWORD,POSTGRES_USER`,
      `run ${STANDBY} [${DATA}>${DATA_MOUNT} ${ARCHIVE}>/nd-wal-archive] on nd-dbnet-orders streaming`,
      'sql standby.ping@standby', 'sql standby.replayState@standby', 'sql standby.replayState@standby', 'sql standby.replayState@standby',
    ]);
    expect(await standbyRow(back.id)).toMatchObject({ status: 'ready', phase: null, volumeName: DATA, baseBackup: '', streaming: true });
    expect(await rowOf(d.id)).toMatchObject({ nodeVolumeName: SB_VOLUME, pitrArchiveVolume: ARCHIVE });
    expect(await standbyStatus(db, d)).toMatchObject({ previous: null, standby: { id: back.id, status: 'ready', volumeName: DATA } });
    // The volume is the standby's now: removing the standby removes it on the node.
    h.trace.length = 0;
    await removeStandby(db, await rowOf(d.id), 7, log);
    // Asked first what the database holds for synchronous replication: nothing here, so nothing is told.
    expect(h.trace).toEqual(['sql standby.syncState@database', `stop ${STANDBY}`, `volume- ${DATA}`]);
    expect(h.volumes.has(DATA)).toBe(false);
  });

  it('a rewind the node could not do keeps the previous volume there, kept as before; the row says why', async () => {
    const { d, s } = await promotedOnNode();
    h.rewindFails = true;
    h.trace.length = 0;
    const back = await rewindStandby(db, d, 7, log);
    await until(async () => expect((await standbyRow(back.id)).status).toBe('failed'));
    expect(await standbyRow(back.id)).toMatchObject({
      status: 'failed', volumeName: DATA,
      error: 'The previous volume was not brought back: The rewind of nd-db-orders-data failed (exit 1): pg_rewind: error: target server must be shut down cleanly It is kept: delete it (finalize), or bring it back again.',
    });
    // Nothing was started on it, and it stays: the promotion names it again, and the node still has it.
    expect(h.trace).toEqual([`rule ${PRIMARY}`, `rewind ${DATA} of ${SB_VOLUME} archive=${ARCHIVE} env=PGPASSWORD`, `stop ${STANDBY} (gone already)`]);
    expect(h.volumes.has(DATA)).toBe(true);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', previousVolume: DATA });
    expect(await standbyStatus(db, await rowOf(d.id))).toMatchObject({ previous: { volumeName: DATA }, rewindRefusal: null });
  });

  it('a node whose agent is too old to bring the previous volume back says so on the page, and refuses it before a row is written', async () => {
    const { d, s } = await promotedOnNode();
    await db.update(servers).set({ agentVersion: '0.21.0' }).where(eq(servers.id, 3));
    const refusal = (await standbyStatus(db, d)).rewindRefusal!;
    expect(refusal.code).toBe('standby_agent_rewind');
    expect(refusal.message).toContain('0.21.1 or newer');
    expect(await settled(rewindStandby(db, d, 7, log))).toEqual([409, 'standby_agent_rewind']);
    expect(await live(d.id)).toBeNull();
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', previousVolume: DATA });
    // Deleting it is open all the same.
    await finalizeStandby(db, d, 7, log);
    expect(h.volumes.has(DATA)).toBe(false);
  });

  it('takes over by itself once its primary is gone for two minutes, as on the panel host', async () => {
    const { d, s } = await readyStandby({ autoFailover: true });
    const { deps, clock } = hands(await rowOf(d.id));
    h.trace.length = 0;
    // The primary dies and cannot start again: its container keeps restarting.
    const dying = h.containers.get(PRIMARY)!;
    dying.answers = false;
    dying.status = 'restarting';

    await standbyTick(db, log, deps);
    expect((await standbyRow(s.id)).status).toBe('ready');
    clock.now += 60_000;
    await standbyTick(db, log, deps);
    expect((await standbyRow(s.id)).status).toBe('ready');
    clock.now += 60_000;
    await standbyTick(db, log, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    // Three looks (the lag of the standby, then the primary asked and looked at), then the promotion.
    expect(h.trace.slice(0, 18)).toEqual([
      'facts standby', 'sql standby.replayState@standby', 'sql standby.syncState@database', 'sql standby.currentLsn@database', 'facts database',
      'facts standby', 'sql standby.replayState@standby', 'sql standby.syncState@database', 'sql standby.currentLsn@database', 'facts database',
      'facts standby', 'sql standby.replayState@standby', 'sql standby.syncState@database', 'sql standby.currentLsn@database', 'facts database',
      'sql standby.replayState@standby', 'facts database', `stop ${PRIMARY}`,
    ]);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', failoverReason: 'The primary did not answer: its container is restarting.', previousVolume: DATA });
    expect(await rowOf(d.id)).toMatchObject({ status: 'running', nodeVolumeName: SB_VOLUME, pitrArchiveVolume: ARCHIVE });
  });

  it('is never judged of a node that cannot be reached, nor of a Docker that cannot say', async () => {
    const { d, s } = await readyStandby({ autoFailover: true });
    const { deps, clock } = hands(await rowOf(d.id));
    const dying = h.containers.get(PRIMARY)!;
    dying.answers = false;
    dying.status = 'restarting';
    // Ten minutes of looks, but every look found the node gone: nothing is known, nothing is done.
    h.unreachable = true;
    for (let i = 0; i < 20; i++) {
      clock.now += 30_000;
      await standbyTick(db, log, deps);
    }
    expect((await standbyRow(s.id)).status).toBe('ready');
    // The node answers, its Docker does not: the same.
    h.unreachable = false;
    h.dockerDown = true;
    for (let i = 0; i < 20; i++) {
      clock.now += 30_000;
      await standbyTick(db, log, deps);
    }
    expect((await standbyRow(s.id)).status).toBe('ready');
    // A look that can judge starts the two minutes from there.
    h.dockerDown = false;
    clock.now += 30_000;
    await standbyTick(db, log, deps);
    expect((await standbyRow(s.id)).status).toBe('ready');
    clock.now += 2 * 60_000;
    await standbyTick(db, log, deps);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
  });

  it('is started again by the panel when its primary was stopped by hand, as on the panel host', async () => {
    const { d, s } = await readyStandby({ autoFailover: true });
    const { deps, clock } = hands(await rowOf(d.id));
    h.trace.length = 0;
    const stopped = h.containers.get(PRIMARY)!;
    stopped.answers = false;
    stopped.status = 'exited';
    await standbyTick(db, log, deps);
    // Started again where it is: the node's own start, under the database's locks; nothing was removed, nothing promoted.
    expect(h.trace).toContain(`run ${PRIMARY} [${DATA}>${DATA_MOUNT} ${ARCHIVE}>/nd-wal-archive] on nd-dbnet-orders`);
    expect(h.trace.some((line) => line.startsWith('stop ') || line.startsWith('sql standby.promote'))).toBe(false);
    expect(h.containers.get(PRIMARY)?.status).toBe('running');
    clock.now += 10 * 60_000;
    await standbyTick(db, log, deps);
    expect((await standbyRow(s.id)).status).toBe('ready');
  });

  it('is waited for by its database through the agent: the statements by name, asked what the database holds before each change and on every measure', async () => {
    const { d, s } = await readyStandby();
    const deps = await standbyDepsFor(db, await rowOf(d.id));
    h.trace.length = 0;
    await configureFailover(db, d, 7, { synchronous: true }, log, deps);
    expect(h.trace.filter((line) => line.includes('sync') || line.includes('replayState'))).toEqual(['sql standby.syncState@database', 'sql standby.replayState@standby', 'sql standby.syncState@database', 'sql standby.syncOn@database']);
    expect(h.containers.get(PRIMARY)?.sync).toBe(true);
    expect((await standbyRow(s.id)).synchronous).toBe(true);
    // The measure asks what the database holds, and tells it nothing while it agrees.
    h.trace.length = 0;
    await standbyTick(db, log, deps);
    expect(h.trace.filter((line) => line.includes('sync'))).toEqual(['sql standby.syncState@database']);
    // Off: by name too.
    await configureFailover(db, await rowOf(d.id), 7, { synchronous: false }, log, deps);
    expect(h.containers.get(PRIMARY)?.sync).toBe(false);
    expect(h.trace.filter((line) => line.includes('sync')).slice(-3)).toEqual(['sql standby.syncState@database', 'sql standby.syncState@database', 'sql standby.syncOff@database']);
    // A database that does not answer refuses the change, and nothing is written.
    const before = h.trace.length;
    h.containers.get(PRIMARY)!.answers = false;
    expect(await settled(configureFailover(db, await rowOf(d.id), 7, { synchronous: true }, log, deps))).toEqual([409, 'standby_sync_primary']);
    expect(h.trace.slice(before)).toEqual(['sql standby.syncState@database']);
    expect((await standbyRow(s.id)).synchronous).toBe(false);
    h.containers.get(PRIMARY)!.answers = true;
  });

  it('is removed with its container and its volume, there', async () => {
    const { d, s } = await readyStandby();
    h.trace.length = 0;
    await removeStandby(db, d, 7, log);
    expect(h.trace).toEqual(['sql standby.syncState@database', `stop ${STANDBY}`, `volume- ${SB_VOLUME}`]);
    expect((await standbyRow(s.id)).status).toBe('removed');
  });

  it('a build a restart of the panel interrupted is removed there and marked failed', async () => {
    const { s } = await readyStandby();
    await db.update(databaseStandbys).set({ status: 'building', phase: 'start' }).where(eq(databaseStandbys.id, s.id));
    h.trace.length = 0;
    expect(await recoverInterruptedStandbys(db, log)).toBe(1);
    await until(async () => expect(h.trace).toEqual([`stop ${STANDBY}`, `volume- ${SB_VOLUME}`]));
    expect(await standbyRow(s.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart of the panel; create the standby again.' });
  });

  it('goes with the database when it is deleted', async () => {
    const { d } = await readyStandby();
    h.trace.length = 0;
    await discardStandby(db, await rowOf(d.id), (await live(d.id))!, log);
    expect(h.trace).toEqual([`stop ${STANDBY}`, `volume- ${SB_VOLUME}`]);
  });

  it('the hands of the panel host are its own, and a node’s are its agent’s', async () => {
    const onNode = await insertNodeDb();
    const panel = await insertNodeDb({ serverId: null, containerName: 'nd-db-panel', volumeName: 'nd-db-panel-data', nodeContainerName: null, nodeVolumeName: null });
    expect((await standbyDepsFor(db, onNode)).assertHost).toBeTypeOf('function');
    expect((await standbyDepsFor(db, panel)).assertHost).toBeUndefined();
    expect(() => nodeDatabaseStandbyDeps(db, panel)).toThrow('not a node database');
  });
});
