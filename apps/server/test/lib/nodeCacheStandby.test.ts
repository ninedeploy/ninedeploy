/**
 * N12: the replica journal's hands for a node (lib/nodeCacheStandby.ts), each
 * one with a scripted agent: what it asks for, what it makes of the answer,
 * and how it refuses. The journal over these hands is
 * test/lib/cacheStandbyNode.test.ts; real Docker, with the agent's own code
 * in the process, is test/integration/databaseStandbyNode.integ.test.ts.
 */
import { eq } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type Database, databases, type DB, runMigrations, servers, users } from '@ninedeploy/db';

const h = vi.hoisted(() => ({
  /** What the agent was asked, in order. */
  asked: [] as Array<{ op: string; params: Record<string, unknown> }>,
  /** How it answers an op: a function of the request, or a reply to return. */
  answers: {} as Record<string, ((params: Record<string, unknown>, opts?: { tolerateExit?: boolean }) => Promise<{ exitCode: number; lines: string[] } | never>) | { exitCode: number; lines: string[] }>,
  /** What the capability checks were asked. */
  capable: [] as string[][],
}));
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentCapabilities.js', async (original) => ({
  ...await original<typeof import('../../src/lib/agentCapabilities.js')>(),
  assertNodeCapability: vi.fn(async (_db: unknown, _id: number, opts: { cap: readonly string[]; feature: string }) => {
    h.capable.push([...opts.cap]);
  }),
}));
vi.mock('../../src/lib/agentClient.js', async (original) => ({
  ...await original<typeof import('../../src/lib/agentClient.js')>(),
  agentOp: async () => {
    throw new Error('the default way of reaching an agent is not for this test');
  },
}));

import { HttpError } from '../../src/lib/errors.js';
import { encrypt } from '../../src/lib/crypto.js';
import { PAUSE_MS } from '../../src/engine/redisStandby.js';
import { nodeCacheStandbyDeps } from '../../src/lib/nodeCacheStandby.js';

type Reply = { exitCode: number; lines: string[] };
type Agent = (op: string, params: Record<string, unknown>, sink: (line: string) => void, opts?: { tolerateExit?: boolean }) => Promise<Reply>;
const agent: Agent = async (op, params, _sink, opts) => {
  h.asked.push({ op, params });
  const answer = h.answers[op];
  if (!answer) throw new Error(`the scripted agent has no answer for ${op}`);
  const reply = typeof answer === 'function' ? await answer(params, opts) : answer;
  // As the real `agentOp`: a non-zero exit throws unless the caller tolerates it.
  if (reply.exitCode !== 0 && !opts?.tolerateExit) throw new Error(`agent ${op} exited with ${reply.exitCode}: ${reply.lines.join(' ')}`);
  return reply;
};
const standby = (value: unknown, exitCode = 0): Reply => ({ exitCode, lines: [`ND-DB-STANDBY ${JSON.stringify(value)}`] });
const ok = (): Reply => ({ exitCode: 0, lines: [] });
const refuse = (status: number, code: string, message: string): Reply => standby({ error: { status, code, message } }, 1);
const info = (lines: Record<string, string>): string => `# Replication\r\n${Object.entries(lines).map(([k, v]) => `${k}:${v}`).join('\r\n')}\r\n`;
const REPLICA = info({ role: 'slave', master_host: 'nd-db-orders', master_link_status: 'up', master_sync_in_progress: '0', master_repl_offset: '120', slave_repl_offset: '100', master_last_io_seconds_ago: '1' });
const PRIMARY = info({ role: 'master', connected_slaves: '1', master_repl_offset: '120' });

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let client: ReturnType<typeof createDb>['client'] | undefined;
let row: Database;
const waits: number[] = [];
let clock = 0;

/** The hands for the node row, with the scripted agent, a clock of their own and capability checks that record. */
const hands = (over: Partial<Parameters<typeof nodeCacheStandbyDeps>[2]> = {}) =>
  nodeCacheStandbyDeps(db, row, { agent, assertCapable: async (_db, _id, caps) => { h.capable.push([...caps]); }, wait: async (ms) => { waits.push(ms); clock += ms; }, now: () => clock, ...over });

beforeEach(async () => {
  h.asked = [];
  h.answers = {};
  h.capable = [];
  waits.length = 0;
  clock = 0;
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' } as never);
  await db.insert(databases).values({
    id: 42, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'redis', status: 'running', version: '8.8', serverId: 3,
    containerName: null, volumeName: null, nodeContainerName: 'nd-db-orders', nodeVolumeName: 'nd-db-orders-data', passwordEncrypted: encrypt('the-password'),
    memLimitMb: 512, cpuLimitMilli: 1500, cpuShares: 1024,
  } as never);
  row = (await db.query.databases.findFirst({ where: eq(databases.id, 42) }))!;
});
afterEach(() => client?.close());

/** The row as the journal hands it over: the node's names where the journal reads them. */
const journalRow = async (): Promise<Database> => ({ ...(await db.query.databases.findFirst({ where: eq(databases.id, 42) }))!, containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data' });
const identity = { databaseId: 42, slug: 'orders', container: 'nd-db-orders', volume: 'nd-db-orders-data', version: '8.8', engine: 'redis' };
const code = (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code] as const);
const error = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

describe('the replica journal’s hands for a node', () => {
  it('read what Docker says of the database’s container and of its standby’s, by their names; nothing else is asked of', async () => {
    h.answers['db.standby'] = async (params) => standby({ facts: params['target'] === 'database' ? { status: 'running', restartCount: 2, startedAt: '2026-12-01T10:00:00Z', streaming: false } : null });
    const deps = hands();
    expect(await deps.containerRunning('nd-db-orders')).toBe(true);
    expect(await deps.containerFacts('nd-db-orders-standby')).toBeNull();
    expect(h.asked).toEqual([
      { op: 'db.standby', params: { database: identity, action: 'facts', target: 'database' } },
      { op: 'db.standby', params: { database: identity, action: 'facts', target: 'standby' } },
    ]);
    await expect(deps.containerRunning('nd-db-other')).rejects.toThrow("neither this database's container nor its standby's");
    // What the watch reads: the status, the count and the start time.
    h.answers['db.standby'] = async () => standby({ facts: { status: 'restarting', restartCount: 3, startedAt: '2026-12-01T11:00:00Z', streaming: true } });
    expect(await deps.containerFacts('nd-db-orders-standby')).toEqual({ status: 'restarting', restartCount: 3, startedAt: '2026-12-01T11:00:00Z' });
  });

  it('a node that cannot be reached is 502 node_unreachable; the agent’s own refusal is kept as it is; an answer without a result line is unconfirmed', async () => {
    h.answers['db.standby'] = async () => { throw new Error('socket hang up'); };
    expect(await code(hands().containerRunning('nd-db-orders'))).toEqual([502, 'node_unreachable']);
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_identity', 'Container nd-db-orders does not belong to database #42 on this node; nothing was done to it');
    expect(await code(hands().removePrimary(row, () => undefined))).toEqual([409, 'node_standby_identity']);
    h.answers['db.standby'] = ok;
    expect(await code(hands().stopStandby('nd-db-orders-standby', () => undefined))).toEqual([502, 'node_standby_unconfirmed']);
  });

  it('ask the servers by name, with the database’s password in the cli’s environment alone: the state, the offset, the hold, the release, the promotion', async () => {
    const asked = (): Array<Record<string, unknown>> => h.asked.filter((a) => a.op === 'db.standby').map((a) => a.params);
    const env = { REDISCLI_AUTH: 'the-password' };
    h.answers['db.standby'] = async (params) => standby({ out: params['target'] === 'standby' ? REPLICA : PRIMARY });
    const deps = hands();
    expect(await deps.replicaState(row, 'nd-db-orders-standby')).toEqual({ role: 'slave', linked: true, syncing: false, masterOffset: 120, replicaOffset: 100, lastIoSecondsAgo: 1 });
    expect(await deps.primaryOffset(row)).toBe(120);
    expect(await deps.primaryAnswers(row)).toBe(true);
    expect(asked()).toEqual([
      { database: identity, action: 'command', target: 'standby', command: 'replica.state', env },
      { database: identity, action: 'command', target: 'database', command: 'replica.state', env },
      { database: identity, action: 'command', target: 'database', command: 'replica.state', env },
    ]);
    // Nothing reads as a field: the primary does not answer; the standby's state is nothing.
    h.answers['db.standby'] = async () => standby({ out: '' });
    expect(await error(deps.primaryOffset(row))).toBe('The primary does not answer.');
    expect(await deps.primaryAnswers(row)).toBe(false);
    expect(await deps.replicaState(row, 'nd-db-orders-standby')).toBeNull();
    // The hold and the release, the promotion: by name, the hold with its length, each answered OK.
    h.asked = [];
    h.answers['db.standby'] = async () => standby({ out: 'OK' });
    await deps.pauseWrites(row);
    await deps.resumeWrites(row);
    await deps.promote(row, 'nd-db-orders-standby');
    expect(asked()).toEqual([
      { database: identity, action: 'command', target: 'database', command: 'replica.hold', ms: PAUSE_MS, env },
      { database: identity, action: 'command', target: 'database', command: 'replica.release', env },
      { database: identity, action: 'command', target: 'standby', command: 'replica.promote', env },
    ]);
    // The server's refusal comes with its words; a container that is not there is a refusal of the node's.
    h.answers['db.standby'] = async () => standby({ out: "(error) NOAUTH Authentication required." });
    expect(await error(deps.pauseWrites(row))).toBe('CLIENT PAUSE WRITE was refused: NOAUTH Authentication required.');
    h.answers['db.standby'] = async () => standby({ out: 'READONLY You can\'t write against a read only replica.' });
    expect(await error(deps.promote(row, 'nd-db-orders-standby'))).toBe('The standby was not promoted: READONLY You can\'t write against a read only replica.');
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_missing', 'The standby container of database #42 does not exist on this node');
    expect(await deps.replicaState(row, 'nd-db-orders-standby')).toBeNull();
    expect(await error(deps.promote(row, 'nd-db-orders-standby'))).toMatch(/does not exist on this node/);
  });

  it('ask the database whether its writes wait for a replica, and make them wait, or not: the catalogue’s commands by name, the answer read as on the panel host', async () => {
    const asked = (): Array<Record<string, unknown>> => h.asked.filter((a) => a.op === 'db.standby').map((a) => a.params);
    const env = { REDISCLI_AUTH: 'the-password' };
    h.answers['db.standby'] = async (params) => standby({ out: params['command'] === 'replica.syncState' ? '1) "min-replicas-to-write"\r\n2) "1"\r\n' : params['command'] === 'replica.state' ? REPLICA : 'OK' });
    const deps = hands();
    expect(await deps.syncState(row)).toBe(true);
    expect(await deps.standbyStreams(row, 'nd-db-orders-standby')).toBe(true);
    await deps.setSynchronous(row, false);
    await deps.setSynchronous(row, true);
    expect(asked()).toEqual([
      { database: identity, action: 'command', target: 'database', command: 'replica.syncState', env },
      { database: identity, action: 'command', target: 'standby', command: 'replica.state', env },
      { database: identity, action: 'command', target: 'database', command: 'replica.syncOff', env },
      { database: identity, action: 'command', target: 'database', command: 'replica.syncOn', env },
    ]);
    // Nothing read back: the database does not answer.
    h.answers['db.standby'] = async () => standby({ out: '' });
    expect(await deps.syncState(row)).toBeNull();
    h.answers['db.standby'] = async () => standby({ out: '1) "min-replicas-to-write"\r\n2) "0"\r\n' });
    expect(await deps.syncState(row)).toBe(false);
    // The server's refusal comes with its words; a node's refusal is kept.
    h.answers['db.standby'] = async () => standby({ out: '(error) ERR unknown command' });
    expect(await error(deps.setSynchronous(row, true))).toBe('CONFIG SET min-replicas-to-write 1 was refused: ERR unknown command');
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_missing', 'Container nd-db-orders does not exist on this node');
    expect(await deps.syncState(row)).toBeNull();
    expect(await code(deps.setSynchronous(row, true))).toEqual([409, 'node_standby_missing']);
  });

  it('save the dataset on the standby’s volume: BGSAVE, then a wait for the save to end well and nothing to have changed since', async () => {
    const persistence = (lines: Record<string, string>) => `# Persistence\r\n${Object.entries(lines).map(([k, v]) => `${k}:${v}`).join('\r\n')}\r\n`;
    const BEFORE = persistence({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '7', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' });
    const RUNNING = persistence({ rdb_bgsave_in_progress: '1', rdb_changes_since_last_save: '7', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' });
    const SAVED = persistence({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '0', rdb_last_save_time: '101', rdb_last_bgsave_status: 'ok' });
    // Before the save, then while it runs, then after it.
    const answersOf = [BEFORE, RUNNING, SAVED];
    h.answers['db.standby'] = async (params) => standby({ out: params['command'] === 'replica.save' ? 'Background saving started' : (answersOf.shift() ?? SAVED) });
    await hands().persist(row, 'nd-db-orders-standby');
    // The first look waits for nothing; the save is seen done at the next one, half a second later.
    expect(waits).toEqual([500]);
    expect(h.asked.filter((a) => a.op === 'db.standby').map((a) => [a.params['command'], a.params['target']])).toEqual([['replica.persistence', 'standby'], ['replica.save', 'standby'], ['replica.persistence', 'standby'], ['replica.persistence', 'standby']]);
    // A server that does not answer cannot be saved (the bound of a save that never ends is the engine's own, engine/redisStandby.ts).
    h.asked = [];
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_missing', 'The standby container of database #42 does not exist on this node');
    await expect(hands().persist(row, 'nd-db-orders-standby')).rejects.toThrow('does not answer; its dataset cannot be saved');
  });

  it('stop and remove the database’s container, or its standby’s, through the operation; nothing else', async () => {
    h.answers['db.standby'] = async () => standby({ stopped: true });
    const deps = hands();
    await deps.removePrimary(row, () => undefined);
    await deps.stopStandby('nd-db-orders-standby', () => undefined);
    expect(h.asked).toEqual([
      { op: 'db.standby', params: { database: identity, action: 'stop', target: 'database' } },
      { op: 'db.standby', params: { database: identity, action: 'stop', target: 'standby' } },
    ]);
  });

  it('create the standby’s volume as the database’s own, labelled with which standby it is; and say why when the node did not', async () => {
    h.answers['docker.volumeCreate'] = ok;
    await hands().createVolume(row, 7);
    expect(h.asked).toEqual([
      {
        op: 'docker.volumeCreate',
        params: {
          name: 'nd-db-orders-data-sb7', ifExists: 'fail',
          labels: {
            'ninedeploy.managed': 'database', 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.name': 'orders', 'ninedeploy.database.engine': 'redis', 'ninedeploy.database.image': 'redis:8.8',
            'ninedeploy.database.container': 'nd-db-orders-standby', 'ninedeploy.database.id': '42', 'ninedeploy.owner': '1', 'ninedeploy.database.standby': '7', 'ninedeploy.database.volume': 'nd-db-orders-data-sb7',
          },
        },
      },
    ]);
    h.answers['docker.volumeCreate'] = { exitCode: 1, lines: ['ND-VOLUME-EXISTS'] };
    await expect(hands().createVolume(row, 7)).rejects.toThrow('A volume named nd-db-orders-data-sb7 already exists.');
    h.answers['docker.volumeCreate'] = { exitCode: 1, lines: ['no room on device'] };
    await expect(hands().createVolume(row, 7)).rejects.toThrow(/could not create volume nd-db-orders-data-sb7: no room on device/);
  });

  it('start the standby the way the node starts the database: its image, its bridge, its volume, the database’s limits, and the database’s own command with the replication ones', async () => {
    h.answers['docker.pull'] = ok;
    h.answers['docker.rm'] = ok;
    h.answers['docker.runSpec'] = ok;
    await hands().startReplica(row, 7, 'nd-db-orders-data-sb7', () => undefined);
    expect(h.asked).toEqual([
      { op: 'docker.pull', params: { image: 'redis:8.8' } },
      { op: 'docker.rm', params: { name: 'nd-db-orders-standby' } },
      {
        op: 'docker.runSpec',
        params: {
          name: 'nd-db-orders-standby', image: 'redis:8.8', restart: 'unless-stopped', network: 'nd-dbnet-orders',
          volumes: [{ name: 'nd-db-orders-data-sb7', mount: '/data' }],
          labels: { 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.standby': '7', 'ninedeploy.database.volume': 'nd-db-orders-data-sb7', 'ninedeploy.database.container': 'nd-db-orders-standby' },
          managed: 'database',
          // The password follows the image, twice: the replica's own, and for its link to the database.
          cmd: ['--requirepass', 'the-password', '--replicaof', 'nd-db-orders', '6379', '--masterauth', 'the-password'],
          cpuShares: 1024, cpuLimitMilli: 1500, memLimitMb: 512,
        },
      },
    ]);
  });

  it('start the database again on the volume the row names, and probe its credentials, through the node’s runtime', async () => {
    h.answers['docker.inspect'] = { exitCode: 1, lines: [] };
    for (const op of ['docker.networkCreate', 'docker.volumeInspect', 'docker.pull', 'docker.rm', 'docker.runSpec']) h.answers[op] = ok;
    h.answers['db.exec'] = { exitCode: 0, lines: ['PONG'] };
    // The row after a promotion: the standby's volume is the database's now.
    const promoted = { ...(await journalRow()), volumeName: 'nd-db-orders-data-sb7' };
    const deps = hands();
    expect(await deps.probe(promoted)).toBe(true);
    expect(h.asked.find((a) => a.op === 'db.exec')?.params).toEqual({ container: 'nd-db-orders', engine: 'redis', query: 'probe', password: 'the-password' });
    h.asked = [];
    await deps.start(promoted, () => undefined);
    expect(h.asked.map((a) => a.op)).toEqual(['docker.inspect', 'docker.networkCreate', 'docker.volumeInspect', 'docker.pull', 'docker.rm', 'docker.runSpec']);
    expect(h.asked.at(-1)?.params).toMatchObject({ name: 'nd-db-orders', volumes: [{ name: 'nd-db-orders-data-sb7', mount: '/data' }], network: 'nd-dbnet-orders', cmd: ['--requirepass', 'the-password'], managed: 'database' });
    // Already running: reused, nothing started again.
    h.asked = [];
    h.answers['docker.inspect'] = { exitCode: 0, lines: ['running|'] };
    await deps.start(promoted, () => undefined);
    expect(h.asked.map((a) => a.op)).toEqual(['docker.inspect']);
  });

  it('the node’s agent is asked whether it can build this standby: the capability, and the version that brings it', async () => {
    h.capable = [];
    await expect(hands({ agentVersion: async () => '0.22.0' }).assertHost?.(row)).resolves.toBeUndefined();
    expect(h.capable).toEqual([['db.standby']]);
    expect(await code(hands({ agentVersion: async () => '0.21.0' }).assertHost!(row))).toEqual([409, 'standby_agent_replica']);
    expect(await code(hands({ agentVersion: async () => null }).assertHost!(row))).toEqual([409, 'standby_agent_replica']);
    // A caller may bring its own check.
    await expect(hands({ assertHost: async () => { throw new HttpError(502, 'node_unreachable', 'The node could not be reached.'); } }).assertHost?.(row)).rejects.toThrow('could not be reached');
  });

  it('a volume is gone only when the node says it is; a finalize is not told it deleted a volume that stayed', async () => {
    h.answers['docker.volumeRm'] = ok;
    h.answers['docker.volumeInspect'] = { exitCode: 1, lines: ['no such volume'] };
    const deps = hands();
    expect(await deps.volumeExists('nd-db-orders-data')).toBe(false);
    await deps.removeVolume('nd-db-orders-data', () => undefined);
    h.answers['docker.volumeInspect'] = { exitCode: 0, lines: ['nd-db-orders-data'] };
    expect(await deps.volumeExists('nd-db-orders-data')).toBe(true);
    await expect(deps.removeVolume('nd-db-orders-data', () => undefined)).rejects.toThrow('Volume nd-db-orders-data is still on node #3');
  });
});
