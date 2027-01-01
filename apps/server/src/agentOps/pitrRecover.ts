/**
 * O1: a point-in-time recovery replayed on the node (`db.pitr.recover`). The
 * engine is the panel host's (engine/postgresPitr.ts): the base backup and the
 * WAL never leave the node, and the source database keeps running.
 *
 * The replay runs in the agent, not in a request: `start` answers at once and
 * the panel asks for its `status`, so a dropped connection costs nothing and
 * a replay may take hours. An agent that restarts forgets the job (`unknown`);
 * the panel then discards it. `discard` is what every failure ends in: it
 * stops the job and its helpers and removes the new database's volume, and it
 * touches a volume only when its labels name that very database.
 */
import type { Database } from '@ninedeploy/db';
import { capture, sleep } from '../lib/exec.js';
import { HttpError } from '../lib/errors.js';
import { stopPitrRecoveryOn } from '../lib/pitrHousekeeping.js';
import { NODE_PITR_RECOVER_CAPABILITY, NODE_PITR_REPLY, nodePitrRecoverRequest, type NodePitrRecoveryTarget } from '../lib/nodePitrContract.js';
import { PitrRefusal, recoverPostgresToPoint, type PitrRecoveryOutcome } from '../engine/postgresPitr.js';
import { bound } from './pitr.js';
import type { AgentOpModule } from './index.js';

interface Job {
  databaseId: number;
  controller: AbortController;
  lines: string[];
  /** Lines dropped from the front of `lines`. */
  dropped: number;
  outcome: { value: PitrRecoveryOutcome } | { refusal: string } | { failed: true } | null;
  done: Promise<void>;
  endedAt: number | null;
}
/** By the new database's volume: one recovery writes one volume. */
const jobs = new Map<string, Job>();
const MAX_LINES = 500;
/** A finished job nobody asked about any more (the panel discards or adopts the database at once). */
const FORGET_AFTER_MS = 24 * 60 * 60_000;
/** How long a discard waits for its job before it says to come back. */
const DISCARD_WAIT_MS = 60_000;
/** A start whose checks are still running holds the one place, too. */
let starting = false;

const busy = (message: string) => new HttpError(409, 'pitr_recovery_busy', message);

/** Whether the volume exists. Throws when Docker cannot say: nothing is removed or written on a guess. */
async function present(volume: string): Promise<boolean> {
  const names = await capture('docker', ['volume', 'ls', '-q', '--filter', `name=${volume}`], { timeoutMs: 30_000 });
  return names.split('\n').some((line) => line.trim() === volume);
}

async function ownedBy(target: NodePitrRecoveryTarget): Promise<boolean> {
  const inspected = JSON.parse(await capture('docker', ['volume', 'inspect', target.volume], { timeoutMs: 30_000 })) as Array<{ Labels?: Record<string, string> | null }>;
  const labels = inspected[0]?.Labels;
  return labels?.['ninedeploy.managed'] === 'database' && labels['ninedeploy.database.engine'] === 'postgres'
    && labels['ninedeploy.database.id'] === String(target.databaseId) && labels['ninedeploy.database.slug'] === target.slug;
}

/** The labels of the container under the new database's name; null when there is none. Throws when Docker cannot say. */
async function containerLabels(name: string): Promise<Record<string, string> | null> {
  const names = await capture('docker', ['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${name}`], { timeoutMs: 30_000 });
  if (!names.split('\n').some((line) => line.trim() === name)) return null;
  return (JSON.parse(await capture('docker', ['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', name], { timeoutMs: 30_000 })) as Record<string, string> | null) ?? {};
}

async function start(request: Extract<ReturnType<typeof nodePitrRecoverRequest.parse>, { action: 'start' }>): Promise<{ started: true }> {
  const { source, target } = request;
  if (starting || [...jobs.values()].some((job) => job.endedAt === null)) throw busy('Another point-in-time recovery is running on this node. Try again when it finishes.');
  starting = true;
  try {
    for (const [volume, job] of jobs) if (job.endedAt !== null && Date.now() - job.endedAt > FORGET_AFTER_MS) jobs.delete(volume);
    const database = await bound(source, true);
    if (source.databaseId === target.databaseId || source.volume === target.volume || source.archive === target.volume) throw new HttpError(409, 'node_pitr_identity', 'A recovery writes a new database, never its source');
    if (!(await present(target.volume)) || !(await ownedBy(target))) throw new HttpError(409, 'node_pitr_identity', 'The new data volume is not this database');
    if ((await capture('docker', ['ps', '-a', '-q', '--filter', `volume=${target.volume}`], { timeoutMs: 30_000 })).trim() !== '') throw new HttpError(409, 'node_pitr_identity', 'A container already uses the new data volume');
    // The start that follows removes whatever has this name: it must be nobody's.
    if (await containerLabels(target.container)) throw new HttpError(409, 'node_pitr_identity', 'A container with the new database\u2019s name is already on this node; pick another name');
    const job: Job = { databaseId: target.databaseId, controller: new AbortController(), lines: [], dropped: 0, outcome: null, done: Promise.resolve(), endedAt: null };
    const log = (line: string) => {
      job.lines.push(line.slice(0, 500));
      if (job.lines.length > MAX_LINES) { job.lines.shift(); job.dropped++; }
    };
    const from = { ...database, memLimitMb: request.memLimitMb, cpuLimitMilli: request.cpuLimitMilli };
    const into = { id: target.databaseId, slug: target.slug, name: target.slug, engine: 'postgres', serverId: null, volumeName: target.volume, version: database.version, username: database.username } as Database;
    jobs.set(target.volume, job);
    job.done = recoverPostgresToPoint(from, into, request.targetTime ? new Date(request.targetTime) : null, log, { password: request.password, volumeReady: true, signal: job.controller.signal })
      .then((value) => { job.outcome = { value }; }, (err: unknown) => {
        log(`recovery failed: ${err instanceof Error ? err.message : String(err)}`);
        job.outcome = err instanceof PitrRefusal ? { refusal: err.message.slice(0, 600) } : { failed: true };
      })
      .finally(() => { job.endedAt = Date.now(); });
    return { started: true };
  } finally {
    starting = false;
  }
}

function status(target: NodePitrRecoveryTarget, after: number): Record<string, unknown> {
  const job = jobs.get(target.volume);
  if (!job || job.databaseId !== target.databaseId) return { state: 'unknown', lines: [], next: after };
  const report = { lines: job.lines.slice(Math.max(0, after - job.dropped)), next: job.dropped + job.lines.length };
  if (!job.outcome) return { state: 'running', ...report };
  if ('value' in job.outcome) return { state: 'completed', outcome: job.outcome.value, ...report };
  return 'refusal' in job.outcome ? { state: 'refused', refusal: job.outcome.refusal, ...report } : { state: 'failed', ...report };
}

async function discard(target: NodePitrRecoveryTarget): Promise<{ removed: boolean }> {
  const container = await containerLabels(target.container);
  if (container?.['ninedeploy.managed'] === 'database' && container['ninedeploy.database.id'] === String(target.databaseId) && container['ninedeploy.database.slug'] === target.slug) {
    await capture('docker', ['rm', '-f', target.container], { timeoutMs: 60_000 });
  }
  const known = jobs.get(target.volume);
  // A finished job of an earlier database that had this name says nothing about this one.
  const job = known?.databaseId === target.databaseId ? known : undefined;
  if (known && !job && known.endedAt === null) return { removed: false };
  const there = await present(target.volume);
  if (there && !(await ownedBy(target))) return { removed: false };
  if (!there && (!job || job.endedAt !== null)) return { removed: true };
  job?.controller.abort(new Error('The recovery was discarded'));
  const deadline = Date.now() + DISCARD_WAIT_MS;
  for (;;) {
    await stopPitrRecoveryOn(target.volume);
    if (!job || job.endedAt !== null) break;
    if (Date.now() >= deadline) throw busy('The recovery is still stopping on this node');
    await Promise.race([job.done, sleep(1_000)]);
  }
  if (await present(target.volume)) await capture('docker', ['volume', 'rm', target.volume], { timeoutMs: 60_000 });
  if (job) jobs.delete(target.volume);
  return { removed: true };
}

export const pitrRecoverOps: AgentOpModule = {
  name: 'agentOps/pitrRecover.ts', caps: [NODE_PITR_RECOVER_CAPABILITY],
  ops: { 'db.pitr.recover': { cap: NODE_PITR_RECOVER_CAPABILITY, sealedOnly: true, async run(params, onLine) {
    const request = nodePitrRecoverRequest.parse(params);
    try {
      const reply = request.action === 'start' ? await start(request) : request.action === 'status' ? status(request.target, request.after) : await discard(request.target);
      onLine(`${NODE_PITR_REPLY}${JSON.stringify(reply)}`);
      return 0;
    } catch (err) {
      const failure = err instanceof HttpError ? err : new HttpError(502, 'node_pitr_failed', 'The node could not complete the PostgreSQL recovery operation');
      onLine(`${NODE_PITR_REPLY}${JSON.stringify({ error: { status: failure.statusCode, code: failure.code, message: failure.message } })}`);
      return 1;
    }
  } } },
};
