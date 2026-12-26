import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { logDrainBatches, logDrainCursors, logDrains, services, type DB, type LogDrain } from '@ninedeploy/db';
import type { LogDrainFormat, LogDrainType, LogQueueStatus } from '@ninedeploy/schemas';
import { decrypt, encrypt } from '../lib/crypto.js';
import { run } from '../lib/exec.js';
import { dispatchLogBatch, type LogPayloadEntry } from './logDrainManager.js';
import { replicaNames } from './dockerNames.js';
import { agentOp } from '../lib/agentClient.js';
import { audit } from '../lib/audit.js';
import { readObservabilitySettings } from '../lib/observabilitySettings.js';
import { runningSwarmTasks, swarmRuntimeOf, swarmTaskLogsSince } from '../lib/swarm.js';

export const MAX_LINES_PER_RUNTIME = 1000;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_DELIVERIES = 20;
/** N15: how many paused sources one queue status names; the count it returns is exact regardless. */
export const MAX_PAUSED_SOURCES_LISTED = 200;
/**
 * N15: a drain is told failing after this many deliveries in a row — about half a minute, with the
 * backoff — and told recovered when a batch of that many failures is delivered. A destination that
 * fails every other attempt is retried and delivered, and does not page.
 */
export const FAILING_AFTER_ATTEMPTS = 3;

/** N15: a drain's transition, told once — to the audit log, the activity stream and the channels. */
export interface DrainEvent {
  action: 'logdrain.failing' | 'logdrain.recovered' | 'logdrain.capture_paused' | 'logdrain.capture_resumed';
  entity: string;
  meta: Record<string, unknown>;
}

export interface ShipperDeps {
  readRemoteLogs?: (serverId: number, container: string, since: string) => Promise<string[]>;
  readLogs: (container: string, since: string) => Promise<string[]>;
  /** R2: the tasks of a Swarm service, wherever they run, and one task's lines (both through the manager). */
  listSwarmTasks?: (service: string) => Promise<Array<{ id: string; name: string }>>;
  readSwarmTaskLogs?: (taskId: string, since: string) => Promise<string[]>;
  dispatch: typeof dispatchLogBatch;
  /** N15: told when a drain starts or stops failing and when a capture pauses or resumes. The default writes the audit entry. */
  notify?: (event: DrainEvent) => Promise<void>;
  now: () => Date;
  signal?: AbortSignal;
}
const defaultDeps: ShipperDeps = {
  readLogs: async (container, since) => {
    const lines: string[] = [];
    await run('docker', ['logs', '--timestamps', '--since', since, container],
      { timeoutMs: 10_000 }, (line) => { if (lines.length < MAX_LINES_PER_RUNTIME * 2) lines.push(line); });
    return lines;
  },
  listSwarmTasks: runningSwarmTasks,
  readSwarmTaskLogs: (taskId, since) => swarmTaskLogsSince(taskId, since, MAX_LINES_PER_RUNTIME * 2),
  dispatch: dispatchLogBatch,
  now: () => new Date(),
};

export function parseDockerLogLine(raw: string): { ts: string; line: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) ?(.*)$/.exec(raw);
  return m && Number.isFinite(Date.parse(m[1]!)) ? { ts: m[1]!, line: m[2]! } : null;
}
function timestampKey(ts: string): string {
  return ts.replace(/(?:\.(\d+))?Z$/, (_m, fraction: string | undefined) => '.' + (fraction ?? '').padEnd(9, '0') + 'Z');
}

function destination(d: LogDrain) {
  return {
    url: d.url, type: d.type as LogDrainType, format: d.format as LogDrainFormat,
    apiKey: d.apiKeyEncrypted ? decrypt(d.apiKeyEncrypted) : null,
    headers: d.headersJson ? JSON.parse(d.headersJson) as Record<string, string> : null,
  };
}
/** A credential or destination edit must not redirect already captured logs to another account. */
export function logDrainBinding(d: LogDrain): string {
  return createHash('sha256').update(JSON.stringify({ ...destination(d), serviceId: d.serviceId })).digest('hex');
}

/** N15: the error the shipper writes on a batch, in words for the audit entry. */
export function failureText(error: string): string {
  const status = /^http_(\d{3})$/.exec(error);
  if (status) return `the destination answered HTTP ${status[1]}`;
  if (error === 'transport_error') return 'the connection to the destination failed';
  if (error === 'delivery_unavailable') return 'the destination could not be reached';
  if (error === 'key_or_payload_unavailable') return 'a queued batch can no longer be decrypted';
  return error;
}

export async function logQueueStatus(db: DB, drain: LogDrain): Promise<LogQueueStatus> {
  let binding: string | null = null;
  try { binding = logDrainBinding(drain); } catch { /* unreadable key => every old batch is blocked */ }
  const [q] = await db.select({
    pendingBatches: sql<number>`count(*)`,
    pendingEntries: sql<number>`coalesce(sum(${logDrainBatches.entryCount}), 0)`,
    payloadBytes: sql<number>`coalesce(sum(${logDrainBatches.payloadBytes}), 0)`,
    blockedBatches: sql<number>`coalesce(sum(case when ${logDrainBatches.binding} = ${binding ?? ''} then 0 else 1 end), 0)`,
    oldest: sql<number | null>`min(${logDrainBatches.createdAt})`,
    // N15: a delivery failure stays on its batch until the batch is delivered or discarded. The next retry is
    // the earliest among those: a batch captured behind a failing one has never been tried, and its own time
    // is the moment it was captured — which reads as "due now" for as long as the head waits.
    failingBatches: sql<number>`coalesce(sum(case when ${logDrainBatches.attempts} > 0 then 1 else 0 end), 0)`,
    nextRetry: sql<number | null>`min(case when ${logDrainBatches.attempts} > 0 then ${logDrainBatches.nextAttemptAt} end)`,
  }).from(logDrainBatches).where(eq(logDrainBatches.drainId, drain.id));
  const [paused] = await db.select({ n: sql<number>`count(*)` }).from(logDrainCursors)
    .where(and(eq(logDrainCursors.drainId, drain.id), sql`${logDrainCursors.pausedReason} is not null`));
  // The failure written last. A drain is delivered from the head of its queue, one group at a time, and
  // the whole group gets one error and one next attempt, so its failing batches agree; should rows of an
  // older group remain behind, the latest next attempt is the newest failure's.
  const newestFailure = Number(q?.failingBatches ?? 0) > 0
    ? (await db.select({ lastError: logDrainBatches.lastError }).from(logDrainBatches)
      .where(and(eq(logDrainBatches.drainId, drain.id), sql`${logDrainBatches.attempts} > 0`))
      .orderBy(desc(logDrainBatches.nextAttemptAt), desc(logDrainBatches.id)).limit(1))[0]
    : undefined;
  const pausedSources = await db.select({
    serviceId: logDrainCursors.serviceId, serviceName: services.slug, runtimeKey: logDrainCursors.runtimeKey, reason: logDrainCursors.pausedReason,
  }).from(logDrainCursors).leftJoin(services, eq(logDrainCursors.serviceId, services.id))
    .where(and(eq(logDrainCursors.drainId, drain.id), sql`${logDrainCursors.pausedReason} is not null`))
    .orderBy(asc(services.slug), asc(logDrainCursors.runtimeKey)).limit(MAX_PAUSED_SOURCES_LISTED);
  return {
    pendingBatches: Number(q?.pendingBatches ?? 0), pendingEntries: Number(q?.pendingEntries ?? 0),
    payloadBytes: Number(q?.payloadBytes ?? 0), blockedBatches: Number(q?.blockedBatches ?? 0),
    pausedSources: Number(paused?.n ?? 0), oldestAt: q?.oldest == null ? null : new Date(q.oldest * 1000).toISOString(),
    failingBatches: Number(q?.failingBatches ?? 0), lastError: newestFailure?.lastError ?? null,
    nextRetryAt: q?.nextRetry == null ? null : new Date(q.nextRetry * 1000).toISOString(),
    paused: pausedSources.map((row) => ({ serviceId: row.serviceId, serviceName: row.serviceName ?? null, runtimeKey: row.runtimeKey, reason: row.reason ?? '' })),
  };
}

/** Capturing advances a durable per-destination cursor only in the transaction that stores its encrypted batch. */
export async function shipLogsOnce(
  db: DB,
  deps: ShipperDeps = defaultDeps,
  signal?: AbortSignal,
): Promise<{ shipped: number; failed: number; queued: number; paused: number; told: number }> {
  deps = { ...deps, signal: signal ?? deps.signal };
  // N15: the transitions of this run, told once the work is done — a slow channel never delays a delivery,
  // and one that is down changes no queue. The rows hold the state, so a restart tells nothing twice.
  const told: DrainEvent[] = [];
  const notify = deps.notify ?? ((event: DrainEvent) => audit(db, null, event.action, event.entity, event.meta));
  const { logQueueMaxMb } = await readObservabilitySettings(db);
  const drains = await db.select().from(logDrains).where(eq(logDrains.enabled, true));
  const configured = new Map<number, { row: LogDrain; binding: string; target: ReturnType<typeof destination> }>();
  for (const d of drains) {
    try { configured.set(d.id, { row: d, binding: logDrainBinding(d), target: destination(d) }); }
    catch { /* do not drop ciphertext whose key is temporarily unavailable */ }
  }
  let shipped = 0, failed = 0, queued = 0, paused = 0, deliveries = 0;
  const deliver = async () => {
    if (!configured.size || deps.signal?.aborted) return;
    const eligible = [...configured.values()].map((d) => and(eq(logDrainBatches.drainId, d.row.id), eq(logDrainBatches.binding, d.binding)));
    while (deliveries < MAX_DELIVERIES && !deps.signal?.aborted) {
      const heads = await db.select().from(logDrainBatches).where(and(
        lte(logDrainBatches.nextAttemptAt, deps.now()), or(...eligible),
        sql`not exists (select 1 from log_drain_batches older where older.drain_id = ${logDrainBatches.drainId} and older.binding = ${logDrainBatches.binding} and older.id < ${logDrainBatches.id})`,
      )).orderBy(asc(logDrainBatches.nextAttemptAt), asc(logDrainBatches.id)).limit(MAX_DELIVERIES - deliveries);
      if (!heads.length) break;
      const previousDeliveries = deliveries;
      for (const head of heads) {
        if (deps.signal?.aborted) return;
        const fresh = await db.query.logDrains.findFirst({ where: eq(logDrains.id, head.drainId) });
        if (!fresh?.enabled) continue;
        let target: ReturnType<typeof destination>;
        try { if (logDrainBinding(fresh) !== head.binding) continue; target = destination(fresh); }
        catch { continue; }
        deliveries++;
        const pending = await db.select().from(logDrainBatches).where(and(
          eq(logDrainBatches.drainId, head.drainId), eq(logDrainBatches.binding, head.binding),
        )).orderBy(asc(logDrainBatches.id)).limit(20);
        const group: typeof pending = [];
        const entries: LogPayloadEntry[] = [];
        let bytes = 2, error: string | null = null;
        for (const batch of pending) {
          if (batch.nextAttemptAt > deps.now()) break;
          let decoded: LogPayloadEntry[];
          try { decoded = JSON.parse(decrypt(batch.payloadEncrypted)) as LogPayloadEntry[]; }
          catch { if (!group.length) { group.push(batch); error = 'key_or_payload_unavailable'; } break; }
          const size = Buffer.byteLength(JSON.stringify(decoded));
          if (group.length && (bytes + size > MAX_BATCH_BYTES || entries.length + decoded.length > MAX_LINES_PER_RUNTIME)) break;
          group.push(batch); entries.push(...decoded); bytes += size;
        }
        if (!group.length) continue;
        const ids = group.map((b) => b.id);
        const count = group.reduce((n, b) => n + b.entryCount, 0);
        // A group that failed before carries its attempts; one tried for the first time has none.
        const attemptsSoFar = Math.max(...group.map((b) => b.attempts));
        if (!error) {
          try {
            const response = await deps.dispatch(target, entries, undefined, deps.signal);
            if (response.ok) {
              await db.delete(logDrainBatches).where(inArray(logDrainBatches.id, ids));
              shipped += count;
              // N15: it was told failing, and now a delivery went through.
              if (attemptsSoFar >= FAILING_AFTER_ATTEMPTS) told.push({ action: 'logdrain.recovered', entity: `${fresh.name}: delivery recovered — ${count} ${count === 1 ? 'line' : 'lines'} delivered`, meta: { drainId: fresh.id } });
              continue;
            }
            if (deps.signal?.aborted) return;
            error = response.status ? 'http_' + response.status : 'transport_error';
          } catch {
            if (deps.signal?.aborted) return;
            error = 'delivery_unavailable';
          }
        }
        failed += count;
        const attempts = attemptsSoFar + 1;
        await db.update(logDrainBatches).set({
          attempts, lastError: error,
          nextAttemptAt: new Date(deps.now().getTime() + Math.min(300, 10 * 2 ** Math.min(attempts - 1, 5)) * 1000),
        }).where(inArray(logDrainBatches.id, ids));
        // N15: told once, when the third delivery in a row fails.
        if (attemptsSoFar < FAILING_AFTER_ATTEMPTS && attempts >= FAILING_AFTER_ATTEMPTS) {
          told.push({
            action: 'logdrain.failing', entity: `${fresh.name}: delivery failing — ${failureText(error)}; ${group.length} ${group.length === 1 ? 'batch' : 'batches'} kept and retried`,
            meta: { drainId: fresh.id, error, failingBatches: group.length },
          });
        }
      }
      if (deliveries === previousDeliveries) break;
    }
  };
  await deliver();
  const running = await db.select().from(services)
    .where(and(eq(services.status, 'running'), inArray(services.type, ['docker', 'compose'])));
  /**
   * Where a service's lines come from: each container of its generation, or,
   * for a Swarm service, each of its tasks through the manager, wherever the
   * task runs (one cursor per task, as per container; there is no
   * `nd-<slug>_web` container to read).
   */
  const sourcesOf = async (svc: (typeof running)[number], runtimeId: string) => {
    const swarmRuntime = swarmRuntimeOf(svc);
    if (swarmRuntime) {
      const list = deps.listSwarmTasks ?? runningSwarmTasks;
      const read = deps.readSwarmTaskLogs ?? ((taskId: string, since: string) => swarmTaskLogsSince(taskId, since, MAX_LINES_PER_RUNTIME * 2));
      const tasks = await list(swarmRuntime).catch(() => []);
      return tasks.map((task) => ({ container: task.name, runtimeKey: 'swarm:' + task.id, read: (since: string) => read(task.id, since) }));
    }
    return replicaNames(runtimeId, svc.runtimeReplicas ?? svc.replicas).map((container) => ({
      container,
      runtimeKey: svc.serverId == null ? container : 'node:' + svc.serverId + ':' + container,
      read: async (since: string) => svc.serverId == null ? await deps.readLogs(container, since)
        : deps.readRemoteLogs ? await deps.readRemoteLogs(svc.serverId, container, since)
          : (await agentOp(db, svc.serverId, 'docker.logsSince', { name: container, since },
            () => undefined, { timeoutMs: 10_000, signal: deps.signal })).lines,
    }));
  };
  // N15: a capture that paused, or that resumed, is told once — by service and runtime, under its drain.
  const capturePaused = (d: { row: { id: number } }, svc: { id: number; slug: string }, runtimeKey: string, reason: string) => told.push({
    action: 'logdrain.capture_paused',
    entity: `${svc.slug} (${runtimeKey}): capture paused — ${reason === 'queue_full' ? 'the queue is full' : 'a log line exceeds the batch limit'}`,
    meta: { drainId: d.row.id, serviceId: svc.id, runtimeKey, reason },
  });
  const captureResumed = (d: { row: { id: number } }, svc: { id: number; slug: string }, runtimeKey: string) => told.push({
    action: 'logdrain.capture_resumed', entity: `${svc.slug} (${runtimeKey}): capture resumed`,
    meta: { drainId: d.row.id, serviceId: svc.id, runtimeKey },
  });
  const drainStillActive = async (
    conn: Pick<DB, 'query'>,
    d: { row: LogDrain; binding: string },
  ): Promise<boolean> => {
    const fresh = await conn.query.logDrains.findFirst({ where: eq(logDrains.id, d.row.id) });
    if (!fresh?.enabled) return false;
    try { return logDrainBinding(fresh) === d.binding; } catch { return false; }
  };
  for (const svc of running) {
    if (!svc.runtimeId || deps.signal?.aborted) continue;
    // Listing a Swarm service's tasks asks the manager: only for a service some destination takes.
    if (![...configured.values()].some((d) => d.row.serviceId == null || d.row.serviceId === svc.id)) continue;
    for (const { container, runtimeKey, read } of await sourcesOf(svc, svc.runtimeId)) {
      for (const d of configured.values()) {
        if (d.row.serviceId != null && d.row.serviceId !== svc.id) continue;
        if (deps.signal?.aborted) break;
        if (!(await drainStillActive(db, d))) continue;
        const key = and(eq(logDrainCursors.drainId, d.row.id), eq(logDrainCursors.runtimeKey, runtimeKey), eq(logDrainCursors.binding, d.binding));
        const cursor = await db.query.logDrainCursors.findFirst({ where: key });
        if (!cursor) {
          await db.transaction(async (tx) => {
            if (!(await drainStillActive(tx, d))) return;
            await tx.insert(logDrainCursors).values({
              drainId: d.row.id, serviceId: svc.id, runtimeKey, binding: d.binding,
              lastTimestamp: deps.now().toISOString(), boundaryCount: -1, updatedAt: deps.now(),
            }).onConflictDoNothing();
          });
          continue; // A newly enabled destination starts now, without historical backfill.
        }
        let raw: string[];
        try { raw = await read(cursor.lastTimestamp); } catch { continue; }
        const parsed = raw.map(parseDockerLogLine).filter((v): v is NonNullable<typeof v> => v !== null)
          .sort((a, b) => timestampKey(a.ts).localeCompare(timestampKey(b.ts)));
        const entries: LogPayloadEntry[] = [];
        const since = timestampKey(cursor.lastTimestamp);
        let last = cursor.lastTimestamp, boundaryCount = Math.max(cursor.boundaryCount, 0), atBoundary = 0, bytes = 2;
        let oversized = false;
        for (const line of parsed) {
          const stamp = timestampKey(line.ts);
          if (stamp < since) continue;
          if (stamp === since && (cursor.boundaryCount < 0 || ++atBoundary <= cursor.boundaryCount)) continue;
          const entry = { timestamp: line.ts, service: svc.slug, container, line: line.line };
          const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
          if (bytes + size > MAX_BATCH_BYTES) { oversized = entries.length === 0; break; }
          entries.push(entry); bytes += size;
          boundaryCount = timestampKey(last) === stamp ? boundaryCount + 1 : 1;
          last = line.ts;
          if (entries.length >= MAX_LINES_PER_RUNTIME) break;
        }
        if (!entries.length) {
          if (oversized) paused++;
          const reason = oversized ? 'line_too_large' : null;
          await db.update(logDrainCursors).set({ pausedReason: reason, updatedAt: deps.now() }).where(key);
          if (reason !== cursor.pausedReason) { if (reason) capturePaused(d, svc, runtimeKey, reason); else captureResumed(d, svc, runtimeKey); }
          continue;
        }
        const payloadEncrypted = encrypt(JSON.stringify(entries));
        const payloadBytes = Buffer.byteLength(payloadEncrypted);
        // N15: what this batch did to the cursor's pause, told once the transaction has committed.
        let pause: 'began' | 'ended' | null = null;
        const stored = await db.transaction(async (tx): Promise<'stored' | 'paused' | 'skipped'> => {
          if (!(await drainStillActive(tx, d))) return 'skipped';
          const current = await tx.query.logDrainCursors.findFirst({ where: key });
          if (!current || current.lastTimestamp !== cursor.lastTimestamp || current.boundaryCount !== cursor.boundaryCount) return 'paused';
          const [usage] = await tx.select({ bytes: sql<number>`coalesce(sum(${logDrainBatches.payloadBytes}), 0)`, batches: sql<number>`count(*)` })
            .from(logDrainBatches).where(eq(logDrainBatches.drainId, d.row.id));
          if (Number(usage?.bytes ?? 0) + payloadBytes > logQueueMaxMb * 1024 ** 2 || Number(usage?.batches ?? 0) >= 10_000) {
            if (cursor.pausedReason !== 'queue_full') pause = 'began';
            await tx.update(logDrainCursors).set({ pausedReason: 'queue_full', updatedAt: deps.now() }).where(key);
            return 'paused';
          }
          await tx.insert(logDrainBatches).values({
            drainId: d.row.id, serviceId: svc.id, runtimeKey, binding: d.binding,
            payloadEncrypted, payloadBytes, entryCount: entries.length, nextAttemptAt: deps.now(), createdAt: deps.now(),
          });
          if (cursor.pausedReason) pause = 'ended';
          await tx.update(logDrainCursors).set({ lastTimestamp: last, boundaryCount, pausedReason: null, updatedAt: deps.now() }).where(key);
          return 'stored';
        });
        if (stored === 'stored') queued += entries.length; else if (stored === 'paused') paused++;
        if (pause === 'began') capturePaused(d, svc, runtimeKey, 'queue_full');
        if (pause === 'ended') captureResumed(d, svc, runtimeKey);
      }
    }
  }
  if (!deps.signal?.aborted) {
    await deliver();
    await pruneLogDrainCursors(db, deps.now());
    for (const event of told) await notify(event).catch(() => undefined);
  }
  return { shipped, failed, queued, paused, told: told.length };
}

/** Remove only retired cursor metadata; pending payloads have no automatic expiry. */
export async function pruneLogDrainCursors(db: DB, now = new Date()): Promise<void> {
  // Retired cursor records have no payload of their own. Keep any cursor that
  // still has captured batches; active/quiet sources were touched above.
  const retired = await db.select().from(logDrainCursors).where(and(
    lt(logDrainCursors.updatedAt, new Date(now.getTime() - 7 * 86400000)),
    sql`not exists (select 1 from log_drain_batches b where b.drain_id = ${logDrainCursors.drainId} and b.runtime_key = ${logDrainCursors.runtimeKey} and b.binding = ${logDrainCursors.binding})`,
  )).limit(200);
  for (const cursor of retired) await db.delete(logDrainCursors).where(and(eq(logDrainCursors.drainId, cursor.drainId), eq(logDrainCursors.runtimeKey, cursor.runtimeKey), eq(logDrainCursors.binding, cursor.binding)));
}
