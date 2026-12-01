/** The standby op of a node at the process boundary: the real registry, the real request schema and the real catalogue; only the Docker process is replaced. */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  containers: new Map<string, { labels: Record<string, string>; status: string; restartCount: number; startedAt: string; image: string; cmd: string[]; mounts: Array<{ Name: string; Destination: string; RW: boolean }>; networks: string[] }>(),
  volumes: new Map<string, Record<string, string>>(),
  /** What `spawnValidated` was asked (volume inspect, stop, rm). */
  argv: [] as string[][],
  /** What a streamed docker child answers (exec), and what it was asked. */
  answer: { out: '', stderr: '', code: 0 },
  streamArgv: [] as string[][],
  streamStdin: [] as string[],
  /** `docker inspect` cannot say: the daemon does not answer. */
  daemonDown: false,
  /** What the prepare helper (`docker run`, through `capture`) answers, and what it was asked. */
  runExit: 0,
  runArgv: [] as string[][],
  runStdin: [] as string[],
  /** What `docker rm` answers. */
  rmExit: 0,
  /** What is wrong with `docker volume inspect`: a daemon that cannot answer, or labels that are not JSON. */
  volumeFault: '' as '' | 'daemon' | 'garbage',
  /** The env files a one-off helper was started with, read while the helper ran: its path, its content and its mode. */
  envFiles: [] as Array<{ path: string; content: string; mode: number }>,
  /** A container mounts the volume a rewind is asked for. */
  volumeUsers: false,
  /** The environment each streamed docker child was given (none: the scrubbed one). */
  streamEnv: [] as Array<Record<string, string> | undefined>,
}));

vi.mock('../src/lib/spawnValidated.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/spawnValidated.js')>()),
  spawnValidated: async (_exe: string, argv: string[], onLine: (line: string) => void) => {
    h.argv.push(argv);
    const [verb, ...rest] = argv;
    if (verb === 'volume') {
      if (h.volumeFault === 'daemon') {
        onLine('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
        return 1;
      }
      if (h.volumeFault === 'garbage') {
        onLine('not json at all');
        return 0;
      }
      const labels = h.volumes.get(rest.at(-1)!);
      if (!labels) {
        onLine(`Error: No such volume: ${rest.at(-1)}`);
        return 1;
      }
      onLine(JSON.stringify(labels));
      return 0;
    }
    if (verb === 'stop') return h.containers.has(rest.at(-1)!) ? 0 : 1;
    // What Docker says of the containers that mount a volume (`ps -aq --filter volume=<name>`).
    if (verb === 'ps') {
      if (h.volumeUsers) onLine('0f1e2d3c4b5a');
      return 0;
    }
    if (verb === 'rm') {
      if (h.rmExit) return h.rmExit;
      h.containers.delete(rest.at(-1)!);
      return 0;
    }
    throw new Error(`unexpected docker argv: ${argv.join(' ')}`);
  },
  spawnValidatedStream: (_exe: string, argv: string[], opts: { stdin?: string; env?: Record<string, string> }) => {
    h.streamArgv.push(argv);
    h.streamEnv.push(opts.env);
    const stdout = new PassThrough();
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        h.streamStdin.push(chunk.toString('utf8'));
        callback();
      },
    });
    // A helper started with an env file: the file is read as the helper would read it, while it exists.
    if (argv[0] === 'run') {
      const file = argv[argv.indexOf('--env-file') + 1]!;
      h.envFiles.push({ path: file, content: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777 });
    }
    // `docker inspect` answers from the fake node as it is asked; an exec answers what the test said.
    let answer = h.answer;
    if (argv[0] === 'inspect') {
      const c = h.containers.get(argv.at(-1)!);
      answer = h.daemonDown
        ? { out: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', code: 1 }
        : !c
          ? { out: '', stderr: `Error: No such object: ${argv.at(-1)}`, code: 1 }
          : {
              out: JSON.stringify([{ State: { Status: c.status, StartedAt: c.startedAt }, RestartCount: c.restartCount, Config: { Image: c.image, Cmd: c.cmd, Labels: c.labels }, Mounts: c.mounts.map((m) => ({ Name: m.Name, Destination: m.Destination, RW: m.RW })), NetworkSettings: { Networks: Object.fromEntries(c.networks.map((n) => [n, {}])) } }]),
              stderr: '', code: 0,
            };
    }
    const final = answer;
    const exit = new Promise<{ code: number; stderr: string }>((resolve) => {
      setImmediate(() => {
        stdout.end(final.out);
        resolve({ code: final.code, stderr: final.stderr });
      });
    });
    return { stdout, stdin: opts.stdin === 'pipe' ? stdin : null, exit, kill: () => undefined };
  },
}));

vi.mock('../src/lib/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/exec.js')>()),
  // The one long step the agent runs through the engine's own helper: the extraction of a base backup.
  capture: async (_cmd: string, argv: string[], _opts?: unknown, input?: Buffer) => {
    h.runArgv.push(argv);
    h.runStdin.push(input ? input.toString('utf8') : '');
    return h.runExit === 0 ? '' : Promise.reject(new Error(`docker run exited with ${h.runExit}`));
  },
}));

import { advertisedCapabilities, runRegisteredOp } from '../src/agentOps/index.js';
import { nodeStandbyRequest } from '../src/lib/databaseStandbyNames.js';
import { agentRequestTimeoutMs, isLongAgentRequest, isSealedOnlyAgentOp } from '../src/lib/agentClient.js';
import { pitrServerArgs } from '../src/engine/pitrArchive.js';
import { STANDBY_REPLICATION_SCRIPT, STANDBY_STATEMENTS } from '../src/lib/databaseStandbyNames.js';
import { STANDBY_REWIND_FLAGS, STANDBY_REWIND_SCRIPT, STANDBY_VOLUME_LABEL, standbyConninfo, standbyServerArgs } from '../src/engine/standbySpec.js';

const id = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', archive: 'nd-db-main-data-wal', version: '18', username: 'nine', dbName: 'app' };
const STANDBY = 'nd-db-main-standby';
const SB_VOLUME = 'nd-db-main-data-sb7';
/** The volume the database ran on before a promotion, kept: the one a rewind brings back. */
const KEPT = 'nd-db-main-data-old';
const MOUNT = '/var/lib/postgresql';
const DATA_DIR = '/var/lib/postgresql/18/docker';
const BASE = 'nd-20261128T110000000Z';
const NETWORK = 'nd-dbnet-main';

const own = (): Record<string, string> => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.engine': 'postgres' });
const archiveLabels = (): Record<string, string> => ({ 'ninedeploy.managed': 'pitr-archive', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main' });
type Inspected = { labels: Record<string, string>; status: string; restartCount: number; startedAt: string; image: string; cmd: string[]; mounts: Array<{ Name: string; Destination: string; RW: boolean }>; networks: string[] };
const containerLabels = (): Record<string, string> => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main' });
const primaryContainer = (): Inspected => ({ labels: containerLabels(), status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00.000000000Z', image: 'postgres:18', cmd: pitrServerArgs(), mounts: [{ Name: id.volume, Destination: MOUNT, RW: true }, { Name: id.archive, Destination: '/nd-wal-archive', RW: true }], networks: [NETWORK] });
const standbyContainer = (): Inspected => ({ labels: { ...containerLabels(), 'ninedeploy.database.standby': '7' }, status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00.000000000Z', image: 'postgres:18', cmd: standbyServerArgs(), mounts: [{ Name: SB_VOLUME, Destination: MOUNT, RW: true }, { Name: id.archive, Destination: '/nd-wal-archive', RW: true }], networks: [NETWORK] });

/** Where the agent keeps the env files of the helpers it starts (agent.ts): made by the rewind, and removed here when this file made it. */
const envRoot = path.join(process.cwd(), '.agent-env');
let envRootExisted = true;
beforeAll(() => {
  envRootExisted = existsSync(envRoot);
});
afterAll(() => {
  if (!envRootExisted) rmSync(envRoot, { recursive: true, force: true });
});

beforeEach(() => {
  h.containers.clear();
  h.volumes.clear();
  h.argv.length = 0;
  h.streamArgv.length = 0;
  h.streamStdin.length = 0;
  h.streamEnv.length = 0;
  h.runArgv.length = 0;
  h.runStdin.length = 0;
  h.envFiles.length = 0;
  h.volumeUsers = false;
  h.daemonDown = false;
  h.runExit = 0;
  h.rmExit = 0;
  h.volumeFault = '';
  h.answer = { out: '', stderr: '', code: 0 };
  h.volumes.set(id.volume, own());
  h.volumes.set(id.archive, archiveLabels());
});

const REPLY = 'ND-DB-STANDBY ';
/** Run the op: its reply line apart from the rest of its output. `env` is the environment the registry reads the owner's switches from. */
async function op(params: Record<string, unknown>, sealed = true, env: NodeJS.ProcessEnv = process.env) {
  const lines: string[] = [];
  const code = await runRegisteredOp('db.standby', params, (line) => lines.push(line), { sealed }, env);
  const reply = lines.find((line) => line.startsWith(REPLY));
  return { code, lines: lines.filter((line) => !line.startsWith(REPLY)), reply: reply ? (JSON.parse(reply.slice(REPLY.length)) as Record<string, unknown>) : null };
}
const failure = (reply: Record<string, unknown> | null) => (reply?.['error'] ?? null) as { status: number; code: string; message: string } | null;
const execs = (): string[][] => h.streamArgv.filter((argv) => argv[0] === 'exec');
/** psql's argv for a query of the catalogue. */
const query = (container: string, sql: string): string[] => ['exec', '-u', 'postgres', container, 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];

describe('db.standby: what the node is asked and what it answers', () => {
  it('is advertised with db.standby, sealed only, with a budget for each of its steps', () => {
    expect(advertisedCapabilities({})).toContain('db.standby');
    // The node owner's switches: the capability is a database's, and stays advertised when only the archive is switched off (a standby of a Redis or Valkey database needs no archive); a PostgreSQL request reads the archive's switch itself (below).
    expect(advertisedCapabilities({ NINEDEPLOY_AGENT_DATABASES: 'off' })).not.toContain('db.standby');
    expect(advertisedCapabilities({ NINEDEPLOY_AGENT_PITR: 'off' })).toContain('db.standby');
    expect(advertisedCapabilities({ NINEDEPLOY_AGENT_PITR: 'off' })).not.toContain('db.pitr');
    expect(isSealedOnlyAgentOp('db.standby')).toBe(true);
    expect(agentRequestTimeoutMs('db.standby', { action: 'prepare' })).toBe(6 * 60 * 60_000 + 240_000);
    // The rewind reads the whole previous volume: the extraction's bound.
    expect(agentRequestTimeoutMs('db.standby', { action: 'rewind' })).toBe(6 * 60 * 60_000 + 240_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'stop' })).toBe((120 + 240) * 1000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'sql', statement: 'standby.switchWal' })).toBe(STANDBY_STATEMENTS['standby.switchWal'].timeoutMs + 120_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'sql', statement: 'not in the catalogue' })).toBe(600_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'facts' })).toBe(600_000);
    expect(isLongAgentRequest('db.standby', { action: 'prepare' })).toBe(true);
    expect(isLongAgentRequest('db.standby', { action: 'rewind' })).toBe(true);
    expect(isLongAgentRequest('db.standby', { action: 'facts' })).toBe(false);
  });

  it('refuses the unsealed transport, and a node whose owner switched it off', async () => {
    h.containers.set(id.container, primaryContainer());
    await expect(op({ database: id, action: 'facts', target: 'database' }, false)).rejects.toThrow('accepted only inside a sealed request');
    await expect(op({ database: id, action: 'facts', target: 'database' }, true, { NINEDEPLOY_AGENT_DATABASES: 'off' })).rejects.toThrow('db.standby is disabled on this node by its owner');
    // Nothing was asked of Docker.
    expect(h.streamArgv).toEqual([]);
    expect(h.argv).toEqual([]);
    // Both of the owner's switches are read by the op itself too (reached when the registry was given another environment).
    const previous = process.env['NINEDEPLOY_AGENT_PITR'];
    process.env['NINEDEPLOY_AGENT_PITR'] = 'off';
    try {
      expect(failure((await op({ database: id, action: 'facts', target: 'database' }, true, {})).reply)).toMatchObject({ status: 403, code: 'node_standby_disabled' });
    } finally {
      if (previous === undefined) delete process.env['NINEDEPLOY_AGENT_PITR'];
      else process.env['NINEDEPLOY_AGENT_PITR'] = previous;
    }
    expect(h.streamArgv).toEqual([]);
  });

  it('answers what Docker says of the database’s container, and of its standby’s', async () => {
    const primary = primaryContainer();
    primary.status = 'restarting';
    primary.restartCount = 3;
    h.containers.set(id.container, primary);
    h.containers.set(STANDBY, standbyContainer());
    const { code, reply } = await op({ database: id, action: 'facts', target: 'database' });
    expect([code, reply]).toEqual([0, { facts: { status: 'restarting', restartCount: 3, startedAt: '2026-11-28T10:00:00.000000000Z', streaming: false } }]);
    expect(h.streamArgv).toEqual([['inspect', '--type', 'container', id.container]]);
    // Only ownership is asked: a dying container's state is read without its mounts or command being judged.
    expect((await op({ database: id, action: 'facts', target: 'standby' })).reply).toEqual({ facts: { status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00.000000000Z', streaming: false } });
  });

  it('a standby that streams is recognised by its command, and one on the archive alone too: both are the product\u2019s own', async () => {
    h.containers.set(id.container, primaryContainer());
    const streaming = standbyContainer();
    streaming.cmd = standbyServerArgs(standbyConninfo(id.container, 'nine'));
    h.containers.set(STANDBY, streaming);
    h.answer = { out: 't|0/3000000|streaming\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.replayState' })).reply).toEqual({ out: 't|0/3000000|streaming\n' });
    expect((await op({ database: id, action: 'facts', target: 'standby' })).reply).toEqual({ facts: { status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00.000000000Z', streaming: true } });
    // Streaming to another database's container: not this database's standby.
    streaming.cmd = standbyServerArgs(standbyConninfo('nd-db-other', 'nine'));
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
  });

  it('adds the rule to the primary itself: the catalogue\u2019s script, in its container, as the image\u2019s postgres user', async () => {
    h.containers.set(id.container, primaryContainer());
    h.answer = { out: 'added\n', stderr: '', code: 0 };
    const first = await op({ database: id, action: 'replicationRule' });
    expect([first.code, first.reply]).toEqual([0, { rule: 'added' }]);
    // The primary is bound first (its volume, its archive, its command), then the script runs; the user is its only argument.
    expect(h.streamArgv).toEqual([['inspect', '--type', 'container', id.container], ['exec', '-u', 'postgres', id.container, 'sh', '-c', STANDBY_REPLICATION_SCRIPT, 'standby', 'nine']]);
    h.answer = { out: 'present\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'replicationRule' })).reply).toEqual({ rule: 'present' });
    // A user that is not a role's name never reaches the command line.
    h.streamArgv.length = 0;
    expect(failure((await op({ database: { ...id, username: "nine'; rm -rf /" }, action: 'replicationRule' })).reply)?.message).toBe('The user of the database cannot go into the replication rule');
    expect(h.streamArgv).toEqual([]);
    // An answer that is neither `added` nor `present` is a failure, with what the container said.
    h.answer = { out: '', stderr: 'psql: error: connection refused', code: 1 };
    expect(failure((await op({ database: id, action: 'replicationRule' })).reply)).toMatchObject({ status: 502, code: 'node_standby_failed', message: expect.stringContaining('admits a replication connection') });
    // Without the primary's container: missing, and nothing runs.
    h.containers.delete(id.container);
    expect(failure((await op({ database: id, action: 'replicationRule' })).reply)?.code).toBe('node_standby_missing');
  });

  it('a missing container is an answer; a daemon that cannot say is not', async () => {
    expect((await op({ database: id, action: 'facts', target: 'database' })).reply).toEqual({ facts: null });
    h.containers.set(id.container, primaryContainer());
    h.daemonDown = true;
    const down = await op({ database: id, action: 'facts', target: 'database' });
    expect(down.code).toBe(1);
    expect(failure(down.reply)).toMatchObject({ status: 502, code: 'node_standby_failed', message: expect.stringContaining('Cannot connect to the Docker daemon') });
  });

  it('runs one statement of the catalogue, by name: the argv is built here', async () => {
    h.containers.set(id.container, primaryContainer());
    h.answer = { out: '0/4000000\n', stderr: '', code: 0 };
    const { code, reply } = await op({ database: id, action: 'sql', target: 'database', statement: 'standby.switchWal' });
    expect([code, reply]).toEqual([0, { out: '0/4000000\n' }]);
    expect(execs()).toEqual([query(id.container, 'SELECT pg_switch_wal()')]);
    // A script is read from stdin, and prints nothing.
    expect((await op({ database: id, action: 'sql', target: 'database', statement: 'standby.readOnlyOn' })).code).toBe(0);
    expect(execs().at(-1)).toEqual(['exec', '-i', '-u', 'postgres', id.container, 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-']);
    expect(h.streamStdin.at(-1)).toBe(STANDBY_STATEMENTS['standby.readOnlyOn'].text);
  });

  it('runs a statement in the standby’s container only when it runs the way the product starts it', async () => {
    h.containers.set(id.container, primaryContainer());
    // No standby yet: it is said to be missing, nothing is run.
    const none = await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' });
    expect([none.code, failure(none.reply)?.code]).toEqual([1, 'node_standby_missing']);
    const standby = standbyContainer();
    h.containers.set(STANDBY, standby);
    h.answer = { out: 't|0/3000000\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.replayState' })).reply).toEqual({ out: 't|0/3000000\n' });
    expect(execs().at(-1)).toEqual(query(STANDBY, "SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, ''), coalesce((SELECT status FROM pg_stat_wal_receiver), '')"));
    // The standby's label says which one it is: its volume is read from it.
    expect(standby.mounts[0]!.Name).toBe(SB_VOLUME);
    // Started another way: refused.
    standby.cmd = pitrServerArgs();
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
    standby.cmd = standbyServerArgs();
    standby.mounts[1]!.Name = 'nd-db-main-data-sb7-wal';
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
    expect(execs()).toHaveLength(1);
  });

  it('a statement runs only where the catalogue says, and a failing one is said to fail', async () => {
    h.containers.set(id.container, primaryContainer());
    h.containers.set(STANDBY, standbyContainer());
    // The primary's statement on the standby, and the standby's on the primary.
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.switchWal' })).reply)?.code).toBe('node_standby_failed');
    expect(failure((await op({ database: id, action: 'sql', target: 'database', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_failed');
    expect(failure((await op({ database: id, action: 'sql', target: 'database', statement: 'DROP DATABASE postgres' })).reply)?.code).toBe('node_standby_failed');
    expect(execs()).toEqual([]);
    // The server does not answer.
    h.answer = { out: '', stderr: 'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL:  the database system is starting up', code: 2 };
    const failed = await op({ database: id, action: 'sql', target: 'database', statement: 'standby.currentLsn' });
    expect(failed.code).toBe(1);
    expect(failure(failed.reply)).toMatchObject({ status: 502, code: 'node_standby_statement_failed', message: expect.stringContaining('the database system is starting up') });
    expect(failure(failed.reply)?.message).toContain('standby.currentLsn failed in nd-db-main');
  });

  it('measures the data directory and the room free where it lives, in the database’s own container', async () => {
    h.containers.set(id.container, primaryContainer());
    h.answer = { out: '1048576\t/var/lib/postgresql/18/docker\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'measure', what: 'size' })).reply).toEqual({ lines: ['1048576\t/var/lib/postgresql/18/docker'] });
    h.answer = { out: 'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/vda1 1000 500 2147483648 1% /var/lib/postgresql\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'measure', what: 'free' })).reply).toEqual({ lines: ['Filesystem 1-blocks Used Available Capacity Mounted on', '/dev/vda1 1000 500 2147483648 1% /var/lib/postgresql'] });
    expect(execs()).toEqual([['exec', id.container, 'du', '-sb', DATA_DIR], ['exec', id.container, 'df', '-PB1', MOUNT]]);
    // Without the database's container there is nothing to measure in.
    h.containers.clear();
    expect(failure((await op({ database: id, action: 'measure', what: 'size' })).reply)?.code).toBe('node_standby_missing');
  });

  it('fills the standby’s volume with the panel host’s own helper, from the archive mounted read-only', async () => {
    h.containers.set(id.container, primaryContainer());
    h.volumes.set(SB_VOLUME, { ...own(), 'ninedeploy.database.standby': '7' });
    const { code, reply } = await op({ database: id, action: 'prepare', standbyId: 7, label: BASE });
    expect([code, reply]).toEqual([0, { prepared: true }]);
    expect(h.runArgv).toHaveLength(1);
    const argv = h.runArgv[0]!;
    expect(argv.slice(0, 3)).toEqual(['run', '--rm', '-i']);
    expect(argv).toContain('--network');
    expect(argv).toContain('none');
    expect(argv.filter((_, i) => argv[i - 1] === '-v')).toEqual([`${SB_VOLUME}:${MOUNT}`, `${id.archive}:/nd-wal-archive:ro`]);
    expect(argv.at(-4)).toBe('prepare');
    expect(argv.slice(-3)).toEqual([DATA_DIR, `/nd-wal-archive/base/${BASE}/base.tar.gz`, MOUNT]);
    expect(argv.at(-7)).toBe('postgres:18');
    // The setting the standby starts with travels on stdin.
    expect(h.runStdin).toEqual(["restore_command = 'gzip -dc /nd-wal-archive/wal/%f.gz > \"%p\"'\n"]);
  });

  it('prepare: only this database’s standby’s volume, and a helper that fails is said to fail', async () => {
    h.containers.set(id.container, primaryContainer());
    // No such volume; another database's; this database's data volume (not a standby's).
    expect(failure((await op({ database: id, action: 'prepare', standbyId: 7, label: BASE })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(SB_VOLUME, { ...own(), 'ninedeploy.database.id': '43', 'ninedeploy.database.standby': '7' });
    expect(failure((await op({ database: id, action: 'prepare', standbyId: 7, label: BASE })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(SB_VOLUME, own());
    expect(failure((await op({ database: id, action: 'prepare', standbyId: 7, label: BASE })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(SB_VOLUME, { ...own(), 'ninedeploy.database.standby': '8' });
    expect(failure((await op({ database: id, action: 'prepare', standbyId: 7, label: BASE })).reply)?.code).toBe('node_standby_identity');
    expect(h.runArgv).toEqual([]);
    h.volumes.set(SB_VOLUME, { ...own(), 'ninedeploy.database.standby': '7' });
    h.runExit = 125;
    expect(failure((await op({ database: id, action: 'prepare', standbyId: 7, label: BASE })).reply)).toMatchObject({ status: 502, code: 'node_standby_failed', message: 'docker run exited with 125' });
  });

  it('rewinds the previous volume of the database by the catalogue’s script, in a one-off helper on the database’s own network; the password reaches it as a 0600 env file, never as argv', async () => {
    h.containers.set(id.container, primaryContainer());
    h.volumes.set(KEPT, own());
    h.answer = { out: 'pg_rewind: connected to server\n50/100 kB (50%)\npg_rewind: no rewind required\n', stderr: '', code: 0 };
    const run = await op({ database: id, action: 'rewind', volume: KEPT, env: { PGPASSWORD: 's3cret' } });
    expect([run.code, run.reply]).toEqual([0, { rewound: true }]);
    // The journal gets what the helper said, without its progress.
    expect(run.lines).toEqual(['Rewinding nd-db-main-data-old to the database as it is now …', 'pg_rewind: connected to server', 'pg_rewind: no rewind required']);
    const helper = h.streamArgv.find((argv) => argv[0] === 'run')!;
    const envFile = helper[helper.indexOf('--env-file') + 1]!;
    expect(helper).toEqual([
      'run', '--rm', '-i', ...STANDBY_REWIND_FLAGS, '--label', 'ninedeploy.role=pitr-standby-rewind', '--user', 'postgres', '--network', NETWORK, '--env-file', envFile,
      '-v', `${KEPT}:${MOUNT}`, '-v', `${id.archive}:/nd-wal-archive:ro`, '--entrypoint', 'sh', 'postgres:18', '-c', STANDBY_REWIND_SCRIPT, 'rewind', DATA_DIR, id.container, 'nine',
    ]);
    // The password: a 0600 file in its own directory under the agent's env dir, gone with it once the rewind is over; never a word on the command line, and not in the script either.
    expect(path.relative(envRoot, envFile)).toMatch(/^standby-rewind-[^\\/]+[\\/]rewind\.env$/);
    expect(h.envFiles).toEqual([{ path: envFile, content: 'PGPASSWORD=s3cret\n', mode: process.platform === 'win32' ? expect.any(Number) : 0o600 }]);
    expect(existsSync(path.dirname(envFile))).toBe(false);
    expect(helper.join(' ')).not.toContain('s3cret');
    expect(STANDBY_REWIND_SCRIPT).not.toContain('s3cret');
    expect(STANDBY_REWIND_SCRIPT).toContain('--source-server="host=$2 port=5432 user=$3 dbname=postgres"');
    // What Docker was asked before the helper ran: the volume's labels first, then the database's own volume and archive, then its container.
    expect(h.argv.filter((argv) => argv[0] === 'volume').map((argv) => argv.at(-1))).toEqual([KEPT, id.volume, id.archive]);
    expect(h.streamArgv[0]).toEqual(['inspect', '--type', 'container', id.container]);
  });

  it('rewinds only the previous volume of this database, with the database’s container there to rewind to; a helper that fails is said to fail', async () => {
    h.containers.set(id.container, primaryContainer());
    // The volume the database runs on; one Docker does not know; another database's; the archive, which is not a volume of a database.
    expect(failure((await op({ database: id, action: 'rewind', volume: id.volume, env: {} })).reply)).toMatchObject({ status: 409, code: 'node_standby_identity', message: expect.stringContaining('the volume the database runs on') });
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(KEPT, { ...own(), 'ninedeploy.database.id': '43' });
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(KEPT, archiveLabels());
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)?.code).toBe('node_standby_identity');
    // Nothing ran: only the volumes were looked at.
    expect(h.streamArgv).toEqual([]);
    expect(h.envFiles).toEqual([]);
    expect(h.argv.filter((argv) => argv[0] === 'ps')).toEqual([]);
    // A container still mounts it: Docker is asked, and it is left alone; the helper's script never runs.
    h.volumes.set(KEPT, own());
    h.volumeUsers = true;
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)).toMatchObject({ status: 409, code: 'node_standby_identity', message: `A container still mounts ${KEPT}: it cannot be brought back while one does` });
    expect(h.argv.filter((argv) => argv[0] === 'ps')).toEqual([['ps', '-aq', '--filter', `volume=${KEPT}`]]);
    expect(h.streamArgv).toEqual([]);
    h.volumeUsers = false;
    h.volumes.delete(KEPT);
    // Without the database's container there is nothing to rewind to; on a network it is not on, the helper could not reach it.
    h.volumes.set(KEPT, own());
    h.containers.delete(id.container);
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)?.code).toBe('node_standby_missing');
    h.containers.set(id.container, { ...primaryContainer(), networks: [] });
    expect(failure((await op({ database: id, action: 'rewind', volume: KEPT, env: {} })).reply)).toMatchObject({ status: 502, code: 'node_standby_failed', message: expect.stringContaining('on no network') });
    expect(h.envFiles).toEqual([]);
    // A user that is not a role's name never reaches the script's arguments.
    h.containers.set(id.container, primaryContainer());
    expect(failure((await op({ database: { ...id, username: 'nine; x' }, action: 'rewind', volume: KEPT, env: {} })).reply)?.message).toBe('The user of the database cannot go into a connection string');
    expect(h.streamArgv.filter((argv) => argv[0] === 'run')).toEqual([]);
    // The helper fails: its last words are the failure, and the env file is gone all the same.
    h.answer = { out: 'pg_rewind: connected to server\npg_rewind: error: target server must be shut down cleanly\n', stderr: '', code: 1 };
    const failed = await op({ database: id, action: 'rewind', volume: KEPT, env: { PGPASSWORD: 's3cret' } });
    expect(failed.code).toBe(1);
    expect(failure(failed.reply)).toEqual({ status: 502, code: 'node_standby_failed', message: 'The rewind of nd-db-main-data-old failed (exit 1): pg_rewind: connected to server | pg_rewind: error: target server must be shut down cleanly' });
    expect(h.envFiles).toHaveLength(1);
    expect(existsSync(path.dirname(h.envFiles[0]!.path))).toBe(false);
  });

  it('a standby that is the previous volume brought back is recognised by the volume its labels name, bound to this database', async () => {
    h.containers.set(id.container, primaryContainer());
    h.volumes.set(KEPT, own());
    const returned: Inspected = {
      ...standbyContainer(), labels: { ...containerLabels(), 'ninedeploy.database.standby': '7', [STANDBY_VOLUME_LABEL]: KEPT },
      mounts: [{ Name: KEPT, Destination: MOUNT, RW: true }, { Name: id.archive, Destination: '/nd-wal-archive', RW: true }],
    };
    h.containers.set(STANDBY, returned);
    h.answer = { out: 't|0/3000000|streaming\n', stderr: '', code: 0 };
    expect((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.replayState' })).reply).toEqual({ out: 't|0/3000000|streaming\n' });
    expect(execs()).toEqual([query(STANDBY, "SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, ''), coalesce((SELECT status FROM pg_stat_wal_receiver), '')")]);
    // The volume's labels say it is another database's: not this database's standby.
    h.volumes.set(KEPT, { ...own(), 'ninedeploy.database.id': '43' });
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
    h.volumes.set(KEPT, own());
    // The labels name a volume the container does not mount, and the one the database runs on.
    returned.labels[STANDBY_VOLUME_LABEL] = 'nd-db-main-data-sb9';
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
    returned.labels[STANDBY_VOLUME_LABEL] = id.volume;
    expect(failure((await op({ database: id, action: 'sql', target: 'standby', statement: 'standby.promote' })).reply)?.code).toBe('node_standby_identity');
    // A stop asks only whose container it is: this database's standby's, so it is stopped and removed.
    expect((await op({ database: id, action: 'stop', target: 'standby' })).reply).toEqual({ stopped: true });
    expect(execs()).toHaveLength(1);
  });

  it('stops and removes the database’s container, or its standby’s; a missing one is done', async () => {
    h.containers.set(id.container, primaryContainer());
    h.containers.set(STANDBY, standbyContainer());
    expect((await op({ database: id, action: 'stop', target: 'standby' })).reply).toEqual({ stopped: true });
    expect(h.argv).toEqual([['stop', '--time', '120', STANDBY], ['rm', '-f', '-v', STANDBY]]);
    expect(h.containers.has(STANDBY)).toBe(false);
    expect((await op({ database: id, action: 'stop', target: 'database' })).reply).toEqual({ stopped: true });
    expect(h.containers.has(id.container)).toBe(false);
    expect((await op({ database: id, action: 'stop', target: 'database' })).reply).toEqual({ stopped: false });
    expect(h.argv).toHaveLength(4);
  });

  it('never touches a container, a volume or an archive that is not this database’s', async () => {
    const primary = primaryContainer();
    h.containers.set(id.container, primary);
    h.containers.set(STANDBY, standbyContainer());
    const wrong = async (what: string, mutate: () => void) => {
      mutate();
      const failed = await op({ database: id, action: 'sql', target: 'database', statement: 'standby.currentLsn' });
      expect(failure(failed.reply)?.code, what).toBe('node_standby_identity');
      restore();
    };
    const restore = () => {
      h.volumes.set(id.volume, own());
      h.volumes.set(id.archive, archiveLabels());
      // The same object, as it was: the next change is made to what the fake node holds.
      Object.assign(primary, primaryContainer());
    };
    await wrong('the data volume is another database’s', () => h.volumes.set(id.volume, { ...own(), 'ninedeploy.database.id': '43' }));
    await wrong('the archive is another database’s', () => h.volumes.set(id.archive, { ...archiveLabels(), 'ninedeploy.database.slug': 'other' }));
    await wrong('the archive is missing', () => h.volumes.delete(id.archive));
    await wrong('the container is another database’s', () => {
      primary.labels['ninedeploy.database.id'] = '43';
    });
    await wrong('the image is another', () => {
      primary.image = 'postgres:17';
    });
    await wrong('the data mount changed', () => {
      primary.mounts[0]!.Name = 'nd-db-main-data-sb6';
    });
    await wrong('the archive is not mounted', () => {
      primary.mounts.pop();
    });
    await wrong('the server flags are not the archiving ones', () => {
      primary.cmd = standbyServerArgs();
    });
    await wrong('the data volume is not a PostgreSQL one', () => h.volumes.set(id.volume, { ...own(), 'ninedeploy.database.engine': 'mysql' }));
    // A container under the standby's name that is not this database's is left alone by a stop.
    h.containers.set(STANDBY, { ...standbyContainer(), labels: { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '43', 'ninedeploy.database.slug': 'main' } });
    expect(failure((await op({ database: id, action: 'stop', target: 'standby' })).reply)?.code).toBe('node_standby_identity');
    expect(h.containers.has(STANDBY)).toBe(true);
    // Only inspections were asked: no statement, no helper, no stop, no removal.
    expect(h.argv.every((argv) => argv[0] === 'volume')).toBe(true);
    expect(execs()).toEqual([]);
    expect(h.runArgv).toEqual([]);
  });

  it('an answer too large for the channel is refused, not cut; a daemon that cannot inspect a volume, or labels it cannot read, are failures', async () => {
    h.containers.set(id.container, primaryContainer());
    // More than a mebibyte from a statement: the child is killed and nothing of it is parsed.
    h.answer = { out: 'x'.repeat(1024 * 1024 + 1), stderr: '', code: 0 };
    const big = await op({ database: id, action: 'sql', target: 'database', statement: 'standby.currentLsn' });
    expect([big.code, failure(big.reply)]).toMatchObject([1, { status: 502, code: 'node_standby_failed', message: expect.stringContaining('larger than') }]);
    h.answer = { out: '1\n', stderr: '', code: 0 };
    h.volumeFault = 'daemon';
    expect(failure((await op({ database: id, action: 'measure', what: 'size' })).reply)?.message).toContain('Could not inspect volume');
    h.volumeFault = 'garbage';
    expect(failure((await op({ database: id, action: 'sql', target: 'database', statement: 'standby.currentLsn' })).reply)?.message).toContain('Could not read the labels of volume');
    // Only the first statement reached Docker: the two others were refused before anything ran.
    expect(execs()).toHaveLength(1);
  });

  it('a removal that fails is an error: the volume must not run under two names at once', async () => {
    h.containers.set(id.container, primaryContainer());
    h.rmExit = 1;
    const failed = await op({ database: id, action: 'stop', target: 'database' });
    expect(failed.code).toBe(1);
    expect(failure(failed.reply)).toMatchObject({ status: 502, code: 'node_standby_failed', message: expect.stringContaining('removing nd-db-main exited with 1') });
  });

  it('takes every field of every action, and nothing else', () => {
    const facts = { database: id, action: 'facts', target: 'database' };
    expect(nodeStandbyRequest.safeParse(facts).success).toBe(true);
    expect(nodeStandbyRequest.safeParse({ ...facts, sql: 'SELECT 1' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'facts' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'facts', target: 'helper' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'shell', argv: ['rm', '-rf', '/'] }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'prepare', standbyId: 7 }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'prepare', standbyId: 0, label: BASE }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'prepare', standbyId: 7, label: 'base.tar.gz; rm -rf /' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'measure', what: 'swap' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'sql', target: 'database', statement: 'x'.repeat(65) }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ database: id, action: 'sql', target: 'database', statement: 'standby.switchWal', sql: 'SELECT 1' }).success).toBe(false);
    // The rewind: the volume and the helper's environment, and nothing else. A value is one line, and a key is what an env file takes.
    const rewind = { database: id, action: 'rewind', volume: KEPT, env: { PGPASSWORD: 'x' } };
    expect(nodeStandbyRequest.safeParse(rewind).success).toBe(true);
    expect(nodeStandbyRequest.safeParse({ ...rewind, env: {} }).success).toBe(true);
    expect(nodeStandbyRequest.safeParse({ ...rewind, script: 'rm -rf /' }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...rewind, volume: '/var/lib/postgresql' }).success).toBe(false);
    const { env: _env, ...rewindWithoutEnv } = rewind;
    expect(nodeStandbyRequest.safeParse(rewindWithoutEnv).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...rewind, env: { pgpassword: 'x' } }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...rewind, env: { PGPASSWORD: 'a\nb' } }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...rewind, env: { PGPASSWORD: 'a\0b' } }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...rewind, env: { PGPASSWORD: 'x'.repeat(1025) } }).success).toBe(false);
    // The identity: the archive is named, and nothing else is taken.
    const { archive: _archive, ...withoutArchive } = id;
    expect(nodeStandbyRequest.safeParse({ ...facts, database: withoutArchive }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...facts, database: { ...id, password: 'x' } }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...facts, database: { ...id, container: 'nd-db-main; rm -rf /' } }).success).toBe(false);
    expect(nodeStandbyRequest.safeParse({ ...facts, database: { ...id, archive: '/var/lib/postgresql' } }).success).toBe(false);
    // A bad request throws before anything is asked of Docker.
    expect(h.streamArgv).toEqual([]);
  });
});

describe('db.standby: a replica\u2019s standby (a Redis or Valkey database)', () => {
  const replicaId = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', version: '8.8', engine: 'redis' };
  const ownRedis = (): Record<string, string> => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.engine': 'redis' });
  const redisDatabase = (): Inspected => ({ labels: containerLabels(), status: 'running', restartCount: 0, startedAt: '2026-12-01T10:00:00.000000000Z', image: 'redis:8.8', cmd: ['--requirepass', 'a-password'], mounts: [{ Name: id.volume, Destination: '/data', RW: true }], networks: [NETWORK] });
  const redisStandby = (volume = SB_VOLUME): Inspected => ({
    labels: { ...containerLabels(), 'ninedeploy.database.standby': '7', [STANDBY_VOLUME_LABEL]: volume }, status: 'running', restartCount: 0, startedAt: '2026-12-01T11:00:00.000000000Z', image: 'redis:8.8',
    cmd: ['--requirepass', 'a-password', '--replicaof', 'nd-db-main', '6379', '--masterauth', 'a-password'], mounts: [{ Name: volume, Destination: '/data', RW: true }], networks: [NETWORK],
  });
  const CLI = ['exec', '-e', 'REDISCLI_AUTH'];
  const env = { REDISCLI_AUTH: 'the-password' };
  beforeEach(() => {
    h.volumes.clear();
    h.volumes.set(id.volume, ownRedis());
    h.containers.set(id.container, redisDatabase());
    h.containers.set(STANDBY, redisStandby());
    h.answer = { out: '# Replication\r\nrole:master\r\nmaster_repl_offset:5\r\n', stderr: '', code: 0 };
  });

  it('runs one command of the catalogue by name, in the database\u2019s own container or its standby\u2019s, with the password in the docker client\u2019s environment and on no command line', async () => {
    const state = await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.state', env });
    expect(state.code).toBe(0);
    expect(state.reply).toEqual({ out: '# Replication\r\nrole:master\r\nmaster_repl_offset:5\r\n' });
    expect(execs()).toEqual([['exec', '-e', 'REDISCLI_AUTH', 'nd-db-main', 'redis-cli', '--no-raw', 'INFO', 'replication']]);
    // The docker client reads the variable from its own environment and copies it into the exec: the value is nowhere on a command line. (The first streamed child is the container's inspect, given no variable.)
    expect(h.streamEnv.at(-1)).toEqual(env);
    expect(h.streamEnv.filter(Boolean)).toEqual([env]);
    expect(JSON.stringify(execs())).not.toContain('the-password');

    h.streamArgv.length = 0;
    h.streamEnv.length = 0;
    h.answer = { out: 'OK', stderr: '', code: 0 };
    expect((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.hold', ms: 600_000, env })).reply).toEqual({ out: 'OK' });
    expect(execs().at(-1)).toEqual([...CLI, 'nd-db-main', 'redis-cli', '--no-raw', 'CLIENT', 'PAUSE', '600000', 'WRITE']);
    expect((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.promote', env })).reply).toEqual({ out: 'OK' });
    expect(execs().at(-1)).toEqual([...CLI, STANDBY, 'redis-cli', '--no-raw', 'REPLICAOF', 'NO', 'ONE']);
    expect((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.save', env })).reply).toEqual({ out: 'OK' });
    expect(execs().at(-1)?.slice(-1)).toEqual(['BGSAVE']);
    // The line channel was asked for the data volume's labels only (the binding); the streamed one for the container's inspect and the commands.
    expect(h.argv.every((argv) => argv.slice(0, 2).join(' ') === 'volume inspect')).toBe(true);
  });

  it('runs the commands of synchronous replication by name, on the database alone: the setting, and what the server holds', async () => {
    h.answer = { out: 'OK', stderr: '', code: 0 };
    expect((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.syncOn', env })).reply).toEqual({ out: 'OK' });
    expect(execs().at(-1)).toEqual([...CLI, 'nd-db-main', 'redis-cli', '--no-raw', 'CONFIG', 'SET', 'min-replicas-to-write', '1']);
    expect((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.syncOff', env })).reply).toEqual({ out: 'OK' });
    expect(execs().at(-1)).toEqual([...CLI, 'nd-db-main', 'redis-cli', '--no-raw', 'CONFIG', 'SET', 'min-replicas-to-write', '0']);
    h.answer = { out: '1) "min-replicas-to-write"\r\n2) "0"\r\n', stderr: '', code: 0 };
    expect((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.syncState', env })).reply).toEqual({ out: '1) "min-replicas-to-write"\r\n2) "0"\r\n' });
    expect(execs().at(-1)).toEqual([...CLI, 'nd-db-main', 'redis-cli', '--no-raw', 'CONFIG', 'GET', 'min-replicas-to-write']);
    // A standby is not where a database is told: refused, nothing run.
    expect(failure((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.syncOn', env })).reply)?.message).toContain('does not run on the standby');
    expect(execs()).toHaveLength(3);
  });

  it('refuses a command that is not the catalogue\u2019s, or does not run on that target, or whose argument is missing or not a number; nothing is run then', async () => {
    const refused = async (params: Record<string, unknown>, words: string) => {
      const run = await op({ database: replicaId, action: 'command', target: 'database', env, ...params });
      expect(failure(run.reply)).toMatchObject({ status: 502, code: 'node_standby_failed' });
      expect(failure(run.reply)?.message).toContain(words);
    };
    await refused({ command: 'FLUSHALL' }, 'Unknown standby command: FLUSHALL');
    await refused({ command: 'replica.promote' }, 'does not run on the database');
    await refused({ command: 'replica.hold' }, 'takes a number of milliseconds from 1 to 86400000');
    await refused({ command: 'replica.state', ms: 5 }, 'takes no argument');
    // A request carries the name and its argument, nothing of a command: the schema is strict.
    for (const params of [
      { command: 'replica.state', words: ['CONFIG', 'SET', 'dir', '/'] },
      { command: 'replica.state', env: { ...env, OTHER: 'x' } },
      { command: 'replica.state', env: { REDISCLI_AUTH: 'two\nlines' } },
      { command: 'replica.hold', ms: 5, extra: 1 },
      { command: 'replica.hold', ms: 0 },
      { command: 'replica.hold', ms: 1.5 },
    ]) {
      await expect(op({ database: replicaId, action: 'command', target: 'database', env, ...params })).rejects.toThrow();
    }
    expect(execs()).toEqual([]);
  });

  it('binds to the database: its volume this database\u2019s and of its engine, its container this database\u2019s on the image with the volume mounted; the standby on its own volume, or the one it brought back', async () => {
    h.volumes.set(id.volume, { ...ownRedis(), 'ninedeploy.database.engine': 'postgres' });
    expect(failure((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.state', env })).reply)).toMatchObject({ status: 409, code: 'node_standby_identity', message: 'The data volume is not this managed redis database' });
    h.volumes.set(id.volume, ownRedis());
    h.containers.set(id.container, { ...redisDatabase(), image: 'redis:9' });
    expect(failure((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.state', env })).reply)?.message).toBe('The redis container identity or image changed');
    h.containers.set(id.container, { ...redisDatabase(), mounts: [{ Name: 'nd-db-other-data', Destination: '/data', RW: true }] });
    expect(failure((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.state', env })).reply)?.message).toBe('The redis data mount changed');
    h.containers.set(id.container, redisDatabase());

    // The standby: on another volume, or not this database's.
    h.containers.set(STANDBY, redisStandby('nd-db-other-data-sb7'));
    expect(failure((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.state', env })).reply)?.message).toBe('The standby container identity, image or data mount changed');
    h.containers.set(STANDBY, { ...redisStandby(), labels: { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '43', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.standby': '7' } });
    expect(failure((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.state', env })).reply)?.code).toBe('node_standby_identity');
    // The previous volume brought back: its labels say it is this database's, of its engine.
    h.volumes.set(KEPT, ownRedis());
    h.containers.set(STANDBY, redisStandby(KEPT));
    expect((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.state', env })).code).toBe(0);
    // A container that is not there.
    h.containers.delete(STANDBY);
    expect(failure((await op({ database: replicaId, action: 'command', target: 'standby', command: 'replica.state', env })).reply)).toMatchObject({ status: 409, code: 'node_standby_missing' });
    expect(execs()).toHaveLength(1);
  });

  it('reads the node owner\u2019s switches as the request needs them: the database\u2019s always, the archive\u2019s for a PostgreSQL standby only', async () => {
    const previous = process.env['NINEDEPLOY_AGENT_PITR'];
    process.env['NINEDEPLOY_AGENT_PITR'] = 'off';
    try {
      expect((await op({ database: replicaId, action: 'command', target: 'database', command: 'replica.state', env })).code).toBe(0);
      expect(failure((await op({ database: id, action: 'facts', target: 'database' })).reply)).toMatchObject({ status: 403, code: 'node_standby_disabled' });
      // The database's switch is the registry's: the op is not even run.
      process.env['NINEDEPLOY_AGENT_DATABASES'] = 'off';
      await expect(op({ database: replicaId, action: 'facts', target: 'database' })).rejects.toThrow('NINEDEPLOY_AGENT_DATABASES=off');
    } finally {
      if (previous === undefined) delete process.env['NINEDEPLOY_AGENT_PITR'];
      else process.env['NINEDEPLOY_AGENT_PITR'] = previous;
      delete process.env['NINEDEPLOY_AGENT_DATABASES'];
    }
  });

  it('says what Docker does of the database\u2019s container and of its standby\u2019s by the replica\u2019s identity, and stops either', async () => {
    expect((await op({ database: replicaId, action: 'facts', target: 'standby' })).reply).toMatchObject({ facts: { status: 'running', restartCount: 0, startedAt: '2026-12-01T11:00:00.000000000Z' } });
    expect((await op({ database: replicaId, action: 'stop', target: 'standby' })).reply).toEqual({ stopped: true });
    expect(h.argv.filter((argv) => argv[0] === 'rm')).toEqual([['rm', '-f', '-v', STANDBY]]);
    // The identity is the replica's: no archive, an engine of its own; a PostgreSQL identity is not accepted for it.
    await expect(op({ database: { ...id, engine: 'redis' }, action: 'facts', target: 'database' })).rejects.toThrow();
    await expect(op({ database: { ...replicaId, engine: 'mongodb' }, action: 'facts', target: 'database' })).rejects.toThrow();
    await expect(op({ database: { ...replicaId, archive: 'nd-db-main-data-wal' }, action: 'facts', target: 'database' })).rejects.toThrow();
  });
});
