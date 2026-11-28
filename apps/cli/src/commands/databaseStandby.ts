/**
 * `ninedeploy databases standby …` — N12: a standby replica of a PostgreSQL
 * database on the panel host, and its manual promotion. The standby is built
 * from the database's WAL archive (point-in-time recovery must be on) and
 * replays it; an operator promotes it by hand. Nothing here fails over
 * automatically.
 *
 *   status <dbId>                        the standby, its lag, and what can be done with it
 *   create <dbId>                        build one from the newest base backup (database admin)
 *   remove <dbId> [--yes]                remove a standby that is ready (database admin)
 *   promote <dbId> [--yes] [--no-handover]
 *                                        promote it (database admin). With the handover the primary
 *                                        answers and nothing committed is lost; without it the
 *                                        primary does not answer, and what it had not archived is missing
 *   finalize <dbId> [--yes]              delete the volume the database ran on before the promotion
 */
import type { NineDeployClient } from '../client.js';
import type { DatabaseStandbyInfo, StandbyStatus } from '@ninedeploy/schemas';
import { prompt } from '../prompts.js';
import { c, error, header, info, kv, spinner, success } from '../lib/format.js';

const fail = (err: unknown): void => {
  error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
};
const num = (v: string | undefined, usage: string): number | null => {
  const n = Number(v);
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

const WHAT_IT_IS = 'A standby is a second copy of the database that replays its WAL archive; promoting it makes it the database.';

function describe(s: DatabaseStandbyInfo): void {
  kv('Status', s.status === 'building' || s.status === 'promoting' ? `${s.status} (${s.phase ?? '…'})` : s.status);
  if (s.status === 'ready') {
    if (s.lagBytes != null) kv('Behind the primary', `${c.dim(String(s.lagBytes))} bytes${s.measuredAt ? ` (measured ${s.measuredAt})` : ''}`);
    else kv('Behind the primary', c.dim('unknown'));
  }
  kv('Built from', `base backup ${s.baseBackup || c.dim('(none yet)')}`);
  kv('Container', `${s.containerName} (volume ${s.volumeName})`);
  if (s.previousVolume) kv('Previous volume', `${s.previousVolume}: kept until finalize, and never to be started again as this database`);
  if (s.handover) kv('Promoted', `${s.promotedAt ?? ''} (${s.handover} handover)`);
  if (s.error) info(s.error);
}

export async function standbyStatusCmd(client: NineDeployClient, dbIdStr: string): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby status <dbId>');
  if (id === null) return;
  let s: StandbyStatus;
  try { s = await spinner('Reading the standby', () => client.databases.standby.status(id)); } catch (err) { fail(err); return; }
  header('Standby replica');
  if (!s.standby) {
    info('This database has no standby.');
    info(WHAT_IT_IS);
  } else {
    describe(s.standby);
  }
  if (s.refusal) info(`No standby can be created now: ${s.refusal.message}`);
  else if (!s.standby || ['failed', 'finalized', 'removed'].includes(s.standby.status)) info(`Create one: ninedeploy databases standby create ${id}`);
  if (s.standby?.status === 'ready') {
    if (s.promoteRefusal) info(`It cannot be promoted with the handover now: ${s.promoteRefusal.message}`);
    else info(`Promote it: ninedeploy databases standby promote ${id}`);
  }
  if (s.standby?.status === 'promoted') info(`Delete the previous volume: ninedeploy databases standby finalize ${id}`);
}

export async function standbyCreate(client: NineDeployClient, dbIdStr: string): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby create <dbId>');
  if (id === null) return;
  let s: DatabaseStandbyInfo;
  try { s = await spinner('Building the standby', () => client.databases.standby.create(id)); } catch (err) { fail(err); return; }
  success(`Standby #${s.id} is being built from base backup ${s.baseBackup || 'the newest one'}: its volume is a copy of the data directory.`);
  info(`Follow it with: ninedeploy databases standby status ${id}`);
}

export async function standbyRemove(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean } = {}): Promise<void> {
  const id = num(dbIdStr, 'Usage: ninedeploy databases standby remove <dbId> [--yes]');
  if (id === null) return;
  if (!opts.yes && !(await confirm('remove', 'The standby\u2019s container and its volume are deleted. The base backup it was built from stays in the archive.'))) return;
  try { await spinner('Removing the standby', () => client.databases.standby.remove(id)); } catch (err) { fail(err); return; }
  success('Standby removed.');
}

export async function standbyPromote(client: NineDeployClient, dbIdStr: string, opts: { yes?: boolean; handover?: boolean } = {}): Promise<void> {
  const usage = 'Usage: ninedeploy databases standby promote <dbId> [--yes] [--no-handover]';
  const id = num(dbIdStr, usage);
  if (id === null) return;
  const handover = opts.handover !== false;
  const cost = handover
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
  const volume = s.standby?.status === 'promoted' ? s.standby.previousVolume : null;
  if (!volume) {
    error(s.standby ? 'This database has no promoted standby to finalize.' : 'This database has no standby.');
    process.exitCode = 1;
    return;
  }
  if (!opts.yes && !(await confirm('finalize', `The volume ${volume}, which the database ran on before the promotion, is deleted. Nothing leads back to it after this.`))) return;
  try { await spinner('Deleting the previous volume', () => client.databases.standby.finalize(id)); } catch (err) { fail(err); return; }
  success(`Deleted ${volume}.`);
}
