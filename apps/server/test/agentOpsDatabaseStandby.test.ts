/** The standby op of a node at the process boundary: the real registry, the real request schema and the real catalogue; only the Docker process is replaced. */
import { PassThrough, Writable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  containers: new Map<string, { labels: Record<string, string>; status: string; restartCount: number; startedAt: string; image: string; cmd: string[]; mounts: Array<{ Name: string; Destination: string; RW: boolean }> }>(),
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
    if (verb === 'rm') {
      if (h.rmExit) return h.rmExit;
      h.containers.delete(rest.at(-1)!);
      return 0;
    }
    throw new Error(`unexpected docker argv: ${argv.join(' ')}`);
  },
  spawnValidatedStream: (_exe: string, argv: string[], opts: { stdin?: string }) => {
    h.streamArgv.push(argv);
    const stdout = new PassThrough();
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        h.streamStdin.push(chunk.toString('utf8'));
        callback();
      },
    });
    // `docker inspect` answers from the fake node as it is asked; an exec answers what the test said.
    let answer = h.answer;
    if (argv[0] === 'inspect') {
      const c = h.containers.get(argv.at(-1)!);
      answer = h.daemonDown
        ? { out: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', code: 1 }
        : !c
          ? { out: '', stderr: `Error: No such object: ${argv.at(-1)}`, code: 1 }
          : {
              out: JSON.stringify([{ State: { Status: c.status, StartedAt: c.startedAt }, RestartCount: c.restartCount, Config: { Image: c.image, Cmd: c.cmd, Labels: c.labels }, Mounts: c.mounts.map((m) => ({ Name: m.Name, Destination: m.Destination, RW: m.RW })) }]),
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
import { standbyConninfo, standbyServerArgs } from '../src/engine/standbySpec.js';

const id = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', archive: 'nd-db-main-data-wal', version: '18', username: 'nine', dbName: 'app' };
const STANDBY = 'nd-db-main-standby';
const SB_VOLUME = 'nd-db-main-data-sb7';
const MOUNT = '/var/lib/postgresql';
const DATA_DIR = '/var/lib/postgresql/18/docker';
const BASE = 'nd-20261128T110000000Z';

const own = (): Record<string, string> => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.engine': 'postgres' });
const archiveLabels = (): Record<string, string> => ({ 'ninedeploy.managed': 'pitr-archive', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main' });
type Inspected = { labels: Record<string, string>; status: string; restartCount: number; startedAt: string; image: string; cmd: string[]; mounts: Array<{ Name: string; Destination: string; RW: boolean }> };
const containerLabels = (): Record<string, string> => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main' });
const primaryContainer = (): Inspected => ({ labels: containerLabels(), status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00.000000000Z', image: 'postgres:18', cmd: pitrServerArgs(), mounts: [{ Name: id.volume, Destination: MOUNT, RW: true }, { Name: id.archive, Destination: '/nd-wal-archive', RW: true }] });
const standbyContainer = (): Inspected => ({ labels: { ...containerLabels(), 'ninedeploy.database.standby': '7' }, status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00.000000000Z', image: 'postgres:18', cmd: standbyServerArgs(), mounts: [{ Name: SB_VOLUME, Destination: MOUNT, RW: true }, { Name: id.archive, Destination: '/nd-wal-archive', RW: true }] });

beforeEach(() => {
  h.containers.clear();
  h.volumes.clear();
  h.argv.length = 0;
  h.streamArgv.length = 0;
  h.streamStdin.length = 0;
  h.runArgv.length = 0;
  h.runStdin.length = 0;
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
    // The node owner's switches: a standby replays an archive and runs a database.
    expect(advertisedCapabilities({ NINEDEPLOY_AGENT_DATABASES: 'off' })).not.toContain('db.standby');
    expect(advertisedCapabilities({ NINEDEPLOY_AGENT_PITR: 'off' })).not.toContain('db.standby');
    expect(isSealedOnlyAgentOp('db.standby')).toBe(true);
    expect(agentRequestTimeoutMs('db.standby', { action: 'prepare' })).toBe(6 * 60 * 60_000 + 240_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'stop' })).toBe((120 + 240) * 1000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'sql', statement: 'standby.switchWal' })).toBe(STANDBY_STATEMENTS['standby.switchWal'].timeoutMs + 120_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'sql', statement: 'not in the catalogue' })).toBe(600_000);
    expect(agentRequestTimeoutMs('db.standby', { action: 'facts' })).toBe(600_000);
    expect(isLongAgentRequest('db.standby', { action: 'prepare' })).toBe(true);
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
