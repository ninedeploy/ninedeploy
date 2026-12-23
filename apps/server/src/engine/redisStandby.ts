/**
 * N12: a standby replica of a Redis or Valkey database on the panel host — the
 * Docker and server work. lib/cacheStandby.ts decides what may happen; what a
 * standby of these engines is was measured on the real images before it was
 * designed (November 30, 2026, `.temp_files/wip-20261127/n12/ha-probe-redis.mjs`;
 * redis 8.8.4 and Valkey 9.1.4):
 *
 *  - a replica is the primary's own container command and two arguments more,
 *    `--replicaof <primary> 6379 --masterauth <password>`: it links in about six
 *    seconds (the primary waits five before a diskless sync), has the primary's
 *    keys, refuses writes, and a write is on it within a second;
 *  - persistence is the product's own for these engines (an RDB at `/data` by
 *    the save points and at a clean stop); `BGSAVE` writes the replica's volume;
 *  - `CONFIG REWRITE` fails on a server started from the command line, so a
 *    promotion cannot stay where the replica runs: the promoted volume is
 *    started again under the primary's name with the primary's command, as the
 *    PostgreSQL promotion does;
 *  - `CLIENT PAUSE … WRITE` holds the primary's writes while the replica catches
 *    up (a held write is never executed);
 *  - a previous volume started with the replication arguments resyncs by itself.
 *
 * The password is where the primary already keeps it, on the container's
 * command line (`--requirepass`; engine/database.ts says why), and once more as
 * `--masterauth`, for the replication connection. The cli inside a container
 * takes it from the environment, as everywhere (`redisCliCommand`).
 */
import type { Database } from '@ninedeploy/db';
import { dbCommandEnv, redisCliCommand } from '../lib/databaseCommands.js';
import { decrypt } from '../lib/crypto.js';
import { ensureDockerImage } from '../lib/dockerPull.js';
import { capture, run } from '../lib/exec.js';
import { containerRunning, createDockerVolume, databaseVolumeLabels, ENGINES, probeDatabaseCredentials, resolveVolumePath, removeVolume, volumeExists } from './database.js';
import { NETWORK } from './proxy.js';
import { removePrimaryContainer, stopAndRemoveStandby } from './postgresStandby.js';
import { standbyContainerName, standbyLabels, standbyVolumeName } from './standbySpec.js';

/** The engines a standby replica is offered for beside PostgreSQL: the two that replicate the Redis way. KeyDB and Dragonfly are not offered. */
export const REPLICA_ENGINES: ReadonlySet<string> = new Set(['redis', 'valkey']);
export const isReplicaEngine = (engine: string): boolean => REPLICA_ENGINES.has(engine);

/** How long the replica may take to link to the primary and finish its first sync. */
export const LINK_TIMEOUT_MS = 2 * 60_000;
/** How long the primary's writes are held for the handover: longer than the stop of the primary can take (its clean stop saves the dataset). */
export const PAUSE_MS = 10 * 60_000;
/** How long the replica may take to have everything the primary acknowledged. */
export const CATCHUP_TIMEOUT_MS = 2 * 60_000;
/** How long the promoted replica may take to save its dataset (the RDB of a large one is written by a child process). */
export const PERSIST_TIMEOUT_MS = 10 * 60_000;
const PERSIST_POLL_MS = 500;
const COMMAND_TIMEOUT_MS = 15_000;

/**
 * The standby's command: the primary's own (its password, engine/database.ts)
 * and the replication ones — whom to follow, on the image's port, and with
 * which password. The image's entrypoint prepends the server to a leading `--`.
 */
export function replicaArgs(primaryContainer: string, password: string): string[] {
  if (!/^nd-db-[a-z0-9][a-z0-9_.-]*$/.test(primaryContainer)) throw new Error(`Not the container of a managed database: ${primaryContainer}`);
  return ['--requirepass', password, '--replicaof', primaryContainer, '6379', '--masterauth', password];
}

/** The docker argv that starts the standby: it comes back with the daemon, carries the database's limits and the labels of a standby, on `volume`. */
export function runReplicaArgs(d: Database, standbyId: number, volume: string, password: string): string[] {
  const cfg = ENGINES[d.engine];
  if (!cfg || !isReplicaEngine(d.engine)) throw new Error(`No standby replica is offered for a ${d.engine} database`);
  if (!d.containerName) throw new Error('database has no container name');
  const args = ['run', '-d', '--name', standbyContainerName(d.slug), '--network', NETWORK, '--restart', 'unless-stopped'];
  if (d.cpuShares > 0) args.push('--cpu-shares', String(d.cpuShares));
  if (d.cpuLimitMilli > 0) args.push('--cpus', String(d.cpuLimitMilli / 1000));
  if (d.memLimitMb > 0) args.push('--memory', `${d.memLimitMb}m`, '--memory-swap', `${d.memLimitMb}m`);
  // The volume the standby runs on is named in its labels.
  for (const [key, value] of Object.entries(standbyLabels(d, standbyId, volume))) args.push('--label', `${key}=${value}`);
  args.push('-v', `${volume}:${resolveVolumePath(cfg, d.version)}`);
  args.push(cfg.image(d.version ?? undefined), ...replicaArgs(d.containerName, password));
  return args;
}

/** The standby's volume: its own, labelled as the database's and as the standby's. */
export async function createReplicaVolume(d: Database, standbyId: number, log: (line: string) => void): Promise<void> {
  const volume = standbyVolumeName(d.slug, standbyId);
  await createDockerVolume(volume, log, { ...databaseVolumeLabels(d), ...standbyLabels(d, standbyId), 'ninedeploy.database.container': standbyContainerName(d.slug) });
}

/** Start the standby's container on `volume`: the database's image, as a replica of the database. A leftover of the same name goes first; the volume keeps the data. */
export async function startReplica(d: Database, standbyId: number, volume: string, log: (line: string) => void): Promise<void> {
  const cfg = ENGINES[d.engine];
  if (!cfg || !isReplicaEngine(d.engine)) throw new Error(`No standby replica is offered for a ${d.engine} database`);
  const image = cfg.image(d.version ?? undefined);
  await ensureDockerImage(image, log);
  await run('docker', ['rm', '-f', standbyContainerName(d.slug)], {}, () => undefined).catch(() => undefined);
  log(`Starting standby ${standbyContainerName(d.slug)} on ${volume}, a replica of ${d.containerName} …`);
  await run('docker', runReplicaArgs(d, standbyId, volume, decrypt(d.passwordEncrypted)), {}, log);
}

/** One section of the server's `INFO` as a map, read the same way on the panel host and on a node; empty when nothing reads as a field. */
export function infoOf(out: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = /^([a-z_0-9]+):(.*)$/.exec(line.trim());
    if (m) info[m[1]!] = m[2]!;
  }
  return info;
}

/** One section of the server's `INFO`, as a map; null while the server does not answer. */
export async function serverInfo(engine: string, container: string, password: string, section: string): Promise<Record<string, string> | null> {
  const cmd = redisCliCommand(engine, container, password, 'INFO', section);
  try {
    const out = await capture('docker', cmd.argv, { ...dbCommandEnv(cmd), timeoutMs: COMMAND_TIMEOUT_MS });
    const info = infoOf(out);
    return Object.keys(info).length > 0 ? info : null;
  } catch {
    return null;
  }
}

/**
 * The server's answer to one command, as the reply's value: a status reply as
 * it stands (`OK`), a string as its text, an integer as its digits. An error
 * reply is thrown with the server's words. Null while the server does not
 * answer, and for a nil.
 *
 * The cli is asked for its typed form (`--no-raw`). Under `docker exec` its
 * output is a pipe, and there it prints raw by default: an error reply bare,
 * with the exit status 0, so a refusal and an answer cannot be told apart
 * (measured on redis:8.8 and valkey:9.1, November 30, 2026). In the typed form
 * an error carries `(error)`, a string is quoted, an integer is
 * `(integer) N` and a nil `(nil)`; a status reply stands as it is, and
 * `INFO` is printed raw either way.
 */
export async function ask(engine: string, container: string, password: string, ...command: string[]): Promise<string | null> {
  const cmd = redisCliCommand(engine, container, password, '--no-raw', ...command);
  let out: string;
  try {
    out = (await capture('docker', cmd.argv, { ...dbCommandEnv(cmd), timeoutMs: COMMAND_TIMEOUT_MS })).trim();
  } catch {
    return null;
  }
  return readReply(out, command.join(' '));
}

/**
 * A server's answer, as the cli printed it, read once for both hosts: nothing
 * said is no answer (null); an error reply is thrown with the server's words
 * (`what` names the command); else the reply's value ({@link typedReply}).
 */
export function readReply(out: string, what: string): string | null {
  const text = out.trim();
  // Nothing said is no answer.
  if (text === '') return null;
  const error = /^\(error\)\s*(.*)$/m.exec(text);
  if (error) throw new Error(`${what} was refused: ${error[1]!.slice(0, 200)}`);
  return typedReply(text);
}

/** What the cli prints for one reply in its typed form, as the reply's value (null for a nil). */
export function typedReply(out: string): string | null {
  if (out === '(nil)') return null;
  const integer = /^\(integer\) (-?\d+)$/.exec(out);
  if (integer) return integer[1]!;
  if (out.length >= 2 && out.startsWith('"') && out.endsWith('"')) return unquote(out);
  return out;
}

const C_ESCAPES: Record<string, number> = { n: 10, r: 13, t: 9, a: 7, b: 8 };

/**
 * A string as the cli quotes it (its `sdscatrepr`): `\\`, `\\"`, `\n`, `\r`,
 * `\t`, `\a`, `\b`, and `\xHH` for every other byte that is not printable
 * in ASCII, read back as the UTF-8 it was.
 */
function unquote(quoted: string): string {
  const text = Buffer.from(quoted.slice(1, -1), 'utf8');
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== 0x5c) {
      bytes.push(text[i]!);
      continue;
    }
    const next = text[i + 1]!;
    if (next === 0x78) {
      bytes.push(Number.parseInt(text.subarray(i + 2, i + 4).toString('ascii'), 16));
      i += 3;
    } else {
      bytes.push(C_ESCAPES[String.fromCharCode(next)] ?? next);
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export interface ReplicaState {
  /** `role` of `INFO replication`: `master`, or `slave` while it follows a primary. */
  role: 'master' | 'slave';
  /** Whether the replication link to the primary is up. */
  linked: boolean;
  /** A sync with the primary is in progress (the first one, or one after a link that could not be resumed). */
  syncing: boolean;
  /** The primary's offset as the replica knows it, and how far the replica applied it: their distance is the lag in bytes. */
  masterOffset: number;
  replicaOffset: number;
  /** Seconds since the last exchange with the primary; null while the link is down or the server does not say. */
  lastIoSecondsAgo: number | null;
}

/** What the standby's server says of its replication, or null while it does not answer (or is neither a master nor a replica). */
export async function replicaState(engine: string, container: string, password: string): Promise<ReplicaState | null> {
  return replicaStateOf(await serverInfo(engine, container, password, 'replication'));
}

/** The replication section as the replica's state; null when there is none, or it is neither a master nor a replica. */
export function replicaStateOf(info: Record<string, string> | null): ReplicaState | null {
  if (!info) return null;
  const role = info['role'];
  if (role !== 'master' && role !== 'slave') return null;
  const lastIo = Number(info['master_last_io_seconds_ago']);
  return {
    role,
    linked: info['master_link_status'] === 'up',
    syncing: info['master_sync_in_progress'] === '1',
    masterOffset: Number(info['master_repl_offset']) || 0,
    replicaOffset: Number(info['slave_repl_offset']) || 0,
    lastIoSecondsAgo: info['master_last_io_seconds_ago'] === undefined || !Number.isFinite(lastIo) ? null : lastIo,
  };
}

/** The primary's replication offset: how far its writes go. It throws while the primary does not answer. */
export async function primaryOffset(engine: string, container: string, password: string): Promise<number> {
  const info = await serverInfo(engine, container, password, 'replication');
  if (!info) throw new Error('The primary does not answer.');
  return offsetOf(info);
}

/** The replication offset an `INFO replication` names. */
export const offsetOf = (info: Record<string, string>): number => Number(info['master_repl_offset']) || 0;

/** Hold every write on the primary for `ms`: a held write is never executed, and the clients wait. The pause lives in the primary's memory: its restart ends it. */
export async function pauseWrites(engine: string, container: string, password: string, ms = PAUSE_MS): Promise<void> {
  const answer = await ask(engine, container, password, 'CLIENT', 'PAUSE', String(ms), 'WRITE');
  if (answer !== 'OK') throw new Error(`The primary did not hold its writes: ${answer ?? 'it does not answer'}`);
}

/** Let the primary's writes go again: what a handover that is abandoned does. */
export async function resumeWrites(engine: string, container: string, password: string): Promise<void> {
  const answer = await ask(engine, container, password, 'CLIENT', 'UNPAUSE');
  if (answer !== 'OK') throw new Error(`The primary did not let its writes go: ${answer ?? 'it does not answer'}`);
}

/**
 * Synchronous replication, the Redis way: `min-replicas-to-write`. With
 * 1, the database refuses a write while no replica is linked, or one more
 * than ten seconds behind (`min-replicas-max-lag`, the default; measured on
 * redis 8.8.4 and valkey 9.1.4: refused at once with the replica stopped,
 * after about eleven seconds with it paused). In the server's memory alone,
 * as the server runs without a config file: a restart of the database forgets
 * it, and lib/cacheStandby.ts sets it again.
 */
export async function replicaWrites(engine: string, container: string, password: string, on: boolean): Promise<void> {
  const answer = await ask(engine, container, password, 'CONFIG', 'SET', 'min-replicas-to-write', on ? '1' : '0');
  if (answer !== 'OK') throw new Error(`The database was not told to ${on ? 'refuse writes without its standby' : 'write without its standby'}: ${answer ?? 'it does not answer'}`);
}

/** Whether the database's writes wait for a replica now (`min-replicas-to-write`); null while the server does not answer. */
export async function replicaWritesNow(engine: string, container: string, password: string): Promise<boolean | null> {
  const reply = await ask(engine, container, password, 'CONFIG', 'GET', 'min-replicas-to-write');
  return reply === null ? null : minReplicasOf(reply) > 0;
}

/** What a `CONFIG GET min-replicas-to-write` reply names, as the cli prints a list (`1) "min-replicas-to-write"`, `2) "1"`; measured on redis:8.8): 0 when nothing reads as a number. */
export function minReplicasOf(reply: string): number {
  const value = /^2\) "?(\d+)"?$/m.exec(reply);
  return value ? Number(value[1]) : 0;
}

/** The standby ends its replication and becomes the primary: from here it takes writes. */
export async function promoteReplica(engine: string, container: string, password: string): Promise<void> {
  const answer = await ask(engine, container, password, 'REPLICAOF', 'NO', 'ONE');
  if (answer !== 'OK') throw new Error(`The standby was not promoted: ${answer ?? 'it does not answer'}`);
}

/**
 * Make the server's dataset durable on its volume: `BGSAVE`, then a wait for
 * the save to end well and nothing to have changed since (the RDB at
 * `/data/dump.rdb` is what the volume starts from; a server that was not
 * saved keeps its dataset in memory only). Nothing changes on a promoted
 * standby between its promotion and this, so the save is the whole dataset.
 */
export async function persistDataset(engine: string, container: string, password: string, wait: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), timeoutMs = PERSIST_TIMEOUT_MS): Promise<void> {
  return persistWith(
    {
      persistence: () => serverInfo(engine, container, password, 'persistence'),
      save: () => ask(engine, container, password, 'BGSAVE'),
    },
    wait,
    timeoutMs,
  );
}

/** What the save is asked through: the engine's own functions on the panel host, the node's hands on a node. */
export interface PersistenceAsks {
  /** `INFO persistence`; null while the server does not answer. */
  persistence(): Promise<Record<string, string> | null>;
  /** `BGSAVE`; null while the server does not answer, and a throw with its words when it refuses. */
  save(): Promise<string | null>;
}

/** The refusal of a `BGSAVE` while another save runs (one of the server's own save points). */
export const saveIsRunning = (err: unknown): boolean => err instanceof Error && /save already in progress/i.test(err.message);

/**
 * {@link persistDataset}'s work, for either host's asks: `BGSAVE`, then the
 * wait for the save to end well and nothing to have changed since. A save that
 * was running already is waited for; it may have begun before the last writes,
 * so this one follows unless it left nothing out.
 */
export async function persistWith(asks: PersistenceAsks, wait: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), timeoutMs = PERSIST_TIMEOUT_MS): Promise<void> {
  const persistence = async () => {
    const info = await asks.persistence();
    if (!info) throw new Error('The server does not answer; its dataset cannot be saved.');
    return info;
  };
  /** Whether the save that runs from here is this one: false while another was running already. */
  const begin = async (): Promise<boolean> => {
    let started: string | null;
    try {
      started = await asks.save();
    } catch (err) {
      if (saveIsRunning(err)) return false;
      throw err;
    }
    if (started === null) throw new Error('The server does not answer; its dataset cannot be saved.');
    return true;
  };
  let before = await persistence();
  let own = await begin();
  for (let poll = 0; poll * PERSIST_POLL_MS <= timeoutMs; poll++) {
    if (poll > 0) await wait(PERSIST_POLL_MS);
    const info = await persistence();
    // Until a save ends, the status and the time are those of the one before it.
    if (info['rdb_bgsave_in_progress'] !== '0') continue;
    const failed = info['rdb_last_bgsave_status'] === 'err';
    if (!own) {
      if (!failed && info['rdb_changes_since_last_save'] === '0') return;
      before = info;
      own = await begin();
      continue;
    }
    if (failed) throw new Error('The server could not save its dataset: its last background save failed');
    if (info['rdb_changes_since_last_save'] === '0' || info['rdb_last_save_time'] !== before['rdb_last_save_time']) return;
  }
  throw new Error(`The server did not save its dataset within ${Math.round(timeoutMs / 1000)} seconds`);
}

export { containerRunning, probeDatabaseCredentials, removePrimaryContainer, removeVolume, stopAndRemoveStandby, volumeExists };
