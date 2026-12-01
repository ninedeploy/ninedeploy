/**
 * N12: what a standby replica of a PostgreSQL database is made of — its
 * names, its labels, the server flags it starts with, and the helper that
 * fills its volume.
 *
 * A leaf, and the same code on both hosts: the panel host
 * (engine/postgresStandby.ts) and a node (agentOps/databaseStandby.ts) run
 * the same argv, so nothing drifts between them. lib/databaseStandby.ts
 * decides what may happen.
 *
 * The standby is built the way a recovery is (engine/postgresPitr.ts): the
 * newest base backup of the database's WAL archive, extracted into a volume
 * of its own, with `standby.signal` and the archive's `restore_command`. It
 * replays the archive as the primary fills it, and it streams from the
 * primary too, being started with `primary_conninfo`: a commit is on the
 * standby within a few tenths of a second, where the archive alone takes up
 * to a minute (`archive_timeout` 60 s). The two go together and need no
 * replication slot: when the primary recycled WAL the standby had not
 * received, the standby takes it from the archive and streams again
 * (measured on postgres:18.7).
 *
 * Streaming asks one thing of the primary, a line in its `pg_hba.conf`
 * (lib/databaseStandbyNames.ts, `STANDBY_REPLICATION_SCRIPT`), and nothing
 * it does not have: no role and no secret of its own. The standby connects
 * as the database's own user, with the password its container already
 * carries for the day it is promoted (`POSTGRES_PASSWORD`), handed to the
 * WAL receiver as `PGPASSWORD`. A node whose agent is too old to stream
 * gets the standby without `primary_conninfo`: the archive alone, as before.
 *
 * `archive_mode=always` on the standby is what makes a promotion keep the
 * archive whole: a promoted standby writes on a new timeline, and the
 * timeline's history file reaches the archive at once only when the server
 * that promotes archives. Re-archiving what the standby replays changes
 * nothing (the archive command compares first).
 *
 * A standby can also be the volume the database ran on before a promotion,
 * brought back: rewound to the fork by `pg_rewind` and started as a standby
 * of the database that left it (`STANDBY_REWIND_SCRIPT`), with no copy of
 * the data directory to make. Its container names its volume by label
 * (`STANDBY_VOLUME_LABEL`): a node's agent binds that label to the labels
 * of the volume itself before it runs a statement in such a standby.
 */
import type { Database } from '@ninedeploy/db';
import { capture } from '../lib/exec.js';
import { ENGINES, resolveDataDir, resolveVolumePath } from './database.js';
import { PITR_ARCHIVE_COMMAND, PITR_ARCHIVE_MOUNT, PITR_BASE_DIR, PITR_HELPER_FLAGS, PITR_OWNERSHIP_CAPS, PITR_RESTORE_COMMAND, pitrArchiveOf } from './pitrArchive.js';

/** How long the extraction of a base backup may take (the recovery's bound). */
export const PREPARE_TIMEOUT_MS = 6 * 60 * 60_000;

/** The standby's container: a managed database name (every rule for `nd-db-*` applies to it). */
export const standbyContainerName = (slug: string): string => `nd-db-${slug}-standby`;
/** The standby's volume. Resolves to its database in the inventory (lib/inventory.ts); after a promotion it is the database's own volume. */
export const standbyVolumeName = (slug: string, standbyId: number): string => `nd-db-${slug}-data-sb${standbyId}`;

/**
 * What the standby's WAL receiver needs to reach its primary: the primary's
 * container name on the network they share, the image's port, and the
 * database's own user. The password is not in it: the receiver takes it from
 * the standby's environment (`PGPASSWORD`), and a container's command is
 * readable by anyone who can inspect it.
 */
export function standbyConninfo(primaryContainer: string, user: string): string {
  if (!/^nd-db-[a-z0-9][a-z0-9_.-]*$/.test(primaryContainer)) throw new Error(`Not the container of a managed database: ${primaryContainer}`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user)) throw new Error('The user of the database cannot go into a connection string');
  return `host=${primaryContainer} port=5432 user=${user}`;
}

/**
 * The server flags of the standby. Command-line settings win over
 * `postgresql.auto.conf`. `hot_standby` is on by default; it is said here
 * because the standby's whole point is to answer reads while it replays.
 * With `streaming` ({@link standbyConninfo}) the WAL receiver is started;
 * without it the standby replays the archive only.
 */
export function standbyServerArgs(streaming: string | null = null): string[] {
  const args = ['-c', 'archive_mode=always', '-c', `archive_command=${PITR_ARCHIVE_COMMAND}`, '-c', 'hot_standby=on'];
  if (streaming) args.push('-c', `primary_conninfo=${streaming}`);
  return args;
}

/** Whether a container's command streams from a primary (`primary_conninfo` in it). */
export const cmdStreams = (cmd: readonly string[]): boolean => cmd.some((arg) => arg.startsWith('primary_conninfo='));

/**
 * Whether a container's command is one the product starts a standby of
 * `primaryContainer` with: the archive alone, or the archive and streaming
 * to the primary as `user`. A node's agent accepts both, whichever it would
 * start itself, so an agent updated under a running standby never refuses it.
 */
export function standbyCmdAsExpected(cmd: readonly string[], primaryContainer: string, user: string): boolean {
  return JSON.stringify(cmd) === JSON.stringify(standbyServerArgs()) || JSON.stringify(cmd) === JSON.stringify(standbyServerArgs(standbyConninfo(primaryContainer, user)));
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

/** The standby's volume: its own by default, or `volume`, the previous volume of the database brought back by a rewind. */
export function standbySpec(d: Database, standbyId: number, volume: string = standbyVolumeName(d.slug, standbyId)): StandbySpec {
  const cfg = ENGINES.postgres!;
  const archive = pitrArchiveOf(d);
  if (!archive || !d.volumeName) throw new Error('database has no volume name');
  return {
    name: standbyContainerName(d.slug),
    image: cfg.image(d.version ?? undefined),
    volume,
    archive,
    mount: resolveVolumePath(cfg, d.version),
    dataDir: resolveDataDir(cfg, d.version),
  };
}

/** The label by which a standby's container names the volume it runs on: its own, or the previous volume brought back ({@link STANDBY_REWIND_SCRIPT}). */
export const STANDBY_VOLUME_LABEL = 'ninedeploy.database.volume';

/**
 * How the standby's container and volume are labelled: the database's own,
 * which standby it is, and which volume it runs on.
 */
export function standbyLabels(d: Pick<Database, 'id' | 'slug'>, standbyId: number, volume: string = standbyVolumeName(d.slug, standbyId)): Record<string, string> {
  return {
    'ninedeploy.managed': 'database', 'ninedeploy.database.id': String(d.id), 'ninedeploy.database.slug': d.slug, 'ninedeploy.database.standby': String(standbyId), [STANDBY_VOLUME_LABEL]: volume,
  };
}

/** How long the rewind of a previous volume may take: it reads the whole volume and copies what changed since the fork (the extraction's bound). */
export const REWIND_TIMEOUT_MS = 6 * 60 * 60_000;
/** The label of the one-off container that rewinds: it holds nothing to be found by its name. */
export const REWIND_HELPER_ROLE = 'ninedeploy.role=pitr-standby-rewind';
/** The rewind helper needs no capability: it runs as the image's `postgres` user and writes the volume it is given. */
export const STANDBY_REWIND_FLAGS = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256'] as const;

/** The setting the standby starts with; appended to `postgresql.auto.conf` on stdin, and by the rewind. */
export const standbySettings = `restore_command = '${PITR_RESTORE_COMMAND}'\n`;
// The restore command holds quotes and `%`: it goes in through a quoted heredoc, never through printf's format.
const appendSetting = `cat >> "$1/postgresql.auto.conf" <<'ND'\n${standbySettings.trimEnd()}\nND`;
/**
 * What the volume ends with, and starts with: only the restore command. A
 * planned handover leaves the old primary read-only (`ALTER SYSTEM SET
 * default_transaction_read_only = 'on'`, lib/databaseStandbyNames.ts) and
 * `pg_rewind` does not take that back: promoted again, that volume refused
 * every write (measured on postgres:18.7). A standby needs no such setting,
 * and a primary must not have it. Nor `synchronous_standby_names`, which a
 * primary whose commits waited for its standby keeps in the same file: a
 * volume brought back and promoted again would make every commit wait for a
 * standby that is not there (lib/databaseStandbyNames.ts `standby.syncOn`).
 */
const rewindSettings = [
  `sed -i -e '/^restore_command[[:space:]]*=/d' -e '/^default_transaction_read_only[[:space:]]*=/d' -e '/^synchronous_standby_names[[:space:]]*=/d' "$1/postgresql.auto.conf"`,
  appendSetting,
].join('\n');

/**
 * What brings the previous volume back as the standby of the database that
 * left it (N12): the script the helper runs ({@link standbyRewindArgs}).
 * Run as the image's `postgres` user in a container of the database's image,
 * with that volume at the data path, the archive mounted read-only and the
 * database's container within reach; the data directory, the database's
 * container and the user are `$1..$3`. The password is never on the command
 * line: the connection takes it from `PGPASSWORD` in the helper's env file.
 *
 * `pg_rewind` recovers a crashed cluster itself (single-user mode), and takes
 * the WAL it needs from the archive through the target's `restore_command`
 * (`--restore-target-wal`, so the setting is written first): once the
 * recovery's checkpoint has run, a crashed primary's own `pg_wal` no longer
 * holds every segment the rewind reads (measured on postgres:18.7). It then
 * copies what changed since the fork from the database into the volume, with
 * the database's configuration files: so the settings are written again. A
 * volume the database simply left behind (a planned handover: no write of its
 * own) needs no rewind, and the script says so and goes on. Last, the volume
 * is made a standby (`standby.signal`). It is started as this standby only
 * after this script succeeded: started without `standby.signal`, the previous
 * volume is a primary of the old timeline with whatever the database never
 * saw.
 *
 * Measured: 1.3 s for a crashed primary of 62 MB, "no rewind required" in
 * 0.6 s for one that a handover stopped cleanly; the returned volume can be
 * promoted again. Without data checksums and `wal_log_hints` (the image's
 * clusters have the checksums) `pg_rewind` refuses, and touches nothing.
 *
 * A primary that was killed, not stopped, leaves its `postmaster.pid` behind,
 * naming PID 1 (the postmaster is PID 1 in the image), and PID 1 is alive in
 * the helper too: single-user mode would take the directory for in use and
 * refuse it (measured: "lock file postmaster.pid already exists"). So the
 * script removes that file first. That is safe only with nothing running on
 * the volume, which both hosts make sure of before the helper starts
 * (engine/postgresStandby.ts `rewindPreviousVolume`, agentOps/databaseStandby.ts
 * `rewind`): the volume a promotion left has no container, and one that
 * somehow does is left alone.
 */
export const STANDBY_REWIND_SCRIPT = [
  // Everything the helper says goes to stdout: a node's agent streams that channel, and keeps stderr for a failure's words.
  'set -eu', 'exec 2>&1',
  rewindSettings,
  'rm -f "$1/postmaster.pid"',
  'pg_rewind -P --restore-target-wal --target-pgdata="$1" --source-server="host=$2 port=5432 user=$3 dbname=postgres"',
  rewindSettings,
  'touch "$1/standby.signal"',
].join('\n');

/** The last words of the helper's command: the script, then the data directory, the database's container and the database's user. */
export function standbyRewindArgs(dataDir: string, primaryContainer: string, user: string): string[] {
  if (!/^nd-db-[a-z0-9][a-z0-9_.-]*$/.test(primaryContainer)) throw new Error(`Not the container of a managed database: ${primaryContainer}`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user)) throw new Error('The user of the database cannot go into a connection string');
  return ['-c', STANDBY_REWIND_SCRIPT, 'rewind', dataDir, primaryContainer, user];
}

/**
 * Whether `labels` are the ones the previous volume of this database carries:
 * a managed PostgreSQL volume of that database (the panel host's labels name
 * the slug, a node's the id too). A rewind is refused of any other volume.
 */
/** `engines`: the engines whose volume may be brought back as this database's standby; a PostgreSQL one by default, a replica's (`REPLICA_STANDBY_ENGINES`) where the standby is a replica. */
export function previousVolumeOf(labels: Record<string, string> | null | undefined, d: Pick<Database, 'id' | 'slug'>, engines: readonly string[] = ['postgres']): boolean {
  if (!labels || labels['ninedeploy.managed'] !== 'database' || labels['ninedeploy.database.slug'] !== d.slug) return false;
  const id = labels['ninedeploy.database.id'];
  const engine = labels['ninedeploy.database.engine'];
  return (id === undefined || id === String(d.id)) && (engine === undefined || engines.includes(engine));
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

/**
 * Fill the standby's volume from base backup `label`. Root only for the
 * ownership (tar, chown, chmod), in a networkless container of the database's
 * image; the base backup lands in the standby's own volume.
 */
export async function prepareStandbyVolume(spec: StandbySpec, label: string, log: (line: string) => void): Promise<void> {
  log(`Extracting base backup ${label} into ${spec.volume} …`);
  await capture('docker', prepareStandbyArgs(spec, label), { timeoutMs: PREPARE_TIMEOUT_MS, heartbeatMs: 60_000, heartbeatLabel: `Extracting ${label}`, onProgress: log }, Buffer.from(standbySettings));
}
