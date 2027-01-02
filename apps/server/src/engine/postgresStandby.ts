/**
 * N12: a standby replica of a PostgreSQL database on the panel host.
 *
 * lib/databaseStandby.ts decides what may happen; this file does the Docker
 * work. What a standby is made of — its names, its labels, the server flags
 * it starts with and the helper that fills its volume — is
 * engine/standbySpec.ts, the same code a node runs
 * (agentOps/databaseStandby.ts); so are the statements both hosts run
 * (lib/databaseStandbyNames.ts), and the standby's way of working is
 * described there.
 */
import type { Database } from '@ninedeploy/db';
import { decrypt } from '../lib/crypto.js';
import { confirmsMissingContainer } from '../lib/dockerContainerAbsence.js';
import { ensureDockerImage } from '../lib/dockerPull.js';
import { capture, run } from '../lib/exec.js';
import { writeSecretFile } from '../lib/secretFile.js';
import { STANDBY_STATEMENTS, standbyPsqlArgs, standbyReplicationArgs, type StandbyStatement } from '../lib/databaseStandbyNames.js';
import { containerRunning, createDockerVolume, databaseVolumeLabels, ENGINES, resolveDataDir, resolveVolumePath, volumeLabels } from './database.js';
import { NETWORK } from './proxy.js';
import { PITR_ARCHIVE_MOUNT, pitrArchiveOf } from './pitrArchive.js';
import {
  REWIND_HELPER_ROLE, REWIND_TIMEOUT_MS, STANDBY_REWIND_FLAGS, cmdStreams, previousVolumeOf, standbyConninfo, standbyLabels, standbyRewindArgs, standbyServerArgs, type StandbySpec,
} from './standbySpec.js';

export { PREPARE_TIMEOUT_MS, prepareStandbyArgs, prepareStandbyVolume, standbyContainerName, standbyLabels, standbyServerArgs, standbySpec, standbySettings, standbyVolumeName, type StandbySpec } from './standbySpec.js';

const swallow = () => {};
const userOf = (d: Pick<Database, 'username'>): string => d.username ?? 'nine';

export async function createStandbyVolume(d: Database, spec: StandbySpec, standbyId: number, log: (line: string) => void): Promise<void> {
  await createDockerVolume(spec.volume, log, { ...databaseVolumeLabels(d), ...standbyLabels(d, standbyId), 'ninedeploy.database.container': spec.name });
}

/** The docker argv that starts the standby: it comes back with the daemon, and nothing but this panel stops it. With `streaming`, it also streams from the primary (engine/standbySpec.ts). */
export function runStandbyArgs(d: Database, spec: StandbySpec, standbyId: number, envFile: string | null, streaming = false): string[] {
  const args = ['run', '-d', '--name', spec.name, '--network', NETWORK, '--restart', 'unless-stopped'];
  if (d.cpuShares > 0) args.push('--cpu-shares', String(d.cpuShares));
  if (d.cpuLimitMilli > 0) args.push('--cpus', String(d.cpuLimitMilli / 1000));
  if (d.memLimitMb > 0) args.push('--memory', `${d.memLimitMb}m`, '--memory-swap', `${d.memLimitMb}m`);
  // The volume the standby runs on is named in its labels: its own, or the previous volume brought back.
  for (const [key, value] of Object.entries(standbyLabels(d, standbyId, spec.volume))) args.push('--label', `${key}=${value}`);
  args.push('-v', `${spec.volume}:${spec.mount}`, '-v', `${spec.archive}:${PITR_ARCHIVE_MOUNT}`);
  if (envFile) args.push('--env-file', envFile);
  if (streaming && !d.containerName) throw new Error('database has no container name');
  args.push(spec.image, ...standbyServerArgs(streaming && d.containerName ? standbyConninfo(d.containerName, userOf(d)) : null));
  return args;
}

/**
 * Start the standby. Its password travels in a 0600 env-file, as the primary's
 * does. When it streams, the same password is also `PGPASSWORD` in that file:
 * the WAL receiver takes it from the environment, so the container's command
 * stays without a secret.
 */
export async function startStandby(d: Database, spec: StandbySpec, standbyId: number, log: (line: string) => void, streaming = false): Promise<void> {
  await ensureDockerImage(spec.image, log);
  await run('docker', ['rm', '-f', spec.name], {}, swallow).catch(() => undefined);
  const password = decrypt(d.passwordEncrypted);
  const vars = ENGINES.postgres!.env(password);
  const envFile = writeSecretFile('nd-db', 'database.env', `${Object.entries(streaming ? { ...vars, PGPASSWORD: password } : vars).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  log(`Starting standby ${spec.name} on ${spec.volume}${streaming ? ', streaming from the primary' : ''} …`);
  try {
    await run('docker', runStandbyArgs(d, spec, standbyId, envFile.path, streaming), {}, log);
  } finally {
    envFile.cleanup();
  }
}

/**
 * The line in the primary's `pg_hba.conf` that admits its standby's
 * replication connection, and the server reading the file again
 * (lib/databaseStandbyNames.ts). Answers `added` or `present`.
 */
export async function allowStandbyReplication(d: Database): Promise<'added' | 'present'> {
  if (!d.containerName) throw new Error('database has no container name');
  const answer = (await capture('docker', standbyReplicationArgs(d.containerName, userOf(d)), { timeoutMs: 30_000 })).trim();
  if (answer !== 'added' && answer !== 'present') throw new Error(`The primary did not say whether it admits a replication connection (it said: ${answer.slice(0, 120) || 'nothing'})`);
  return answer;
}

export interface StandbyState {
  inRecovery: boolean;
  /** `pg_last_wal_replay_lsn()`; null before the standby replayed anything. */
  replayLsn: string | null;
  /**
   * How the standby receives from the primary: `streaming`, `catchup`,
   * `startup` or `connect`; null when it replays the archive only (or an
   * older agent answers, which cannot say).
   */
  receiver: string | null;
}

/** A state whose standby is connected to its primary and receiving from it. */
export const streamingNow = (state: StandbyState | null): boolean => state?.receiver === 'streaming' || state?.receiver === 'catchup';

/** What the standby's server says, or null while it does not answer (starting, or down). */
export async function standbyState(container: string, user = 'nine'): Promise<StandbyState | null> {
  try {
    const [inRecovery, replayLsn, receiver] = (await capture('docker', standbyPsqlArgs(container, user, STANDBY_STATEMENTS['standby.replayState']), { timeoutMs: 15_000 })).trim().split('|');
    if (inRecovery !== 't' && inRecovery !== 'f') return null;
    return { inRecovery: inRecovery === 't', replayLsn: replayLsn || null, receiver: receiver || null };
  } catch {
    return null;
  }
}

/** `pg_current_wal_lsn()` of the primary. */
export async function primaryLsn(d: Database): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', standbyPsqlArgs(d.containerName, userOf(d), STANDBY_STATEMENTS['standby.currentLsn']), { timeoutMs: 15_000 })).trim();
}

/**
 * The docker argv that rewinds `volume`, the one the database ran on before
 * its promotion, into a standby of the database (engine/standbySpec.ts
 * `STANDBY_REWIND_SCRIPT`): a one-off container of the database's image, as
 * the image's `postgres` user, with no capability, on the panel's network,
 * where the database's container answers by name. The volume is written, the
 * archive only read. The password travels in a 0600 env-file, as everywhere.
 */
export function rewindArgs(d: Database, volume: string, envFile: string): string[] {
  if (!d.containerName) throw new Error('database has no container name');
  const cfg = ENGINES.postgres!;
  const archive = pitrArchiveOf(d);
  if (!archive) throw new Error('database has no WAL archive');
  return [
    'run', '--rm', '-i', ...STANDBY_REWIND_FLAGS, '--label', REWIND_HELPER_ROLE, '--user', 'postgres', '--network', NETWORK, '--env-file', envFile,
    '-v', `${volume}:${resolveVolumePath(cfg, d.version)}`, '-v', `${archive}:${PITR_ARCHIVE_MOUNT}:ro`, '--entrypoint', 'sh', cfg.image(d.version ?? undefined),
    ...standbyRewindArgs(resolveDataDir(cfg, d.version), d.containerName, userOf(d)),
  ];
}

/** The docker argv that lists the containers that mount `volume`, running or not; empty when none does. */
export const volumeUsersArgs = (volume: string): string[] => ['ps', '-aq', '--filter', `volume=${volume}`];

/**
 * Nothing runs on `volume`: said by Docker, and asked before anything is
 * done to a volume the database left (the rewind's script removes a stale
 * `postmaster.pid`, which is safe only then). Throws when a container mounts
 * it, and when Docker cannot say.
 */
export async function assertVolumeUnused(volume: string): Promise<void> {
  const users = (await capture('docker', volumeUsersArgs(volume), { timeoutMs: 30_000 })).trim();
  if (users !== '') throw new Error(`A container still mounts ${volume} (${users.split('\n').length}): it cannot be brought back while one does.`);
}

/**
 * Bring `volume`, the previous volume of this database, back as a standby's:
 * rewound to the fork (lib/databaseStandby.ts decides when). The volume must
 * be this database's own and not the one it runs on; the helper's failure is
 * thrown with what it said, and nothing is started then.
 */
export async function rewindPreviousVolume(d: Database, volume: string, log: (line: string) => void): Promise<void> {
  if (!d.containerName) throw new Error('database has no container name');
  if (volume === d.volumeName) throw new Error(`${volume} is the volume the database runs on; it cannot be brought back while it does.`);
  if (!previousVolumeOf(await volumeLabels(volume), d)) throw new Error(`${volume} is not a volume of this database.`);
  await assertVolumeUnused(volume);
  const image = ENGINES.postgres!.image(d.version ?? undefined);
  await ensureDockerImage(image, log);
  const envFile = writeSecretFile('nd-db', 'rewind.env', `PGPASSWORD=${decrypt(d.passwordEncrypted)}\n`);
  log(`Rewinding ${volume} to the database as it is now …`);
  // The script says everything on stdout (engine/standbySpec.ts), and prints no secret: its connection takes the password from the env file.
  // What it says is the journal's, without pg_rewind's progress ("36 MB (24%)"); its last words are what a failure says.
  const tail: string[] = [];
  const keep = (line: string) => {
    if (/\(\d+%\)/.test(line)) return;
    const said = line.trim().slice(0, 500);
    if (!said) return;
    log(said);
    tail.push(said);
    if (tail.length > 12) tail.shift();
  };
  try {
    await run('docker', rewindArgs(d, volume, envFile.path), { timeoutMs: REWIND_TIMEOUT_MS, heartbeatMs: 60_000, heartbeatLabel: `Rewinding ${volume}` }, keep);
  } catch (err) {
    // How it ended, without the command line it ended in (the script is long, and the helper's own words matter more).
    const message = err instanceof Error ? err.message : String(err);
    const how = /exited with code \d+|was killed by signal \S+/.exec(message)?.[0] ?? message.slice(-200);
    throw new Error(`The rewind of ${volume} failed (${how}): ${tail.join(' | ').slice(-400) || 'nothing was said'}`);
  } finally {
    envFile.cleanup();
  }
}

/** `pg_switch_wal()`: ends the current segment, so the archive gets everything committed so far. Answers the LSN it switched at. */
export async function switchWal(d: Database): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', standbyPsqlArgs(d.containerName, userOf(d), STANDBY_STATEMENTS['standby.switchWal']), { timeoutMs: 30_000 })).trim();
}

/** `pg_promote()`: the standby ends its recovery and becomes a primary on a new timeline. */
export async function promoteStandby(container: string, user = 'nine'): Promise<void> {
  const answer = (await capture('docker', standbyPsqlArgs(container, user, STANDBY_STATEMENTS['standby.promote']), { timeoutMs: 30_000 })).trim();
  if (answer !== 't') throw new Error(`pg_promote() answered ${answer || 'nothing'}`);
}

/**
 * Synchronous replication (N12): whether the primary's commits wait for
 * its standby (`synchronous_standby_names`: the first standby to flush each
 * one). Set with `ALTER SYSTEM`, so it survives a restart of the primary
 * (measured on postgres:18.7) — and lib/databaseStandby.ts lifts it the
 * moment the standby must not be waited for: a commit waits for ever while
 * no standby is connected, and `statement_timeout` does not cut that wait
 * (measured: 30 s waited).
 */
export async function setSynchronous(d: Database, on: boolean): Promise<void> {
  await sqlOnPrimary(d, on ? STANDBY_STATEMENTS['standby.syncOn'] : STANDBY_STATEMENTS['standby.syncOff']);
}

/** Whether the primary's commits wait for a standby now (`synchronous_standby_names` is set); it throws while the primary does not answer. */
export async function synchronousNow(d: Database): Promise<boolean> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', standbyPsqlArgs(d.containerName, userOf(d), STANDBY_STATEMENTS['standby.syncState']), { timeoutMs: 15_000 })).trim() !== '';
}

/** After a promotion the server is a primary: the standby's restore setting has no role there any more. */
export async function resetRestoreSetting(d: Database): Promise<void> {
  await sqlOnPrimary(d, STANDBY_STATEMENTS['standby.resetRestoreSetting']);
}

/**
 * Make the primary refuse writes for the handover (`default_transaction_read_only`):
 * between the WAL switch and its stop nothing may be committed, or it would
 * miss the standby. `resetPrimaryReadOnly` undoes it when a promotion is
 * abandoned; a promoted standby never had the setting (it replays WAL, not
 * configuration files).
 */
export async function setPrimaryReadOnly(d: Database, readOnly: boolean): Promise<void> {
  await sqlOnPrimary(d, readOnly ? STANDBY_STATEMENTS['standby.readOnlyOn'] : STANDBY_STATEMENTS['standby.readOnlyOff']);
}

async function sqlOnPrimary(d: Database, statement: StandbyStatement): Promise<void> {
  if (!d.containerName) throw new Error('database has no container name');
  await capture('docker', standbyPsqlArgs(d.containerName, userOf(d), statement), { timeoutMs: statement.timeoutMs }, Buffer.from(statement.text));
}

/**
 * Stop and remove the standby's container; its volume stays. A clean stop,
 * because the volume is started again under the primary's name after a
 * promotion. `-v` removes only anonymous volumes. A container that is still
 * there afterwards is a failure: its volume must not run under two names.
 */
export async function stopAndRemoveStandby(container: string, log: (line: string) => void): Promise<void> {
  await run('docker', ['stop', '--time', '120', container], {}, log).catch(() => undefined);
  const said: string[] = [];
  await run('docker', ['rm', '-f', '-v', container], {}, (line) => said.push(line)).catch((err: unknown) => {
    if (!confirmsMissingContainer(said, container)) throw err;
  });
}

/** Stop and remove the primary's container; its volume stays. A clean stop first: the shutdown archives the last segment. */
export async function removePrimaryContainer(d: Database, log: (line: string) => void): Promise<void> {
  if (!d.containerName) throw new Error('database has no container name');
  await run('docker', ['stop', '--time', '120', d.containerName], {}, log).catch(() => undefined);
  // The removal is asked for, not insisted on: a promotion resumes with the
  // container already gone (a run cut after its removal, or a failover of a
  // primary the daemon lost). Only a container that remains is a failure — its
  // volume must not run under two names — exactly what stopAndRemoveStandby
  // says of a standby.
  const said: string[] = [];
  await run('docker', ['rm', '-f', '-v', d.containerName], {}, (line) => said.push(line)).catch((err: unknown) => {
    if (!confirmsMissingContainer(said, d.containerName!)) throw err;
  });
}

/** Whether the primary's container exists at all (stopped or running). */
export async function containerExists(container: string): Promise<boolean> {
  try {
    await capture('docker', ['inspect', container, '--format', '{{.Name}}'], { timeoutMs: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/** Docker's own account of a container, for the failover watcher (lib/databaseStandby.ts). */
export interface ContainerFacts {
  /** `created`, `running`, `paused`, `restarting`, `removing`, `exited` or `dead`. */
  status: string;
  /** Times the restart policy started it again; 0 after a start by hand. */
  restartCount: number;
  /** When the container last started: another value means another start (by the policy or by hand). */
  startedAt: string;
  /** Whether the container's command streams from a primary (a standby started with `primary_conninfo`); false for a primary, and for a standby on the archive alone. */
  streaming: boolean;
}

/**
 * What Docker says of container `name`: null when there is no such
 * container. Any other failure is thrown: a daemon that does not answer is
 * not a container that is gone. The restart count and the start time are what
 * tell a primary that keeps dying from one that was started again by hand
 * (measured on Docker 29: a start by hand resets the count to 0 and changes
 * the start time; `docker kill` counts as a stop by hand, and the policy
 * leaves the container `exited`).
 */
export async function containerFacts(name: string): Promise<ContainerFacts | null> {
  try {
    // The command comes last and may hold `|` itself (the archive command does): everything after the third is its JSON.
    const [status, restartCount, startedAt, ...command] = (await capture('docker', ['inspect', name, '--format', '{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}|{{json .Config.Cmd}}'], { timeoutMs: 15_000 })).trim().split('|');
    if (!status || startedAt === undefined) throw new Error(`docker inspect said nothing useful about ${name}`);
    const cmd: string[] = command.length ? (JSON.parse(command.join('|')) as string[]) : [];
    if (!Array.isArray(cmd)) throw new Error(`docker inspect said nothing useful about the command of ${name}`);
    return { status, restartCount: Number.parseInt(restartCount ?? '', 10) || 0, startedAt, streaming: cmdStreams(cmd) };
  } catch (err) {
    if (/no such object/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

export { containerRunning };
