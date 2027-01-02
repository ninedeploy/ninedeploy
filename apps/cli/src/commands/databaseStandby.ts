/**
 * `ninedeploy databases standby …` — N12: a standby replica of a database on
 * the panel host or on its node, its manual promotion and its automatic
 * failover. A
 * PostgreSQL standby is built from the database's WAL archive (point-in-time
 * recovery must be on) and replays it; an operator promotes it by hand, or
 * arms it to take over by itself when the primary does not come back. A
 * standby of a Redis or Valkey database is a replica that receives every
 * write the primary acknowledges, with nothing copied for it, and is promoted
 * by hand, or takes over the same way.
 *
 *   status <dbId>                        the standby, its lag, and what can be done with it
 *   create <dbId> [--auto-failover] [--gone-after <minutes>] [--silent-after <minutes>] [--pause-after <count>]
 *                                        build one: from the newest base backup for PostgreSQL, as a
 *                                        replica for Redis and Valkey (database admin)
 *   auto-failover <dbId> <on|off>        arm or disarm the automatic failover (database admin)
 *   waits <dbId> [--gone-after <minutes>] [--silent-after <minutes>] [--pause-after <count>]
 *                                        the automatic failover's waits: shown, or set (database admin)
 *   remove <dbId> [--yes]                remove a standby that is ready (database admin)
 *   promote <dbId> [--yes] [--no-handover]
 *                                        promote it (database admin). With the handover the primary
 *                                        answers and nothing it acknowledged is lost; without it the
 *                                        primary does not answer, and what it had not passed on is missing
 *   finalize <dbId> [--yes]              delete the volume the database ran on before the promotion
 *   rewind <dbId> [--yes]                bring that volume back as the standby, with no copy of the
 *                                        data directory: rewound to the database as it is now for
 *                                        PostgreSQL, made its replica again for Redis and Valkey (database admin)
 *
 * Armed, the panel asks the primary every thirty seconds. One that does not
 * answer and whose container was stopped or removed is started again; one
 * that is gone (not running, or restarting again and again) for two minutes,
 * or silent for ten, hands the database to the standby without the handover,
 * and after three automatic failovers of one database in a day the standby
 * built again is left unarmed. Those waits can be set.
 */
import { resourceId } from '../lib/resourceId.js';
import type { NineDeployClient } from '../client.js';
import type { DatabaseStandbyAutoFailover, DatabaseStandbyInfo, StandbyStatus } from '@ninedeploy/schemas';
import { prompt } from '../prompts.js';
import { c, error, header, info, kv, spinner, success } from '../lib/format.js';

const fail = (err: unknown): void => {
  error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
};
/** A wait in seconds, as a person reads it. */
export const waitLabel = (seconds: number): string => {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds >= 3600) {
    const minutes = Math.round(seconds / 60);
    return minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  }
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
};
/** The waits given on a command line, in seconds and a count; undefined where none was given. */
export function waitsOf(opts: { goneAfter?: string; silentAfter?: string; pauseAfter?: string } = {}): DatabaseStandbyAutoFailover | { error: string } {
  const out: DatabaseStandbyAutoFailover = {};
  for (const [key, option, label] of [
    ['goneAfterSeconds', opts.goneAfter, '--gone-after'],
    ['silentAfterSeconds', opts.silentAfter, '--silent-after'],
  ] as const) {
    if (option === undefined) continue;
    const minutes = Number(option);
    if (!Number.isFinite(minutes) || Math.round(minutes * 60) < 30) return { error: `${label} takes a number of minutes, half a minute at least.` };
    out[key] = Math.round(minutes * 60);
  }
  if (opts.pauseAfter !== undefined) {
    const count = Number(opts.pauseAfter);
    if (!Number.isInteger(count) || count < 1) return { error: '--pause-after takes a whole number, one at least.' };
    out.pauseAfter = count;
  }
  return out;
}
const num = (v: string | undefined, usage: string): number | null => {
  const n = resourceId(v);
  if (!Number.isInteger(n) || n <= 0) {
    error(usage);
    process.exitCode = 1;
    return null;
  }
  return n;
};
const confirm = async (word: string, question: string): Promise<boolean> => {
  const answer = await prompt(`${question} Type "${word}" to continue`, '');
  if (answer.trim() !== word) {
    info('Aborted.');
    return false;
  }
  return true;
};

/** A standby of a Redis or Valkey database: a replica that receives the primary's writes. (A panel that does not say the engine has a PostgreSQL one.) */
const isCache = (s: { engine?: string }): boolean => s.engine === 'redis' || s.engine === 'valkey';
const whatItIs = (cache: boolean): string =>
  cache
    ? 'A standby is a replica of the database that receives every write the primary acknowledges; promoting it makes it the database. You promote it by hand, or arm it to take over when the database does not come back.'
    : 'A standby is a second copy of the database that replays its WAL archive and streams from the primary where its host can; promoting it makes it the database.';
/** What arming means, in the engine's words: the standby replays an archive, or it is a replica that is promoted where it stands. */
const whatArmingMeans = (cache: boolean): string => (cache ? 'Armed, the panel asks the database every thirty seconds: one that does not answer and whose container was stopped is started again, and one that is still gone two minutes later (ten when its container keeps running without answering) hands the database to the replica, where it stands. What the database had not passed on is then missing (with the link up, its last moment; everything since the link went down when it was down), and its volume keeps it until finalize.' : 'Armed, the panel asks the primary every thirty seconds: one that does not answer and whose container was stopped is started again, and one that is still gone two minutes later (ten when its container keeps running without answering) hands the database to the standby. What the primary had not passed on is then missing (with streaming, the commits of its last moment; with the archive alone, up to a minute), and its volume keeps them until finalize.');

/**
 * What a standby was built from: a base backup of the archive, or the previous volume of the database brought back by a rewind (such a row names no base backup, and is ready, being promoted or done).
 * A standby of a Redis or Valkey database is a replica: nothing was copied for it, or it is the previous volume made the replica again.
 */
const builtFrom = (s: DatabaseStandbyInfo, cache = false): string =>
  cache
    ? s.phase === 'rewind'
      ? `the previous volume ${s.volumeName}, made the replica again`
      : 'nothing copied: a replica of the primary, which received its data from it'
    : s.baseBackup ? `base backup ${s.baseBackup}` : s.phase === 'rewind' || ['ready', 'promoting', 'promoted', 'removed'].includes(s.status) ? `the previous volume ${s.volumeName}, rewound to the database` : c.dim('(none yet)');

function describe(s: DatabaseStandbyInfo, cache = false): void {
  kv('Status', s.status === 'building' || s.status === 'promoting' ? `${s.status} (${s.phase ?? '…'})` : s.status);
  if (s.status === 'ready') {
    kv('Receiving', cache ? (s.streaming ? 'from the primary (a write is on it within a second of being acknowledged)' : 'nothing: its link to the primary is down, and it connects again by itself') : s.streaming ? 'streaming from the primary (a commit is on it within a second)' : 'the WAL archive (about a minute behind)');
    if (s.lagBytes != null) kv('Behind the primary', `${c.dim(String(s.lagBytes))} bytes${s.measuredAt ? ` (measured ${s.measuredAt})` : ''}`);
    else kv('Behind the primary', c.dim('unknown'));
  }
  if (s.status === 'ready' || s.status === 'building') kv('Automatic failover', s.autoFailover ? (s.status === 'building' ? 'armed (watched once it is ready)' : 'armed') : 'off');
  if (s.status === 'ready' || s.status === 'building') kv('Synchronous replication', s.synchronous ? (s.status === 'building' ? 'on (the writes of the database wait for it once it streams)' : s.streaming ? 'on: the writes of the database wait for the standby' : 'on, and the standby does not stream: the database writes alone until it does') : 'off');
  if (s.status === 'ready') describeWaits(s);
  kv('Built from', builtFrom(s, cache));
  kv('Container', `${s.containerName} (volume ${s.volumeName})`);
  if (s.previousVolume) kv('Previous volume', `${s.previousVolume}: kept until finalize, and never to be started again as this database`);
  if (s.handover) {
    kv('Promoted', s.failoverReason ? `${s.promotedAt ?? ''}, by the automatic failover (${s.handover} handover)` : `${s.promotedAt ?? ''} (${s.handover} handover)`);
    if (s.failoverReason) kv('What the panel saw', s.failoverReason);
  }
  if (s.error) info(s.error);
}

export async function standbyStatusCmd(client: NineDeployClient, dbIdStr: string): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby status <dbId>');
  if (id === null) return;
  let s: StandbyStatus;
  try { s = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  const cache = isCache(s);
  header('Standby replica');
  if (!s.standby) {
    info('This database has no standby.');
    info(whatItIs(cache));
  } else {
    describe(s.standby, cache);
  }
  if (s.refusal) info(`No standby can be created now: ${s.refusal.message}`);
  else if (!s.standby || ['failed', 'finalized', 'removed'].includes(s.standby.status)) info(`Create one: ninedeploy databases standby create ${id}`);
  if (s.standby?.status === 'ready') {
    if (s.failover) info(`The primary has not answered since ${s.failover.since} (${s.failover.reason}). The standby is promoted at ${s.failover.at} unless the primary comes back.`);
    if (s.promoteRefusal) info(`It cannot be promoted with the handover now: ${s.promoteRefusal.message}`);
    else info(`Promote it: ninedeploy databases standby promote ${id}`);
    if (s.streamingRefusal) info(s.streamingRefusal.message);
    info(`Automatic failover: ninedeploy databases standby auto-failover ${id} ${s.standby.autoFailover ? 'off' : 'on'}`);
    info(`Its waits: ninedeploy databases standby waits ${id}`);
    info(`Synchronous replication: ninedeploy databases standby sync ${id} ${s.standby.synchronous ? 'off' : 'on'}`);
  }
  // The volume kept from before the newest promotion, whatever became of the standbys built since (one is built again
  // after an armed standby took over, so that the promotion is not the newest row any more): deleted, or brought back as the standby.
  if (s.previous) {
    const back = s.rewindRefusal ? `It cannot be brought back as the standby now: ${s.rewindRefusal.message}` : `Bring it back as the standby, with no copy of the data directory: ninedeploy databases standby rewind ${id}`;
    if (s.standby?.status === 'promoted') info(`Delete the previous volume: ninedeploy databases standby finalize ${id}`);
    else {
      kv('Previous volume', `${s.previous.volumeName}: kept until finalize, and never to be started again as this database`);
      info(`Delete it: ninedeploy databases standby finalize ${id}`);
    }
    info(back);
  }
  if (s.standby?.status === 'promoted' && s.standby.failoverReason) info('There is no standby now: nothing takes over if the database fails again. Create one, and arm it.');
}

export async function standbyCreate(
  client: NineDeployClient,
  dbIdStr: string,
  opts: { autoFailover?: boolean; synchronous?: boolean; goneAfter?: string; silentAfter?: string; pauseAfter?: string } = {},
): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby create <dbId> [--auto-failover] [--synchronous] [--gone-after <minutes>] [--silent-after <minutes>] [--pause-after <count>]';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  const waits = waitsOf(opts);
  if ('error' in waits) {
    error(waits.error);
    process.exitCode = 1;
    return;
  }
  // The engine of the standby is read first: the panel's answer to the creation does not say it, and the words depend on it.
  let before: StandbyStatus;
  try { before = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  const cache = isCache(before);
  let s: DatabaseStandbyInfo;
  try { s = await spinner('Building the standby', () => client.databases.standby.create(id, { autoFailover: opts.autoFailover === true, synchronous: opts.synchronous === true, ...waits })); } catch (err) { fail(err); return; }
  if (cache) success(`Standby #${s.id} is being built: a replica of the primary is started on a new volume and receives its data from it. Nothing is copied.`);
  else success(`Standby #${s.id} is being built from base backup ${s.baseBackup || 'the newest one'}: its volume is a copy of the data directory.`);
  if (opts.autoFailover) info('It is armed for the automatic failover, and watched from the moment it is ready.');
  if (opts.synchronous) info('Synchronous replication: the writes of the database wait for the standby from the moment it streams.');
  if (Object.keys(waits).length) info(`Its waits: a primary gone for ${waitLabel(s.goneAfterSeconds)}, or silent for ${waitLabel(s.silentAfterSeconds)}; paused after ${s.pauseAfter} automatic failovers a day.`);
  info(`Follow it with: ninedeploy databases standby status ${id}`);
}

/** The three waits of a standby, as its row keeps them (the defaults while an older panel does not say). */
function describeWaits(s: DatabaseStandbyInfo): void {
  kv('A primary that is gone', `after ${waitLabel(s.goneAfterSeconds ?? 120)}`);
  kv('A primary that is only silent', `after ${waitLabel(s.silentAfterSeconds ?? 600)}`);
  kv('Paused after', `${s.pauseAfter ?? 3} automatic failovers of this database in 24 hours`);
}

/**
 * `waits <dbId> [--gone-after <minutes>] [--silent-after <minutes>] [--pause-after <count>]`:
 * the automatic failover's waits, shown; with an option, set.
 */
export async function standbyWaits(client: NineDeployClient, dbIdStr: string, opts: { goneAfter?: string; silentAfter?: string; pauseAfter?: string } = {}): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby waits <dbId> [--gone-after <minutes>] [--silent-after <minutes>] [--pause-after <count>]';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  let s: StandbyStatus;
  try { s = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  if (!s.standby || ['promoted', 'finalized', 'removed'].includes(s.standby.status)) {
    error(s.standby ? `This database's standby is ${s.standby.status}: it has no waits to set.` : 'This database has no standby.');
    process.exitCode = 1;
    return;
  }
  const waits = waitsOf(opts);
  if ('error' in waits) {
    error(waits.error);
    process.exitCode = 1;
    return;
  }
  header('The waits of the automatic failover');
  if (!Object.keys(waits).length) {
    describeWaits(s.standby);
    info(`Set them: ninedeploy databases standby waits ${id} --gone-after <minutes> [--silent-after <minutes>] [--pause-after <count>]`);
    return;
  }
  let row: DatabaseStandbyInfo;
  try { row = await spinner('Setting the waits', () => client.databases.standby.setAutoFailover(id, waits)); } catch (err) { fail(err); return; }
  describeWaits(row);
  success('The waits are saved.');
  if (!row.autoFailover) info('The standby is not armed: the waits apply once it is (ninedeploy databases standby auto-failover <dbId> on).');
}

/** `auto-failover <dbId> <on|off>`: arming means the panel may promote the standby, and lose what the primary had not archived, without asking. */
export async function standbyAutoFailover(client: NineDeployClient, dbIdStr: string, onOff: string): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby auto-failover <dbId> <on|off>';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  if (onOff !== 'on' && onOff !== 'off') {
    error(usage);
    process.exitCode = 1;
    return;
  }
  // The engine is read first: what arming costs is said in its words.
  if (onOff === 'on') {
    let before: StandbyStatus;
    try { before = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
    if (!(await confirm('arm', whatArmingMeans(isCache(before))))) return;
  }
  let s: DatabaseStandbyInfo;
  try { s = await spinner(onOff === 'on' ? 'Arming the automatic failover' : 'Disarming the automatic failover', () => client.databases.standby.setAutoFailover(id, onOff === 'on')); } catch (err) { fail(err); return; }
  success(onOff === 'on' ? `Standby #${s.id} is armed: it takes over when the primary does not come back.` : `Standby #${s.id} is disarmed: it is promoted by hand only.`);
}

/** `sync <dbId> <on|off>`: with synchronous replication the writes of the database wait for the standby while it streams, so that a failure of the database loses nothing it acknowledged. A standby that does not stream is not waited for (the panel lifts it within thirty seconds, and sets it again when it streams). */
export async function standbySync(client: NineDeployClient, dbIdStr: string, onOff: string): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby sync <dbId> <on|off>';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  if (onOff !== 'on' && onOff !== 'off') {
    error(usage);
    process.exitCode = 1;
    return;
  }
  let s: DatabaseStandbyInfo;
  try { s = await spinner(onOff === 'on' ? 'Turning synchronous replication on' : 'Turning synchronous replication off', () => client.databases.standby.setAutoFailover(id, { synchronous: onOff === 'on' })); } catch (err) { fail(err); return; }
  if (onOff === 'on') {
    success(`Standby #${s.id}: the writes of the database wait for it while it streams.`);
    if (s.status === 'building') info('It is built first: the database is told once the standby is ready and streams.');
    else if (!s.streaming) info('The standby does not stream now: the database is told once it does.');
    info('A standby that stops streaming is not waited for from thirty seconds on, and is again once it streams: until then the database writes alone.');
  } else success(`Standby #${s.id}: the writes of the database no longer wait for it.`);
}

export async function standbyRemove(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean } = {}): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby remove <dbId> [--yes]');
  if (id === null) return;
  let before: StandbyStatus;
  try { before = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  // For a PostgreSQL standby the base backup stays in the archive; a replica of a Redis or Valkey database was not built from one.
  if (!opts.yes && !(await confirm('remove', isCache(before) ? 'The standby\u2019s container and its volume are deleted.' : 'The standby\u2019s container and its volume are deleted. The base backup it was built from stays in the archive.'))) return;
  try { await spinner('Removing the standby', () => client.databases.standby.remove(id)); } catch (err) { fail(err); return; }
  success('Standby removed.');
}

export async function standbyPromote(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean; handover?: boolean } = {}): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby promote <dbId> [--yes] [--no-handover]';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  let before: StandbyStatus;
  try { before = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  const handover = opts.handover !== false;
  // What the handover gives is said in the engine's words: a read-only primary and its last WAL for PostgreSQL, held writes for a Redis or Valkey replica.
  const cost = isCache(before)
    ? handover
      ? 'With the handover the primary\u2019s writes are held until the standby has the last of them, and nothing the primary acknowledged is lost.'
      : 'Without the handover the primary does not answer: what it had not passed on will be missing, and its volume keeps it.'
    : handover
      ? 'With the handover the primary is made read-only, its last WAL reaches the standby, and nothing committed is lost.'
      : 'Without the handover the primary does not answer: what it had not archived (up to a minute of commits) will be missing, and its volume keeps it.';
  if (!opts.yes && !(await confirm('promote', `The standby becomes the database and the database stops for a few seconds; its hostname and password do not change. ${cost} The volume it ran on before is kept until finalize.`))) return;
  let s: DatabaseStandbyInfo;
  try { s = await spinner('Admitting the promotion', () => client.databases.standby.promote(id, handover ? {} : { handover: 'unplanned' })); } catch (err) { fail(err); return; }
  success(`Promotion of standby #${s.id} is running (${s.phase ?? '…'}).`);
  info(cost);
  info(`Follow it with: ninedeploy databases standby status ${id}`);
}

export async function standbyFinalize(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean } = {}): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby finalize <dbId> [--yes]');
  if (id === null) return;
  let s: StandbyStatus;
  try { s = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  // The volume the newest promotion kept, whatever became of the standbys built since.
  const volume = s.previous?.volumeName ?? null;
  if (!volume) {
    error('This database has no volume kept from a promotion to finalize.');
    process.exitCode = 1;
    return;
  }
  if (!opts.yes && !(await confirm('finalize', `The volume ${volume}, which the database ran on before the promotion, is deleted. Nothing leads back to it after this.`))) return;
  try { await spinner('Deleting the previous volume', () => client.databases.standby.finalize(id)); } catch (err) { fail(err); return; }
  success(`Deleted ${volume}.`);
}

/** `rewind <dbId> [--yes]`: the previous volume becomes the standby again, rewound to the database; what it alone held is lost. */
export async function standbyRewind(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean } = {}): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby rewind <dbId> [--yes]');
  if (id === null) return;
  let s: StandbyStatus;
  try { s = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  const volume = s.previous?.volumeName ?? null;
  if (!volume) {
    error('This database has no volume kept from a promotion to bring back.');
    process.exitCode = 1;
    return;
  }
  // Said by the panel in its own words (a standby is live, the database is not running, a node's agent is too old): the call would be refused the same way.
  if (s.rewindRefusal) {
    error(`The previous volume cannot be brought back now: ${s.rewindRefusal.message}`);
    process.exitCode = 1;
    return;
  }
  const cache = isCache(s);
  const cost = cache
    ? `The volume ${volume}, which the database ran on before the promotion, is made the database\u2019s replica again, with no copy of the data directory to make: it is given what it missed since, or all of the data when the database no longer holds it. What it holds that the database never saw is lost; from then on it is the standby\u2019s volume.`
    : `The volume ${volume}, which the database ran on before the promotion, is rewound to the database as it is now and started as its standby, with no copy of the data directory to make. What it holds that the database never saw is lost; from then on it is the standby\u2019s volume.`;
  if (!opts.yes && !(await confirm('rewind', cost))) return;
  let row: DatabaseStandbyInfo;
  try { row = await spinner('Admitting the rewind', () => client.databases.standby.rewind(id)); } catch (err) { fail(err); return; }
  if (cache) success(`Standby #${row.id} is being built from the previous volume ${volume}: it is started as the standby again and made the database\u2019s replica.`);
  else success(`Standby #${row.id} is being built from the previous volume ${volume}: it is being rewound to the database, then started as the standby.`);
  info(`Follow it with: ninedeploy databases standby status ${id}`);
}
