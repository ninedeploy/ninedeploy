/**
 * N12: the standby journal's hands for a node (lib/nodeDatabaseStandby.ts),
 * each one with a scripted agent: what it asks for, what it makes of the
 * answer, and how it refuses. The journal over these hands is
 * test/lib/databaseStandbyNode.test.ts; real Docker is
 * test/integration/databaseStandbyNode.integ.test.ts.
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
  hostChecks: 0,
}));
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/agentCapabilities.js', async (original) => ({
  ...await original<typeof import('../../src/lib/agentCapabilities.js')>(),
  assertNodeCapability: vi.fn(async (_db: unknown, _id: number, opts: { cap: readonly string[]; feature: string }) => {
    h.capable.push([...opts.cap]);
    if (opts.cap.includes('db.standby')) h.hostChecks++;
  }),
}));
vi.mock('../../src/lib/agentClient.js', async (original) => ({
  ...await original<typeof import('../../src/lib/agentClient.js')>(),
  agentOp: async () => {
    throw new Error('the default way of reaching an agent is not for this test');
  },
}));

import type { HttpError } from '../../src/lib/errors.js';
import { resetNodeCapabilityCache } from '../../src/lib/agentCapabilities.js';
import { encrypt } from '../../src/lib/crypto.js';
import { streamingNow } from '../../src/engine/postgresStandby.js';
import { standbyConninfo, standbyServerArgs } from '../../src/engine/standbySpec.js';
import { nodeDatabaseStandbyDeps, NODE_READY_POLL_MS } from '../../src/lib/nodeDatabaseStandby.js';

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
const pitr = (value: unknown, exitCode = 0): Reply => ({ exitCode, lines: [`ND-PITR ${JSON.stringify(value)}`] });
const ok = (): Reply => ({ exitCode: 0, lines: [] });
const refuse = (status: number, code: string, message: string): Reply => standby({ error: { status, code, message } }, 1);

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));
let db: DB;
let client: ReturnType<typeof createDb>['client'] | undefined;
let row: Database;
const waits: number[] = [];
let clock = 0;

/** The hands for the node row, with the scripted agent, a clock of their own and capability checks that record. */
const hands = (over: Partial<Parameters<typeof nodeDatabaseStandbyDeps>[2]> = {}) =>
  nodeDatabaseStandbyDeps(db, row, { agent, assertCapable: async (_db, _id, caps) => { h.capable.push([...caps]); }, wait: async (ms) => { waits.push(ms); clock += ms; }, now: () => clock, ...over });

beforeEach(async () => {
  h.asked = [];
  h.answers = {};
  h.capable = [];
  h.hostChecks = 0;
  waits.length = 0;
  clock = 0;
  ({ db, client } = createDb({ url: ':memory:' }));
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
  await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: 'x', status: 'online' } as never);
  await db.insert(databases).values({
    id: 42, ownerUserId: 1, name: 'orders', slug: 'orders', engine: 'postgres', status: 'running', version: '18', pitrEnabled: true, serverId: 3,
    containerName: null, volumeName: null, nodeContainerName: 'nd-db-orders', nodeVolumeName: 'nd-db-orders-data',
    username: 'nine', passwordEncrypted: encrypt('the-password'), dbName: 'app',
  } as never);
  row = (await db.query.databases.findFirst({ where: eq(databases.id, 42) }))!;
});
afterEach(() => client?.close());

const identity = { databaseId: 42, slug: 'orders', container: 'nd-db-orders', volume: 'nd-db-orders-data', archive: 'nd-db-orders-data-wal', version: '18', username: 'nine', dbName: 'app' };
const code = (p: Promise<unknown>) => p.then(() => null, (e: HttpError) => [e.statusCode, e.code] as const);
const error = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

describe('the standby journal’s hands for a node', () => {
  it('read what Docker says of the database’s container and of its standby’s, by their names; nothing else is asked of', async () => {
    h.answers['db.standby'] = async (params) => standby({ facts: params['target'] === 'database' ? { status: 'running', restartCount: 2, startedAt: '2026-11-29T10:00:00Z', streaming: false } : null });
    const deps = hands();
    expect(await deps.containerRunning('nd-db-orders')).toBe(true);
    expect(await deps.containerFacts('nd-db-orders-standby')).toBeNull();
    expect(h.asked).toEqual([
      { op: 'db.standby', params: { database: identity, action: 'facts', target: 'database' } },
      { op: 'db.standby', params: { database: identity, action: 'facts', target: 'standby' } },
    ]);
    await expect(deps.containerRunning('nd-db-other')).rejects.toThrow("neither this database's container nor its standby's");
    // Whether a standby's command streams comes with its facts; an agent of 0.21.0 does not say it, and its standbys do not stream.
    h.answers['db.standby'] = async () => standby({ facts: { status: 'running', restartCount: 0, startedAt: '2026-11-29T11:00:00Z', streaming: true } });
    expect(await deps.containerFacts('nd-db-orders-standby')).toMatchObject({ streaming: true });
    h.answers['db.standby'] = async () => standby({ facts: { status: 'running', restartCount: 0, startedAt: '2026-11-29T11:00:00Z' } });
    expect(await deps.containerFacts('nd-db-orders-standby')).toMatchObject({ streaming: false });
  });

  it('a node that cannot be reached is 502 node_unreachable; the agent’s own refusal is kept as it is; an answer without a result line is unconfirmed', async () => {
    const deps = hands();
    h.answers['db.standby'] = async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.5:4600');
    };
    expect(await code(deps.containerRunning('nd-db-orders'))).toEqual([502, 'node_unreachable']);
    expect(await code(deps.volumeExists('nd-db-orders-data'))).toEqual([502, 'node_unreachable']);
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_identity', 'The data volume is not this managed PostgreSQL database');
    expect(await code(deps.primaryLsn(row))).toEqual([409, 'node_standby_identity']);
    h.answers['db.standby'] = async () => ({ exitCode: 0, lines: ['something else entirely'] });
    expect(await code(deps.switchWal(row))).toEqual([502, 'node_standby_unconfirmed']);
    h.answers['db.standby'] = async () => ({ exitCode: 0, lines: ['ND-DB-STANDBY not json'] });
    expect(await code(deps.switchWal(row))).toEqual([502, 'node_standby_unconfirmed']);
  });

  it('ask the primary for its LSN and a WAL switch, read-only or not, and to forget its restore setting: each by name', async () => {
    h.answers['db.standby'] = async (params) => standby({ out: params['statement'] === 'standby.switchWal' ? ' 0/4000000\n' : params['statement'] === 'standby.currentLsn' ? '0/5000000\n' : '' });
    const deps = hands();
    expect(await deps.primaryLsn(row)).toBe('0/5000000');
    expect(await deps.switchWal(row)).toBe('0/4000000');
    await deps.setReadOnly(row, true);
    await deps.setReadOnly(row, false);
    await deps.resetRestoreSetting(row);
    expect(h.asked.map((a) => [a.params['target'], a.params['statement']])).toEqual([
      ['database', 'standby.currentLsn'], ['database', 'standby.switchWal'], ['database', 'standby.readOnlyOn'], ['database', 'standby.readOnlyOff'], ['database', 'standby.resetRestoreSetting'],
    ]);
  });

  it('ask the primary whether its commits wait for a standby, and make them wait, or not: each by name; whether the standby streams, read from its state', async () => {
    h.answers['db.standby'] = async (params) => standby({ out: params['statement'] === 'standby.syncState' ? 'FIRST 1 (walreceiver)\n' : params['statement'] === 'standby.replayState' ? 't|0/3000000|streaming\n' : '' });
    const deps = hands();
    expect(await deps.syncState(row)).toBe(true);
    expect(await deps.standbyStreams(row, 'nd-db-orders-standby')).toBe(true);
    await deps.setSynchronous(row, false);
    await deps.setSynchronous(row, true);
    expect(h.asked.map((a) => [a.params['target'], a.params['statement']])).toEqual([
      ['database', 'standby.syncState'], ['standby', 'standby.replayState'], ['database', 'standby.syncOff'], ['database', 'standby.syncOn'],
    ]);
    // Empty: its commits wait for none. A standby that does not answer does not stream.
    h.answers['db.standby'] = async (params) => standby({ out: params['statement'] === 'standby.syncState' ? '\n' : '' });
    expect(await deps.syncState(row)).toBe(false);
    expect(await deps.standbyStreams(row, 'nd-db-orders-standby')).toBe(false);
    // A primary that cannot be asked is the node's refusal, as every statement is.
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_statement_failed', 'The statement standby.syncState failed in nd-db-orders: psql: error: connection refused');
    expect(await code(deps.syncState(row))).toEqual([409, 'node_standby_statement_failed']);
    expect(await deps.standbyStreams(row, 'nd-db-orders-standby')).toBe(false);
  });

  it('read the standby’s state, or nothing while it does not answer; how it receives comes with it', async () => {
    const deps = hands();
    h.answers['db.standby'] = async (params) => (params['statement'] === 'standby.replayState' ? standby({ out: 't|0/3000000\n' }) : ok());
    expect(await deps.state('nd-db-orders-standby', 'nine')).toEqual({ inRecovery: true, replayLsn: '0/3000000', receiver: null });
    // In the reading shape too (lib/databaseUpgradeNames.ts `hostView`): the node columns are what is read.
    expect(h.asked.at(-1)?.params['database']).toEqual(identity);
    h.answers['db.standby'] = async () => standby({ out: 't|0/3000000|streaming\n' });
    expect(await deps.state('nd-db-orders-standby', 'nine')).toEqual({ inRecovery: true, replayLsn: '0/3000000', receiver: 'streaming' });
    expect(streamingNow(await deps.state('nd-db-orders-standby', 'nine'))).toBe(true);
    h.answers['db.standby'] = async () => standby({ out: 't|0/3000000|connect\n' });
    expect(streamingNow(await deps.state('nd-db-orders-standby', 'nine'))).toBe(false);
    h.answers['db.standby'] = async () => standby({ out: 'f|\n' });
    expect(await deps.state('nd-db-orders-standby', 'nine')).toEqual({ inRecovery: false, replayLsn: null, receiver: null });
    h.answers['db.standby'] = async () => standby({ out: 'the server is starting up\n' });
    expect(await deps.state('nd-db-orders-standby', 'nine')).toBeNull();
    h.answers['db.standby'] = async () => refuse(502, 'node_standby_statement_failed', 'psql: error: connection refused');
    expect(await deps.state('nd-db-orders-standby', 'nine')).toBeNull();
  });

  it('promote, and say so when the standby did not', async () => {
    const deps = hands();
    h.answers['db.standby'] = async () => standby({ out: 't\n' });
    await deps.promote('nd-db-orders-standby', 'nine');
    expect(h.asked.at(-1)?.params).toMatchObject({ action: 'sql', target: 'standby', statement: 'standby.promote' });
    h.answers['db.standby'] = async () => standby({ out: 'f\n' });
    expect(await error(deps.promote('nd-db-orders-standby', 'nine'))).toBe('pg_promote() answered f');
    h.answers['db.standby'] = async () => standby({ out: '' });
    expect(await error(deps.promote('nd-db-orders-standby', 'nine'))).toBe('pg_promote() answered nothing');
  });

  it('wait for a server to answer, two seconds at a time, and give up after three minutes', async () => {
    const deps = hands();
    let failing = 2;
    h.answers['db.standby'] = async () => (failing-- > 0 ? refuse(502, 'node_standby_statement_failed', 'starting') : standby({ out: '1\n' }));
    await deps.waitReady('nd-db-orders-standby');
    expect(waits).toEqual([NODE_READY_POLL_MS, NODE_READY_POLL_MS]);
    waits.length = 0;
    clock = 0;
    h.answers['db.standby'] = async () => refuse(502, 'node_standby_statement_failed', 'starting');
    expect(await error(deps.waitReady('nd-db-orders-standby'))).toBe('PostgreSQL in nd-db-orders-standby did not accept connections');
    expect(waits).toHaveLength(90);
    expect(clock).toBe(180_000);
  });

  it('stop and remove the database’s container, or its standby’s, through the operation; nothing else', async () => {
    const deps = hands();
    h.answers['db.standby'] = async (params) => standby({ stopped: params['target'] === 'database' });
    await deps.removePrimary(row, () => undefined);
    await deps.stopStandby('nd-db-orders-standby', () => undefined);
    expect(h.asked.map((a) => a.params['target'])).toEqual(['database', 'standby']);
    expect(await deps.attachBridges(row, ['web'], () => undefined)).toBeUndefined();
    expect(deps.now()).toBe(0);
    expect(await deps.sleep(5)).toBeUndefined();
    expect(waits).toEqual([5]);
    expect(deps.now()).toBe(5);
  });

  it('measure the data directory and the room free, in the database’s container, or say they could not be read', async () => {
    const deps = hands();
    h.answers['db.standby'] = async (params) => standby({ lines: params['what'] === 'size' ? ['1048576\t/var/lib/postgresql/18/docker'] : ['Filesystem 1-blocks Used Available', '/dev/vda1 1000 500 2147483648 1% /var/lib/postgresql'] });
    expect(await deps.dataDirBytes(row)).toBe(1_048_576);
    expect(await deps.freeBytes(row)).toBe(2_147_483_648);
    expect(h.asked.map((a) => a.params['what'])).toEqual(['size', 'free']);
    h.answers['db.standby'] = async () => standby({ lines: [] });
    expect(await error(deps.dataDirBytes(row))).toBe('could not measure the data directory of orders');
    expect(await error(deps.freeBytes(row))).toBe('could not read the free space of the data directory of orders');
  });

  it('create the standby’s volume as the database’s own, labelled with which standby it is; and say why when the node did not', async () => {
    const deps = hands();
    h.answers['docker.volumeCreate'] = async (params) => ((params['name'] as string).endsWith('-sb8') ? ok() : { exitCode: 3, lines: ['ND-VOLUME-EXISTS nd-db-orders-data-sb7'] });
    await deps.createVolume(row, 8);
    await expect(deps.createVolume(row, 7)).rejects.toThrow('A volume named nd-db-orders-data-sb7 already exists.');
    expect(h.asked.at(-1)?.params).toMatchObject({ name: 'nd-db-orders-data-sb7', ifExists: 'fail' });
    expect(h.asked[0]?.params['labels']).toMatchObject({
      'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.engine': 'postgres',
      'ninedeploy.database.standby': '8', 'ninedeploy.database.container': 'nd-db-orders-standby',
    });
    h.answers['docker.volumeCreate'] = async () => ({ exitCode: 1, lines: ['docker: Error response from daemon: no space left on device'] });
    await expect(deps.createVolume(row, 9)).rejects.toThrow('the node could not create volume nd-db-orders-data-sb9: docker: Error response from daemon: no space left on device');
    h.answers['docker.volumeCreate'] = async () => ({ exitCode: 125, lines: [] });
    await expect(deps.createVolume(row, 9)).rejects.toThrow('the node could not create volume nd-db-orders-data-sb9 (exit 125)');
  });

  it('fill the standby’s volume from a base backup: the node is told which standby and which backup', async () => {
    const deps = hands();
    h.answers['db.standby'] = async () => standby({ prepared: true });
    await deps.prepareVolume(row, 7, 'nd-20261129T110000000Z', () => undefined);
    expect(h.asked.at(-1)?.params).toEqual({ database: identity, action: 'prepare', standbyId: 7, label: 'nd-20261129T110000000Z' });
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_identity', 'Volume nd-db-orders-data-sb7 is not standby #7 of database #42');
    await expect(deps.prepareVolume(row, 7, 'nd-20261129T110000000Z', () => undefined)).rejects.toThrow('Volume nd-db-orders-data-sb7 is not standby #7 of database #42');
  });

  it('start the standby the way the node starts the database: its image, its bridge, its volume and the archive, the archiving flags, its password in an env file that is deleted again', async () => {
    const deps = hands();
    await db.update(databases).set({ cpuShares: 512, cpuLimitMilli: 1500, memLimitMb: 256 }).where(eq(databases.id, 42));
    row = (await db.query.databases.findFirst({ where: eq(databases.id, 42) }))!;
    h.answers['docker.pull'] = async () => ok();
    h.answers['docker.rm'] = async () => ({ exitCode: 1, lines: ['Error: No such container'] });
    h.answers['file.writeEnv'] = async (params) => { h.asked.push({ op: 'env', params }); return { exitCode: 0, lines: [`wrote .agent-env/${params['name']}.env`] }; };
    h.answers['file.deleteEnv'] = async () => ok();
    h.answers['docker.runSpec'] = async (params) => { h.asked.push({ op: 'spec', params }); return ok(); };
    await deps.startStandby(row, 7, () => undefined, false, 'nd-db-orders-data-sb7');
    expect(h.asked.map((a) => a.op)).toEqual(['docker.pull', 'docker.rm', 'file.writeEnv', 'env', 'docker.runSpec', 'spec', 'file.deleteEnv']);
    // The file the agent confirms is what the container is given.
    expect(h.asked[3]?.params['env']).toEqual({ POSTGRES_USER: 'nine', POSTGRES_PASSWORD: 'the-password', POSTGRES_DB: 'app' });
    expect(h.asked[5]?.params).toEqual({
      name: 'nd-db-orders-standby', image: 'postgres:18', restart: 'unless-stopped', network: 'nd-dbnet-orders',
      volumes: [{ name: 'nd-db-orders-data-sb7', mount: '/var/lib/postgresql' }, { name: 'nd-db-orders-data-wal', mount: '/nd-wal-archive' }],
      labels: { 'ninedeploy.database.slug': 'orders', 'ninedeploy.database.id': '42', 'ninedeploy.database.standby': '7', 'ninedeploy.database.container': 'nd-db-orders-standby', 'ninedeploy.database.volume': 'nd-db-orders-data-sb7' },
      managed: 'database', envFile: '.agent-env/nd-db-orders-standby.env', cmd: standbyServerArgs(), cpuShares: 512, cpuLimitMilli: 1500, memLimitMb: 256,
    });
    // Without limits, none are sent; a start that fails still deletes the file; an env file the node did not confirm is refused.
    await db.update(databases).set({ cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0 }).where(eq(databases.id, 42));
    row = (await db.query.databases.findFirst({ where: eq(databases.id, 42) }))!;
    h.asked = [];
    h.answers['docker.runSpec'] = async () => ({ exitCode: 1, lines: ['docker: Error response from daemon: driver failed programming external connectivity'] });
    await expect(deps.startStandby(row, 7, () => undefined, false, 'nd-db-orders-data-sb7')).rejects.toThrow('agent docker.runSpec exited with 1');
    expect(h.asked.at(-1)?.op).toBe('file.deleteEnv');
    expect(h.asked.find((a) => a.op === 'docker.runSpec')?.params).not.toHaveProperty('cpuShares');
    expect(h.asked.find((a) => a.op === 'docker.runSpec')?.params).not.toHaveProperty('memLimitMb');
    h.answers['file.writeEnv'] = async () => ({ exitCode: 0, lines: ['wrote somewhere-else.env'] });
    await expect(deps.startStandby(row, 7, () => undefined, false, 'nd-db-orders-data-sb7')).rejects.toThrow();
  });

  it('with streaming: the password is PGPASSWORD in the env file too and the primary’s address in the command; only an agent new enough is asked, for the rule first', async () => {
    let version: string | null = '0.21.0';
    const deps = hands({ agentVersion: async () => version });
    h.answers['db.standby'] = async (params) => (params['action'] === 'replicationRule' ? standby({ rule: 'added' }) : ok());
    // Too old: nothing is asked of the agent, the primary is left alone, and a start with streaming is refused.
    expect(await deps.canStream(row)).toBe(false);
    expect(await deps.allowStreaming(row, () => undefined)).toBe(false);
    expect(await code(deps.startStandby(row, 7, () => undefined, true, 'nd-db-orders-data-sb7'))).toEqual([409, 'standby_agent_streams']);
    expect(h.asked).toEqual([]);
    // New enough: the rule first, by name; what the rule did is said.
    version = '0.21.1';
    expect(await deps.canStream(row)).toBe(true);
    const said: string[] = [];
    expect(await deps.allowStreaming(row, (line) => said.push(line))).toBe(true);
    expect(h.asked).toEqual([{ op: 'db.standby', params: { database: identity, action: 'replicationRule' } }]);
    expect(said).toEqual(['The primary admits its standby\u2019s replication connection.']);
    h.answers['db.standby'] = async () => standby({ rule: 'present' });
    await deps.allowStreaming(row, (line) => said.push(line));
    expect(said.at(-1)).toBe('The primary already admits its standby\u2019s replication connection.');
    // The start: the same env file as the database's own, with the password once more for the WAL receiver; the command names the primary and carries no secret.
    h.asked = [];
    h.answers['docker.pull'] = async () => ok();
    h.answers['docker.rm'] = async () => ok();
    h.answers['file.writeEnv'] = async (params) => { h.asked.push({ op: 'env', params }); return { exitCode: 0, lines: [`wrote .agent-env/${params['name']}.env`] }; };
    h.answers['file.deleteEnv'] = async () => ok();
    h.answers['docker.runSpec'] = async (params) => { h.asked.push({ op: 'spec', params }); return ok(); };
    await deps.startStandby(row, 7, () => undefined, true, 'nd-db-orders-data-sb7');
    expect(h.asked.map((a) => a.op)).toEqual(['docker.pull', 'docker.rm', 'file.writeEnv', 'env', 'docker.runSpec', 'spec', 'file.deleteEnv']);
    expect(h.asked[3]?.params['env']).toEqual({ POSTGRES_USER: 'nine', POSTGRES_PASSWORD: 'the-password', POSTGRES_DB: 'app', PGPASSWORD: 'the-password' });
    const spec = h.asked[5]!.params;
    expect(spec['cmd']).toEqual(standbyServerArgs(standbyConninfo('nd-db-orders', 'nine')));
    expect(spec['cmd']).toContain(`primary_conninfo=host=nd-db-orders port=5432 user=nine`);
    expect(JSON.stringify(spec)).not.toContain('the-password');
  });

  it('brings the previous volume back through the agent, with the password in the sealed request: only an agent new enough is asked, never for the volume the database runs on; the standby is started on the volume it is told', async () => {
    let version: string | null = '0.21.0';
    const deps = hands({ agentVersion: async () => version });
    // Too old: nothing is asked of the agent.
    expect(await deps.canRewind(row)).toBe(false);
    expect(await code(deps.rewind(row, 'nd-db-orders-data-sb3', () => undefined))).toEqual([409, 'standby_agent_rewind']);
    expect(h.asked).toEqual([]);
    version = '0.21.1';
    expect(await deps.canRewind(row)).toBe(true);
    // The volume the database runs on is refused here, before the node is asked.
    expect(await code(deps.rewind(row, 'nd-db-orders-data', () => undefined))).toEqual([409, 'standby_rewind_volume']);
    expect(h.asked).toEqual([]);
    // By name; the password travels in the sealed request, and in nothing else.
    h.answers['db.standby'] = async () => standby({ rewound: true });
    await deps.rewind(row, 'nd-db-orders-data-sb3', () => undefined);
    expect(h.asked).toEqual([{ op: 'db.standby', params: { database: identity, action: 'rewind', volume: 'nd-db-orders-data-sb3', env: { PGPASSWORD: 'the-password' } } }]);
    // The agent's own refusal is kept as it is; an answer that does not say the volume was rewound is unconfirmed.
    h.answers['db.standby'] = async () => refuse(409, 'node_standby_identity', 'Volume nd-db-orders-data-sb3 is not a volume of database #42; nothing was done to it');
    expect(await code(deps.rewind(row, 'nd-db-orders-data-sb3', () => undefined))).toEqual([409, 'node_standby_identity']);
    h.answers['db.standby'] = async () => standby({ prepared: true });
    expect(await code(deps.rewind(row, 'nd-db-orders-data-sb3', () => undefined))).toEqual([502, 'node_standby_unconfirmed']);
    // The standby is started on the volume it is told: that one is mounted, and named in the container's labels.
    h.asked = [];
    h.answers['docker.pull'] = async () => ok();
    h.answers['docker.rm'] = async () => ok();
    h.answers['file.writeEnv'] = async () => ({ exitCode: 0, lines: ['wrote .agent-env/nd-db-orders-standby.env'] });
    h.answers['file.deleteEnv'] = async () => ok();
    h.answers['docker.runSpec'] = async (params) => { h.asked.push({ op: 'spec', params }); return ok(); };
    await deps.startStandby(row, 7, () => undefined, true, 'nd-db-orders-data-sb3');
    const spec = h.asked.find((a) => a.op === 'spec')!.params;
    expect(spec['volumes']).toEqual([{ name: 'nd-db-orders-data-sb3', mount: '/var/lib/postgresql' }, { name: 'nd-db-orders-data-wal', mount: '/nd-wal-archive' }]);
    expect(spec['labels']).toMatchObject({ 'ninedeploy.database.standby': '7', 'ninedeploy.database.volume': 'nd-db-orders-data-sb3' });
    expect(spec['cmd']).toEqual(standbyServerArgs(standbyConninfo('nd-db-orders', 'nine')));
  });

  it('the agent’s version is what the panel last heard of it: the server row says it once the agent was reached, and never before', async () => {
    resetNodeCapabilityCache();
    const deps = hands();
    // Never reached: no version, and no streaming.
    expect(await deps.canStream(row)).toBe(false);
    await db.update(servers).set({ agentVersion: '0.21.1', agentCaps: [], agentCheckedAt: new Date('2026-11-30T10:00:00Z') }).where(eq(servers.id, 3));
    expect(await deps.canStream(row)).toBe(true);
    await db.update(servers).set({ agentVersion: '0.21.0' }).where(eq(servers.id, 3));
    expect(await deps.canStream(row)).toBe(false);
    // What cannot be parsed is never new enough.
    await db.update(servers).set({ agentVersion: 'nightly' }).where(eq(servers.id, 3));
    expect(await deps.canStream(row)).toBe(false);
  });

  it('a volume is gone only when the node says it is; a finalize is not told it deleted a volume that stayed', async () => {
    const deps = hands();
    let present = 'nd-db-orders-data';
    h.answers['docker.volumeInspect'] = async (params) => ((params['name'] as string) === present ? ok() : { exitCode: 1, lines: ['Error: No such volume'] });
    h.answers['docker.volumeRm'] = async () => { present = ''; return ok(); };
    expect(await deps.volumeExists('nd-db-orders-data')).toBe(true);
    expect(await deps.volumeExists('nd-db-orders-data-sb7')).toBe(false);
    await deps.removeVolume('nd-db-orders-data', () => undefined);
    expect(await deps.volumeExists('nd-db-orders-data')).toBe(false);
    // A removal the node could not do: the volume is still there, and the caller is told so.
    present = 'nd-db-orders-data-sb7';
    h.answers['docker.volumeRm'] = async () => ({ exitCode: 1, lines: ['Error response from daemon: volume is in use'] });
    expect(await error(deps.removeVolume('nd-db-orders-data-sb7', () => undefined))).toBe('Volume nd-db-orders-data-sb7 is still on node #3');
  });

  it('a base backup and the inventory through db.pitr, under the capability check of the archive; an answer without a result line is unconfirmed', async () => {
    const deps = hands();
    h.answers['db.pitr'] = async (params) => pitr(params['action'] === 'baseBackup' ? { label: 'nd-20261129T110000000Z' } : { inventory: { segments: [], baseBackups: [], pendingBaseDirs: [], partialFiles: [], archiveBytes: 0 } });
    expect(await deps.baseBackup(row, () => undefined)).toBe('nd-20261129T110000000Z');
    expect(await deps.inventory(row)).toMatchObject({ segments: [], archiveBytes: 0 });
    expect(h.asked.map((a) => [a.op, a.params['action']])).toEqual([['db.pitr', 'baseBackup'], ['db.pitr', 'inventory']]);
    expect(h.capable).toEqual([['db.manage', 'db.pitr.archive'], ['db.manage', 'db.pitr.archive']]);
    // After a promotion the row names its archive: the node is told.
    await db.update(databases).set({ pitrArchiveVolume: 'nd-db-orders-data-wal', nodeVolumeName: 'nd-db-orders-data-sb7' }).where(eq(databases.id, 42));
    const promoted = { ...row, nodeVolumeName: 'nd-db-orders-data-sb7', pitrArchiveVolume: 'nd-db-orders-data-wal' };
    h.answers['db.pitr'] = async () => ({ exitCode: 0, lines: ['ND-PITR {}'] });
    expect(await code(deps.baseBackup(promoted, () => undefined))).toEqual([502, 'node_pitr_unconfirmed']);
    h.answers['db.pitr'] = async () => pitr({ error: { status: 409, code: 'node_database_busy', message: 'Another database or Studio operation is running; retry shortly' } }, 1);
    expect(await code(deps.inventory(promoted))).toEqual([409, 'node_database_busy']);
  });

  it('the node’s agent is asked whether it can build a standby at all (db.standby, and the archive’s db.pitr) unless the caller brings its own check', async () => {
    const defaults = nodeDatabaseStandbyDeps(db, row, { agent, assertCapable: async () => undefined });
    await defaults.assertHost?.(row);
    expect(h.hostChecks).toBe(1);
    expect(h.capable.at(-1)).toEqual(['db.standby', 'db.pitr.archive']);
    const own = nodeDatabaseStandbyDeps(db, row, { agent, assertCapable: async () => undefined, assertHost: async () => undefined });
    await own.assertHost?.(row);
    expect(h.hostChecks).toBe(1);
    // The locks are the panel's own, by database id.
    const order: string[] = [];
    await own.maintenance(row, (line: string) => order.push(line), async () => {
      order.push('inside');
      return 'done';
    }).then((result) => expect(result).toBe('done'));
    expect(order).toEqual(['inside']);
    // The start and the probe are the node runtime's own, with the same agent.
    h.answers['docker.inspect'] = async () => ({ exitCode: 1, lines: ['Error: No such object'] });
    h.answers['docker.networkCreate'] = async () => ok();
    h.answers['docker.volumeInspect'] = async () => ok();
    h.answers['docker.pull'] = async () => ok();
    h.answers['db.pitr'] = async () => pitr({ prepared: true });
    h.answers['docker.rm'] = async () => ok();
    h.answers['file.writeEnv'] = async (params) => ({ exitCode: 0, lines: [`wrote .agent-env/${params['name']}.env`] });
    h.answers['docker.runSpec'] = async () => ok();
    h.answers['file.deleteEnv'] = async () => ok();
    h.answers['db.exec'] = async () => ({ exitCode: 0, lines: ['1'] });
    await own.start(row, () => undefined);
    expect(h.asked.some((a) => a.op === 'docker.runSpec' && (a.params['name'] as string) === 'nd-db-orders')).toBe(true);
    expect(await own.probe(row)).toBe(true);
    expect(h.asked.at(-1)?.op).toBe('db.exec');
    // The defaults: the panel's own way of reaching the agent (refused in this file), a real sleep and the clock.
    const bare = nodeDatabaseStandbyDeps(db, row, {});
    expect(await code(bare.volumeExists('nd-db-orders-data'))).toEqual([502, 'node_unreachable']);
    expect(await bare.sleep(0)).toBeUndefined();
    expect(bare.now()).toBeGreaterThan(0);
  });
});
