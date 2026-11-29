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
 * then replays the archive as the primary fills it: no streaming, no
 * replication role, nothing the primary has to allow. With `archive_timeout`
 * 60 s a commit is on the standby within about a minute, and a few seconds
 * after a WAL switch (measured on postgres:18.7).
 *
 * `archive_mode=always` on the standby is what makes a promotion keep the
 * archive whole: a promoted standby writes on a new timeline, and the
 * timeline's history file reaches the archive at once only when the server
 * that promotes archives. Re-archiving what the standby replays changes
 * nothing (the archive command compares first).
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
