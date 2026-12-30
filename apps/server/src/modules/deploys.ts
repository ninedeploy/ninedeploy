import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { and, asc, desc, eq, inArray, isNotNull, lt, notInArray, sql } from 'drizzle-orm';
import { z } from '@oxog/vld';
import { databaseAttachments, databaseImports, databases, deployments, services, users, volumeImports, type DB, type Service } from '@ninedeploy/db';
import type { MigrationReadiness } from '@ninedeploy/schemas';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { diffLines, renderDiff } from '../lib/diff.js';
import { buildEnv, capture } from '../lib/exec.js';
import { audit } from '../lib/audit.js';
import { deleteLog, logBus } from '../engine/logs.js';
import { canaryStatus, requestCanaryPromote } from '../engine/canaryState.js';
import { resolveUser } from '../lib/auth.js';
import { authorizeWebsocketUser } from '../plugins/auth.js';
import { loadServiceForUser } from '../lib/serviceAccess.js';
import { assertMayDeployStoredService } from '../lib/hostPrivilege.js';
import { enqueueUserDeploy } from '../lib/deployQueue.js';
import { ciSummary } from '../lib/ciGate.js';
import { artifactRuntimeService, artifactSummary, assertArtifactAvailable, assertArtifactTarget, parseDockerArtifact } from '../lib/dockerArtifact.js';
import { withReleaseImageLock } from '../lib/releaseImageRetention.js';
import { assertReleaseTarget, checkReleaseImages, readReleaseRecord, storeReleaseRecord } from '../lib/releaseRecords.js';
import { assertRemoteDatabaseReachable, assertRemoteDeploySupported, assertRemoteServiceSupported } from '../lib/remoteDeploy.js';
import { assertServiceRole, visibleServiceIdSet } from '../lib/resourceAccess.js';
import { assertMaySeeLaneSecrets, isLaneAdmin, maySeeLaneSecrets } from '../lib/protectedLanes.js';
import { badRequest, forbidden, notFound, parseId as num } from '../lib/errors.js';
import { websocketBearerToken } from '../lib/websocketAuth.js';
import { dockerTransport, isEngineTransport, openExecTty, SHELL_CMD } from '../lib/dockerTty.js';
import { reserveLive, runTerminalSession, startLegacyExecRecord, type TerminalSocket } from '../lib/terminalSessions.js';
import { localSwarmTaskFor, swarmRuntimeOf } from '../lib/swarm.js';
import { abortDeployment } from '../lib/deployAbort.js';
import { removeInterruptedCandidates } from '../engine/interruptedRuntime.js';
import { primaryRecoveryPending } from '../engine/primaryRecovery.js';
import { nodePreparationExists } from '../lib/nodePreparationRetention.js';
import { primaryServiceVolumeName } from '../lib/retainedSlugVolume.js';

/**
 * Statuses that mean the worker or the pipeline may still write to the row.
 * Shared by cancel (which is the only legal transition out of them) and delete
 * (which refuses them outright).
 */
const IN_FLIGHT_STATUSES = ['queued', 'building', 'deploying', 'awaiting_ci'] as const;

/** True while the worker or the pipeline may still write to this row. */
const isInFlight = (status: string): boolean =>
  (IN_FLIGHT_STATUSES as readonly string[]).includes(status);

/**
 * 0.16.13: the statuses cancel may end — the in-flight ones plus a deploy
 * still waiting for approval, which its author may withdraw.
 */
const CANCELLABLE_STATUSES = [...IN_FLIGHT_STATUSES, 'awaiting_approval'] as const;

/** Statuses delete refuses: the worker may still write the row, it serves traffic, or it waits for a review. */
const UNDELETABLE_STATUSES = [...IN_FLIGHT_STATUSES, 'running', 'awaiting_approval'] as const;

/** Bulk removal: explicit ids, or every finished deploy of the service in these statuses. */
const bulkRemoveInput = z
  .object({
    ids: z.array(z.number().int().positive()).min(1).max(500).optional(),
    statuses: z.array(z.enum(['failed', 'cancelled', 'superseded'])).min(1).optional(),
  })
  .refine((v) => v.ids !== undefined || v.statuses !== undefined, 'Pass ids or statuses');

/**
 * Removing a failed or cancelled deploy also removes what it left behind on
 * this host: a candidate container its failure path could not remove (it
 * carries the deployment's labels). Never the service's current runtime, and
 * nothing while a routing transition still owns both generations
 * (engine/primaryRecovery.ts decides those).
 */
async function removeDeployLeftovers(db: DB, svc: Service, depIds: readonly number[]): Promise<string[]> {
  if (svc.type !== 'docker' || svc.serverId != null || (await primaryRecoveryPending(db, svc.id))) return [];
  const removed: string[] = [];
  for (const depId of depIds) {
    removed.push(...(await removeInterruptedCandidates(depId, svc.id, svc.runtimeId ?? null).catch(() => [])));
  }
  return removed;
}
const isCancellable = (status: string): boolean =>
  (CANCELLABLE_STATUSES as readonly string[]).includes(status);

const promoteInput = z.object({
  /** The service to redeploy at this lane's pinned commit. */
  targetServiceId: z.number().int().positive(),
  mode: z.enum(['commit', 'artifact']).default('commit'),
  /** Refuse a stale browser selection rather than promote a newer release. */
  sourceDeploymentId: z.number().int().positive().optional(),
});

export const deploysRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:id/deploys/migration-readiness', { onRequest: [app.authenticate], preHandler: app.requireOperator }, async (req, reply): Promise<MigrationReadiness> => {
    const id = num((req.params as { id: string }).id);
    const service = await loadServiceForUser(app.db, id, req.user!);
    const { inspectRuntimeEnvKeys } = await import('../engine/pipeline.js');
    const activeImport = ['uploading', 'pending', 'running'] as const;
    const latestDatabaseImport = app.db.select({ status: databaseImports.status }).from(databaseImports)
      .where(eq(databaseImports.databaseId, databases.id)).orderBy(desc(databaseImports.id)).limit(1);
    const mountPath = service.type === 'docker' && service.serverId == null && service.orchestrator !== 'swarm' ? service.volumeMount : null;
    const [keys, targets, busy, activeVolume, latestVolumeImport] = await Promise.all([
      inspectRuntimeEnvKeys(app.db, service),
      app.db.select({
        databaseId: databases.id, alias: databaseAttachments.envAlias, slug: databases.slug, engine: databases.engine, status: databases.status,
        latestImportStatus: sql<typeof databaseImports.$inferSelect.status | null>`(${latestDatabaseImport})`,
      })
        .from(databaseAttachments).innerJoin(databases, eq(databases.id, databaseAttachments.databaseId)).where(eq(databaseAttachments.serviceId, id)),
      app.db.query.deployments.findFirst({ where: and(eq(deployments.serviceId, id), inArray(deployments.status, CANCELLABLE_STATUSES)), columns: { id: true } }),
      app.db.query.volumeImports.findFirst({ where: and(eq(volumeImports.serviceId, id), inArray(volumeImports.status, activeImport)), columns: { id: true } }),
      mountPath ? app.db.query.volumeImports.findFirst({
        where: and(eq(volumeImports.serviceId, id), eq(volumeImports.volumeName, primaryServiceVolumeName(service.slug))),
        orderBy: desc(volumeImports.id), columns: { status: true },
      }) : undefined,
    ]);
    const activeDatabase = targets.length > 0 && await app.db.query.databaseImports.findFirst({
      where: and(inArray(databaseImports.databaseId, targets.map(({ databaseId }) => databaseId)), inArray(databaseImports.status, activeImport)), columns: { id: true },
    });
    reply.header('cache-control', 'no-store');
    return {
      id, slug: service.slug, type: service.type, status: service.status, hasSource: Boolean(service.repoUrl || service.image), ...keys,
      bindings: targets.map(({ status, ...target }) => ({ ...target, running: status === 'running' })),
      primaryVolume: mountPath ? { mountPath, latestImportStatus: latestVolumeImport?.status ?? null } : null,
      deploymentPending: Boolean(busy), volumeImportsPending: Boolean(activeVolume), databaseImportsPending: Boolean(activeDatabase),
    };
  });

  // Trigger a new deployment (enqueues a `queued` row the worker picks up).
  app.post('/:id/deploys', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // Triggering a deploy is a write: `viewer` seats are read-only.
    await assertServiceRole(app.db, svc, req.user!, 'member');
    // Definitions created before this rule (or by an admin) must not become a
    // back door: deploying them is what actually executes on the host.
    await assertMayDeployStoredService(app.db, req.user!, svc);
    // Upfront 400 for a service pinned to a node whose TYPE cannot run there;
    // the pipeline checks again (that is the guard every queue path passes
    // through). A docker service passes straight through to the node.
    assertRemoteDeploySupported(svc);
    await assertRemoteDatabaseReachable(app.db, svc);
    await assertRemoteServiceSupported(app.db, svc);
    // In-progress dedup: a service that is CURRENTLY building or deploying
    // gets that deployment returned (the worker only claims a queued
    // row once the in-flight one finishes, so a brand-new trigger
    // would just sit behind it). Queued rows, on the other hand, ARE
    // the queue: the operator expects to be able to stack more than
    // one and have them run in enqueue order. The queued cap (shared
    // enqueue helper) stops unbounded growth from a runaway client
    // without needing to fail a legitimate second-click.
    const inflight = await app.db.query.deployments.findFirst({
      where: and(
        eq(deployments.serviceId, id),
        inArray(deployments.status, ['building', 'deploying']),
      ),
      orderBy: desc(deployments.id),
    });
    if (inflight) return { deploymentId: inflight.id, alreadyInProgress: true };
    // r640: privilege re-check + queued cap + insert live in one helper that
    // every user-triggered enqueue shares (the volume routes skipped both).
    const deploymentId = await enqueueUserDeploy(app.db, req.user!, svc, { message: 'Manual deploy' });
    // D3/F837: `<name> #<deploymentId>`, the shape deploy.delete and the
    // pipeline outcomes already use — the bridge decodes the LAST `#<n>` as the
    // deployment id. The bare name gave webhook-out no deploymentId, and a
    // service named "api #4" spoofed deployment 4. meta.serviceId feeds the
    // per-service Activity filter; lib/notifier keeps per-service `deploy`
    // rules on outcomes only (scopeMatchesAction).
    void audit(app.db, req.user!.id, 'deploy.trigger', `${svc.name} #${deploymentId}`, { serviceId: svc.id, deploymentId });
    return { deploymentId };
  });

  // Promote: deploy ANOTHER service at this service's exact running commit —
  // the canonical staging → production flow. The source lane soaks a commit;
  // one call re-deploys the target at the same SHA.
  app.post('/:id/promote', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const input = promoteInput.parse(req.body ?? {});
    if (input.targetServiceId === id) throw badRequest('Cannot promote a service to itself');
    const source = await loadServiceForUser(app.db, id, req.user!);
    // Triggering a promotion deploys the target: member floor on both sides.
    await assertServiceRole(app.db, source, req.user!, 'member');
    const target = await loadServiceForUser(app.db, input.targetServiceId, req.user!);
    await assertServiceRole(app.db, target, req.user!, 'member');
    await assertMayDeployStoredService(app.db, req.user!, target);
    assertRemoteDeploySupported(target);
    await assertRemoteDatabaseReachable(app.db, target);
    await assertRemoteServiceSupported(app.db, input.mode === 'artifact' ? artifactRuntimeService(target) : target);
    // Same repository is the promotion invariant: the target redeploys at the
    // source's pinned SHA, which only makes sense over a shared history.
    // F534: a repo-less target (image / inline compose) never checks the SHA
    // out — it would redeploy as-is while recording the source commit.
    if (!source.repoUrl || !target.repoUrl || source.repoUrl !== target.repoUrl) {
      throw badRequest('Promotion requires both services to track the same repository');
    }
    const latest = await app.db.query.deployments.findFirst({
      where: and(eq(deployments.serviceId, source.id), eq(deployments.status, 'running')),
      orderBy: desc(deployments.id),
    });
    if (!latest?.commitSha) {
      throw badRequest('Source has no running deployment with a pinned commit — deploy it first');
    }
    if (input.sourceDeploymentId != null && input.sourceDeploymentId !== latest.id) {
      throw badRequest('Source release changed; refresh deployment history before promoting');
    }
    if (input.mode === 'artifact') {
      // Build-time values can be baked into the image. Moving that image to
      // another service must not export a protected lane's secrets.
      await assertMaySeeLaneSecrets(app.db, source, req.user!, 'build artifacts');
      let artifact: ReturnType<typeof parseDockerArtifact>;
      try {
        artifact = parseDockerArtifact(latest.artifact);
        if (artifact.repoUrl !== source.repoUrl || artifact.commitSha !== latest.commitSha) throw new Error('Source artifact no longer matches the running release');
        await assertArtifactTarget(app.db, artifact, target);
      } catch (err) {
        throw badRequest(err instanceof Error && !(err instanceof z.ZodError) ? err.message : 'Source has no recorded Docker artifact; deploy it first');
      }
      const deploymentId = await withReleaseImageLock(async () => {
        try { await assertArtifactAvailable(app.db, artifact); } catch (err) { throw badRequest((err as Error).message); }
        return enqueueUserDeploy(app.db, req.user!, target, {
          commitSha: latest.commitSha, artifact, promotionSourceDeploymentId: latest.id,
          message: `Artifact promoted from ${source.name} #${latest.id} @ ${latest.commitSha!.slice(0, 7)}`,
        }, { subject: 'Target' });
      });
      void audit(app.db, req.user!.id, 'deploy.promote', `${target.name} #${deploymentId}`, { targetServiceId: target.id, sourceDeploymentId: latest.id, deploymentId, imageId: artifact.imageId });
      return { ok: true, deploymentId, commitSha: latest.commitSha, promotedFrom: source.name, mode: 'artifact', imageId: artifact.imageId };
    }
    // r640: shared enqueue (privilege re-check + queued cap + insert).
    const deploymentId = await enqueueUserDeploy(
      app.db,
      req.user!,
      target,
      { commitSha: latest.commitSha, message: `Promoted from ${source.name} @ ${latest.commitSha.slice(0, 7)}` },
      { subject: 'Target' },
    );
    void audit(app.db, req.user!.id, 'deploy.promote', `${source.name} → ${target.name} @ ${latest.commitSha.slice(0, 7)}`);
    return { ok: true, deploymentId, commitSha: latest.commitSha, promotedFrom: source.name };
  });

  // List deployments for a service.
  app.get('/:id/deploys', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    await loadServiceForUser(app.db, id, req.user!);
    const rows = await app.db.query.deployments.findMany({
      where: eq(deployments.serviceId, id),
      // id is monotonic and unambiguous — createdAt is second-precision, so
      // ordering by it ties for same-second deploys.
      orderBy: desc(deployments.id),
      limit: 50,
    });
    // 0.16.13: who approved or rejected a deploy that waited.
    const reviewerIds = [...new Set(rows.map((d) => d.reviewedBy).filter((v): v is number => v != null))];
    const reviewers = new Map(
      reviewerIds.length === 0
        ? []
        : (
            await app.db
              .select({ id: users.id, name: users.name, email: users.email })
              .from(users)
              .where(inArray(users.id, reviewerIds))
          ).map((u) => [u.id, u.name || u.email]),
    );
    return rows.map((d) => ({
      id: d.id,
      status: d.status,
      commitSha: d.commitSha,
      message: d.message,
      author: d.author,
      trigger: d.trigger,
      startedAt: d.startedAt ? d.startedAt.toISOString() : null,
      finishedAt: d.finishedAt ? d.finishedAt.toISOString() : null,
      createdAt: d.createdAt.toISOString(),
      reviewedBy: d.reviewedBy != null ? (reviewers.get(d.reviewedBy) ?? null) : null,
      reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
      ciGate: ciSummary(d.ciGate),
      artifact: artifactSummary(d.artifact, d.promotionSourceDeploymentId),
    }));
  });

  /**
   * Global deploy queue.
   *
   * Returns every in-flight deployment (queued, building, deploying) the
   * caller can see, with enough service metadata to operate on it without
   * the panel having to make a second roundtrip. Ordered the way the
   * worker claims them: building/deploying first (oldest in-flight wins),
   * then queued (oldest enqueue wins), so the UI can show a single
   * "what is happening and what is coming next" column without re-sorting.
   *
   * The status filter is optional and accepts the same tokens the worker
   * writes; an empty list means "all in-flight" (the panel's normal view).
   * The "claimed" row is the building/deploying deploy for a service; the
   * remaining queued rows for the same service are not yet visible to
   * the worker because of the per-service concurrency rule, and the UI
   * must surface that with the position number.
   */
  app.get('/queue', { onRequest: [app.authenticate] }, async (req) => {
    const query = req.query as { status?: string; includeCi?: string };
    // Older clients parse the original three statuses strictly. Only clients
    // that understand CI waits opt in; their SDK sets this flag automatically.
    const includeCi = query.includeCi === 'true';
    const allowed = includeCi ? ['queued', 'building', 'deploying', 'awaiting_ci'] as const : ['queued', 'building', 'deploying'] as const;
    type AllowedStatus = (typeof allowed)[number];
    let statusFilter: AllowedStatus[] | null = null;
    if (query.status !== undefined && query.status.trim() !== '') {
      const requested = query.status.split(',').map((s) => s.trim()).filter(Boolean);
      const invalid = requested.filter((s) => !(allowed as readonly string[]).includes(s));
      if (invalid.length > 0) {
        throw badRequest(`Invalid status filter: ${invalid.join(', ')}`);
      }
      statusFilter = requested.length > 0 ? (requested as AllowedStatus[]) : null;
    }

    // Scope by the caller's visible service set; operators see everything
    // (visibleServiceIdSet returns null in that case and the filter is
    // skipped).
    const visible = await visibleServiceIdSet(app.db, req.user!);
    if (visible && visible.size === 0) {
      return { items: [], count: 0, byStatus: { queued: 0, building: 0, deploying: 0, ...(includeCi ? { awaiting_ci: 0 } : {}) } };
    }

    // Two-step query: the deployment rows through the relational helper
    // (which the test fake supports), then a single services lookup to
    // hydrate the service name. A JOIN-via-drizzle-select() would need a
    // chainable stub the fake DB does not provide.
    const whereClauses = [inArray(deployments.status, statusFilter ?? [...allowed])];
    if (visible) whereClauses.push(inArray(deployments.serviceId, Array.from(visible)));

    const rows = await app.db.query.deployments.findMany({
      where: and(...whereClauses),
      // Claim order: building / deploying first (oldest id first within
      // each), then queued (oldest id first). drizzle's relational query
      // does not support CASE in orderBy, so we sort in JS after the
      // fetch — the row count is bounded by `limit` and the IN-flight
      // set is small in practice.
      orderBy: asc(deployments.id),
      limit: 200,
    });

    // Hydrate service names with a single query.
    const serviceIds = Array.from(new Set(rows.map((r) => r.serviceId)));
    const serviceRows = serviceIds.length
      ? await app.db.query.services.findMany({ where: inArray(services.id, serviceIds) })
      : [];
    const serviceNameById = new Map<number, string>();
    for (const s of serviceRows) serviceNameById.set(s.id, s.name);

    // Stable, status-aware reorder: building / deploying come above
    // queued, oldest id first inside each bucket. SQL ORDER BY would
    // be more efficient, but the in-flight set is bounded and the
    // JS sort keeps the fake-DB contract intact.
    const items = rows
      .map((d) => ({
        id: d.id,
        serviceId: d.serviceId,
        serviceName: serviceNameById.get(d.serviceId) ?? `service-${d.serviceId}`,
        status: d.status,
        commitSha: d.commitSha,
        imageDigest: d.imageDigest,
        message: d.message,
        author: d.author,
        trigger: d.trigger,
        startedAt: d.startedAt ? d.startedAt.toISOString() : null,
        finishedAt: d.finishedAt ? d.finishedAt.toISOString() : null,
        createdAt: d.createdAt.toISOString(),
      }))
      .sort((a, b) => {
        const rank = (s: string) => (s === 'building' ? 0 : s === 'deploying' ? 1 : 2);
        const ra = rank(a.status);
        const rb = rank(b.status);
        if (ra !== rb) return ra - rb;
        return a.id - b.id;
      });

    // Aggregate counts for the badge in the top bar.
    const byStatus = { queued: 0, building: 0, deploying: 0, awaiting_ci: 0 };
    for (const it of items) byStatus[it.status as AllowedStatus] += 1;

    const { awaiting_ci: ciCount, ...legacyCounts } = byStatus;
    return { items, count: items.length, byStatus: includeCi ? { ...legacyCounts, awaiting_ci: ciCount } : legacyCounts };
  });

  // 0.16.13: the deploys waiting for approval the caller can see, oldest
  // first, each with whether this caller may approve it. Kept out of
  // `/queue`, whose status set older clients parse strictly.
  app.get('/approvals', { onRequest: [app.authenticate] }, async (req) => {
    const visible = await visibleServiceIdSet(app.db, req.user!);
    if (visible && visible.size === 0) return { items: [], count: 0 };
    const where = [eq(deployments.status, 'awaiting_approval' as const)];
    if (visible) where.push(inArray(deployments.serviceId, Array.from(visible)));
    const rows = await app.db.query.deployments.findMany({ where: and(...where), orderBy: asc(deployments.id), limit: 200 });
    const serviceIds = Array.from(new Set(rows.map((r) => r.serviceId)));
    const serviceRows = serviceIds.length ? await app.db.query.services.findMany({ where: inArray(services.id, serviceIds) }) : [];
    const byId = new Map(serviceRows.map((s) => [s.id, s]));
    const mayReview = new Map<number, boolean>();
    for (const s of serviceRows) mayReview.set(s.id, await isLaneAdmin(app.db, s, req.user!));
    const items = rows.map((d) => ({
      id: d.id,
      serviceId: d.serviceId,
      serviceName: byId.get(d.serviceId)?.name ?? `service-${d.serviceId}`,
      status: d.status,
      commitSha: d.commitSha,
      imageDigest: d.imageDigest,
      message: d.message,
      author: d.author,
      trigger: d.trigger,
      createdAt: d.createdAt.toISOString(),
      mayReview: mayReview.get(d.serviceId) ?? false,
    }));
    return { items, count: items.length };
  });

  // Rollback to a previous deployment. Re-runs the exact commit SHA (repo
  // deploys) or the exact image digest (image deploys) so a moved `:latest`
  // tag can't silently change what gets deployed.
  // Metadata only: never return the resolved Compose model or its ciphertext.
  app.get('/:id/deploys/:depId/release', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    const unavailable = (reason: string) => ({ available: false, mode: 'unavailable' as const, imageCount: 0, reason });
    if (dep.artifact) {
      try {
        if (dep.status !== 'running' && dep.status !== 'superseded') return unavailable('This deployment did not finish as a serving release.');
        const artifact = parseDockerArtifact(dep.artifact);
        if (artifact.commitSha !== dep.commitSha) return unavailable('Recorded artifact does not match the deployment commit.');
        await assertArtifactTarget(app.db, artifact, svc);
        await assertArtifactAvailable(app.db, artifact);
        return { available: true, mode: 'recorded-docker', imageCount: 1, reason: 'Runs the recorded Docker image without rebuilding, transferring it to the target or restoring its pinned registry digest when needed. Current target settings and environment apply; volume data is not restored.' };
      } catch { return unavailable('Recorded Docker artifact is incompatible, missing or its registry archive is unavailable.'); }
    }
    try {
      const record = await readReleaseRecord(app.db, depId);
      if (record) {
        if (dep.status !== 'running' && dep.status !== 'superseded') return unavailable('This deployment did not finish as a serving release.');
        assertReleaseTarget(record, svc);
        return { mode: 'recorded-compose', imageCount: Object.keys(record.model.services as object).length, ...await checkReleaseImages(record) };
      }
    } catch {
      return unavailable('The release record cannot be read on this service and host.');
    }
    if (svc.composeContent) return unavailable('No restorable Compose release record. Deploy a self-contained inline stack on the panel host to record one.');
    return { available: true, mode: 'legacy', imageCount: 0, reason: 'Legacy redeploy: uses the previous commit or image with current service settings and environment.' };
  });

  app.post('/:id/deploys/:depId/rollback', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, svc, req.user!, 'member');
    await assertMayDeployStoredService(app.db, req.user!, svc);
    // Upfront 400 for a service pinned to a node whose TYPE cannot run there;
    // the pipeline checks again (that is the guard every queue path passes
    // through). A docker service passes straight through to the node.
    assertRemoteDeploySupported(svc);
    await assertRemoteDatabaseReachable(app.db, svc);
    const old = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!old || old.serviceId !== id) throw notFound('Deployment not found');
    await assertRemoteServiceSupported(app.db, old.artifact ? artifactRuntimeService(svc) : svc);
    if (old.artifact) {
      if (old.status !== 'running' && old.status !== 'superseded') throw badRequest('Only a successfully served Docker artifact can be restored.');
      let artifact: ReturnType<typeof parseDockerArtifact>;
      try {
        artifact = parseDockerArtifact(old.artifact);
        if (artifact.commitSha !== old.commitSha) throw new Error('Recorded artifact does not match the deployment commit');
        await assertArtifactTarget(app.db, artifact, svc);
      } catch { throw badRequest('Recorded Docker artifact is incompatible with this service and panel host.'); }
      const deploymentId = await withReleaseImageLock(async () => {
        try { await assertArtifactAvailable(app.db, artifact); } catch (err) { throw badRequest((err as Error).message); }
        return enqueueUserDeploy(app.db, req.user!, svc, { message: `Rollback to #${depId}`, commitSha: artifact.commitSha, artifact, promotionSourceDeploymentId: depId });
      });
      void audit(app.db, req.user!.id, 'deploy.rollback', `${svc.name} #${deploymentId}`, { targetServiceId: svc.id, sourceDeploymentId: depId, deploymentId, imageId: artifact.imageId });
      return { deploymentId };
    }
    const record = await readReleaseRecord(app.db, depId).catch(() => {
      throw badRequest('The recorded release cannot be decrypted. The running stack was not changed.');
    });
    if (record) {
      if (old.status !== 'running' && old.status !== 'superseded') throw badRequest('Only a successfully served Compose release can be restored.');
      try { assertReleaseTarget(record, svc); } catch { throw badRequest('Restore this Compose release on its original service and panel host.'); }
      const readiness = await checkReleaseImages(record);
      if (!readiness.available) throw badRequest(readiness.reason);
      // Copy before queue visibility. Pruning the original row later cannot
      // change the approved restore input; failures roll back both inserts.
      const deploymentId = await app.db.transaction(async tx => {
        const db = tx as unknown as DB;
        const queued = await enqueueUserDeploy(db, req.user!, svc, { message: `Rollback to #${depId}`, restoredFromDeploymentId: depId });
        await storeReleaseRecord(db, queued, record);
        return queued;
      });
      void audit(app.db, req.user!.id, 'deploy.rollback', `Recorded Compose release #${depId}`, { sourceDeploymentId: depId, deploymentId });
      return { deploymentId };
    }
    // An inline compose stack is defined by the YAML on the service row, and
    // deployments keep no history of it: "rolling back" would re-run the
    // CURRENT file and change nothing while reporting success. Refuse with the
    // action that actually works instead of staging a no-op.
    if (svc.composeContent) {
      throw badRequest(
        'This service deploys an inline compose stack — there is no previous revision to roll back to. Edit the compose file and redeploy instead.',
      );
    }
    // r640: shared enqueue — the rollback route had no queued cap at all.
    const deploymentId = await enqueueUserDeploy(app.db, req.user!, svc, {
      commitSha: old.commitSha,
      imageDigest: old.imageDigest,
      message: `Rollback to #${depId}`,
    });
    void audit(app.db, req.user!.id, 'deploy.rollback', `#${depId} → ${old.commitSha?.slice(0, 7) ?? old.imageDigest?.slice(0, 15) ?? '—'}`);
    return { deploymentId };
  });

  // Cancel a deployment. `queued` rows flip atomically (the worker never claims
  // a cancelled row); `building` rows flip and their running step is killed
  // (lib/deployAbort.ts), so the pipeline unwinds at once and the previous
  // runtime keeps serving.
  app.post('/:id/deploys/:depId/cancel', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const cancelTarget = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, cancelTarget, req.user!, 'member');
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    let prevStatus: (typeof CANCELLABLE_STATUSES)[number] | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = attempt === 0 ? dep : await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
      if (!current || current.serviceId !== id || !isCancellable(current.status)) {
        throw badRequest('Deployment is not in progress');
      }
      const flipped = await app.db
        .update(deployments)
        .set({ status: 'cancelled', finishedAt: new Date() })
        .where(and(eq(deployments.id, depId), eq(deployments.status, current.status)))
        .returning({ id: deployments.id });
      if (flipped.length > 0) {
        prevStatus = current.status as (typeof CANCELLABLE_STATUSES)[number];
        break;
      }
    }
    if (!prevStatus) throw badRequest('Deployment is not in progress');
    if (prevStatus === 'awaiting_approval' || prevStatus === 'awaiting_ci') {
      // No run owns it — end the log stream of anyone following it.
      logBus.publish(depId, '⏹ Withdrawn before it was approved');
      logBus.end(depId);
    } else if (prevStatus === 'queued') {
      // Never picked up — it is fully cancelled here.
      logBus.publish(depId, '⏹ Cancelled before the worker picked it up');
    } else if (prevStatus === 'building' && abortDeployment(depId)) {
      // The running step (a build, a healthcheck) is stopped now, not at the
      // next checkpoint: until the old pipeline exits, the worker holds every
      // queued deploy of this service. `deploying` is the routing finalize,
      // which has its own cancel handling and is never interrupted mid-step.
      logBus.publish(depId, '⏹ Cancellation requested — stopping the running step');
    } else {
      // In-flight: the pipeline observes the flip at its next checkpoint.
      logBus.publish(depId, '⏹ Cancellation requested — stopping at the next step');
    }
    void audit(app.db, req.user!.id, 'deploy.cancel', `#${depId}`);
    return { ok: true, status: 'cancelled' };
  });

  // 0.16.13 deploy approvals. A deploy into a lane that requires approval
  // waits as `awaiting_approval`; an admin on the service lets it build
  // (→ `queued`, the worker claims it as usual) or turns it down
  // (→ `cancelled`). Both stay available after the lane's switch is turned
  // off, so nothing is left waiting with no way out; anyone who may cancel
  // can still withdraw a waiting deploy with the cancel route.
  const reviewDeploy = async (
    req: FastifyRequest,
    decision: 'approve' | 'reject',
  ) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // The lane's admin, not the service's creator: a member must not approve
    // their own deploy into production.
    if (!(await isLaneAdmin(app.db, svc, req.user!))) {
      throw forbidden('Only a workspace admin may approve or reject a deploy into this lane');
    }
    // Approving authorizes execution of the stored service definition; enforce
    // the same host-privilege boundary as POST /deploys, promote and rollback.
    if (decision === 'approve') {
      await assertMayDeployStoredService(app.db, req.user!, svc);
    }
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    if (dep.status !== 'awaiting_approval') throw badRequest('This deployment is not waiting for approval', 'not_awaiting_approval');
    const now = new Date();
    const flipped = await app.db
      .update(deployments)
      .set(
        decision === 'approve'
          ? { status: 'queued', reviewedBy: req.user!.id, reviewedAt: now }
          : { status: 'cancelled', reviewedBy: req.user!.id, reviewedAt: now, finishedAt: now },
      )
      .where(and(eq(deployments.id, depId), eq(deployments.status, 'awaiting_approval')))
      .returning({ id: deployments.id });
    if (flipped.length === 0) throw badRequest('This deployment is not waiting for approval', 'not_awaiting_approval');
    if (decision === 'approve') {
      logBus.publish(depId, '✓ Approved — queued for the worker');
    } else {
      logBus.publish(depId, '⏹ Rejected — this deploy will not run');
      logBus.end(depId);
    }
    return { entity: `${svc.name} #${depId}`, serviceId: id };
  };

  app.post('/:id/deploys/:depId/approve', { onRequest: [app.authenticate] }, async (req) => {
    const done = await reviewDeploy(req, 'approve');
    void audit(app.db, req.user!.id, 'deploy.approve', done.entity, { serviceId: done.serviceId });
    return { ok: true, status: 'queued' as const };
  });
  app.post('/:id/deploys/:depId/reject', { onRequest: [app.authenticate] }, async (req) => {
    const done = await reviewDeploy(req, 'reject');
    void audit(app.db, req.user!.id, 'deploy.reject', done.entity, { serviceId: done.serviceId });
    return { ok: true, status: 'cancelled' as const };
  });

  // 0.16.9 canary releases. The canary of a deploy in progress: its step,
  // the new release's share of the traffic and each release's numbers. A
  // canary is stopped with the cancel route above; this one ends it early
  // the other way, switching all traffic to the new release.
  app.get('/:id/canary', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    await loadServiceForUser(app.db, id, req.user!);
    return canaryStatus(id);
  });

  app.post('/:id/deploys/:depId/canary/promote', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const target = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, target, req.user!, 'member');
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    if (!requestCanaryPromote(id, depId)) throw badRequest('This deployment has no canary in progress', 'no_canary');
    logBus.publish(depId, target.serverId != null
      ? '⏩ Promote requested — waiting for the current measured step to finish and pass'
      : '⏩ Promote requested — switching all traffic to the new release');
    void audit(app.db, req.user!.id, 'deploy.canary_promote', `${target.name} #${depId}`, { serviceId: id });
    return { ok: true };
  });

  /**
   * Remove one deployment from a service's history.
   *
   * Deployment rows had no delete path at all: the only thing that ever aged
   * out was the deploy-log FILE (30 days, `plugins/housekeeping.ts`), so a
   * long-lived instance kept every row forever — and the older half of the
   * Deploys tab listed builds whose logs had already been swept, with nothing
   * to say why they were empty. This is the manual half of the fix; the sweep
   * in `housekeeping.ts` is the automatic one.
   *
   * Two states are refused rather than deleted:
   *
   *   • in-flight (`queued` / `building` / `deploying`) — cancel it first, so
   *     the worker and the pipeline are never left updating a row that no
   *     longer exists;
   *   • `running` — that row IS the record of what is serving traffic right
   *     now. It carries the image digest rollback re-deploys and the config
   *     snapshot the next deploy diffs against, and the Deploys tab would
   *     start claiming nothing is live.
   */
  app.delete('/:id/deploys/:depId', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    // Destroying history matches the other destructive verbs: `admin`, not
    // `member` (see the role table in ARCHITECTURE §8.1).
    await assertServiceRole(app.db, svc, req.user!, 'admin');
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    if (isInFlight(dep.status)) {
      throw badRequest('Cancel the deployment before removing it');
    }
    if (dep.status === 'awaiting_approval') {
      throw badRequest('This deployment is waiting for approval — reject or cancel it before removing it');
    }
    if (dep.status === 'running') {
      throw badRequest('This deployment is the version currently serving traffic and cannot be removed');
    }
    // Guarded by the same status set the check above used, so a deploy that
    // was re-queued between the read and here is not deleted out from under
    // the worker.
    const removed = await app.db
      .delete(deployments)
      .where(and(eq(deployments.id, depId), notInArray(deployments.status, [...UNDELETABLE_STATUSES]), sql`NOT (${nodePreparationExists()})`))
      .returning({ id: deployments.id });
    if (removed.length === 0) throw badRequest('Deployment changed state or has pending recovery — reload and try again');
    deleteLog(depId);
    const removedContainers = await removeDeployLeftovers(app.db, svc, [depId]);
    void audit(app.db, req.user!.id, 'deploy.delete', `${svc.name} #${depId}`, removedContainers.length > 0 ? { removedContainers } : undefined);
    return { ok: true, id: depId, removedContainers };
  });

  /**
   * Remove many finished deployments at once — the failed and cancelled ones
   * piling up in the history, or a selection. The same rules as the single
   * delete, applied per row inside the guarded DELETE: in-flight, live and
   * waiting rows are skipped (counted), never removed.
   */
  app.post('/:id/deploys/bulk-delete', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    await assertServiceRole(app.db, svc, req.user!, 'admin');
    const input = bulkRemoveInput.parse(req.body ?? {});
    const removed = (await app.db
      .delete(deployments)
      .where(and(
        eq(deployments.serviceId, id),
        notInArray(deployments.status, [...UNDELETABLE_STATUSES]),
        sql`NOT (${nodePreparationExists()})`,
        input.ids ? inArray(deployments.id, input.ids) : undefined,
        input.statuses ? inArray(deployments.status, input.statuses) : undefined,
      ))
      .returning({ id: deployments.id })).map((r) => r.id);
    for (const depId of removed) deleteLog(depId);
    const removedContainers = await removeDeployLeftovers(app.db, svc, removed);
    if (removed.length > 0) {
      void audit(app.db, req.user!.id, 'deploy.delete', `${svc.name} ×${removed.length}`, {
        serviceId: svc.id, deploymentIds: removed, ...(removedContainers.length > 0 ? { removedContainers } : {}),
      });
    }
    return { ok: true, removed, skipped: input.ids ? input.ids.length - removed.length : 0, removedContainers };
  });

  // Config diff: what changed between this deployment and the previous one
  // (build config + env key fingerprint). Secret VALUES are never snapshotted —
  // only key names (marked with *).
  app.get('/:id/deploys/:depId/diff', { onRequest: [app.authenticate] }, async (req) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    await loadServiceForUser(app.db, id, req.user!);
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) throw notFound('Deployment not found');
    // The nearest OLDER deployment of the same service with a snapshot.
    const prev = await app.db.query.deployments.findFirst({
      where: and(eq(deployments.serviceId, id), lt(deployments.id, depId), isNotNull(deployments.configSnapshot)),
      orderBy: desc(deployments.id),
    });
    const current = dep.configSnapshot ? JSON.parse(dep.configSnapshot) as Record<string, unknown> : null;
    const previous = prev?.configSnapshot ? JSON.parse(prev.configSnapshot!) as Record<string, unknown> : null;
    const ops = diffLines(
      previous ? Object.entries(previous).map(([k, v]) => `${k}: ${JSON.stringify(v)}`) : [],
      current ? Object.entries(current).map(([k, v]) => `${k}: ${JSON.stringify(v)}`) : [],
    );
    return {
      deploymentId: depId,
      previousDeploymentId: prev?.id ?? null,
      changed: ops.some((op) => op.kind !== 'same'),
      diff: renderDiff(ops),
    };
  });

  // Download the raw build log as a file attachment.
  app.get('/:id/deploys/:depId/logs/download', { onRequest: [app.authenticate] }, async (req, reply) => {
    const id = num((req.params as { id: string }).id);
    const depId = num((req.params as { depId: string }).depId);
    const svc = await loadServiceForUser(app.db, id, req.user!);
    const dep = await app.db.query.deployments.findFirst({
      where: and(eq(deployments.id, depId), eq(deployments.serviceId, id)),
    });
    if (!dep) throw notFound('Deployment not found');
    // 0.16.13: build logs echo secrets — a protected lane keeps them for admins.
    await assertMaySeeLaneSecrets(app.db, svc, req.user!, 'deploy logs');

    const logPath = path.join(config.paths.logsDir, `${depId}.log`);
    if (!existsSync(logPath)) throw notFound('Build log not found');
    const stream = createReadStream(logPath);
    reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="deploy-${depId}.log"`);
    return reply.send(stream);
  });

  // Live log stream over WebSocket. Browser auth travels in a subprotocol header.
  app.get('/:id/deploys/:depId/logs', { websocket: true }, async (socket, req) => {
    const token = websocketBearerToken(req.headers);
    const id = num((req.params as { id: string; depId: string }).id);
    const depId = num((req.params as { id: string; depId: string }).depId);
    const user = token ? await resolveUser(app.db, token) : null;
    if (!user) {
      socket.close(1008, 'unauthorized');
      return;
    }
    // r154: a scoped CI token owned by an operator kept the operator flag
    // here and could stream any tenant's build log (logs echo secrets).
    if (!authorizeWebsocketUser(user, req.url)) {
      socket.close(1008, 'forbidden');
      return;
    }
    // Ownership check mirrors the HTTP routes: a member may only stream logs
    // of their own services.
    let svc: Awaited<ReturnType<typeof loadServiceForUser>>;
    try {
      svc = await loadServiceForUser(app.db, id, user);
    } catch {
      socket.close(1008, 'not found');
      return;
    }
    // 0.16.13: a protected lane keeps its build logs for admins.
    if (!(await maySeeLaneSecrets(app.db, svc, user))) {
      socket.close(1008, 'protected lane');
      return;
    }
    // The deployment itself must belong to the service in the URL — without
    // this binding, `depId` alone would read/subscribe any tenant's build
    // log (they routinely echo secrets), passing the service check above.
    const dep = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) });
    if (!dep || dep.serviceId !== id) {
      socket.close(1008, 'not found');
      return;
    }

    // Replay backlog, then stream live lines.
    //
    // Same late-close race the events socket guards against: `close` can fire
    // during the awaits above, before the cleanup listeners exist. Check the
    // socket state before subscribing and inside the interval (WebSocket.OPEN
    // is a constructor static in ws, hence the literal).
    const open = () => socket.readyState === 1;
    if (!open()) return;
    const backlog = logBus.read(depId);
    if (backlog) socket.send(backlog);
    // F881: end the stream (1000 'deploy finished') once the deployment has
    // settled — a final status AND no run in this process still writing its
    // log. Status alone is no end-of-log marker: the pipeline marks the row
    // `running` before the proxy swap, which can still log a retry and flip
    // it to `failed`. Re-checked at connect, on logBus's end-of-log signal and
    // on every revalidation tick (a queued deploy cancelled by the route has
    // no run to signal). Lines are sent synchronously as published, so every
    // line precedes the close frame.
    let finished = false;
    const finishIfSettled = async (): Promise<void> => {
      if (finished || !open()) return;
      const row = await app.db.query.deployments.findFirst({ where: eq(deployments.id, depId) }).catch(() => null);
      // 0.16.13: a deploy waiting for approval has not run yet — keep the
      // stream open so a follower sees it build once approved.
      if (row === null || (row && (isInFlight(row.status) || row.status === 'awaiting_approval'))) return;
      if (finished || !open() || logBus.isWriting(depId)) return;
      finished = true;
      cleanup();
      socket.close(1000, 'deploy finished');
    };
    const unsub = logBus.subscribe(
      depId,
      (line) => {
        try {
          socket.send(`${line}\n`);
        } catch {
          /* socket closed */
        }
      },
      () => void finishIfSettled(),
    );
    // r418: same revalidation the events socket got in r401 — a revoked
    // session (logout-everywhere, password change) must stop streaming build
    // logs (they routinely echo secrets), not hold the socket until the
    // client closes it.
    const revalidate = setInterval(async () => {
      if (!open()) { cleanup(); return; }
      const fresh = token ? await resolveUser(app.db, token).catch(() => null) : null;
      if (!fresh || !authorizeWebsocketUser(fresh, req.url)) {
        socket.close(1008, 'session revoked');
        cleanup();
        return;
      }
      // F532: a live session is not live access — a member removed from the
      // service's workspace (r694 seat loss) kept receiving this build log
      // until the client closed it. Re-run the connect-time ownership check.
      // 0.16.13: and a lane turned protected mid-stream closes it for non-admins.
      const stillAllowed = await loadServiceForUser(app.db, id, fresh).then(
        (current) => maySeeLaneSecrets(app.db, current, fresh),
        () => false,
      );
      if (!stillAllowed) {
        socket.close(1008, 'access revoked');
        cleanup();
        return;
      }
      await finishIfSettled(); // F881
    }, 60_000);
    const cleanup = () => {
      clearInterval(revalidate);
      unsub();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    // F881: a deployment that settled before this connect — backlog replayed
    // above, nothing more will come.
    void finishIfSettled();
  });

  // Container exec — interactive shell via WebSocket (`docker exec -it`).
  // Admin-only + audited: this is a root shell inside the service container
  // (it can read env vars incl. DB credentials and mounted data).
  //
  // 0.15: DEPRECATED in favour of `/v1/terminals` (protocol v1: resize, limits,
  // terminate), removed no earlier than 0.17. Its raw-frame protocol, auth and
  // close codes are unchanged; it is now an adapter onto the terminal session
  // engine: every session gets a `terminal_sessions` row and start/end audits
  // (D2), and wherever the Docker Engine API is reachable (the default socket,
  // `unix://`, plain `tcp://`) the shell gets a real PTY from `lib/dockerTty.ts`
  // (D1: the runtime image has no python3, so docker installs never had one).
  //
  // CLI fallback (TLS / ssh / context DOCKER_HOST): `docker exec -t` requires
  // the docker client's stdio to be a tty, which a plain Node pipe is not —
  // without one the shell has no prompt, no echo and no line editing. When
  // python3 is available we wrap docker in `pty.spawn(...)`; otherwise pipe
  // mode. Probed per connection (~30ms) — cheap next to a WS handshake.
  const isPtyAvailable = async (): Promise<boolean> => {
    try {
      await capture('python3', ['-c', 'import pty']);
      return true;
    } catch {
      return false;
    }
  };

  app.get('/:id/exec', { websocket: true }, async (socket, req) => {
    const token = websocketBearerToken(req.headers);
    const id = num((req.params as { id: string }).id);
    const user = token ? await resolveUser(app.db, token) : null;
    if (!user) {
      socket.close(1008, 'unauthorized');
      return;
    }
    // WebSocket routes do not pass through the HTTP auth plugin's onRequest
    // hook, so repeat its API-token privilege narrowing here. A scoped CI
    // token owned by an operator needs an explicit `operator` scope before it
    // can open an interactive container shell.
    if (!user.isOperator || (Array.isArray(user.tokenScopes) && !user.tokenScopes.includes('operator'))) {
      socket.close(1008, 'operator access required');
      return;
    }
    // Resolve the service through the access choke point, like the deploy
    // handler. D4 (0.15): an instance operator passes `loadServiceForUser` for
    // EVERY service (operators are `owner` everywhere; no workspace seat is
    // needed) — the operator gate above is the authorization; this call keeps
    // the 404 for an unknown id and stays correct should the gate ever widen.
    // The reply is hijacked on a websocket route, so a thrown 404 cannot become an
    // HTTP response — it would strand the socket open forever. Close it explicitly,
    // like the log-stream route above.
    try {
      await loadServiceForUser(app.db, id, user);
    } catch {
      socket.close(1008, 'not found');
      return;
    }
    const svc = await app.db.query.services.findFirst({ where: eq(services.id, id) });
    if (!svc) {
      socket.close(1008, 'service not found');
      return;
    }
    if (!svc.runtimeId) {
      socket.close(1008, 'container is not running');
      return;
    }
    // r665: the shell below is the PANEL host's `docker exec`. A service
    // pinned to a node runs there, so the terminal opened onto "No such
    // container" — say why instead (the agent has no interactive op).
    if (svc.serverId != null) {
      socket.send(
        `\x1b[33m✕ "${svc.name}" runs on remote node #${svc.serverId} — the web terminal only reaches containers on the panel host. ` +
          `Open a shell on the node itself (docker exec -it ${svc.runtimeId} sh), or use the service's Terminal (/v1/terminals).\x1b[0m\r\n`,
      );
      socket.close(1008, 'service runs on a remote node');
      return;
    }
    let targetContainer = svc.runtimeId;
    // ── 0.16 T7 swarm ── a Swarm service has no container of its own name: open a task on the panel host, or say where it runs.
    const swarmRuntime = swarmRuntimeOf(svc);
    if (swarmRuntime) {
      const task = await localSwarmTaskFor(swarmRuntime);
      if ('refusal' in task) {
        socket.send(`\x1b[33m✕ ${task.refusal}\x1b[0m\r\n`);
        socket.close(1008, 'no swarm task on the panel host');
        return;
      }
      targetContainer = task.container;
    }
    // ── end 0.16 T7 ──
    void audit(app.db, user.id, 'service.exec', svc.name);
    const recorder = await startLegacyExecRecord(app.db, {
      userId: user.id,
      serviceId: svc.id,
      container: targetContainer,
      label: svc.name,
      authKind: user.viaApiToken ? 'api_token' : 'session',
      ctx: { ip: req.ip, userAgent: req.headers['user-agent'] },
    });
    const revalidateExec = async (): Promise<string | null> => {
      const fresh = token ? await resolveUser(app.db, token).catch(() => null) : null;
      const ok = fresh && fresh.isOperator && !(Array.isArray(fresh.tokenScopes) && !fresh.tokenScopes.includes('operator'));
      return ok ? null : 'session revoked';
    };
    if (socket.readyState !== 1) {
      await recorder.end('client_closed');
      return;
    }

    socket.send(`\x1b[36m⚡ Attached to container shell [${targetContainer}]\x1b[0m\r\n`);

    // D1: a real PTY over the Engine API wherever it is reachable.
    const transport = dockerTransport();
    if (isEngineTransport(transport)) {
      const slot = reserveLive({ id: recorder.info.id ?? 0, userId: user.id, targetKind: 'service', legacy: true });
      let tty: Awaited<ReturnType<typeof openExecTty>>;
      try {
        tty = await openExecTty(transport, { container: targetContainer, cmd: SHELL_CMD, cols: 80, rows: 24 });
      } catch (err) {
        slot.release();
        const message = err instanceof Error ? err.message : String(err);
        try {
          socket.send(`\r\n\x1b[31m✕ Failed to open container shell: ${message}\x1b[0m\r\n`);
          socket.close();
        } catch {
          /* already closed */
        }
        await recorder.end('target_unreachable', { failed: true, error: message });
        return;
      }
      // F533: the client may have left while Docker started the shell.
      if (socket.readyState !== 1) {
        slot.release();
        await tty.kill();
        await recorder.end('client_closed');
        return;
      }
      const run = runTerminalSession({
        socket: socket as unknown as TerminalSocket,
        tty,
        recorder,
        protocol: 'legacy',
        // 0.14 behaviour: no idle or duration limit on this socket.
        idleMs: null,
        maxMs: null,
        revalidate: revalidateExec,
        liveKey: slot.key,
      });
      slot.attach(run.live);
      return;
    }

    // The container name reaches python via the environment — never through
    // the command string — so a hostile-looking runtimeId can't inject options.
    // Both docker invocations use `--` before the dynamic container name.
    const hasPty = await isPtyAvailable();
    // F533: last suspension point before the shell exists. A client that left
    // during the awaits above already fired `close` — the listeners below would
    // never run, orphaning `docker exec` and its revalidation interval.
    if (socket.readyState !== 1) {
      await recorder.end('client_closed');
      return;
    }
    const child = hasPty
      ? spawn(
          'python3',
          ['-c', 'import os,pty; pty.spawn(["docker","exec","-i","-t","-e","TERM=xterm","--",os.environ["ND_EXEC_CONTAINER"],"sh"])'],
          {
            env: buildEnv({ ND_EXEC_CONTAINER: targetContainer }),
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        )
      : spawn('docker', ['exec', '-i', '-e', 'TERM=xterm', '--', targetContainer, 'sh', '-i'], {
          env: buildEnv(),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    // D2: the session's end (reason, exit code, bytes) is recorded once, when
    // the socket closes — every path below ends there.
    let endReason = 'client_closed';
    let exitCode: number | null = null;
    let terminatedBy: number | null = null;
    const slot = reserveLive({ id: recorder.info.id ?? 0, userId: user.id, targetKind: 'service', legacy: true });
    const stop = (reason: string, message: string, closeReason: string) => {
      endReason = reason;
      try {
        socket.send(message);
      } catch { /* already closed */ }
      try { child.kill(); } catch { /* already gone */ }
      socket.close(1008, closeReason);
    };
    slot.attach({
      terminate: (by) => {
        terminatedBy = by;
        stop('terminated', '\r\n\x1b[31m✕ Session terminated by an operator — disconnecting.\x1b[0m\r\n', 'session terminated');
      },
      revoke: () => stop('revoked', '\r\n\x1b[31m✕ Session revoked — disconnecting.\x1b[0m\r\n', 'session revoked'),
    });
    socket.on('close', () => {
      slot.release();
      void recorder.end(endReason, { exitCode, terminatedByUserId: terminatedBy });
    });
    child.on('exit', (code: unknown) => {
      if (endReason === 'client_closed') endReason = 'shell_exited';
      exitCode = typeof code === 'number' ? code : null;
    });

    // Absorb EPIPE on stdin: a keystroke racing the child's exit must never
    // crash the process (unhandled 'error' on a stream is fatal).
    child.stdin.on('error', () => { /* child already gone */ });
    child.on('error', (err) => {
      try {
        socket.send(`\r\n\x1b[31m✕ Failed to spawn container shell: ${err.message}\x1b[0m\r\n`);
        socket.close();
      } catch {
        /* already closed */
      }
    });

    socket.on('message', (data) => {
      recorder.bytesIn += Buffer.isBuffer(data)
        ? data.length
        : data instanceof ArrayBuffer
          ? data.byteLength
          : Array.isArray(data)
            ? data.reduce((n, b) => n + b.length, 0)
            : Buffer.byteLength(String(data));
      if (child.stdin && !child.stdin.destroyed) {
        try {
          if (Buffer.isBuffer(data)) {
            child.stdin.write(data);
          } else if (data instanceof ArrayBuffer) {
            child.stdin.write(Buffer.from(data));
          } else if (Array.isArray(data)) {
            child.stdin.write(Buffer.concat(data));
          } else {
            child.stdin.write(String(data));
          }
        } catch {
          // ignore
        }
      }
    });

    child.stdout.on('data', (data) => {
      recorder.bytesOut += Buffer.byteLength(data);
      try {
        socket.send(data);
      } catch {
        /* closed */
      }
    });

    child.stderr.on('data', (data) => {
      recorder.bytesOut += Buffer.byteLength(data);
      try {
        socket.send(data);
      } catch {
        /* closed */
      }
    });

    socket.on('close', () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    });

    // r418: this socket IS a root shell in the container — the r401
    // revalidation standard matters most here. A revoked session (bumped
    // tokenVersion, password change, operator flag pulled) kills the shell
    // within a minute instead of keeping it open until the client closes.
    const execRevalidate = setInterval(async () => {
      if (await revalidateExec()) {
        endReason = 'revoked';
        try {
          socket.send('\r\n\x1b[31m✕ Session revoked — disconnecting.\x1b[0m\r\n');
        } catch { /* already closed */ }
        try { child.kill(); } catch { /* already gone */ }
        socket.close(1008, 'session revoked');
      }
    }, 60_000);
    socket.on('close', () => clearInterval(execRevalidate));

    socket.on('error', () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    });

    child.on('exit', () => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    });
  });
};
