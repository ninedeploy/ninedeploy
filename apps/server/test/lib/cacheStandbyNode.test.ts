/**
 * N12: the replica journal (lib/cacheStandby.ts) for a Redis or Valkey
 * database on a NODE. Real migrated SQLite; the real node hands
 * (lib/nodeCacheStandby.ts) and the real node runtime (lib/nodeDatabase.ts);
 * only the agent is a fake, and it is asked for `db.standby` actions and
 * command NAMES — a request that would carry a command or a password on a
 * command line has nowhere to go here. The panel host's own Docker throws in
 * this file: nothing about a node row may touch it.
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
  containers: new Map<string, { status: string; restartCount: number; startedAt: string; answers: boolean; role: 'master' | 'slave'; linked: boolean; offset: number; held: boolean; volume: string }>(),
  volumes: new Map<string, Record<string, string>>(),
  /** The last container spec the node was asked to run. */
  spec: null as Record<string, unknown> | null,
  /** The node cannot be reached at all. */
  unreachable: false,
  /** The agent is too old for `db.standby`. */
  outdated: false,
  /** How many times the persistence was asked: before the save, then while it runs, then after. */
  persistenceAsks: 0,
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
import { discardStandby, configureFailover, createStandby, finalizeStandby, liveStandby, promoteStandby, removeStandby, rewindStandby, standbyStatus, standbyTick } from '../../src/lib/databaseStandby.js';
import { nodeCacheStandbyDeps } from '../../src/lib/nodeCacheStandby.js';

type Container = { status: string; restartCount: number; startedAt: string; answers: boolean; role: 'master' | 'slave'; linked: boolean; offset: number; held: boolean; volume: string };
/** The database's server: a master that answers, 5000 bytes of writes. */
const databaseServer = (volume: string): Container => ({ status: 'running', restartCount: 0, startedAt: '2026-12-01T10:00:00Z', answers: true, role: 'master', linked: false, offset: 5000, held: false, volume });
/** The standby's server: a replica, linked, 2000 bytes behind until the database holds its writes. */
const replicaServer = (volume: string): Container => ({ status: 'running', restartCount: 0, startedAt: '2026-12-01T11:00:00Z', answers: true, role: 'slave', linked: true, offset: 0, held: false, volume });

type Opts = { tolerateExit?: boolean };
type Reply = { exitCode: number; lines: string[] };
type Answer = (exitCode: number, lines?: string[]) => Reply;

/** `INFO replication` as a server of this world says it. */
function replicationOf(c: Container, primary: Container | undefined): string {
  const lag = c.role === 'slave' && primary?.held !== true ? 2000 : 0;
  const lines: Record<string, string> = c.role === 'master'
    ? { role: 'master', connected_slaves: '1', master_repl_offset: String(c.offset) }
    : { role: 'slave', master_host: 'nd-db-orders', master_link_status: c.linked ? 'up' : 'down', master_sync_in_progress: '0', master_repl_offset: String(primary?.offset ?? 0), slave_repl_offset: String((primary?.offset ?? 0) - lag), master_last_io_seconds_ago: c.linked ? '1' : '-1' };
  return `# Replication\r\n${Object.entries(lines).map(([k, v]) => `${k}:${v}`).join('\r\n')}\r\n`;
}

/** The fake node's agent: it knows ops, actions and command names, nothing else. */
/** What the fake node's database holds for `min-replicas-to-write` (synchronous replication): its memory of what it was told. */
let syncHeld = false;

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
    case 'docker.runSpec': {
      const spec = params as { name: string; volumes: Array<{ name: string; mount: string }>; network: string; cmd?: string[] };
      h.spec = params;
      // The standby is the container whose command says whose replica it is.
      const replica = spec.cmd?.includes('--replicaof') === true;
      h.containers.set(spec.name, replica ? replicaServer(spec.volumes[0]!.name) : databaseServer(spec.volumes[0]!.name));
      h.trace.push(`run ${spec.name} [${spec.volumes.map((v) => `${v.name}>${v.mount}`).join(' ')}] on ${spec.network}${replica ? ' replica' : ''}`);
      return answer(0, ['cid']);
    }
    case 'db.exec':
      h.trace.push(`probe ${params['container']}`);
      return answer(0, ['PONG']);
    case 'db.standby':
      return standbyOp(params, answer);
    default:
      throw new Error(`agent ${op} failed (400): {"error":{"code":"unknown_op"}}`);
  }
}

async function standbyOp(params: Record<string, unknown>, answer: Answer) {
  const id = params['database'] as { databaseId: number; slug: string; container: string; volume: string; engine: string };
  const target = params['target'] as 'database' | 'standby';
  const where = target === 'standby' ? `nd-db-${id.slug}-standby` : id.container;
  const reply = (value: unknown) => [`ND-DB-STANDBY ${JSON.stringify(value)}`];
  const fail = (code: string, message: string) => answer(1, reply({ error: { status: 502, code, message } }));
  switch (params['action']) {
    case 'facts': {
      h.trace.push(`facts ${target}`);
      const c = h.containers.get(where);
      return answer(0, reply({ facts: c ? { status: c.status, restartCount: c.restartCount, startedAt: c.startedAt, streaming: false } : null }));
    }
    case 'command': {
      const command = params['command'] as string;
      // Keys only: a password is never written into a trace.
      h.trace.push(`command ${command}@${target}${params['ms'] === undefined ? '' : ` ${params['ms']}`} env=${Object.keys(params['env'] as Record<string, string>).sort().join(',')}`);
      const c = h.containers.get(where);
      if (!c) return fail('node_standby_missing', `Container ${where} does not exist on this node`);
      if (!c.answers) return fail('node_standby_failed', `The command ${command} did not run in ${where} (exit 1): Error response from daemon: container is not running`);
      const primary = h.containers.get(id.container);
      switch (command) {
        case 'replica.state':
          return answer(0, reply({ out: replicationOf(c, primary) }));
        case 'replica.hold':
          c.held = true;
          return answer(0, reply({ out: 'OK' }));
        case 'replica.release':
          c.held = false;
          return answer(0, reply({ out: 'OK' }));
        case 'replica.promote':
          c.role = 'master';
          return answer(0, reply({ out: 'OK' }));
        case 'replica.syncState':
          return answer(0, reply({ out: `1) "min-replicas-to-write"\n2) "${syncHeld ? 1 : 0}"\n` }));
        case 'replica.syncOn':
        case 'replica.syncOff':
          syncHeld = command === 'replica.syncOn';
          return answer(0, reply({ out: 'OK' }));
        case 'replica.save':
          return answer(0, reply({ out: 'Background saving started' }));
        case 'replica.persistence': {
          h.persistenceAsks++;
          const lines = h.persistenceAsks === 1 ? { rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '7', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' } : { rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '0', rdb_last_save_time: '101', rdb_last_bgsave_status: 'ok' };
          return answer(0, reply({ out: `# Persistence\r\n${Object.entries(lines).map(([k, v]) => `${k}:${v}`).join('\r\n')}\r\n` }));
        }
        default:
          return answer(1, reply({ error: { status: 502, code: 'node_standby_failed', message: `Unknown standby command: ${command}` } }));
      }
    }
    case 'stop': {
      h.trace.push(`stop ${target}`);
      if (!h.containers.has(where)) return answer(0, reply({ stopped: false }));
      h.containers.delete(where);
      return answer(0, reply({ stopped: true }));
    }
    default:
      throw new Error(`unknown db.standby action ${String(params['action'])}`);
  }
}

const IMAGE = 'redis:8.8';
const PRIMARY = 'nd-db-orders';
const STANDBY = 'nd-db-orders-standby';
const SB = 'nd-db-orders-data-sb1';
const DATA = 'nd-db-orders-data';
/** The world's clock for the tests that wait; a sleep moves it. */
const T0 = Date.UTC(2026, 11, 1, 11, 0);

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let close: () => void;
let dir: string;
let seq = 0;
const logs: string[] = [];
const log = (line: string) => {
  logs.push(line);
};

/** A running Redis database on node #3: its names are in the node columns, the others are NULL. */
async function insertNodeDb(over: Partial<typeof databases.$inferInsert> = {}): Promise<Database> {
  const slug = ++seq === 1 ? 'orders' : `orders${seq}`;
  const [row] = await db
    .insert(databases)
    .values({
      name: 'orders', slug, engine: 'redis', status: 'running', version: '8.8', serverId: 3,
      containerName: null, volumeName: null, nodeContainerName: `nd-db-${slug}`, nodeVolumeName: `nd-db-${slug}-data`, passwordEncrypted: encrypt('not-a-real-password'), ...over,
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
  const deps = nodeCacheStandbyDeps(db, row, {
    agent: (op, params, _sink, opts) => fakeAgent(op, params, opts),
    assertCapable: async () => undefined,
    assertHost: async () => undefined,
    wait: async (ms) => {
      clock.now += ms;
    },
    now: () => clock.now,
  });
  return { deps, clock };
}
/** The first `slug`'s names, wherever the row keeps them. */
const names = { 'nd-db-orders': 'nd-db-orders', 'nd-db-orders-data': 'nd-db-orders-data' };
void names;

beforeEach(async () => {
  syncHeld = false;
  h.trace.length = 0;
  h.containers.clear();
  h.volumes.clear();
  h.spec = null;
  h.unreachable = false;
  h.outdated = false;
  h.persistenceAsks = 0;
  seq = 0;
  logs.length = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), 'nd-node-cache-standby-'));
  const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
  db = created.db;
  close = () => created.client?.close();
  await migrate(db, { migrationsFolder: MIGRATIONS });
  await db.insert(users).values({ id: 7, email: 'op@example.com', passwordHash: 'x', isOperator: true } as never);
  // The node's agent, as the panel last heard it: new enough for a standby of these engines.
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: encrypt('t'), status: 'online', agentVersion: '0.22.0', agentCaps: [], agentCheckedAt: new Date('2026-12-01T11:00:00Z') } as never);
  await recoverInterrupted(db);
  h.containers.set(PRIMARY, databaseServer(DATA));
  h.volumes.set(DATA, { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '1', 'ninedeploy.database.slug': 'orders' });
});
const recoverInterrupted = (db: DB) => import('../../src/lib/databaseStandby.js').then((m) => m.recoverInterruptedStandbys(db, log));
afterEach(() => {
  close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows file lock */
  }
});

describe('a standby of a Redis database on a node', () => {
  it('is offered when the node’s agent is new enough; the page says why otherwise, before anything is asked of the node’s Docker', async () => {
    const d = await insertNodeDb();
    expect(await standbyStatus(db, d)).toMatchObject({ engine: 'redis', standby: null, refusal: null });
    h.outdated = true;
    expect((await standbyStatus(db, d)).refusal).toMatchObject({ code: 'node_agent_outdated' });
    h.outdated = false;
    // An agent of the release before has the capability but not this standby's commands: it is told to update, and nothing is written.
    await db.update(servers).set({ agentVersion: '0.21.0' }).where(eq(servers.id, 3));
    expect((await standbyStatus(db, d)).refusal).toMatchObject({ code: 'standby_agent_replica', message: "The node's agent is too old to build a standby of a Redis or Valkey database; it needs 0.22.0 or newer." });
    expect(await settled(createStandby(db, d, 7, log))).toEqual([409, 'standby_agent_replica']);
    expect(await live(d.id)).toBeNull();
    await db.update(servers).set({ agentVersion: '0.22.0' }).where(eq(servers.id, 3));
    // A node that cannot be reached is not known to be unreachable until something is asked of it (the capability check is the panel's own here): the node hands say it then.
    expect(h.trace).toEqual([]);
  });

  it('is built there through the agent: a volume of its own, a container on the database’s bridge, a replica of the database’s container with the database’s own command', async () => {
    const d = await insertNodeDb();
    const s = await createStandby(db, d, 7, log);
    expect(s).toMatchObject({ status: 'building', phase: 'start', containerName: STANDBY, volumeName: SB, baseBackup: '' });
    await until(async () => expect((await live(d.id))?.status).toBe('ready'));
    expect(h.trace.slice(0, 3)).toEqual([`volume+ ${SB} standby=1 of=1`, `pull ${IMAGE}`, `run ${STANDBY} [${SB}>/data] on nd-dbnet-orders replica`]);
    expect(h.trace.slice(3).length).toBeGreaterThan(0);
    expect(h.trace.slice(3).every((line) => line === 'command replica.state@standby env=REDISCLI_AUTH')).toBe(true);
    // The replica's container: the database's own command and the replication ones, its labels, no reserved one, the database's limits had it any.
    expect(h.spec).toMatchObject({
      name: STANDBY, image: IMAGE, restart: 'unless-stopped', network: 'nd-dbnet-orders', volumes: [{ name: SB, mount: '/data' }], managed: 'database',
      cmd: ['--requirepass', 'not-a-real-password', '--replicaof', PRIMARY, '6379', '--masterauth', 'not-a-real-password'],
      labels: { 'ninedeploy.database.id': '1', 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.standby': '1', 'ninedeploy.database.volume': SB, 'ninedeploy.database.container': STANDBY },
    });
    expect((h.spec!['labels'] as Record<string, string>)['ninedeploy.managed']).toBeUndefined();
    expect(await standbyRow(s.id)).toMatchObject({ status: 'ready', lagBytes: 2000, streaming: true, baseBackup: '' });
    expect((await standbyStatus(db, d)).standby).toMatchObject({ status: 'ready', lagBytes: 2000 });
    // Nothing was asked of the database itself but its state.
    expect(h.trace.some((line) => line.startsWith('command') && line.endsWith('@database'))).toBe(false);
  });

  it('a promotion with the handover goes through the agent: the writes held by name, the replica caught up, the database’s container removed, the replica promoted and saved, the row’s volume switched in the node’s column and started under the database’s name', async () => {
    const { d, s } = await readyStandby();
    h.trace.length = 0;
    await promoteStandby(db, d, { handover: 'planned' }, 7, log);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    const order = (line: string) => h.trace.indexOf(line);
    for (const line of ['facts database', 'command replica.state@standby env=REDISCLI_AUTH', 'command replica.hold@database 600000 env=REDISCLI_AUTH', 'stop database', 'command replica.promote@standby env=REDISCLI_AUTH', 'command replica.save@standby env=REDISCLI_AUTH', 'stop standby', `run ${PRIMARY} [${SB}>/data] on nd-dbnet-orders`, 'probe nd-db-orders']) {
      expect(order(line), line).toBeGreaterThan(-1);
    }
    expect(h.trace.map((line) => line.split(' ').slice(0, 2).join(' ')).filter((line) => line.startsWith(('command')))).toEqual(expect.arrayContaining(['command replica.state@standby', 'command replica.hold@database', 'command replica.promote@standby', 'command replica.save@standby']));
    expect(order('command replica.hold@database 600000 env=REDISCLI_AUTH')).toBeLessThan(order('stop database'));
    expect(order('stop database')).toBeLessThan(order('command replica.promote@standby env=REDISCLI_AUTH'));
    expect(order('command replica.promote@standby env=REDISCLI_AUTH')).toBeLessThan(order('command replica.save@standby env=REDISCLI_AUTH'));
    expect(order('command replica.save@standby env=REDISCLI_AUTH')).toBeLessThan(order(`run ${PRIMARY} [${SB}>/data] on nd-dbnet-orders`));
    // The row: the standby's volume in the node's column, the other two untouched; the server runs under the database's name on the database's bridge.
    const after = await rowOf(d.id);
    expect(after).toMatchObject({ nodeVolumeName: SB, containerName: null, volumeName: null, nodeContainerName: PRIMARY, status: 'running' });
    expect(h.containers.get(PRIMARY)).toMatchObject({ role: 'master', volume: SB });
    expect(h.containers.has(STANDBY)).toBe(false);
    expect(await standbyRow(s.id)).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: DATA, phase: null });
    expect((await standbyStatus(db, after)).previous).toMatchObject({ volumeName: DATA });
  });

  it('an armed standby takes over through the agent: a database stopped by hand is started again by the node’s runtime, and a crash loop hands the database to the replica', async () => {
    const { d, s } = await readyStandby({ autoFailover: true });
    await configureFailover(db, d, 7, { goneAfterMs: 30_000, silentAfterMs: 30_000 });
    const { deps, clock } = hands(d);
    // Stopped by hand: it does not answer, and the node starts it again at once.
    Object.assign(h.containers.get(PRIMARY)!, { status: 'exited', answers: false });
    clock.now += 30_000;
    await standbyTick(db, log, deps as never);
    expect(h.trace).toContain(`run ${PRIMARY} [${DATA}>/data] on nd-dbnet-orders`);
    expect(h.containers.get(PRIMARY)).toMatchObject({ status: 'running', answers: true });
    expect((await standbyRow(s.id)).status).toBe('ready');
    clock.now += 30_000;
    await standbyTick(db, log, deps as never);
    expect((await standbyStatus(db, d)).failover).toBeNull();
    // A crash loop: gone, and after its wait the replica is the database.
    h.trace.length = 0;
    Object.assign(h.containers.get(PRIMARY)!, { status: 'restarting', restartCount: 3, answers: false });
    clock.now += 30_000;
    await standbyTick(db, log, deps as never);
    expect((await standbyStatus(db, d)).failover).toMatchObject({ reason: 'its container is restarting' });
    expect((await standbyRow(s.id)).status).toBe('ready');
    clock.now += 30_000;
    await standbyTick(db, log, deps as never);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    expect(await standbyRow(s.id)).toMatchObject({ handover: 'unplanned', failoverReason: 'The primary did not answer: its container is restarting.' });
    expect(h.trace).toContain(`run ${PRIMARY} [${SB}>/data] on nd-dbnet-orders`);
    expect(h.trace.some((line) => line.startsWith('command replica.hold'))).toBe(false);
    // The node's runtime did not start the crash-looping database again: the policy's restarts are not a stop by hand.
    expect(h.trace.filter((line) => line.startsWith(`run ${PRIMARY} `))).toHaveLength(1);
    expect(await rowOf(d.id)).toMatchObject({ nodeVolumeName: SB, status: 'running' });
  });

  it('the previous volume comes back as the standby there, and goes with the standby; a finalize deletes it on the node', async () => {
    const { d, s } = await readyStandby();
    await promoteStandby(db, d, { handover: 'planned' }, 7, log);
    await until(async () => expect((await standbyRow(s.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(s.id)).phase).toBeNull());
    h.trace.length = 0;
    // The row as it is now: the promotion moved the database onto the standby's volume.
    const promoted = await rowOf(d.id);
    const back = await rewindStandby(db, promoted, 7, log);
    expect(back).toMatchObject({ status: 'building', phase: 'rewind', volumeName: DATA });
    await until(async () => expect((await live(d.id))?.status).toBe('ready'));
    expect(h.trace).toContain(`run ${STANDBY} [${DATA}>/data] on nd-dbnet-orders replica`);
    expect(h.volumes.has(SB)).toBe(true);
    // Removed: the standby's container, and the volume it ran on (the previous one); the database's own volume stays.
    h.trace.length = 0;
    await removeStandby(db, promoted, 7, log);
    // Asked first what the database holds for synchronous replication: nothing here, so nothing is told.
    expect(h.trace).toEqual(['command replica.syncState@database env=REDISCLI_AUTH', 'stop standby', `volume- ${DATA}`]);
    expect(h.volumes.has(SB)).toBe(true);
    // A second promotion keeps the other volume; finalize deletes it where it is.
    const again = await createStandby(db, promoted, 7, log);
    await until(async () => expect((await live(d.id))?.status).toBe('ready'));
    await promoteStandby(db, promoted, { handover: 'planned' }, 7, log);
    await until(async () => expect((await standbyRow(again.id)).status).toBe('promoted'));
    await until(async () => expect((await standbyRow(again.id)).phase).toBeNull());
    // The standby built again got a volume of its own; the second promotion moved the database onto it, and kept the first standby's.
    expect(await rowOf(d.id)).toMatchObject({ nodeVolumeName: again.volumeName });
    expect((await standbyStatus(db, await rowOf(d.id))).previous).toMatchObject({ volumeName: SB });
    h.trace.length = 0;
    await finalizeStandby(db, await rowOf(d.id), 7, log);
    expect(h.trace).toEqual([`volume- ${SB}`]);
  });

  it('is waited for by its database through the agent: the catalogue’s commands by name', async () => {
    const { d, s } = await readyStandby();
    h.trace.length = 0;
    await configureFailover(db, d, 7, { synchronous: true }, log);
    // Asked what the database holds, whether the standby is linked, asked again, and told.
    expect(h.trace.filter((line) => line.startsWith('command'))).toEqual([
      'command replica.syncState@database env=REDISCLI_AUTH', 'command replica.state@standby env=REDISCLI_AUTH', 'command replica.syncState@database env=REDISCLI_AUTH', 'command replica.syncOn@database env=REDISCLI_AUTH',
    ]);
    expect((await standbyRow(s.id)).synchronous).toBe(true);
    expect(logs.at(-1)).toBe('The writes of "orders" wait for its standby from now on (synchronous replication).');
    // The measure asks what the database holds, and tells it nothing while it agrees.
    h.trace.length = 0;
    await standbyTick(db, log);
    expect(h.trace.filter((line) => line.startsWith('command replica.sync'))).toEqual(['command replica.syncState@database env=REDISCLI_AUTH']);
    // Off: by name too.
    await configureFailover(db, d, 7, { synchronous: false }, log);
    expect(h.trace.filter((line) => line.startsWith('command replica.sync')).slice(-2)).toEqual(['command replica.syncState@database env=REDISCLI_AUTH', 'command replica.syncOff@database env=REDISCLI_AUTH']);
  });

  it('a database deleted with its standby: the standby goes through the agent, and nothing else', async () => {
    const { d, s } = await readyStandby();
    h.trace.length = 0;
    await discardStandby(db, d, { containerName: s.containerName, volumeName: s.volumeName }, log);
    expect(h.trace).toEqual(['stop standby', `volume- ${SB}`]);
    expect(h.containers.has(PRIMARY)).toBe(true);
  });
});
