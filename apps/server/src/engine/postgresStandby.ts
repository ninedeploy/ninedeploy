/**
 * N12: a standby replica of a PostgreSQL database on the panel host.
 *
 * The standby is built the way a recovery is (engine/postgresPitr.ts): the
 * newest base backup of the database's WAL archive, extracted into a volume of
 * its own, with `standby.signal` and the archive's `restore_command`. It then
 * replays the archive as the primary fills it: no streaming, no replication
 * role, nothing the primary has to allow. With `archive_timeout` 60 s a commit
 * is on the standby within about a minute, and a few seconds after a WAL
 * switch (measured on postgres:18.7). lib/databaseStandby.ts decides what may
 * happen; this file does the Docker work.
 *
 * `archive_mode=always` on the standby is what makes a promotion keep the
 * archive whole: a promoted standby writes on a new timeline, and the
 * timeline's history file reaches the archive at once only when the server
 * that promotes archives. Re-archiving what the standby replays changes
 * nothing (the archive command compares first).
 */
import type { Database } from '@ninedeploy/db';
import { decrypt } from '../lib/crypto.js';
import { ensureDockerImage } from '../lib/dockerPull.js';
import { capture, run } from '../lib/exec.js';
import { writeSecretFile } from '../lib/secretFile.js';
import { containerRunning, createDockerVolume, databaseVolumeLabels, ENGINES, resolveDataDir, resolveVolumePath } from './database.js';
import { NETWORK } from './proxy.js';
import {
  PITR_ARCHIVE_COMMAND, PITR_ARCHIVE_MOUNT, PITR_BASE_DIR, PITR_HELPER_FLAGS, PITR_OWNERSHIP_CAPS, PITR_RESTORE_COMMAND, pitrArchiveOf,
} from './pitrArchive.js';

const swallow = () => {};

/** How long the extraction of a base backup may take (the recovery's bound). */
const PREPARE_TIMEOUT_MS = 6 * 60 * 60_000;

/** The standby's container: a managed database name (every rule for `nd-db-*` applies to it). */
export const standbyContainerName = (slug: string): string => `nd-db-${slug}-standby`;
/** The standby's volume. Resolves to its database in the inventory (lib/inventory.ts); after a promotion it is the database's own volume. */
export const standbyVolumeName = (slug: string, standbyId: number): string => `nd-db-${slug}-data-sb${standbyId}`;

/**
 * The server flags of the standby. Command-line settings win over
 * `postgresql.auto.conf`. `hot_standby` is on by default; it is said here
 * because the standby's whole point is to answer reads while it replays.
 */
export function standbyServerArgs(): string[] {
  return ['-c', 'archive_mode=always', '-c', `archive_command=${PITR_ARCHIVE_COMMAND}`, '-c', 'hot_standby=on'];
}

export interface StandbySpec {
  name: string;
  image: string;
  /** The standby's own data volume. */
  volume: string;
  /** The archive of the primary, mounted read-write (the standby archives on a promotion). */
  archive: string;
  mount: string;
  dataDir: string;
}

export function standbySpec(d: Database, standbyId: number): StandbySpec {
  const cfg = ENGINES.postgres!;
  const archive = pitrArchiveOf(d);
  if (!archive || !d.volumeName) throw new Error('database has no volume name');
  return {
    name: standbyContainerName(d.slug),
    image: cfg.image(d.version ?? undefined),
    volume: standbyVolumeName(d.slug, standbyId),
    archive,
    mount: resolveVolumePath(cfg, d.version),
    dataDir: resolveDataDir(cfg, d.version),
  };
}

/** How the standby's container and volume are labelled: the database's own, and which standby it is. */
export function standbyLabels(d: Pick<Database, 'id' | 'slug'>, standbyId: number): Record<string, string> {
  return { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': String(d.id), 'ninedeploy.database.slug': d.slug, 'ninedeploy.database.standby': String(standbyId) };
}

export async function createStandbyVolume(d: Database, spec: StandbySpec, standbyId: number, log: (line: string) => void): Promise<void> {
  await createDockerVolume(spec.volume, log, { ...databaseVolumeLabels(d), ...standbyLabels(d, standbyId), 'ninedeploy.database.container': spec.name });
}

/** The docker argv that extracts base backup `label` into the standby's volume and makes it a standby. */
export function prepareStandbyArgs(spec: StandbySpec, label: string): string[] {
  return [
    'run', '--rm', '-i', ...PITR_HELPER_FLAGS, ...PITR_OWNERSHIP_CAPS, '--user', '0',
    '--label', 'ninedeploy.role=pitr-standby-build',
    '-v', `${spec.volume}:${spec.mount}`, '-v', `${spec.archive}:${PITR_ARCHIVE_MOUNT}:ro`, '--entrypoint', 'sh', spec.image,
    '-c',
    'set -eu; mkdir -p "$1"; tar -xzf "$2" -C "$1"; touch "$1/standby.signal"; cat >> "$1/postgresql.auto.conf"; chown -R postgres:postgres "$3"; chmod 700 "$1"',
    'prepare', spec.dataDir, `${PITR_BASE_DIR}/${label}/base.tar.gz`, spec.mount,
  ];
}

/** The setting the standby starts with; appended to `postgresql.auto.conf` on stdin. */
export const standbySettings = `restore_command = '${PITR_RESTORE_COMMAND}'\n`;

/**
 * Fill the standby's volume from base backup `label`. Root only for the
 * ownership (tar, chown, chmod), in a networkless container of the database's
 * image; the base backup lands in the standby's own volume.
 */
export async function prepareStandbyVolume(spec: StandbySpec, label: string, log: (line: string) => void): Promise<void> {
  log(`Extracting base backup ${label} into ${spec.volume} …`);
  await capture('docker', prepareStandbyArgs(spec, label), { timeoutMs: PREPARE_TIMEOUT_MS, heartbeatMs: 60_000, heartbeatLabel: `Extracting ${label}`, onProgress: log }, Buffer.from(standbySettings));
}

/** The docker argv that starts the standby: it comes back with the daemon, and nothing but this panel stops it. */
export function runStandbyArgs(d: Database, spec: StandbySpec, standbyId: number, envFile: string | null): string[] {
  const args = ['run', '-d', '--name', spec.name, '--network', NETWORK, '--restart', 'unless-stopped'];
  if (d.cpuShares > 0) args.push('--cpu-shares', String(d.cpuShares));
  if (d.cpuLimitMilli > 0) args.push('--cpus', String(d.cpuLimitMilli / 1000));
  if (d.memLimitMb > 0) args.push('--memory', `${d.memLimitMb}m`, '--memory-swap', `${d.memLimitMb}m`);
  for (const [key, value] of Object.entries(standbyLabels(d, standbyId))) args.push('--label', `${key}=${value}`);
  args.push('-v', `${spec.volume}:${spec.mount}`, '-v', `${spec.archive}:${PITR_ARCHIVE_MOUNT}`);
  if (envFile) args.push('--env-file', envFile);
  args.push(spec.image, ...standbyServerArgs());
  return args;
}

/** Start the standby. Its password travels in a 0600 env-file, as the primary's does. */
export async function startStandby(d: Database, spec: StandbySpec, standbyId: number, log: (line: string) => void): Promise<void> {
  await ensureDockerImage(spec.image, log);
  await run('docker', ['rm', '-f', spec.name], {}, swallow).catch(() => undefined);
  const vars = ENGINES.postgres!.env(decrypt(d.passwordEncrypted));
  const envFile = writeSecretFile('nd-db', 'database.env', `${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  log(`Starting standby ${spec.name} on ${spec.volume} …`);
  try {
    await run('docker', runStandbyArgs(d, spec, standbyId, envFile.path), {}, log);
  } finally {
    envFile.cleanup();
  }
}

export interface StandbyState {
  inRecovery: boolean;
  /** `pg_last_wal_replay_lsn()`; null before the standby replayed anything. */
  replayLsn: string | null;
}

function psqlArgs(container: string, user: string, sql: string): string[] {
  return ['exec', '-u', 'postgres', container, 'psql', '-h', '/var/run/postgresql', '-U', user, '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];
}

const userOf = (d: Pick<Database, 'username'>): string => d.username ?? 'nine';

/** What the standby's server says, or null while it does not answer (starting, or down). */
export async function standbyState(container: string, user = 'nine'): Promise<StandbyState | null> {
  try {
    const [inRecovery, replayLsn] = (await capture('docker', psqlArgs(container, user, "SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, '')"), { timeoutMs: 15_000 })).trim().split('|');
    if (inRecovery !== 't' && inRecovery !== 'f') return null;
    return { inRecovery: inRecovery === 't', replayLsn: replayLsn || null };
  } catch {
    return null;
  }
}

/** `pg_current_wal_lsn()` of the primary. */
export async function primaryLsn(d: Database): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', psqlArgs(d.containerName, userOf(d), 'SELECT pg_current_wal_lsn()'), { timeoutMs: 15_000 })).trim();
}

/** `pg_switch_wal()`: ends the current segment, so the archive gets everything committed so far. Answers the LSN it switched at. */
export async function switchWal(d: Database): Promise<string> {
  if (!d.containerName) throw new Error('database has no container name');
  return (await capture('docker', psqlArgs(d.containerName, userOf(d), 'SELECT pg_switch_wal()'), { timeoutMs: 30_000 })).trim();
}

/** `pg_promote()`: the standby ends its recovery and becomes a primary on a new timeline. */
export async function promoteStandby(container: string, user = 'nine'): Promise<void> {
  const answer = (await capture('docker', psqlArgs(container, user, 'SELECT pg_promote()'), { timeoutMs: 30_000 })).trim();
  if (answer !== 't') throw new Error(`pg_promote() answered ${answer || 'nothing'}`);
}

/** After a promotion the server is a primary: the standby's restore setting has no role there any more. */
export async function resetRestoreSetting(d: Database): Promise<void> {
  await sqlOnPrimary(d, 'ALTER SYSTEM RESET restore_command;\nSELECT pg_reload_conf();\n');
}

/**
 * Make the primary refuse writes for the handover (`default_transaction_read_only`):
 * between the WAL switch and its stop nothing may be committed, or it would
 * miss the standby. `resetPrimaryReadOnly` undoes it when a promotion is
 * abandoned; a promoted standby never had the setting (it replays WAL, not
 * configuration files).
 */
export async function setPrimaryReadOnly(d: Database, readOnly: boolean): Promise<void> {
  await sqlOnPrimary(d, `ALTER SYSTEM ${readOnly ? "SET default_transaction_read_only = 'on'" : 'RESET default_transaction_read_only'};\nSELECT pg_reload_conf();\n`);
}

async function sqlOnPrimary(d: Database, sql: string): Promise<void> {
  if (!d.containerName) throw new Error('database has no container name');
  await capture(
    'docker',
    ['exec', '-i', '-u', 'postgres', d.containerName, 'psql', '-h', '/var/run/postgresql', '-U', userOf(d), '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { timeoutMs: 60_000 },
    Buffer.from(sql),
  );
}

/**
 * Stop and remove the standby's container; its volume stays. A clean stop,
 * because the volume is started again under the primary's name after a
 * promotion. `-v` removes only anonymous volumes.
 */
export async function stopAndRemoveStandby(container: string, log: (line: string) => void): Promise<void> {
  await run('docker', ['stop', '--time', '120', container], {}, log).catch(() => undefined);
  await run('docker', ['rm', '-f', '-v', container], {}, () => undefined).catch(() => undefined);
}

/** Stop and remove the primary's container; its volume stays. A clean stop first: the shutdown archives the last segment. */
export async function removePrimaryContainer(d: Database, log: (line: string) => void): Promise<void> {
  if (!d.containerName) throw new Error('database has no container name');
  await run('docker', ['stop', '--time', '120', d.containerName], {}, log).catch(() => undefined);
  await run('docker', ['rm', '-f', '-v', d.containerName], {}, () => undefined);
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
    const [status, restartCount, startedAt] = (await capture('docker', ['inspect', name, '--format', '{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}'], { timeoutMs: 15_000 })).trim().split('|');
    if (!status || startedAt === undefined) throw new Error(`docker inspect said nothing useful about ${name}`);
    return { status, restartCount: Number.parseInt(restartCount ?? '', 10) || 0, startedAt };
  } catch (err) {
    if (/no such object/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

export { containerRunning };
