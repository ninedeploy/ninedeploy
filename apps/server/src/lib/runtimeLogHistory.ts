import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { deployments, type DB, type Service } from '@ninedeploy/db';
import { config } from '../config.js';
import type { RuntimeLogHistoryEntry } from '@ninedeploy/schemas';
import { capture } from './exec.js';
import { agentOp } from './agentClient.js';
import { readRuntimeLogsOf, type LogSource } from './runtimeLogs.js';

/**
 * N15 — the runtime logs of a deployment that is no longer running.
 *
 * Docker drops a container's logs when the container is removed, and every
 * redeploy removes the previous generation; a failed deploy removes the
 * candidate. So the lines an old version printed — the error it died of, what
 * it said before it was replaced — were gone for good. The build log was the
 * only history a deployment had.
 *
 * Just before a generation is removed, its last lines are written beside that
 * log, bounded three ways (each tested in test/runtimeLogHistory.test.ts):
 * the file holds at most RUNTIME_HISTORY_MAX_BYTES of the last
 * RUNTIME_HISTORY_LINES lines; a service keeps the files of its last
 * RUNTIME_HISTORY_PER_SERVICE deployments; and the housekeeping sweep removes
 * any file 30 days old, as it does a build log (pruneOldLogs). Measured on a
 * container of 200,000 lines: the read takes 151 ms.
 *
 * Kept for a Docker service on the panel host and on a node, and for a Swarm
 * service and a Compose stack. The last two are replaced in place, under a
 * name that stays the same from one generation to the next, so the builder
 * says which deployment the generation was made for, in the moment before it
 * is replaced: engine/swarmDeploy.ts reads it off the service's spec, and a
 * Compose builder calls `ctx.keepReplacedLogs` (keepComposeRevisionLogs, which
 * finds the deployment by the time the running revision's container was made).
 *
 * Not kept: PM2 (its files outlive a stop), a preview copy (ephemeral by
 * design), the lines a container prints while it is being stopped (the read
 * is done before the stop), and a Swarm stack that the recovery journal
 * reconciles or that a service leaves behind — no builder runs for those.
 */

/** How many lines are read from the container when its generation is removed. */
export const RUNTIME_HISTORY_LINES = 5000;
/** How much of them is written: the last bytes, from the first whole line inside the window. */
export const RUNTIME_HISTORY_MAX_BYTES = 256 * 1024;
/** How many deployments back a service keeps its runtime logs. */
export const RUNTIME_HISTORY_PER_SERVICE = 10;

/** The file a deployment's kept runtime logs are in: beside its build log, `<id>.log`. */
export function runtimeHistoryFile(deploymentId: number, dir: string = config.paths.logsDir): string {
  return path.join(dir, `${deploymentId}.runtime.log`);
}

/**
 * The deployment a runtime was made for. A Docker container is named
 * `<slug>-<deploymentId>` (engine/builders/docker.ts, remoteDocker.ts); any
 * other name — a Compose project, a Swarm service, a PM2 process, a replica's
 * `-r2` suffix — names no deployment, so a generation under such a name keeps
 * its lines only when its builder says which deployment made it.
 */
export function deploymentIdOfRuntime(slug: string, runtimeId: string): number | null {
  const prefix = `${slug}-`;
  if (!runtimeId.startsWith(prefix)) return null;
  const rest = runtimeId.slice(prefix.length);
  return /^\d{1,15}$/.test(rest) ? Number(rest) : null;
}

/**
 * The last `maxBytes` of a text, from the first whole line inside the window.
 * Says how many bytes before it were left out, so the reader of a file knows
 * the log was longer (the same rule as LogBus.read, r667).
 */
export function tailBytes(text: string, maxBytes: number): { text: string; omittedBytes: number } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, omittedBytes: 0 };
  const start = bytes.length - maxBytes;
  const window = bytes.subarray(start);
  // The window starts at a line's start when nothing, or a newline, precedes it.
  const startsAtLine = start === 0 || bytes[start - 1] === 10;
  const firstLine = startsAtLine ? -1 : window.indexOf(10);
  let body = firstLine === -1 ? window : window.subarray(firstLine + 1);
  let offset = 0;
  while (offset < body.length && (body[offset]! & 0xc0) === 0x80) offset++;
  body = body.subarray(offset);
  return { text: body.toString('utf8'), omittedBytes: bytes.length - body.length };
}

export type KeptRuntimeLogs =
  | { kept: true; deploymentId: number; lines: number; omittedLines: number }
  | { kept: false; reason: 'not-a-generation' | 'not-kept-for' | 'not-this-service' | 'nothing-to-read' | 'unreadable' };

/** True for the services whose generations keep their logs (see the note at the top). */
export function keepsRuntimeLogHistory(svc: LogSource): boolean {
  return (svc.type === 'docker' || svc.type === 'compose') && !svc.isEphemeralPreview;
}

/**
 * The last lines of a runtime: RUNTIME_HISTORY_LINES of them or, when so many
 * are past the read's byte bound (`capture` answers nothing then), ten times
 * fewer until they fit. A generation that prints long lines keeps its newest
 * ones instead of none. Told by its name: the error crosses modules.
 */
async function readLastLines(read: (tail: number) => Promise<string>): Promise<{ text: string; tail: number }> {
  for (let tail = RUNTIME_HISTORY_LINES; ; tail = Math.floor(tail / 10)) {
    try {
      return { text: await read(tail), tail };
    } catch (err) {
      if (!(err instanceof Error) || err.name !== 'ExecOutputTooLargeError' || tail < 10) throw err;
    }
  }
}

/**
 * Keep the last lines of a generation's runtime logs, just before it is
 * removed. A Docker container's name says its deployment; a Swarm service or
 * a Compose project keeps its name across generations, so the builder passes
 * the deployment of the generation it is replacing. Never throws: a history
 * that could not be written must not keep a container alive. Says what it
 * did, for the deploy log.
 */
export async function keepRuntimeLogHistory(
  db: DB,
  svc: LogSource & Pick<Service, 'id'>,
  runtimeId: string,
  opts?: { deploymentId?: number; timeoutMs?: number },
): Promise<KeptRuntimeLogs> {
  try {
    const deploymentId = opts?.deploymentId ?? deploymentIdOfRuntime(svc.slug, runtimeId);
    if (deploymentId === null) return { kept: false, reason: 'not-a-generation' };
    if (!keepsRuntimeLogHistory(svc)) return { kept: false, reason: 'not-kept-for' };
    // The row must be this service's: a name alone is no proof, and nothing is
    // read from a container for a deployment that does not exist.
    const own = await db.query.deployments.findFirst({
      where: and(eq(deployments.id, deploymentId), eq(deployments.serviceId, svc.id)),
      columns: { id: true },
    });
    if (!own) return { kept: false, reason: 'not-this-service' };
    // Files go under the panel's log directory and nowhere else (a relative or
    // empty one is a panel without a data directory — nothing is kept).
    const dir = config.paths.logsDir;
    if (!path.isAbsolute(dir)) return { kept: false, reason: 'unreadable' };
    // A Swarm read asks every node for every task's lines: a deploy must not wait long on one.
    const { text: all, tail } = await readLastLines((n) => opts?.timeoutMs === undefined
      ? readRuntimeLogsOf(db, svc, runtimeId, n)
      : readRuntimeLogsOf(db, svc, runtimeId, n, { timeoutMs: opts.timeoutMs }));
    if (all.trim().length === 0) return { kept: false, reason: 'nothing-to-read' };
    const lines = all.split('\n');
    if (lines[lines.length - 1] === '') lines.pop(); // the output ends with a newline; an empty line inside stays
    const { text } = tailBytes(lines.join('\n'), RUNTIME_HISTORY_MAX_BYTES);
    const kept = text.split('\n');
    const head = tail < RUNTIME_HISTORY_LINES
      ? `… earlier lines of this deployment's log were not kept (the last ${kept.length} are)\n`
      : kept.length === lines.length ? '' : `… ${lines.length - kept.length} earlier lines of this deployment's log were not kept (the last ${kept.length} are)\n`;
    writeFileSync(runtimeHistoryFile(deploymentId, dir), head + text + '\n');
    await trimRuntimeLogHistory(db, svc.id);
    return { kept: true, deploymentId, lines: kept.length, omittedLines: lines.length - kept.length };
  } catch {
    return { kept: false, reason: 'unreadable' };
  }
}

/**
 * N15 — the revision a Compose deploy is about to take down keeps its last
 * lines. A Compose project is replaced in place (`down`, then `up`) and its
 * containers are named for the stack, not for a deployment, so the deployment
 * that made the running revision is found by when its main container was
 * made: the newest deployment of the service that had started by then. A
 * deploy that failed in its build never touched the stack, so it is not named
 * for a revision it did not make. When the time cannot be read — the
 * container is gone, a node's agent is too old to say — the newest deployment
 * before this one is. Never throws.
 */
export async function keepComposeRevisionLogs(
  db: DB,
  svc: LogSource & Pick<Service, 'id' | 'runtimeId'>,
  deploymentId: number,
): Promise<KeptRuntimeLogs> {
  try {
    if (svc.type !== 'compose' || !svc.runtimeId) return { kept: false, reason: 'not-kept-for' };
    const created = await containerCreatedAt(db, svc.serverId, svc.runtimeId);
    // A deployment's start is kept to the second, so the comparison is too — and strict: a deploy
    // that started in the second the container was made did not make it (reaching `up` takes longer).
    const second = created ? new Date(Math.floor(created.getTime() / 1000) * 1000) : undefined;
    const revisionBefore = (before?: Date) =>
      db.query.deployments.findFirst({
        where: and(eq(deployments.serviceId, svc.id), lt(deployments.id, deploymentId), before && lt(deployments.startedAt, before)),
        orderBy: [desc(deployments.id)],
        columns: { id: true },
      });
    const revision = (second ? await revisionBefore(second) : undefined) ?? (await revisionBefore());
    if (!revision) return { kept: false, reason: 'not-a-generation' };
    return await keepRuntimeLogHistory(db, svc, svc.runtimeId, { deploymentId: revision.id });
  } catch {
    return { kept: false, reason: 'unreadable' };
  }
}

const RE_CONTAINER_CREATED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?\d*\s*(Z|[+-]\d{2}:\d{2})$/;

/**
 * When a container was made, wherever it runs; null when it cannot be said.
 * The panel host is asked directly, a node through its agent — an agent
 * before this release answers the unknown format with the image id, which is
 * no time, so the caller falls back rather than failing.
 */
export async function containerCreatedAt(db: DB, serverId: number | null, runtimeId: string): Promise<Date | null> {
  const parse = (text: string): Date | null => {
    const m = RE_CONTAINER_CREATED.exec(text.trim());
    return m ? new Date(`${m[1]}.${(m[2] ?? '').padEnd(3, '0')}${m[3]}`) : null;
  };
  try {
    if (serverId == null) return parse(await capture('docker', ['inspect', '--format', '{{.Created}}', runtimeId], { timeoutMs: 15_000 }));
    const out: string[] = [];
    await agentOp(db, serverId, 'docker.inspect', { name: runtimeId, format: 'created' }, (line) => out.push(line), { timeoutMs: 15_000 });
    return parse(out.join('\n'));
  } catch {
    return null;
  }
}

/**
 * Remove the kept logs beyond the newest RUNTIME_HISTORY_PER_SERVICE
 * deployments of a service. Looks at the last four times that many
 * deployments — a file is written only when a deployment is replaced, so
 * they are dense — and counts a deployment whether or not it has a file.
 * Returns the number of files removed.
 */
export async function trimRuntimeLogHistory(db: Pick<DB, 'query'>, serviceId: number): Promise<number> {
  const newer = await db.query.deployments.findMany({
    where: eq(deployments.serviceId, serviceId),
    orderBy: [desc(deployments.id)],
    limit: RUNTIME_HISTORY_PER_SERVICE * 4,
    columns: { id: true },
  });
  let removed = 0;
  for (const row of newer.slice(RUNTIME_HISTORY_PER_SERVICE)) {
    const file = runtimeHistoryFile(row.id);
    if (!existsSync(file)) continue;
    try {
      rmSync(file, { force: true });
      removed += 1;
    } catch {
      /* best effort — the age sweep takes it later */
    }
  }
  return removed;
}

/** The kept runtime logs of one deployment — its last `tail` lines — or null when none were kept. */
export function readRuntimeLogHistory(deploymentId: number, tail: number, dir: string = config.paths.logsDir): string | null {
  const file = runtimeHistoryFile(deploymentId, dir);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop(); // the file ends with a newline
  if (lines.length === 0) return null;
  return (tail > 0 && lines.length > tail ? lines.slice(lines.length - tail) : lines).join('\n');
}

/**
 * The deployments of a service whose runtime logs are kept, newest first,
 * with the size of each file. Reads the log directory once (names only).
 */
export async function runtimeLogHistory(db: Pick<DB, 'query'>, serviceId: number, dir: string = config.paths.logsDir): Promise<RuntimeLogHistoryEntry[]> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return []; // directory missing — nothing was ever kept
  }
  const sizes = new Map<number, number>();
  for (const name of entries) {
    const id = /^(\d+)\.runtime\.log$/.exec(name)?.[1];
    if (id === undefined) continue;
    try {
      sizes.set(Number(id), statSync(path.join(dir, name)).size);
    } catch {
      /* removed between readdir and stat */
    }
  }
  if (sizes.size === 0) return [];
  const rows = await db.query.deployments.findMany({
    where: and(inArray(deployments.id, [...sizes.keys()]), eq(deployments.serviceId, serviceId)),
    orderBy: [desc(deployments.id)],
    columns: { id: true, status: true, createdAt: true },
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    bytes: sizes.get(row.id) ?? 0,
  }));
}
