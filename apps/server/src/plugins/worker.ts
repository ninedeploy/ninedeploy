import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { deploymentStages, deployments, primaryTransitions, servers, services, swarmTransitions } from '@ninedeploy/db';
import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { runDeployment } from '../engine/pipeline.js';
import { logBus } from '../engine/logs.js';
import { removeInterruptedCandidates, startStoppedGeneration } from '../engine/interruptedRuntime.js';
import { audit } from '../lib/audit.js';
import { dropStaleApprovals, holdForApprovalIfNeeded } from '../lib/protectedLanes.js';
import { holdForCiIfNeeded, pollCiGates } from '../lib/ciGate.js';
import { holdForRunnerCiIfNeeded, settleRunnerCiGates } from '../lib/ciDeployGate.js';
import { anyDeployFreeze, freezeHolding, freezeLogLine } from '../lib/deployFreeze.js';
import { AGENT_LONG_OP_TIMEOUT_MS } from '../lib/agentClient.js';
import { createBuildSlots } from '../engine/buildSlots.js';
import { noDataCopyRunning } from '../lib/serviceMoveHold.js';
import { deployHold, deployHoldLine, limitedWorkspaces, serviceHasDeployRoom, workspaceSeats } from '../lib/workspaceLimits.js';

/**
 * The `IBuildCache` the deploy pipeline should use, per the operator's
 * `plugin:build-cache:enabled` + `cache_name` settings. Best-effort: a missing kernel, an
 * unreadable config row or a name nothing registered all degrade to the first
 * registered cache (and finally to `undefined`, the legacy `docker build`
 * path) rather than failing the deploy.
 */
async function resolveBuildCache(
  fastify: FastifyInstance,
): Promise<import('../kernel/types.js').IBuildCache | undefined> {
  const registry = fastify.kernel?.registry;
  if (!registry?.listBuildCaches) return undefined;
  const all = registry.listBuildCaches();
  if (all.length === 0) return undefined;

  const cfg = fastify.kernel?.configCenter;
  // The plugin's master switch. Off = the pipeline gets no cache at all, which
  // is exactly the legacy `docker build` path.
  const enabled = cfg
    ? await cfg.get<boolean>('plugin:build-cache:enabled', true).catch(() => true)
    : true;
  if (!enabled) return undefined;

  const name = cfg
    ? await cfg.get<string>('plugin:build-cache:cache_name', 'inline').catch(() => 'inline')
    : 'inline';
  return (name ? registry.getBuildCache(name) : undefined) ?? all[0];
}

const POLL_MS = 2000;
// Keep a successor queued while an initial Stop or an interrupted selected
// Stop has not yet completed its node-side handoff.
const noPendingNodeStopHandoff = sql`NOT EXISTS (
  SELECT 1 FROM node_lifecycle_intents AS node_stop
  WHERE node_stop.service_id = ${deployments.serviceId} AND node_stop.action = 'stop'
    AND node_stop.phase NOT IN ('completed', 'superseded')
    AND (node_stop.runtime_id IS NULL OR json_array_length(node_stop.snapshot, '$.interruptedDeployments') > 0)
)`;
/** How often the stale-`building` sweep re-runs after boot (r169). */
export const STALE_SWEEP_EVERY_MS = 5 * 60 * 1000;
/** Bounded grace period for an in-flight deploy during graceful shutdown. The
 *  exec layer already tree-kills hung subprocesses on their own timeouts, so
 *  this is a backstop, not the primary guard against stuck deploys. */
const STOP_GRACE_MS = 60_000;
/**
 * r524: how long a NODE deploy interrupted by a panel restart stays `building`
 * after this process started. The dead pipeline's last agent operation may
 * still be running on the node (a build is allowed AGENT_LONG_OP_TIMEOUT_MS
 * there); a redeploy claimed before it ends would race it in the same node
 * workspace. Past this window nothing the old pipeline started can be alive.
 */
export const REMOTE_INTERRUPT_GRACE_MS = AGENT_LONG_OP_TIMEOUT_MS + 60_000;
/** Deploy-log line + audit reason for a row a restart orphaned (r524). */
export const INTERRUPTED_LOCAL_REASON =
  'Interrupted by a panel restart — the deploy cannot resume in a new process. Redeploy to retry.';
export const INTERRUPTED_REMOTE_REASON =
  'Interrupted by a panel restart — the node may have finished its last operation, but no pipeline was driving the deploy any more. Redeploy to retry.';

/** A deployment row a previous process claimed and never finished (r524). */
interface InterruptedRow {
  deploymentId: number;
  serviceId: number;
  serverId: number | null;
  serviceName: string;
  ownerUserId: number | null;
  runtimeId: string | null;
  /** r593: local docker rows get their started candidate removed. */
  serviceType?: string | null;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** F828: `start()` resumes a worker `stop()` paused (a no-op while running or after close). */
    worker: { stop: () => Promise<void>; start: () => void };
  }
}

/** Background worker: polls for `queued` deployments and runs the pipeline.
 *
 * Concurrency model:
 *   • `NINEDEPLOY_DEPLOY_CONCURRENCY` independent claim loops (default 1).
 *   • Each loop claims atomically (queued→building UPDATE guarded by
 *     rowsAffected === 1), so loops — and any future second process sharing
 *     the database — can never double-run a deployment.
 *   • The claim query skips services with a `building` deployment (or, r272,
 *     a pipeline still running here after its row was cancelled), so the
 *     same service is never deployed concurrently.
 *   • N17: a workspace with a concurrent-deploy limit holds a queued deploy
 *     while that many of its deploys run; it is claimed when one finishes.
 *   • A slot does not wait for the run it launched (r238): the per-server
 *     partition counts, not the loop count, bound how many builds run.
 */
export default fp(
  async (fastify) => {
    // N15: the pipeline's `##[stage:…:…]` log markers, timed by the log bus,
    // land here — one row per finished stage, best-effort (a timing row never
    // fails a deploy), read by the OTLP trace exporter as child spans.
    const recordStage = (row: { deploymentId: number; stage: string; outcome: string; startedAt: Date; finishedAt: Date }) => {
      void fastify.db
        .insert(deploymentStages)
        .values({ deploymentId: row.deploymentId, stage: row.stage, outcome: row.outcome, startedAt: row.startedAt, finishedAt: row.finishedAt })
        .catch(() => undefined);
    };
    logBus.on('stage', recordStage);
    let running = true;
    const currents: Array<Promise<void>> = [];
    /** Deployment ids this process is running right now — never "stale". */
    const inFlight = new Set<number>();
    /**
     * r272: service ids whose pipeline is still running in this process,
     * whatever its row says. Cancelling a `building` deploy flips the row to
     * `cancelled` at once, but the pipeline only notices at its next
     * checkpoint — up to the build timeout later. The claim guard below only
     * looks at `building` rows, so a redeploy was claimed while the old
     * pipeline still ran in the same reposDir/<serviceId>, and the old run
     * later overwrote services.status. Such a service's queued rows wait here
     * until the old pipeline actually exits.
     */
    const inFlightServices = new Set<number>();
    /**
     * Pending poll timers, one per concurrency slot.
     *
     * A Set that each timer removes itself from as it fires. It used to be an
     * append-only array: every 2-second tick pushed another settled Timeout
     * that was only ever released by `stop()`, so a panel left running
     * accumulated ~43 000 dead handles per slot per day.
     */
    const timers = new Set<NodeJS.Timeout>();
    /**
     * F829: ticks between "decided to claim" and "run pushed to `currents`".
     * stop() waits for these before it snapshots `currents`.
     */
    const launches = new Set<Promise<void>>();
    const beginLaunch = (): (() => void) => {
      let done!: () => void;
      const p = new Promise<void>((r) => {
        done = r;
      });
      launches.add(p);
      void p.then(() => launches.delete(p));
      return done;
    };
    /** F828: bumped by start(), so a tick from before a stop/start cycle can never re-arm a loop. */
    let generation = 0;
    let closed = false;
    const live = (gen: number): boolean => running && gen === generation;
    let ciAbort = new AbortController();
    let ciPoll: Promise<void> | undefined;
    let ciTimer: NodeJS.Timeout | undefined;
    const startCiMonitor = () => {
      ciTimer = setInterval(() => {
        if (!running || ciPoll) return;
        // Each gate fails on its own: one's error must not drop the other's transitions.
        ciPoll = Promise.all([pollCiGates(fastify.db, { signal: ciAbort.signal }).catch((err: unknown) => {
          fastify.log.error({ err }, 'CI gate poll failed');
          return [];
        }), settleRunnerCiGates(fastify.db).catch((err: unknown) => {
          fastify.log.error({ err }, 'CI job gate check failed');
          return [];
        })])
          .then(async ([github, runner]) => {
            const transitions = [...github, ...runner];
            for (const event of transitions) {
              logBus.publish(event.deploymentId, `${event.status === 'queued' ? '✓' : '⏹'} ${event.reason}`);
              if (event.status !== 'queued') logBus.end(event.deploymentId);
              const svc = await fastify.db.query.services.findFirst({ where: eq(services.id, event.serviceId) });
              if (svc) await audit(fastify.db, svc.ownerUserId ?? null,
                event.status === 'queued' ? 'deploy.ci_passed' : event.status === 'failed' ? 'deploy.failed' : 'deploy.cancelled',
                `${svc.name} #${event.deploymentId}`, { serviceId: svc.id, reason: event.reason });
            }
          })
          .catch((err: unknown) => fastify.log.error({ err }, 'CI gate poll failed'))
          .finally(() => { ciPoll = undefined; });
      }, POLL_MS);
      ciTimer.unref?.();
    };

    // ── 0.16 T4 build slots (M2, design §6.3) ──
    // A build placed on the panel or a build server takes a slot keyed by its
    // build host: the panel's sized by the deploy concurrency, a node's by its
    // `build_concurrency` (read at every acquire, so a change applies to the
    // next build). A deploy waiting for one is in `inFlight` like any running
    // deploy, so the stale sweep never requeues it.
    const buildSlots = createBuildSlots(async (key) => {
      if (key === 'build:panel') return config.deployConcurrency;
      const row = await fastify.db.query.servers.findFirst({ where: eq(servers.id, Number(key.slice('build:'.length))) });
      return row?.buildConcurrency ?? 1;
    });
    // ── end 0.16 T4 ──

    /** Queue the next poll, self-removing so the set only holds live timers. */
    const schedule = (delayMs: number): void => {
      const gen = generation;
      const t = setTimeout(() => {
        timers.delete(t);
        void tick(gen);
      }, delayMs);
      t.unref?.();
      timers.add(t);
    };

    /**
     * r524: crash recovery at boot. A deploy interrupted by a restart (a crash,
     * a service restart, a self-update) is left `building`, and nothing could
     * ever finish it: the pipeline lived in the process that died. The 45-min
     * sweep below used to be the only recovery, so after every restart the
     * stranded row held its partition's slot — at the default concurrency of
     * 1, every LOCAL deploy queued for up to 45 minutes.
     *
     * The panel is a single process (the same assumption lib/registryLock.ts
     * makes), and this runs before the first claim, so every row that is
     * `building`/`deploying` now was claimed by a previous process:
     *   - local partition: failed at once, audited (`deploy.failed`, the
     *     notification fan-out), the reason appended to its deploy log;
     *   - a node's partition: held for REMOTE_INTERRUPT_GRACE_MS after this
     *     process started, then failed the same way. The dead pipeline's last
     *     agent operation may still be running on the node, and a redeploy
     *     must not race it in the node workspace.
     * Legacy provisioning-marker rows keep their immediate requeue below.
     */
    const processStartedAt = Date.now();
    const interruptedRemote = new Map<number, InterruptedRow>();
    /** Ids this process already failed — the stale sweep must not requeue them. */
    const settledAtBoot = new Set<number>();
    const failInterrupted = async (row: InterruptedRow, reason: string): Promise<void> => {
      const failed = (await fastify.db
        .update(deployments)
        .set({ status: 'failed', finishedAt: new Date() })
        .where(and(eq(deployments.id, row.deploymentId), inArray(deployments.status, ['building', 'deploying'])))) as
        | { rowsAffected?: number }
        | undefined;
      settledAtBoot.add(row.deploymentId);
      if (failed?.rowsAffected === 0) return; // finished or cancelled meanwhile
      logBus.publish(row.deploymentId, `✗ ${reason}`);
      // r593: the container this deploy had already started (the blue-green
      // candidate) was left running untracked — remove it, as the dead
      // pipeline's failure path would have. Local docker only: a node's
      // containers are the agent's, and other builders replace in place.
      let removedContainers: string[] = [];
      if (row.serverId == null && row.serviceType === 'docker') {
        removedContainers = await removeInterruptedCandidates(row.deploymentId, row.serviceId, row.runtimeId);
        if (removedContainers.length > 0) {
          logBus.publish(row.deploymentId, `Removed the container(s) this deploy had started: ${removedContainers.join(', ')}`);
        }
        // A host-port deploy stopped the previous runtime before starting the
        // candidate; with the candidate gone it gets its ports back (a
        // candidate still holding them makes `docker start` fail harmlessly).
        if (row.runtimeId && (await startStoppedGeneration(row.runtimeId).catch(() => false))) {
          logBus.publish(row.deploymentId, `Started the previous runtime ${row.runtimeId} again`);
        }
      }
      // F881: the row is failed and the recovery's last line is written — end
      // the log stream of anyone still following the dead run (a throw above
      // is caught by the WS route's periodic settle re-check instead).
      logBus.end(row.deploymentId);
      // The service row still says `deploying`. The previous runtime (if any)
      // was never retired — the pipeline only does that after a successful
      // routing flip — so hand it back to the runtime-state reconcile as
      // `running`; it verifies the container and reports drift honestly.
      await fastify.db
        .update(services)
        .set({ status: row.runtimeId ? 'running' : 'error' })
        .where(and(eq(services.id, row.serviceId), eq(services.status, 'deploying')));
      // Same action/entity/meta shape as the pipeline's own auditOutcome.
      await audit(fastify.db, row.ownerUserId ?? null, 'deploy.failed', `${row.serviceName} #${row.deploymentId}`, {
        reason,
        serviceId: row.serviceId,
        ...(removedContainers.length > 0 ? { removedContainers } : {}),
      });
      fastify.log.warn({ deploymentId: row.deploymentId, serviceId: row.serviceId }, reason);
    };
    const recoverInterrupted = async (): Promise<void> => {
      try {
        const rows = (await fastify.db
          .select({
            deploymentId: deployments.id,
            serviceId: deployments.serviceId,
            message: deployments.message,
            serverId: services.serverId,
            serviceName: services.name,
            ownerUserId: services.ownerUserId,
            runtimeId: services.runtimeId,
            serviceType: services.type,
          })
          .from(deployments)
          .innerJoin(services, eq(services.id, deployments.serviceId))
          .where(inArray(deployments.status, ['building', 'deploying']))) as Array<
          Partial<InterruptedRow> & { message?: string | null }
        >;
        for (const r of rows) {
          if (typeof r.deploymentId !== 'number' || typeof r.serviceId !== 'number') continue;
          // The stale sweep migrates these immediately — no worker ever ran them.
          if (r.message?.startsWith('Provisioning template dependencies:')) continue;
          const row: InterruptedRow = {
            deploymentId: r.deploymentId,
            serviceId: r.serviceId,
            serverId: r.serverId ?? null,
            serviceName: r.serviceName ?? `service ${r.serviceId}`,
            ownerUserId: r.ownerUserId ?? null,
            runtimeId: r.runtimeId ?? null,
            serviceType: r.serviceType ?? null,
          };
          const [swarmJournal] = await fastify.db.select().from(swarmTransitions)
            .where(and(eq(swarmTransitions.deploymentId, row.deploymentId), eq(swarmTransitions.serviceId, row.serviceId))).limit(1);
          if (swarmJournal?.runtimeId && typeof swarmJournal.payloadEncrypted === 'string' && swarmJournal.deploymentId === row.deploymentId && swarmJournal.serviceId === row.serviceId) {
            await fastify.db.update(swarmTransitions).set({ interrupted: true, reason: 'Panel restarted; waiting for native Swarm ownership and readiness checks', updatedAt: new Date() }).where(eq(swarmTransitions.id, swarmJournal.id));
            settledAtBoot.add(row.deploymentId);
            logBus.publish(row.deploymentId, 'Swarm transition retained for version-fenced native recovery after restart');
            continue;
          }
          const [journal] = await fastify.db.select().from(primaryTransitions)
            .where(and(eq(primaryTransitions.deploymentId, row.deploymentId), eq(primaryTransitions.serviceId, row.serviceId))).limit(1);
          if (journal?.candidate?.runtimeId && journal.deploymentId === row.deploymentId && journal.serviceId === row.serviceId) {
            await fastify.db.update(primaryTransitions).set({ interrupted: true, reason: 'Panel restarted; waiting for the previous lease and fresh routing checks', updatedAt: new Date() })
              .where(eq(primaryTransitions.id, journal.id));
            settledAtBoot.add(row.deploymentId);
            logBus.publish(row.deploymentId, 'Primary transition retained for health and routing recovery after restart');
            continue;
          }
          if (row.serverId != null) {
            interruptedRemote.set(row.deploymentId, row);
            continue;
          }
          try {
            await failInterrupted(row, INTERRUPTED_LOCAL_REASON);
          } catch (err) {
            fastify.log.warn({ err, deploymentId: row.deploymentId }, 'could not fail an interrupted deployment');
          }
        }
      } catch (err) {
        fastify.log.warn({ err }, 'could not recover deployments interrupted by the restart');
      }
    };
    /** Fail the node deploys whose grace window has passed (r524). */
    const settleInterruptedRemote = async (): Promise<void> => {
      if (interruptedRemote.size === 0 || Date.now() - processStartedAt < REMOTE_INTERRUPT_GRACE_MS) return;
      for (const [id, row] of [...interruptedRemote]) {
        interruptedRemote.delete(id);
        try {
          await failInterrupted(row, INTERRUPTED_REMOTE_REASON);
        } catch (err) {
          fastify.log.warn({ err, deploymentId: id }, 'could not fail an interrupted node deployment');
        }
      }
    };

    // Defensive sweep for a `building` row that is neither in flight here nor
    // owned by the boot recovery — e.g. a claim whose pipeline never started.
    // Such rows are requeued once they can no longer be genuinely running.
    // 45 min comfortably covers the 30-min exec timeout + 5-min healthcheck.
    const STALE_BUILDING_MS = 45 * 60 * 1000;
    const sweepStaleBuilding = async (): Promise<void> => {
      await settleInterruptedRemote();
      const staleCutoff = new Date(Date.now() - STALE_BUILDING_MS);
      try {
        const buildingRows = (await fastify.db.select().from(deployments).where(inArray(deployments.status, ['building', 'deploying']))) as Array<{
          id: number;
          message: string | null;
          startedAt: Date | null;
          createdAt: Date | null;
        }>;
        const protectedRows = await fastify.db.select().from(primaryTransitions);
        const protectedRuns = new Set(protectedRows.filter(r => r.candidate?.runtimeId).map(r => r.deploymentId));
        const swarmProtected = await fastify.db.select().from(swarmTransitions);
        for (const row of swarmProtected) if (row.runtimeId) protectedRuns.add(row.deploymentId);
        const stale = buildingRows
          .filter((r) => {
            // v0.2.34 let the browser own dependency provisioning and left this
            // marker behind if that request was interrupted. No worker can be
            // running such a row, so migrate it immediately regardless of age.
            if (r.message?.startsWith('Provisioning template dependencies:')) return true;
            if (inFlight.has(r.id)) return false;
            if (protectedRuns.has(r.id)) return false;
            // r524: owned by the boot recovery (failed, or a node row inside
            // its grace window) — never resumed behind the operator's back.
            if (settledAtBoot.has(r.id) || interruptedRemote.has(r.id)) return false;
            const ts = r.startedAt ?? r.createdAt;
            return !!ts && ts.getTime() < staleCutoff.getTime();
          })
          .map((r) => r.id);
        if (stale.length) {
          await fastify.db
            .update(deployments)
            .set({ status: 'queued', startedAt: null, finishedAt: null, message: 'Automatically resumed after interrupted worker' })
            // A cancel or completion may have committed while we read the journals.
            .where(and(inArray(deployments.id, stale), inArray(deployments.status, ['building', 'deploying'])));
        }
      } catch (err) {
        fastify.log.warn({ err }, 'could not sweep stale building deployments');
      }
    };
    await recoverInterrupted();
    await sweepStaleBuilding();
    // r524: settle interrupted node deploys right when their grace ends, not
    // up to a sweep interval later.
    const remoteGraceTimer =
      interruptedRemote.size > 0 ? setTimeout(() => void sweepStaleBuilding(), REMOTE_INTERRUPT_GRACE_MS) : undefined;
    remoteGraceTimer?.unref?.();
    // r169: the sweep used to run ONCE, at boot. A restart 5 minutes into a
    // build left that row `building` forever — its service could never be
    // claimed again (nextClaimable skips services with a build in flight) and,
    // at the default concurrency of 1, it held the local partition's only
    // slot. Re-run it so such rows resume once they cross the stale cutoff.
    let sweepTimer = setInterval(() => void sweepStaleBuilding(), STALE_SWEEP_EVERY_MS);
    sweepTimer.unref?.();

    /** The oldest queued deployment of a service with nothing in `building`,
     * whose SERVER partition still has a free concurrency slot. Deploys are
     * partitioned by the service's target server (null = this host): each
     * partition independently gets `deployConcurrency` build slots, so a long
     * build on a remote server never starves local deployments. */
    /** `<deploymentId>:<freezeId>` already told in the deploy log. */
    const freezeNoted = new Set<string>();
    /** N17: `<deploymentId>:<workspaceId>` whose deploy limit was already told in the deploy log. */
    const limitNoted = new Set<string>();
    const nextClaimable = async (): Promise<{ id: number; serviceId: number } | undefined> => {
      const buildingServices = fastify.db
        .select({ serviceId: deployments.serviceId })
        .from(deployments)
        .where(and(inArray(deployments.status, ['building', 'deploying']), sql`NOT EXISTS (
          SELECT 1 FROM primary_transitions AS recovery WHERE recovery.deployment_id = ${deployments.id} AND recovery.interrupted = 1 UNION ALL SELECT 1 FROM swarm_transitions AS swarm_recovery WHERE swarm_recovery.deployment_id = ${deployments.id} AND swarm_recovery.interrupted = 1
        )`));
      // Build counts per partition (serverId; null → 0 = local).
      const buildingRows = await fastify.db
        .select({ serverId: services.serverId })
        .from(deployments)
        .innerJoin(services, eq(services.id, deployments.serviceId))
        .where(and(inArray(deployments.status, ['building', 'deploying']), sql`NOT EXISTS (
          SELECT 1 FROM primary_transitions AS recovery WHERE recovery.deployment_id = ${deployments.id} AND recovery.interrupted = 1 UNION ALL SELECT 1 FROM swarm_transitions AS swarm_recovery WHERE swarm_recovery.deployment_id = ${deployments.id} AND swarm_recovery.interrupted = 1
        )`));
      const perPartition = new Map<string, number>();
      for (const r of buildingRows) {
        const key = String(r.serverId ?? 0);
        perPartition.set(key, (perPartition.get(key) ?? 0) + 1);
      }
      // Candidate queue, oldest first.
      const queued = await fastify.db
        .select({
          id: deployments.id,
          serverId: services.serverId,
          serviceId: deployments.serviceId,
          serviceName: services.name,
          ownerUserId: services.ownerUserId,
          environmentId: services.environmentId,
          previewParentServiceId: services.previewParentServiceId,
          previewFromFork: services.previewFromFork,
          reviewedAt: deployments.reviewedAt,
        })
        .from(deployments)
        .innerJoin(services, eq(services.id, deployments.serviceId))
        .where(and(eq(deployments.status, 'queued'), notInArray(deployments.serviceId, buildingServices), noPendingNodeStopHandoff, noDataCopyRunning, sql`NOT EXISTS (
          SELECT 1 FROM primary_transitions AS recovery WHERE recovery.service_id = ${deployments.serviceId} UNION ALL SELECT 1 FROM swarm_transitions AS swarm_recovery WHERE swarm_recovery.service_id = ${deployments.serviceId}
        )`))
        .orderBy(asc(deployments.createdAt));
      const frozen = queued.length > 0 && (await anyDeployFreeze(fastify.db));
      // N17: a workspace may cap how many of its deploys run at once. A deploy
      // over the cap waits here, oldest first, like one under a freeze — and
      // takes its turn as soon as one of the workspace's deploys finishes.
      // Nothing beyond this one query is read where no workspace has a limit.
      const limited = queued.length > 0 ? await limitedWorkspaces(fastify.db) : new Map();
      const seats = limited.size > 0 ? await workspaceSeats(fastify.db, [...limited.keys()]) : new Map<number, number[]>();
      for (const row of queued) {
        if (inFlightServices.has(row.serviceId)) continue; // r272
        // G5.5: a deploy under a freeze stays queued (every trigger path) and
        // starts once the freeze ends; its log says why, once per freeze.
        if (frozen) {
          const freeze = await freezeHolding(fastify.db, row);
          if (freeze) {
            const noted = `${row.id}:${freeze.id}`;
            if (!freezeNoted.has(noted)) {
              if (freezeNoted.size > 10_000) freezeNoted.clear();
              freezeNoted.add(noted);
              logBus.publish(row.id, freezeLogLine(freeze));
            }
            continue;
          }
        }
        // R5: a pipeline with `gateDeploys` runs its job first; the GitHub
        // workflow gate (when also set) checks the commit that job pinned.
        if (await holdForRunnerCiIfNeeded(fastify.db, row.id)) {
          const held = await fastify.db.query.deployments.findFirst({ where: eq(deployments.id, row.id) });
          if (held?.status === 'awaiting_ci') {
            logBus.publish(row.id, '⏸ Waiting for the CI job before approval and build');
            for (const staleId of await dropStaleApprovals(fastify.db, row.serviceId, row.id)) {
              logBus.publish(staleId, `⏹ Replaced by a newer deploy (#${row.id}) waiting for CI`);
              logBus.end(staleId);
            }
          }
          continue;
        }
        if (await holdForCiIfNeeded(fastify.db, row.id)) {
          const held = await fastify.db.query.deployments.findFirst({ where: eq(deployments.id, row.id) });
          if (held?.status !== 'awaiting_ci') {
            if (held?.status === 'cancelled') {
              logBus.publish(row.id, `⏹ ${held.ciGate?.reason ?? 'Deployment cancelled before CI admission'}`);
              logBus.end(row.id);
            }
            continue;
          }
          logBus.publish(row.id, '⏸ Waiting for required GitHub workflows before approval and build');
          for (const staleId of await dropStaleApprovals(fastify.db, row.serviceId, row.id)) {
            logBus.publish(staleId, `⏹ Replaced by a newer deploy (#${row.id}) waiting for CI`);
            logBus.end(staleId);
          }
          continue;
        }
        // 0.16.13: a deploy into an approval-gated lane that nobody reviewed
        // waits for an admin instead of building. Gating here, not at each
        // insert, covers every trigger (webhook, schedule, image poll, API).
        if (await holdForApprovalIfNeeded(fastify.db, row)) {
          logBus.publish(
            row.id,
            row.previewFromFork
              ? '⏸ Waiting for approval: this preview builds a pull request from a fork, and each of its deploys needs an admin to approve it'
              : '⏸ Waiting for approval: this lane requires a workspace admin to approve each deploy',
          );
          // A newer waiting deploy replaces an older one: at most one waits
          // per service, and approving never ships older code.
          for (const staleId of await dropStaleApprovals(fastify.db, row.serviceId, row.id)) {
            logBus.publish(staleId, `⏹ Replaced by a newer deploy (#${row.id}) waiting for approval`);
            logBus.end(staleId);
          }
          void audit(fastify.db, row.ownerUserId ?? null, 'deploy.awaiting_approval', `${row.serviceName} #${row.id}`, {
            serviceId: row.serviceId,
          });
          continue;
        }
        // N17: every limited workspace the service is tagged into must have a
        // free deploy slot (lib/workspaceLimits.ts); the claim below repeats
        // the rule inside its UPDATE.
        const hold = deployHold(limited, seats.get(row.serviceId) ?? []);
        if (hold) {
          const noted = `${row.id}:${hold.workspaceId}`;
          if (!limitNoted.has(noted)) {
            if (limitNoted.size > 10_000) limitNoted.clear();
            limitNoted.add(noted);
            logBus.publish(row.id, deployHoldLine(hold));
          }
          continue;
        }
        const key = String(row.serverId ?? 0);
        if ((perPartition.get(key) ?? 0) < config.deployConcurrency) return { id: row.id, serviceId: row.serviceId };
      }
      return undefined;
    };

    let claimChain: Promise<unknown> = Promise.resolve();
    const withClaimLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = claimChain.then(fn, fn);
      claimChain = next.catch(() => undefined);
      return next;
    };

    const tick = async (gen: number) => {
      if (!live(gen)) return;
      let launched: (() => void) | undefined;
      // F881: a claimed deployment whose run was not handed to `tracked` yet.
      let claimedRun: number | undefined;
      try {
        // r238: selection + claim are serialized across slots, so two slots
        // can never both read a partition as having a free seat and overfill
        // it now that a slot no longer waits for its run to finish.
        const picked = await withClaimLock(async () => {
          const queued = await nextClaimable();
          if (!queued) return undefined;
          // F829: stop() ran while the selection was suspended. Claiming now
          // would start a pipeline after stop() returned (the import swaps
          // the database next; onClose lets the process exit).
          if (!live(gen)) return undefined;
          launched = beginLaunch();
          // Atomically claim: only flip queued→building if still queued, then
          // verify we won the claim via rowsAffected. A single-row update
          // affects exactly 1 row on success, so `=== 1` is a precise win test.
          // This keeps multiple loops / workers from double-running a deploy.
          const claimed = (await fastify.db
            .update(deployments)
            .set({ status: 'building' })
            .where(and(
              eq(deployments.id, queued.id),
              eq(deployments.status, 'queued'),
              noPendingNodeStopHandoff,
              noDataCopyRunning,
              sql`NOT EXISTS (SELECT 1 FROM primary_transitions AS recovery WHERE recovery.service_id = ${deployments.serviceId} UNION ALL SELECT 1 FROM swarm_transitions AS swarm_recovery WHERE swarm_recovery.service_id = ${deployments.serviceId})`,
              // Selection and update are separate statements. Re-check the
              // service invariant inside the atomic write so two slots that
              // selected different queued rows for one service cannot both win.
              sql`NOT EXISTS (
                SELECT 1 FROM deployments AS active
                WHERE active.service_id = ${deployments.serviceId}
                  AND active.status IN ('building', 'deploying')
              )`,
              // A CI receipt may become queued just as a newer run starts.
              // Recheck under the atomic claim, including across processes.
              sql`(${deployments.ciGate} IS NULL OR NOT EXISTS (
                SELECT 1 FROM deployments AS newer
                WHERE newer.service_id = ${deployments.serviceId} AND newer.id > ${deployments.id}
                  AND (newer.started_at IS NOT NULL OR newer.status IN ('building', 'deploying', 'running', 'superseded'))
              ))`,
              // N17: rechecked under the atomic claim too — the workspace's
              // deploys running now are counted by the database itself.
              serviceHasDeployRoom(sql`deployments.service_id`),
            ))) as
            | { rowsAffected?: number }
            | undefined;
          if (claimed?.rowsAffected === 1) {
            // F881: this claim writes the deploy log from here on — a cancel
            // before the pipeline starts must not end the log stream ahead of
            // the run's own lines.
            logBus.beginRun(queued.id);
            claimedRun = queued.id;
            // 0.16.13: older deploys of this service still waiting for
            // approval are stale now; approving one later would roll the
            // service back to older code. Best-effort: the claim is won and
            // must reach the pipeline whatever happens here.
            try {
              for (const staleId of await dropStaleApprovals(fastify.db, queued.serviceId, queued.id)) {
                logBus.publish(staleId, `⏹ Dropped: a newer deploy (#${queued.id}) of this service started`);
                logBus.end(staleId);
              }
            } catch (err) {
              fastify.log.warn({ err, deploymentId: queued.id }, 'could not drop stale approvals');
            }
            return queued;
          }
          // N17: a row still queued lost the claim to the limit re-check in
          // the UPDATE, not to another slot.
          const after = await fastify.db.query.deployments.findFirst({ where: eq(deployments.id, queued.id), columns: { status: true } });
          fastify.log.info({ deploymentId: queued.id, status: after?.status }, after?.status === 'queued' ? 'deployment held: a workspace is at its deploy limit' : 'deployment already claimed, skipping');
          return undefined;
        });
        if (picked) {
          const queued = picked;
            fastify.log.info({ deploymentId: queued.id }, 'processing deployment');
            // Sprint 4 G-01 PR-B: surface the engine.use_buildkit flag
            // and the first registered build cache to the pipeline so
            // the Docker builder can route through `docker buildx`.
            // The lookup is best-effort: a missing kernel / no cache =
            // legacy `docker build` path.
            const useBuildKit = fastify.kernel?.configCenter
              ? await fastify.kernel.configCenter
                  .get<boolean>('engine:use_buildkit', false)
                  .catch(() => false)
              : false;
            // Honour the operator's `plugin:build-cache:cache_name` choice.
            // Taking `listBuildCaches()[0]` unconditionally meant a panel set
            // to `s3` or `registry` still built against the in-memory LRU —
            // the setting was accepted and silently ignored. An unknown or
            // unset name still falls back to the first registered cache, which
            // is the behaviour the plugin's own contract documents.
            const buildCache = await resolveBuildCache(fastify);
            const kernelEvents = fastify.kernel?.events;
            const run = runDeployment(fastify.db, queued.id, {
              useBuildKit,
              buildCache,
              hooks: fastify.kernel?.hooks,
              events: kernelEvents,
              buildSlots,
              // Publish the build's REAL cache observation. Best-effort: a
              // bus that throws must not fail the deploy.
              onBuildCacheEvent: kernelEvents
                ? (event) => {
                    try {
                      const { kind, ...rest } = event;
                      kernelEvents.emitCustom(`build.cache.${kind}`, { ...rest, ts: Date.now() });
                    } catch {
                      /* the bus is observability, never a deploy dependency */
                    }
                  }
                : undefined,
            });
            // r238: the run is NOT awaited by the slot. A slot that sat on a
            // 20-minute remote build could not claim anything else, so at the
            // default concurrency of 1 a build on another server blocked every
            // local deploy — the per-partition limits below were never reached.
            // Concurrency is bounded by those partition counts (the claimed
            // row is `building` before the next selection runs).
            const tracked: Promise<void> = run
              .catch((err: unknown) => {
                fastify.log.error({ err, deploymentId: queued.id }, 'deployment run failed');
              })
              .finally(() => {
                // Drop the settled entry so stop() waits only on live work.
                currents.splice(currents.indexOf(tracked), 1);
                inFlight.delete(queued.id);
                inFlightServices.delete(queued.serviceId);
                logBus.end(queued.id); // F881: the run has settled — its last line is written
              });
            claimedRun = undefined;
            currents.push(tracked);
            inFlight.add(queued.id);
            inFlightServices.add(queued.serviceId);
        }
      } catch (err) {
        fastify.log.error({ err }, 'worker tick failed');
      } finally {
        // F881: claimed but never launched — release the claim's writer mark.
        if (claimedRun !== undefined) logBus.end(claimedRun);
        launched?.();
        if (live(gen)) schedule(POLL_MS);
      }
    };

    fastify.decorate('worker', {
      stop: async () => {
        running = false;
        clearInterval(ciTimer);
        ciAbort.abort();
        await ciPoll;
        clearInterval(sweepTimer);
        clearTimeout(remoteGraceTimer);
        for (const t of timers) clearTimeout(t);
        timers.clear();
        // Wait for in-flight deploys, but only up to a bounded grace period.
        // The grace timer is unref'd so it can never keep the process alive.
        const grace = new Promise<void>((resolve) => {
          const t = setTimeout(resolve, STOP_GRACE_MS);
          t.unref();
        });
        await Promise.race([
          // F829: a tick past its claim still launches its run — wait for it
          // first so that run is in `currents` when it is snapshotted.
          Promise.allSettled([...launches])
            .then(() => Promise.allSettled([...currents]))
            .then(() => undefined),
          grace,
        ]);
      },
      // F828: a failed system import stop()s the worker, restores the original
      // database and keeps serving — without this nothing ever polled again
      // until the next restart.
      start: () => {
        if (running || closed) return;
        running = true;
        generation++;
        ciAbort = new AbortController();
        startCiMonitor();
        sweepTimer = setInterval(() => void sweepStaleBuilding(), STALE_SWEEP_EVERY_MS);
        sweepTimer.unref?.();
        for (let slot = 0; slot < config.deployConcurrency; slot++) {
          schedule(POLL_MS + slot * 100);
        }
        fastify.log.info({ concurrency: config.deployConcurrency }, 'deploy worker resumed');
      },
    });
    fastify.addHook('onClose', async () => {
      closed = true;
      try {
        await fastify.worker.stop();
      } finally {
        logBus.off('stage', recordStage);
      }
    });

    // One loop per concurrency slot; all loops share the same claim guard.
    startCiMonitor();
    for (let slot = 0; slot < config.deployConcurrency; slot++) {
      schedule(POLL_MS + slot * 100);
    }
    fastify.log.info({ concurrency: config.deployConcurrency }, 'deploy worker started');
  },
  { name: 'ninedeploy-worker' },
);
