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
import { z } from 'zod';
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
 * with `-At`: `t|0/3000000` (in recovery, and replayed up to), `t` (`pg_promote`).
 */
export const STANDBY_STATEMENTS = {
  /** `pg_is_in_recovery()` and `pg_last_wal_replay_lsn()` (empty before the standby replayed anything). */
  'standby.replayState': { text: "SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, '')", timeoutMs: 15_000, target: 'standby', script: false },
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
 * The database a standby op is about. Its names are the row's on the node,
 * and `archive` is the volume its WAL is archived to: `<data volume>-wal`,
 * or the one a promoted standby's database keeps (the archive stays where
 * its primary wrote it, and does not move with the data volume).
 */
export const nodeStandbyIdentity = z.object({ ...nodePitrIdentity.shape, archive: managedName }).strict();
export type NodeStandbyIdentity = z.infer<typeof nodeStandbyIdentity>;

/** `db.standby`: every field of every action, and nothing else. */
export const nodeStandbyRequest = z.discriminatedUnion('action', [
  /** What Docker says of the database's container, or of its standby's. */
  z.object({ action: z.literal('facts'), database: nodeStandbyIdentity, target }).strict(),
  /** One statement of the catalogue. */
  z.object({ action: z.literal('sql'), database: nodeStandbyIdentity, target, statement: z.string().min(1).max(64) }).strict(),
  /** The size of the data directory, or the room free where it lives: both read in the database's own container. */
  z.object({ action: z.literal('measure'), database: nodeStandbyIdentity, what: z.enum(['size', 'free']) }).strict(),
  /** Fill standby `standbyId`'s volume from base backup `label`, and make it a standby. */
  z.object({ action: z.literal('prepare'), database: nodeStandbyIdentity, standbyId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), label: baseLabel }).strict(),
  /** Stop and remove the database's container, or its standby's; the volumes stay. */
  z.object({ action: z.literal('stop'), database: nodeStandbyIdentity, target }).strict(),
]);
export type NodeStandbyRequest = z.infer<typeof nodeStandbyRequest>;
