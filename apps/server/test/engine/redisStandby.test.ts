/**
 * N12: engine/redisStandby.ts — what a standby of a Redis or Valkey database
 * is started with, what is asked of the two servers, and how each answer is
 * read. The shell is swapped for one that records and answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ninedeploy/db';

const h = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; opts?: Record<string, unknown> }>,
  /** What the next `capture` answers, in order; then `answer`. */
  queue: [] as string[],
  answer: '',
  /** `capture` throws this. */
  fault: null as string | null,
}));

vi.mock('../../src/lib/dockerPull.js', () => ({ ensureDockerImage: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/crypto.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/crypto.js')>('../../src/lib/crypto.js');
  return { ...actual, decrypt: (v: string) => v.replace(/^enc:/, '') };
});
vi.mock('../../src/lib/exec.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/exec.js')>('../../src/lib/exec.js');
  const reply = () => (h.queue.length > 0 ? h.queue.shift()! : h.answer);
  return {
    ...actual,
    capture: vi.fn(async (cmd: string, args: string[], opts?: unknown) => {
      h.calls.push({ cmd, args, ...(opts ? { opts: opts as Record<string, unknown> } : {}) });
      if (h.fault) throw new Error(h.fault);
      return reply();
    }),
    run: vi.fn(async (cmd: string, args: string[]) => {
      h.calls.push({ cmd, args });
      if (h.fault) throw new Error(h.fault);
    }),
  };
});

import {
  ask, createReplicaVolume, isReplicaEngine, minReplicasOf, persistDataset, primaryOffset, promoteReplica, replicaArgs, replicaState, replicaWrites, replicaWritesNow, resumeWrites, runReplicaArgs,
  serverInfo, startReplica, pauseWrites, typedReply,
} from '../../src/engine/redisStandby.js';

const row = (over: Partial<Database> = {}): Database => ({
  id: 7, name: 'cache', slug: 'cache', engine: 'redis', version: '8.8', status: 'running', containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data', username: null, passwordEncrypted: 'enc:secret',
  dbName: null, memLimitMb: 512, cpuLimitMilli: 1500, cpuShares: 1024, ownerUserId: 3, serverId: null, ...over,
} as unknown as Database);

const info = (lines: Record<string, string>): string => Object.entries(lines).map(([k, v]) => `${k}:${v}`).join('\r\n');
const REPLICATION = info({ role: 'slave', master_host: 'nd-db-cache', master_link_status: 'up', master_sync_in_progress: '0', master_repl_offset: '120', slave_repl_offset: '100', master_last_io_seconds_ago: '1' });
const execs = () => h.calls.filter((c) => c.args[0] === 'exec');

beforeEach(() => {
  h.calls = [];
  h.queue = [];
  h.answer = '';
  h.fault = null;
});

describe('what the standby is started with', () => {
  it('the engines it is offered for', () => {
    expect(isReplicaEngine('redis')).toBe(true);
    expect(isReplicaEngine('valkey')).toBe(true);
    // Not KeyDB and Dragonfly: they replicate their own way.
    expect(isReplicaEngine('keydb')).toBe(false);
    expect(isReplicaEngine('postgres')).toBe(false);
  });

  it('the primary\'s own command and the replication ones: whom to follow, on the image\'s port, with the password twice', () => {
    expect(replicaArgs('nd-db-cache', 'secret')).toEqual(['--requirepass', 'secret', '--replicaof', 'nd-db-cache', '6379', '--masterauth', 'secret']);
    // Only the container of a managed database is followed.
    expect(() => replicaArgs('other', 'secret')).toThrow('Not the container of a managed database');
    expect(() => replicaArgs('nd-db-cache; rm -rf /', 'secret')).toThrow('Not the container of a managed database');
  });

  it('comes back with the daemon, carries the database\'s limits and the labels of a standby, on the volume it is told; the image is the database\'s', () => {
    const args = runReplicaArgs(row(), 4, 'nd-db-cache-data-sb4', 'secret');
    expect(args.slice(0, 8)).toEqual(['run', '-d', '--name', 'nd-db-cache-standby', '--network', 'ninedeploy', '--restart', 'unless-stopped']);
    expect(args).toEqual(expect.arrayContaining(['--cpu-shares', '1024', '--cpus', '1.5', '--memory', '512m', '--memory-swap', '512m']));
    expect(args).toContain('--label', 'ninedeploy.managed=database', '--label', 'ninedeploy.database.standby=4', '--label', 'ninedeploy.database.volume=nd-db-cache-data-sb4');
    expect(args).toContain('-v', 'nd-db-cache-data-sb4:/data');
    expect(args.slice(args.indexOf('redis:8.8') + 1)).toEqual(replicaArgs('nd-db-cache', 'secret'));
    // A Valkey database's standby is the image of that database.
    expect(runReplicaArgs(row({ engine: 'valkey', version: '9.1' }), 4, 'v', 's')).toContain('valkey/valkey:9.1');
    // Without limits, none are sent; without a container, nothing is followed.
    expect(runReplicaArgs(row({ cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0 }), 4, 'v', 's').some((a) => a.startsWith('--cpu') || a.startsWith('--memory'))).toBe(false);
    expect(() => runReplicaArgs(row({ containerName: null }), 4, 'v', 's')).toThrow('no container name');
    expect(() => runReplicaArgs(row({ engine: 'mysql' }), 4, 'v', 's')).toThrow('No standby replica is offered for a mysql database');
  });

  it('the standby\'s volume is labelled as the database\'s and as the standby\'s', async () => {
    await createReplicaVolume(row(), 4, () => undefined);
    const args = h.calls.at(-1)!.args;
    expect(args.slice(0, 2)).toEqual(['volume', 'create']);
    expect(args.at(-1)).toBe('nd-db-cache-data-sb4');
    const labels = Object.fromEntries(args.filter((a) => a.includes('=')).map((a) => a.split('=') as [string, string]));
    expect(labels).toMatchObject({
      'ninedeploy.managed': 'database', 'ninedeploy.database.id': '7', 'ninedeploy.database.slug': 'cache', 'ninedeploy.database.standby': '4', 'ninedeploy.database.engine': 'redis', 'ninedeploy.database.container': 'nd-db-cache-standby',
    });
  });

  it('a leftover of the standby\'s name goes first, then the container, on the volume it is told', async () => {
    const said: string[] = [];
    await startReplica(row(), 4, 'nd-db-cache-data', (line) => said.push(line));
    expect(h.calls.map((c) => c.args.slice(0, 3))).toEqual([['rm', '-f', 'nd-db-cache-standby'], ['run', '-d', '--name']]);
    expect(h.calls[1]!.args).toEqual(runReplicaArgs(row(), 4, 'nd-db-cache-data', 'secret'));
    expect(said[0]).toBe('Starting standby nd-db-cache-standby on nd-db-cache-data, a replica of nd-db-cache …');
  });
});

describe('what is asked of the servers', () => {
  it('the cli runs inside the container with the password in its environment, never on its command line', async () => {
    h.answer = REPLICATION;
    expect(await serverInfo('redis', 'nd-db-cache-standby', 'secret', 'replication')).toEqual({
      role: 'slave', master_host: 'nd-db-cache', master_link_status: 'up', master_sync_in_progress: '0', master_repl_offset: '120', slave_repl_offset: '100', master_last_io_seconds_ago: '1',
    });
    const call = execs()[0]!;
    expect(call.args).toEqual(['exec', '-e', 'REDISCLI_AUTH', 'nd-db-cache-standby', 'redis-cli', 'INFO', 'replication']);
    expect(call.opts).toEqual({ env: { REDISCLI_AUTH: 'secret' }, timeoutMs: 15_000 });
    // Valkey's cli is the one the product uses for every Redis-family engine.
    h.calls = [];
    h.answer = REPLICATION;
    await serverInfo('valkey', 'c', 'secret', 'replication');
    expect(execs()[0]!.args[4]).toBe('redis-cli');
  });

  it('silence is null: an empty answer, a fault, nothing that reads as a field', async () => {
    expect(await serverInfo('redis', 'c', 'secret', 'replication')).toBeNull();
    h.fault = 'Cannot connect to the Docker daemon';
    expect(await serverInfo('redis', 'c', 'secret', 'replication')).toBeNull();
    h.fault = null;
    h.answer = '# Replication\r\n';
    expect(await serverInfo('redis', 'c', 'secret', 'replication')).toBeNull();
  });

  it('the answer to a command is asked for in the cli\'s typed form, and given as the reply\'s value; an error reply is thrown with the server\'s words; silence is null', async () => {
    h.answer = 'OK\r\n';
    expect(await ask('redis', 'c', 'secret', 'REPLICAOF', 'NO', 'ONE')).toBe('OK');
    // Under `docker exec` the cli prints raw by default, an error reply bare and with the exit status 0 (measured on redis:8.8 and valkey:9.1): the typed form is asked for, where an error carries `(error)`.
    expect(execs()[0]!.args).toEqual(['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', '--no-raw', 'REPLICAOF', 'NO', 'ONE']);
    h.answer = '(error) READONLY You can\'t write against a read only replica.\r\n';
    await expect(ask('redis', 'c', 'secret', 'SET', 'k', '1')).rejects.toThrow('SET k 1 was refused: READONLY You can\'t write against a read only replica.');
    h.fault = 'container is not running';
    expect(await ask('redis', 'c', 'secret', 'PING')).toBeNull();
  });

  it('what the cli prints in its typed form is read back as the reply: a string unquoted, an integer, a nil', () => {
    // As redis-cli quotes a string (its sdscatrepr): the escapes, and `\xHH` for the bytes that are not printable in ASCII.
    expect(typedReply('"1"')).toBe('1');
    expect(typedReply('"say \\"hi\\"\\\\back"')).toBe('say "hi"\\back');
    expect(typedReply('"line\\nline\\t\\a"')).toBe('line\nline\t\u0007');
    expect(typedReply('"caf\\xc3\\xa9 \\xe2\\x82\\xac"')).toBe('café €');
    expect(typedReply('(integer) 5')).toBe('5');
    expect(typedReply('(integer) -12')).toBe('-12');
    expect(typedReply('(nil)')).toBeNull();
    // A status reply stands as it is; so does what is not recognised.
    expect(typedReply('PONG')).toBe('PONG');
    expect(typedReply('Background saving started')).toBe('Background saving started');
  });

  it('the standby says whether it follows the database, whether the link is up, and how far it applied what it has', async () => {
    h.answer = REPLICATION;
    expect(await replicaState('redis', 'c', 'secret')).toEqual({ role: 'slave', linked: true, syncing: false, masterOffset: 120, replicaOffset: 100, lastIoSecondsAgo: 1 });
    h.answer = info({ role: 'slave', master_link_status: 'down', master_sync_in_progress: '1', master_repl_offset: '0', slave_repl_offset: '0' });
    expect(await replicaState('redis', 'c', 'secret')).toEqual({ role: 'slave', linked: false, syncing: true, masterOffset: 0, replicaOffset: 0, lastIoSecondsAgo: null });
    h.answer = info({ role: 'master', connected_slaves: '1', master_repl_offset: '120' });
    expect(await replicaState('redis', 'c', 'secret')).toMatchObject({ role: 'master', linked: false });
    // Neither a master nor a replica, or no answer: null.
    h.answer = info({ role: 'sentinel' });
    expect(await replicaState('redis', 'c', 'secret')).toBeNull();
    h.answer = '';
    expect(await replicaState('redis', 'c', 'secret')).toBeNull();
  });

  it('the primary says how far its writes go; silence is not zero', async () => {
    h.answer = info({ role: 'master', master_repl_offset: '120' });
    expect(await primaryOffset('redis', 'nd-db-cache', 'secret')).toBe(120);
    expect(execs()[0]!.args[3]).toBe('nd-db-cache');
    h.answer = '';
    await expect(primaryOffset('redis', 'nd-db-cache', 'secret')).rejects.toThrow('The primary does not answer.');
  });

  it('the primary holds its writes for the handover and lets them go; the standby is promoted where it stands; anything else is said', async () => {
    h.answer = 'OK';
    await pauseWrites('redis', 'nd-db-cache', 'secret');
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CLIENT', 'PAUSE', '600000', 'WRITE']);
    await pauseWrites('redis', 'nd-db-cache', 'secret', 5_000);
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CLIENT', 'PAUSE', '5000', 'WRITE']);
    await resumeWrites('redis', 'nd-db-cache', 'secret');
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CLIENT', 'UNPAUSE']);
    await promoteReplica('redis', 'nd-db-cache-standby', 'secret');
    expect(execs().at(-1)!.args.slice(6)).toEqual(['REPLICAOF', 'NO', 'ONE']);
    h.answer = 'NOAUTH Authentication required.';
    await expect(pauseWrites('redis', 'nd-db-cache', 'secret')).rejects.toThrow('The primary did not hold its writes: NOAUTH Authentication required.');
    h.answer = '';
    await expect(promoteReplica('redis', 'c', 'secret')).rejects.toThrow('The standby was not promoted: it does not answer');
    await expect(resumeWrites('redis', 'c', 'secret')).rejects.toThrow('The primary did not let its writes go: it does not answer');
  });

  it('the dataset is saved and waited for: nothing changing since the last save, and no save running', async () => {
    h.queue = [
      info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '7', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' }),
      'Background saving started',
      info({ rdb_bgsave_in_progress: '1', rdb_changes_since_last_save: '7', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' }),
      info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '0', rdb_last_save_time: '101', rdb_last_bgsave_status: 'ok' }),
    ];
    const waits: number[] = [];
    await persistDataset('redis', 'c', 'secret', async (ms) => { waits.push(ms); });
    expect(execs().map((c) => c.args.slice(5).filter((a) => a !== '--no-raw'))).toEqual([['INFO', 'persistence'], ['BGSAVE'], ['INFO', 'persistence'], ['INFO', 'persistence']]);
    expect(waits).toEqual([500]);
  });

  it('a dataset that was saved already needs no wait; a save that fails or never ends is said', async () => {
    // Nothing changed since the last save: the RDB on the volume is the dataset, whatever BGSAVE does.
    h.queue = [info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '0', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' }), 'Background saving started', info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '0', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' })];
    await persistDataset('redis', 'c', 'secret', async () => { throw new Error('no wait expected'); });
    // The last save failed.
    h.queue = [info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '3', rdb_last_save_time: '100', rdb_last_bgsave_status: 'err' }), 'Background saving started', info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '3', rdb_last_save_time: '100', rdb_last_bgsave_status: 'err' })];
    await expect(persistDataset('redis', 'c', 'secret', async () => undefined)).rejects.toThrow('could not save its dataset');
    // A save that never ends: given up after the bound (here one second, polled every half).
    h.answer = info({ rdb_bgsave_in_progress: '1', rdb_changes_since_last_save: '3', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok' });
    await expect(persistDataset('redis', 'c', 'secret', async () => undefined, 1_000)).rejects.toThrow('did not save its dataset within 1 seconds');
    // A server that does not answer cannot be saved.
    h.answer = '';
    await expect(persistDataset('redis', 'c', 'secret', async () => undefined)).rejects.toThrow('does not answer; its dataset cannot be saved');
  });
});

describe('a save that is not this one', () => {
  const at = (over: Record<string, string>) => info({ rdb_bgsave_in_progress: '0', rdb_changes_since_last_save: '3', rdb_last_save_time: '100', rdb_last_bgsave_status: 'ok', ...over });
  const RUNNING = '(error) ERR Background save already in progress';
  const saves = () => execs().filter((c) => c.args.includes('BGSAVE')).length;

  it('F2044: one that was running already is waited for, and this one follows when it left changes out or failed', async () => {
    h.queue = [at({ rdb_bgsave_in_progress: '1' }), RUNNING, at({ rdb_bgsave_in_progress: '1' }), at({ rdb_changes_since_last_save: '0', rdb_last_save_time: '101' })];
    await persistDataset('redis', 'c', 'secret', async () => undefined);
    expect(saves()).toBe(1);
    for (const left of [at({ rdb_last_save_time: '101' }), at({ rdb_last_bgsave_status: 'err' })]) {
      h.calls.length = 0;
      h.queue = [at({ rdb_bgsave_in_progress: '1' }), RUNNING, left, 'Background saving started', at({ rdb_bgsave_in_progress: '1' }), at({ rdb_changes_since_last_save: '0', rdb_last_save_time: '102' })];
      await persistDataset('redis', 'c', 'secret', async () => undefined);
      expect(saves()).toBe(2);
    }
  });

  it('F2045: the failure of an earlier save is not this one\u2019s, which is waited for', async () => {
    h.queue = [at({ rdb_last_bgsave_status: 'err' }), 'Background saving started', at({ rdb_bgsave_in_progress: '1', rdb_last_bgsave_status: 'err' }), at({ rdb_changes_since_last_save: '0', rdb_last_save_time: '101' })];
    await persistDataset('redis', 'c', 'secret', async () => undefined);
  });
});

describe('synchronous replication', () => {
  it('the database refuses writes without its replica, or writes alone, by CONFIG SET; what it holds is read from the list the cli prints', async () => {
    h.answer = 'OK';
    await replicaWrites('redis', 'nd-db-cache', 'secret', true);
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CONFIG', 'SET', 'min-replicas-to-write', '1']);
    await replicaWrites('valkey', 'nd-db-kv', 'secret', false);
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CONFIG', 'SET', 'min-replicas-to-write', '0']);
    h.answer = '1) "min-replicas-to-write"\n2) "1"\n';
    expect(await replicaWritesNow('redis', 'nd-db-cache', 'secret')).toBe(true);
    expect(execs().at(-1)!.args.slice(6)).toEqual(['CONFIG', 'GET', 'min-replicas-to-write']);
    h.answer = '1) "min-replicas-to-write"\n2) "0"\n';
    expect(await replicaWritesNow('redis', 'nd-db-cache', 'secret')).toBe(false);
    // Nothing that reads as a number is none.
    expect(minReplicasOf('')).toBe(0);
    expect(minReplicasOf('1) "min-replicas-to-write"\n2) "x"\n')).toBe(0);
    // The server's refusal comes with its words; a server that does not answer is null, and a setting is not told.
    h.answer = '(error) NOAUTH Authentication required.';
    await expect(replicaWrites('redis', 'nd-db-cache', 'secret', true)).rejects.toThrow('CONFIG SET min-replicas-to-write 1 was refused: NOAUTH Authentication required.');
    h.answer = '';
    expect(await replicaWritesNow('redis', 'nd-db-c', 'secret')).toBeNull();
    await expect(replicaWrites('redis', 'nd-db-c', 'secret', true)).rejects.toThrow('The database was not told to refuse writes without its standby: it does not answer');
  });
});
