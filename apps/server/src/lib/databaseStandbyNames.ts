/**
 * N12: what a standby replica and its promotion call things — on both hosts.
 * Shared by the journal (lib/databaseStandby.ts), its hands on the panel host
 * (engine/postgresStandby.ts), its hands on a node
 * (lib/nodeDatabaseStandby.ts) and the agent (agentOps/databaseStandby.ts).
 * No imports from any of them: they all import this.
 *
 * No SQL crosses to a node. This is the catalogue: the panel host runs a
 * statement's text, a node gets its name and builds the same text from here
 * (the pattern of lib/databaseUpgradeSql.ts). Every field of every request
 * the node accepts is named here too, and nothing else is accepted.
 */
import { z } from '@oxog/vld';
import type { MultiNodeCapability } from '@ninedeploy/schemas';
import { nodePitrIdentity } from './nodePitrContract.js';

/** The agent capability a node needs to build and promote a standby of its database. */
export const NODE_STANDBY_CAPABILITY = 'db.standby' as const satisfies MultiNodeCapability;
/** How a refusal names the feature (agentCapabilities.ts completes "cannot …"). */
export const NODE_STANDBY_FEATURE = 'build a standby replica of a database';
/** The line a standby op of a node answers its structured result on. */
export const NODE_STANDBY_REPLY = 'ND-DB-STANDBY ';

/** Whose server a statement runs in: the database's own container, or its standby's. */
export type StandbyTarget = 'database' | 'standby';

export interface StandbyStatement {
  text: string;
  timeoutMs: number;
  /** Where it runs: one of the two, or either. */
  target: StandbyTarget | 'either';
  /**
   * A script: several statements read from stdin (`-f -`, nothing printed).
   * Else one query whose answer is printed.
   */
  script: boolean;
}

/**
 * Every statement a standby's upkeep runs. The standby's answers are read
 * with `-At`: `t|0/3000000|streaming` (in recovery, replayed up to, and how
 * it receives: `streaming`, `catchup`, `startup` or `connect` from the
 * primary, nothing when it replays the archive only), `t` (`pg_promote`).
 */
export const STANDBY_STATEMENTS = {
  /** `pg_is_in_recovery()`, `pg_last_wal_replay_lsn()` (empty before the standby replayed anything), and the WAL receiver's status. */
  'standby.replayState': { text: "SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, ''), coalesce((SELECT status FROM pg_stat_wal_receiver), '')", timeoutMs: 15_000, target: 'standby', script: false },
  /** `pg_current_wal_lsn()` of the primary. */
  'standby.currentLsn': { text: 'SELECT pg_current_wal_lsn()', timeoutMs: 15_000, target: 'database', script: false },
  /** Ends the current segment, so the archive gets everything committed so far; answers the LSN it switched at. */
  'standby.switchWal': { text: 'SELECT pg_switch_wal()', timeoutMs: 30_000, target: 'database', script: false },
  /** The standby ends its recovery and becomes a primary on a new timeline. */
  'standby.promote': { text: 'SELECT pg_promote()', timeoutMs: 30_000, target: 'standby', script: false },
  /** Whether the server answers at all. */
  'standby.ping': { text: 'SELECT 1', timeoutMs: 15_000, target: 'either', script: false },
  /** The handover: nothing may be committed between the WAL switch and the primary's stop. */
  'standby.readOnlyOn': { text: "ALTER SYSTEM SET default_transaction_read_only = 'on';\nSELECT pg_reload_conf();\n", timeoutMs: 60_000, target: 'database', script: true },
  /** Undone when a handover is abandoned (a promoted standby never had the setting). */
  'standby.readOnlyOff': { text: 'ALTER SYSTEM RESET default_transaction_read_only;\nSELECT pg_reload_conf();\n', timeoutMs: 60_000, target: 'database', script: true },
  /** The primary's commits wait for its standby while the standby streams (`synchronous_standby_names`; synchronous replication): `ALTER SYSTEM`, so it survives a restart of the primary — and is lifted by `standby.syncOff` the moment the standby must not be waited for (lib/databaseStandby.ts). */
  'standby.syncOn': { text: "ALTER SYSTEM SET synchronous_standby_names = 'FIRST 1 (walreceiver)';\nSELECT pg_reload_conf();\n", timeoutMs: 60_000, target: 'database', script: true },
  /** Lifted: the primary's commits wait for no standby. (Also what a promoted standby is told: a base backup copies the primary's `postgresql.auto.conf`, so the setting is on the volume the standby runs on.) */
  'standby.syncOff': { text: 'ALTER SYSTEM RESET synchronous_standby_names;\nSELECT pg_reload_conf();\n', timeoutMs: 60_000, target: 'database', script: true },
  /** What the primary's commits wait for: `synchronous_standby_names`, empty when they wait for no standby. */
  'standby.syncState': { text: 'SHOW synchronous_standby_names', timeoutMs: 15_000, target: 'database', script: false },
  /** After a promotion the server is a primary: the standby's restore setting has no role there any more. */
  'standby.resetRestoreSetting': { text: 'ALTER SYSTEM RESET restore_command;\nSELECT pg_reload_conf();\n', timeoutMs: 60_000, target: 'database', script: true },
} as const satisfies Record<string, StandbyStatement>;

export type StandbyStatementName = keyof typeof STANDBY_STATEMENTS;

/** The statement `name` as it runs on `target`; a name that is not in the catalogue, or that does not run there, is refused. */
export function resolveStandbyStatement(name: string, target: StandbyTarget): StandbyStatement & { name: StandbyStatementName } {
  const statement = (STANDBY_STATEMENTS as Record<string, StandbyStatement | undefined>)[name];
  if (!statement) throw new Error(`Unknown standby statement: ${name.slice(0, 64)}`);
  if (statement.target !== 'either' && statement.target !== target) throw new Error(`Standby statement ${name} does not run on the ${target}`);
  return { name: name as StandbyStatementName, ...statement };
}

/**
 * `docker exec … psql` for `statement` in `container`, as the image's
 * `postgres` user over the container's own socket (the official image trusts
 * it there). Built here from the catalogue on a node as on the panel host.
 */
export function standbyPsqlArgs(container: string, user: string, statement: StandbyStatement): string[] {
  return [
    'exec', ...(statement.script ? ['-i'] : []), '-u', 'postgres', container, 'psql',
    '-h', '/var/run/postgresql', '-U', user, '-d', 'postgres', '-X', ...(statement.script ? ['-q'] : ['-At']), '-v', 'ON_ERROR_STOP=1',
    ...(statement.script ? ['-f', '-'] : ['-c', statement.text]),
  ];
}

const managedName = z.string().max(128).regex(/^nd-db-[a-z0-9][a-z0-9_.-]*$/);
const target = z.enum(['database', 'standby']);
/** A base backup's label, as the archive names it (`nd-20261128T110000000Z`). */
const baseLabel = z.string().regex(/^nd-[0-9TZ]{16,24}$/);

/**
 * The line the primary's `pg_hba.conf` gets for its standby. The image's file
 * admits a replication connection over the socket only. `all` for the host
 * and the role gives nothing the file's last line (`host all all all
 * scram-sha-256`) does not: a replication connection still needs a role with
 * REPLICATION, and of those the database's own user is the only one.
 */
export const STANDBY_REPLICATION_RULE = 'host replication all all scram-sha-256';
/** How the line is told from the image's own, so that it is added once. */
const STANDBY_REPLICATION_MARK = 'ninedeploy: standby streaming';

/**
 * Run in the primary's container as the image's `postgres` user, with the
 * database's user as `$1` ({@link standbyReplicationArgs}): appends the rule
 * to the server's `hba_file` once, and makes the server read the file again.
 * Answers `added` or `present`. The file is in the data directory, so every
 * standby copy has the line: a promoted standby admits the standby built
 * after it without another word.
 */
export const STANDBY_REPLICATION_SCRIPT = [
  'set -eu',
  'f="$(psql -h /var/run/postgresql -U "$1" -d postgres -X -At -c \'SHOW hba_file\')"',
  '[ -s "$f" ]',
  `if grep -q '${STANDBY_REPLICATION_MARK}' "$f"; then echo present; else printf '%s  # %s\\n' '${STANDBY_REPLICATION_RULE}' '${STANDBY_REPLICATION_MARK}' >> "$f"; echo added; fi`,
  'psql -h /var/run/postgresql -U "$1" -d postgres -X -At -q -c \'SELECT pg_reload_conf()\' >/dev/null',
].join('; ');

/** `docker exec … sh` for the replication rule in `container`, as the image's `postgres` user; `user` is the database's own, a PostgreSQL role's name: nothing else may stand on that command line. */
export function standbyReplicationArgs(container: string, user: string): string[] {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user)) throw new Error('The user of the database cannot go into the replication rule');
  return ['exec', '-u', 'postgres', container, 'sh', '-c', STANDBY_REPLICATION_SCRIPT, 'standby', user];
}

/**
 * The database a standby op is about. Its names are the row's on the node,
 * and `archive` is the volume its WAL is archived to: `<data volume>-wal`,
 * or the one a promoted standby's database keeps (the archive stays where
 * its primary wrote it, and does not move with the data volume).
 */
export const nodeStandbyIdentity = z.object({ ...nodePitrIdentity.shape, archive: managedName }).strict();
export type NodeStandbyIdentity = z.infer<typeof nodeStandbyIdentity>;

/**
 * The engines whose standby is a replica that receives the database's writes
 * by itself (engine/redisStandby.ts): there is no archive to name.
 */
export const REPLICA_STANDBY_ENGINES = ['redis', 'valkey'] as const;

/**
 * Every command the upkeep of a replica runs, as the cli takes it after
 * `redis-cli --no-raw` (engine/redisStandby.ts `ask`): built here from the
 * catalogue on a node as on the panel host, so a request carries the name.
 * `ms` is the one argument a command takes, a number of milliseconds in
 * place of `{ms}`: the pause of a handover, which outlasts the stop.
 */
export interface StandbyCommand {
  words: readonly string[];
  timeoutMs: number;
  target: StandbyTarget | 'either';
  ms?: true;
}

export const STANDBY_COMMANDS = {
  /** `INFO replication`: the role, the link, the offsets. */
  'replica.state': { words: ['INFO', 'replication'], timeoutMs: 15_000, target: 'either' } as const satisfies StandbyCommand,
  /** `CLIENT PAUSE <ms> WRITE`: the database's writes are held for the handover. */
  'replica.hold': { words: ['CLIENT', 'PAUSE', '{ms}', 'WRITE'], timeoutMs: 15_000, target: 'database', ms: true } as const satisfies StandbyCommand,
  /** `CLIENT UNPAUSE`: they go again. */
  'replica.release': { words: ['CLIENT', 'UNPAUSE'], timeoutMs: 15_000, target: 'database' } as const satisfies StandbyCommand,
  /** `REPLICAOF NO ONE`: the replica is the database from here. */
  'replica.promote': { words: ['REPLICAOF', 'NO', 'ONE'], timeoutMs: 15_000, target: 'standby' } as const satisfies StandbyCommand,
  /** `BGSAVE`: the dataset on the volume. */
  'replica.save': { words: ['BGSAVE'], timeoutMs: 15_000, target: 'either' } as const satisfies StandbyCommand,
  /** `INFO persistence`: whether the save ended well. */
  'replica.persistence': { words: ['INFO', 'persistence'], timeoutMs: 15_000, target: 'either' } as const satisfies StandbyCommand,
  /** `CONFIG SET min-replicas-to-write 1`: the database refuses a write while its replica is away or more than ten seconds behind (synchronous replication). In the server's memory alone: the pass sets it again after a restart of the database. */
  'replica.syncOn': { words: ['CONFIG', 'SET', 'min-replicas-to-write', '1'], timeoutMs: 15_000, target: 'database' } as const satisfies StandbyCommand,
  /** `CONFIG SET min-replicas-to-write 0`: the database writes whether or not its replica is linked. */
  'replica.syncOff': { words: ['CONFIG', 'SET', 'min-replicas-to-write', '0'], timeoutMs: 15_000, target: 'database' } as const satisfies StandbyCommand,
  /** `CONFIG GET min-replicas-to-write`: what a write needs. */
  'replica.syncState': { words: ['CONFIG', 'GET', 'min-replicas-to-write'], timeoutMs: 15_000, target: 'database' } as const satisfies StandbyCommand,
} as const satisfies Record<string, StandbyCommand>;

export type StandbyCommandName = keyof typeof STANDBY_COMMANDS;

/** The longest a handover may hold the writes: the pause the journal asks for (engine/redisStandby.ts `PAUSE_MS`) has room under it. */
export const STANDBY_COMMAND_MAX_MS = 24 * 60 * 60_000;

/** The command `name` as it runs on `target`, its words built; a name that is not in the catalogue, that does not run there, or whose argument is missing or not a number, is refused. */
export function resolveStandbyCommand(name: string, target: StandbyTarget, ms?: number): StandbyCommand & { name: StandbyCommandName; words: string[] } {
  const command = (STANDBY_COMMANDS as Record<string, StandbyCommand | undefined>)[name];
  if (!command) throw new Error(`Unknown standby command: ${name.slice(0, 64)}`);
  if (command.target !== 'either' && command.target !== target) throw new Error(`Standby command ${name} does not run on the ${target}`);
  if (command.ms && (ms === undefined || !Number.isInteger(ms) || ms < 1 || ms > STANDBY_COMMAND_MAX_MS)) throw new Error(`Standby command ${name} takes a number of milliseconds from 1 to ${STANDBY_COMMAND_MAX_MS}`);
  if (!command.ms && ms !== undefined) throw new Error(`Standby command ${name} takes no argument`);
  return { name: name as StandbyCommandName, ...command, words: command.ms ? command.words.map((word) => (word === '{ms}' ? String(ms) : word)) : [...command.words] };
}

/**
 * `docker exec … redis-cli --no-raw …` for `command` in `container`, the
 * password in the environment of the docker client that runs it (`-e NAME`
 * with no value: the client's own environment is copied into the exec), so
 * that it is on no command line: neither the agent's nor the container's.
 */
export function standbyCliArgs(container: string, command: Pick<StandbyCommand & { words: string[] }, 'words'>): string[] {
  return ['exec', '-e', 'REDISCLI_AUTH', container, 'redis-cli', '--no-raw', ...command.words];
}

/** A variable's value as a request may carry it: one line, bounded. */
const envValue = z.string().max(1024).refine((value) => !/[\r\n\0]/.test(value), 'Expected a single-line value');

/**
 * A Redis or Valkey database a standby op is about. Its names are the row's
 * on the node; `version` is the one the row names, absent when the row
 * follows the engine's default. No archive: the standby is a replica.
 */
const { username: _postgresUser, dbName: _postgresDatabase, archive: _postgresArchive, ...replicaIdentityFields } = nodePitrIdentity.shape;
export const nodeReplicaStandbyIdentity = z.object({ ...replicaIdentityFields, version: replicaIdentityFields.version.optional(), engine: z.enum(REPLICA_STANDBY_ENGINES) }).strict();
export type NodeReplicaStandbyIdentity = z.infer<typeof nodeReplicaStandbyIdentity>;

/** Whose database a standby op is about: a PostgreSQL one, with its archive, or a Redis or Valkey one. */
export const standbyIdentity = z.union([nodeStandbyIdentity, nodeReplicaStandbyIdentity]);
export type StandbyIdentity = z.infer<typeof standbyIdentity>;

/** `db.standby`: every field of every action, and nothing else. */
export const nodeStandbyRequest = z.discriminatedUnion('action', [
  /** What Docker says of the database's container, or of its standby's. */
  z.object({ action: z.literal('facts'), database: standbyIdentity, target }).strict(),
  /** One statement of the catalogue. */
  z.object({ action: z.literal('sql'), database: nodeStandbyIdentity, target, statement: z.string().min(1).max(64) }).strict(),
  /** The line in the primary's `pg_hba.conf` that admits its standby's replication connection; added once, and the file is read again. */
  z.object({ action: z.literal('replicationRule'), database: nodeStandbyIdentity }).strict(),
  /** The size of the data directory, or the room free where it lives: both read in the database's own container. */
  z.object({ action: z.literal('measure'), database: nodeStandbyIdentity, what: z.enum(['size', 'free']) }).strict(),
  /** Fill standby `standbyId`'s volume from base backup `label`, and make it a standby. */
  z.object({ action: z.literal('prepare'), database: nodeStandbyIdentity, standbyId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), label: baseLabel }).strict(),
  /** Stop and remove the database's container, or its standby's; the volumes stay. */
  z.object({ action: z.literal('stop'), database: standbyIdentity, target }).strict(),
  /**
   * Bring `volume`, the previous volume of this database, back as a standby's: the catalogue's rewind
   * (engine/standbySpec.ts `STANDBY_REWIND_SCRIPT`) against the database's own container. Sealed only,
   * as the whole op is: `env` is the helper's environment, and carries the database's password.
   */
  z.object({
    action: z.literal('rewind'),
    database: nodeStandbyIdentity,
    volume: managedName,
    env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().max(1024).refine((value) => !/[\r\n\0]/.test(value), 'Expected a single-line value')),
  }).strict(),
  /**
   * One command of the replica's catalogue (`STANDBY_COMMANDS`), built here from its name, in the database's own container or its standby's.
   * Sealed only, as the whole op is: `env` is the cli's environment, and carries the database's password, which reaches the
   * container through the docker client's own environment and is on no command line.
   */
  z.object({
    action: z.literal('command'),
    database: nodeReplicaStandbyIdentity,
    target,
    command: z.string().min(1).max(64),
    ms: z.number().int().positive().max(STANDBY_COMMAND_MAX_MS).optional(),
    env: z.object({ REDISCLI_AUTH: envValue }).strict(),
  }).strict(),
]);
export type NodeStandbyRequest = z.infer<typeof nodeStandbyRequest>;
