import { and, eq, exists, isNull } from 'drizzle-orm';
import { domains, services, serviceTargets, servers, type DB, type ServiceRuntimeOptions } from '@ninedeploy/db';
import { agentOp } from '../lib/agentClient.js';
import { confirmedNodeEnvFile } from '../lib/nodeEnvReceipt.js';
import { assertAgentGuardsBuildPaths, capabilityRefusal, nodeLabel } from '../lib/agentCapabilities.js';
import { agentTransportSealed } from '../lib/agentClient.js';
import {
  ensureNodeVolumes,
  NODE_RUN_SPEC_FEATURE,
  nodeFileMountChecks,
  type NodeVolumeAttachment,
  nodeRunCapabilities,
  nodeRunExtrasChecks,
  nodeRunNeeds,
  nodeRuntimeOptions,
  nodeVolumeLabels,
} from '../lib/remoteVolumes.js';
import { acquireRegistryLock, registryLockKey } from '../lib/registryLock.js';
import { hasRuntimeOptions } from '../lib/runtimeOptionArgs.js';
import { type NodeServiceFile, writeNodeFileMounts } from '../lib/serviceFiles.js';
import { ensureNodeServiceBridge } from '../lib/nodeServiceBridge.js';
import { nodeProjectJoins } from '../lib/nodeProjectNetwork.js';
import { assertCloneTargetAllowed } from '../lib/gitEgress.js';
import type { NodeGitCredentialSource } from '../lib/nodeGitCredential.js';
import { createRemoteDockerBuilder, envForAgent } from './builders/remoteDocker.js';
import { runSpecParams } from './builders/remoteRun.js';
import { writeDynamicConfig } from './proxy.js';
import { beginFanoutTransition, type FanoutRecoveryLease } from './fanoutRecovery.js';

/**
 * Multi-server fan-out: push a docker release to additional nodes after the
 * primary deployment succeeds.
 *
 * How a target obtains the release (D8: this header used to say "image
 * services only" while source builds fanned out too):
 *   - an IMAGE release is pulled on the target;
 *   - a SOURCE build whose primary built a Dockerfile is rebuilt on the target
 *     from the same pinned commit (`git.*` + `docker.build`), as since phase 2;
 *   - every other source build — built on the panel or a build server (design
 *     §6), or a primary pack a Dockerfile cannot reproduce (Nixpacks,
 *     Railpack, static: D2) — is SHIPPED: the primary's very image travels
 *     to the target (`ctx.prebuilt`), never a different build. A target that
 *     cannot receive it is refused with the reason.
 *
 * Per target, before anything is sent (D1): the caller's `targetRefusal`
 * (deploy hooks, the database host rule, volume attachments across hosts and
 * the agent's capabilities), and here the `docker.runSpec` capability for a
 * container command, the Docker socket or volume attachments — which a target
 * then runs with, instead of silently dropping them.
 *
 * Scope, stated honestly:
 *   - Additive, never blocking: a node that fails to pull or start keeps the
 *     primary release serving everywhere; the per-target row records the
 *     error for the panel.
 *   - Routing is node-local: every node runs its own Traefik and reaches its
 *     own container by name (`renderDynamicConfig` renders the service into
 *     every node that holds a target). Pointing a domain at several nodes is
 *     the operator's DNS decision — exactly Coolify's model.
 *   - Reconcile does not patrol targets yet: the phase-2 note lives in
 *     runtimeState.ts. A dead extra node serves stale traffic until its next
 *     deploy; the per-node Traefik healthCheck bounds the damage.
 */

const HEALTH_POLL_MS = 2_000;
const HEALTH_TIMEOUT_MS = 60_000;
/** F973: `docker image inspect` in pullableReleaseRef (local metadata read). */
const RELEASE_REF_INSPECT_TIMEOUT_MS = 10_000;

export type AgentCaller = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ exitCode: number; lines: string[] }>;

export interface FanoutTarget {
  id?: number;
  serverId: number;
  runtimeId: string | null;
}

/** The extra nodes (beyond the primary placement) a release is pushed to. */
export async function targetsForService(db: DB, serviceId: number): Promise<FanoutTarget[]> {
  const rows = await db
    .select({ serverId: serviceTargets.serverId, runtimeId: serviceTargets.runtimeId })
    .from(serviceTargets)
    .where(eq(serviceTargets.serviceId, serviceId));
  return rows;
}

/**
 * F117: the primary's r265 verdict, with a shorter deadline. The first
 * `running` sample used to be accepted — under `--restart unless-stopped` a
 * crash-looping container reads `running` between crashes, so the proven
 * generation was retired for it. The new container must now hold `running`
 * (and pass its image HEALTHCHECK) over consecutive samples with no restart
 * in between, and a rising restart count fails fast.
 */
async function waitRunning(
  agent: AgentCaller,
  name: string,
  service: FanoutContext['service'],
  log: (line: string) => void,
): Promise<boolean> {
  return createRemoteDockerBuilder(agent, { pollMs: HEALTH_POLL_MS }).isHealthy(
    { runtimeId: name, port: service.port, healthPath: service.healthPath ?? '/',
      ...(service.healthCheck === 'http-strict' || service.healthCheck === 'tcp' || service.healthCheck === 'running' || service.healthCheck === 'command'
        ? { healthCheck: service.healthCheck } : {}),
      ...(service.healthCheck === 'command' && service.healthCommand ? { healthCommand: service.healthCommand } : {}),
    },
    service.healthTimeoutSeconds != null ? service.healthTimeoutSeconds * 1000 : HEALTH_TIMEOUT_MS,
    undefined,
    log,
  );
}

export interface FanoutContext {
  service: {
    id: number;
    slug: string;
    type: string;
    image: string | null;
    port: number | null;
    healthPath?: string | null;
    cpuShares: number;
    cpuLimitMilli: number;
    memLimitMb: number;
    volumeMount: string | null;
    publishedPort: number | null;
    portMappings?: unknown[] | null;
    // ── 0.16 T4 (D1): what a target runs with, instead of dropping it ──
    cmd?: string[] | null;
    dockerSocket?: boolean | null;
    ownerUserId?: number | null;
    // 0.16.4: a target runs with the service's labels and command healthcheck (`docker.runSpec`).
    dockerLabels?: Record<string, string> | null;
    healthCheck?: string | null;
    healthCommand?: string | null;
    healthTimeoutSeconds?: number | null;
    // 0.16.6: applied on a target whose agent can (docker.runtimeOptions); otherwise warned about.
    runtimeOptions?: ServiceRuntimeOptions | null;
  };
  /** 0.16 T4 (D1): the service's volume attachments; a target mounts them through `docker.runSpec`. */
  volumeAttachments?: readonly NodeVolumeAttachment[];
  /** 0.16.5: the service's file mounts; each target writes them (`file.writeMount`) and mounts them through `docker.runSpec`. */
  files?: readonly NodeServiceFile[];
  /** X4: the slugs of the service's projects whose private network is on; each target joins their bridges on its node under the service's slug. */
  projectNetworks?: readonly string[];
  /**
   * 0.16 T4 (design §6.5, D2): the release is SHIPPED to each target rather
   * than pulled or rebuilt — the image the panel or a build server built, or
   * the primary's own build of a pack a target cannot reproduce. `ship`
   * transfers it (recording its `image_transfers` row) and answers what the
   * target runs; it throws with the reason for a target that cannot receive it.
   */
  prebuilt?: { ship: (target: FanoutTarget, log: (line: string) => void) => Promise<{ tag: string; imageId: string }> };
  deploymentId: number;
  /** Image services: the resolved release (digest-pinned on rollback), already pulled on the primary. */
  image?: string;
  env: Record<string, string>;
  registryAuth?: { username: string; password: string; server?: string };
  /** The PRIMARY placement — targets equal to it are skipped. */
  primaryServerId: number | null;
  /** Generation that owns this fan-out; stale work must not publish over another deployment. */
  primaryRuntimeId?: string;
  /** Source builds (phase 2) whose primary built a Dockerfile: each target
   * node builds the SAME commit itself through git.* + docker.build. Any other
   * pack is shipped instead (`prebuilt`, D2). */
  source?: {
    repoUrl: string;
    branch: string | null;
    commitSha: string;
    dockerfilePath: string;
    baseDir: string;
  };
  /**
   * 0.13 (T5): the service's per-job Git credential for a source build — a
   * GitHub App token minted per TARGET, refused for a target whose agent
   * cannot take it (that target fails, the others proceed), and revoked once
   * its checkout is done. Absent = anonymous clone.
   */
  gitCredential?: NodeGitCredentialSource;
  /**
   * Multi-node (M5; T4 fills it for D1): why this target must not receive the
   * release, or null. Asked before anything is sent to the target; a refused
   * target is recorded as failed with the reason, its previous runtime keeps
   * serving, and the other targets proceed. Absent = no refusal (0.15).
   */
  targetRefusal?: (target: FanoutTarget) => Promise<string | null>;
}

interface FanoutResult {
  serverId: number;
  runtimeId: string | null;
  ok: boolean;
  error?: string;
  /** Routed outcomes are persisted with ownership guards during the transition. */
  recorded?: boolean;
}

async function promoteRoutedTarget(
  db: DB, ctx: FanoutContext, target: FanoutTarget, name: string, primaryRuntimeId: string,
  retire: (name: string) => Promise<void>, log: (line: string) => void,
  recovery: FanoutRecoveryLease,
): Promise<FanoutResult> {
  await recovery.check();
  const owner = exists(db.select({ id: services.id }).from(services).where(and(
    eq(services.id, ctx.service.id), eq(services.status, 'running'), eq(services.runtimeId, primaryRuntimeId),
  )));
  const owned = (runtimeId: string | null) => and(
    eq(serviceTargets.id, target.id!), eq(serviceTargets.serviceId, ctx.service.id), eq(serviceTargets.serverId, target.serverId),
    runtimeId == null ? isNull(serviceTargets.runtimeId) : eq(serviceTargets.runtimeId, runtimeId), owner, recovery.fence(),
  );
  const failed = (error: string): FanoutResult => ({ serverId: target.serverId, runtimeId: target.runtimeId, ok: false, error, recorded: true });
  const stillOwned = async (runtimeId: string | null) => (await db.select({ id: serviceTargets.id }).from(serviceTargets).where(owned(runtimeId)).limit(1)).length > 0;
  const claimed = await db.update(serviceTargets).set({ runtimeId: name, status: 'idle', updatedAt: new Date() })
    .where(owned(target.runtimeId)).returning({ id: serviceTargets.id });
  if (claimed.length === 0) {
    if (name !== target.runtimeId) await retire(name);
    return failed('Target or service ownership changed before routing; candidate was not promoted');
  }
  // Confirm removals as well: a concurrent domain edit can leave no active routes.
  const sync = () => writeDynamicConfig(db, { requireNode: target.serverId, confirmNodeRouting: true });
  try {
    await recovery.patch({ phase: 'routing' });
    await sync();
    await recovery.check();
    const finalized = await db.update(serviceTargets).set({ status: 'running', updatedAt: new Date() })
      .where(owned(name)).returning({ id: serviceTargets.id });
    if (finalized.length === 0) throw new Error('Target or service ownership changed during routing confirmation');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try { await recovery.check(); } catch { return failed('Recovery ownership changed; runtime generations retained'); }
    const restored = await db.update(serviceTargets).set({ runtimeId: target.runtimeId, status: 'error', updatedAt: new Date() })
      .where(owned(name)).returning({ id: serviceTargets.id });
    if (restored.length === 0) {
      log(`⚠ target node #${target.serverId}: ownership changed; keep runtime generations ${target.runtimeId ?? '(none)'} and ${name} until routing is reconciled`);
      return failed(message);
    }
    try {
      await sync();
      // Let requests already using the rejected generation drain after rollback.
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (name !== target.runtimeId && await stillOwned(target.runtimeId)) {
        await recovery.patch({ phase: 'retiring', desiredRuntimeId: target.runtimeId });
        await retire(name);
      }
    } catch {
      log(`⚠ target node #${target.serverId}: rollback was not confirmed; both runtime generations are kept running (previous ${target.runtimeId ?? '(none)'}, candidate ${name})`);
    }
    return failed(message);
  }
  await new Promise(resolve => setTimeout(resolve, 2000));
  if (!await stillOwned(name)) return failed('Target or service ownership changed during request drain; previous runtime retained');
  await recovery.patch({ phase: 'retiring', desiredRuntimeId: name });
  if (target.runtimeId && target.runtimeId !== name) await retire(target.runtimeId);
  return { serverId: target.serverId, runtimeId: name, ok: true, recorded: true };
}

/**
 * Push the release to every extra target node. Best-effort per node; returns
 * the per-target outcome so the caller can persist `service_targets`.
 */
export async function deployToTargets(
  db: DB,
  ctx: FanoutContext,
  log: (line: string) => void,
): Promise<FanoutResult[]> {
  const rows = await db
    .select({ id: serviceTargets.id, serverId: serviceTargets.serverId, runtimeId: serviceTargets.runtimeId })
    .from(serviceTargets)
    .where(eq(serviceTargets.serviceId, ctx.service.id));
  const results: FanoutResult[] = [];
  const routed = ctx.service.port != null && (await db.select({ id: domains.id }).from(domains)
    .where(and(eq(domains.serviceId, ctx.service.id), eq(domains.status, 'active')))).length > 0;
  const primaryRuntimeId = routed
    ? ctx.primaryRuntimeId ?? (await db.query.services.findFirst({ where: eq(services.id, ctx.service.id) }))?.runtimeId ?? undefined
    : undefined;

  for (const target of rows) {
    if (ctx.primaryServerId !== null && target.serverId === ctx.primaryServerId) continue;
    const fail = async (error: string) => {
      if (routed && primaryRuntimeId && target.id != null) {
        // A failed preparation must not overwrite a target changed while it awaited I/O.
        await db.update(serviceTargets).set({ status: 'error', updatedAt: new Date() }).where(and(
          eq(serviceTargets.id, target.id),
          target.runtimeId == null ? isNull(serviceTargets.runtimeId) : eq(serviceTargets.runtimeId, target.runtimeId),
          exists(db.select({ id: services.id }).from(services).where(and(
            eq(services.id, ctx.service.id), eq(services.status, 'running'), eq(services.runtimeId, primaryRuntimeId),
          ))),
        ));
      }
      results.push({ serverId: target.serverId, runtimeId: target.runtimeId, ok: false, error, ...(routed ? { recorded: true } : {}) });
    };
    // ── 0.16 T4 per-target refusal (M5, D1) ──
    const refusal = ctx.targetRefusal ? await ctx.targetRefusal(target) : null;
    if (refusal) {
      await fail(refusal);
      log(`✗ target node #${target.serverId}: ${refusal} — the primary release is unaffected`);
      continue;
    }
    // ── end 0.16 T4 ──
    const name = `${ctx.service.slug}-t${target.serverId}-${ctx.deploymentId}`;
    let recovery: FanoutRecoveryLease | undefined;
    let recoveryReason: string | undefined;
    const agent: AgentCaller = (op, params, sink, options) => agentOp(db, target.serverId, op, params, sink, options);
    // ── 0.16 T4 run shape (D1) ──
    // A command, the Docker socket or volume attachments need the target's
    // `docker.runSpec` (sealed); asked before anything is sent, never dropped.
    const attachments = ctx.volumeAttachments ?? [];
    const files = ctx.files ?? [];
    const label = await nodeLabel(db, target.serverId);
    const sealed = await agentTransportSealed(db, target.serverId);
    // 0.16.6: the container options, when this target's agent applies them.
    const runtimeOptions = hasRuntimeOptions(ctx.service.runtimeOptions)
      ? await nodeRuntimeOptions(agent, label, sealed, ctx.service, log)
      : null;
    const needsRunSpec = nodeRunNeeds(ctx.service, attachments, files.length).length > 0 || runtimeOptions !== null;
    if (needsRunSpec) {
      // 0.16.4: custom labels and the command healthcheck first, each named on its own.
      const checks = [
        ...nodeRunExtrasChecks(ctx.service),
        ...nodeFileMountChecks(files.length),
        { cap: nodeRunCapabilities(ctx.service, attachments), feature: NODE_RUN_SPEC_FEATURE },
      ];
      let why: { message: string } | null = null;
      for (const check of checks) {
        why = await capabilityRefusal(agent, label, sealed, { ...check, sealedRequired: true }).catch((err: unknown) => ({
          message: err instanceof Error ? err.message : String(err),
        }));
        if (why) break;
      }
      if (why) {
        await fail(why.message);
        log(`✗ target node #${target.serverId}: ${why.message} — the primary release is unaffected`);
        continue;
      }
    }
    // X4: the service's own bridge on the target node (`lib/nodeServiceBridge.ts`),
    // as on the primary's, once no refusal can drop the target — a target that is
    // refused makes no bridge there. A target that cannot make it keeps the shared
    // network.
    const bridge = await ensureNodeServiceBridge(agent, ctx.service.slug, { label, sealed }, log);
    // X4: the project's private networks on the target node too (`lib/nodeProjectNetwork.ts`),
    // each joined under the service's slug before the container starts, as the primary's.
    const projectJoins = await nodeProjectJoins(agent, ctx.projectNetworks ?? [], ctx.service.slug, { label, sealed }, log);
    const runSpec = needsRunSpec || bridge.isolated || projectJoins.length > 0;
    // ── end 0.16 T4 ──
    try {
      if (routed) {
        if (!primaryRuntimeId || target.id == null) throw new Error('Cannot establish ownership of this routed target');
        const refusal = await capabilityRefusal(agent, await nodeLabel(db, target.serverId), await agentTransportSealed(db, target.serverId),
          { cap: 'proxy.routingAck', feature: 'confirm loaded HTTP/TLS routing', sealedRequired: true });
        if (refusal) throw new Error(refusal.message);
        const recoveryRefusal = await capabilityRefusal(agent, await nodeLabel(db, target.serverId), await agentTransportSealed(db, target.serverId),
          { cap: 'docker.recovery', feature: 'reconcile container generations', sealedRequired: true });
        if (recoveryRefusal) throw new Error(recoveryRefusal.message);
        if (ctx.service.publishedPort) throw new Error('Routed fan-out cannot safely replace a container with a published host port; remove the published port before deploying this target');
      }
      if (ctx.service.healthCheck === 'http-strict' || ctx.service.healthCheck === 'tcp' || !ctx.service.healthCheck && ctx.service.port) {
        if (!ctx.service.port) throw new Error('HTTP/TCP readiness needs a container port.');
        const refusal = await capabilityRefusal(agent, await nodeLabel(db, target.serverId), await agentTransportSealed(db, target.serverId),
          { cap: 'docker.probe', feature: 'probe application readiness', sealedRequired: true });
        if (refusal) throw new Error(refusal.message);
      }
      if (routed) recovery = await beginFanoutTransition(db, { ...ctx, primaryRuntimeId }, target, name);
      let release: string;
      if (!ctx.image && !ctx.source && !ctx.prebuilt) {
        throw new Error('fan-out context has neither an image nor a buildable source');
      }
      // ── 0.16 T4 shipped release (design §6.5) ──
      if (ctx.prebuilt) {
        release = (await ctx.prebuilt.ship(target, log)).tag;
      } else {
      // ── end 0.16 T4 ──
      // r526: one registry session around BOTH ways a target obtains the
      // release. The login used to happen after the source build, so a
      // Dockerfile whose base image lives in a private registry was pulled
      // anonymously during `docker build` and failed on every target.
      const releaseRegistry = ctx.registryAuth
        ? await acquireRegistryLock(registryLockKey(target.serverId, ctx.registryAuth.server))
        : null;
      try {
        if (ctx.registryAuth) {
          const login = agent(
            'docker.login',
            { username: ctx.registryAuth.username, password: ctx.registryAuth.password, ...(ctx.registryAuth.server ? { server: ctx.registryAuth.server } : {}) },
            log,
          );
          if (ctx.image) {
            await login;
          } else {
            // r592: a source build only gained this login in 0.10.38; before,
            // it built anonymously and public base images worked. A stale or
            // rejected credential must not turn those working targets into
            // failures — warn and build anonymously, as before.
            await login.catch((err: unknown) => {
              log(
                `target node #${target.serverId}: registry login to ${ctx.registryAuth!.server || 'docker.io'} failed ` +
                  `(${err instanceof Error ? err.message : String(err)}) — building without it; private base images will not pull`,
              );
            });
          }
        }
        try {
          if (ctx.image) {
            release = ctx.image;
            await agent('docker.pull', { image: release }, log);
          } else {
            // Each target builds the pinned commit ITSELF — the image never
            // travels between nodes (that would need a registry).
            const { repoUrl, branch, commitSha, dockerfilePath, baseDir } = ctx.source!;
            log(`target node #${target.serverId}: building from ${repoUrl} @ ${commitSha.slice(0, 7)} …`);
            // r353: same egress gate as the primary's remote checkout (r099) —
            // the clone runs from the target NODE's network position, and this
            // path used to skip it.
            await assertCloneTargetAllowed(repoUrl);
            // r660: refuse the source build on a target whose agent cannot
            // symlink-walk the build paths (an image release still fans out).
            const label = await nodeLabel(db, target.serverId);
            await assertAgentGuardsBuildPaths(agent, label);
            const git = ctx.gitCredential
              ? await ctx.gitCredential(agent, { label, serverId: target.serverId })
              : { git: agent, release: async () => undefined };
            try {
              await git.git('git.ensure', { workspace: ctx.service.slug, url: repoUrl, depth: '1' }, log);
              if (branch) {
                await git.git('git.fetch', { workspace: ctx.service.slug }, log);
                await git.git('git.checkout', { workspace: ctx.service.slug, ref: branch }, log);
              }
              if (commitSha) await git.git('git.reset', { workspace: ctx.service.slug, sha: commitSha }, log);
            } finally {
              await git.release();
            }
            release = `ninedeploy/${ctx.service.slug}:t${target.serverId}-${commitSha.slice(0, 7) || 'latest'}`;
            await agent('docker.build', { workspace: ctx.service.slug, tag: release, dockerfile: dockerfilePath, context: baseDir }, log);
          }
        } finally {
          if (ctx.registryAuth) {
            await agent('docker.logout', ctx.registryAuth.server ? { server: ctx.registryAuth.server } : {}, log).catch(() => undefined);
          }
        }
      } finally {
        releaseRegistry?.();
      }
      } // 0.16 T4: end of the pull / rebuild branch
      // r226: the previous generation keeps serving until the new one is
      // proven. It used to be removed FIRST ("a duplicate name" — but the new
      // name carries the deployment id, so it never collides): a failed run or
      // state check left the node serving nothing, while the row still
      // pointed at the container just removed. Only a host-port publish
      // forces the old one out first (both cannot bind the port).
      const retire = async (runtimeId: string) => {
        if (recovery) { await recovery.retire(runtimeId); return; }
        await agent('docker.stop', { name: runtimeId }, () => undefined).catch(() => undefined);
        await agent('docker.rm', { name: runtimeId }, () => undefined).catch(() => undefined);
      };
      // 0.16.1: port mappings belong to the panel-host primary; a target's
      // agent run op cannot publish them.
      if (ctx.service.portMappings?.length) log(`⚠ Port mappings are not published on fan-out target ${target.serverId}; only the panel host publishes them.`);
      const sequential = Boolean(ctx.service.publishedPort && ctx.service.port);
      const envName = `${ctx.service.slug}-t${target.serverId}-${ctx.deploymentId}`;
      // r267: multi-line values travel escaped, as for the primary.
      const wrote = await agent('file.writeEnv', { name: envName, env: envForAgent(ctx.env) }, log);
      const envFile = confirmedNodeEnvFile(wrote, envName);
      if (target.runtimeId && sequential) {
        try { await retire(target.runtimeId); }
        catch (error) {
          await agent('file.deleteEnv', { name: envName }, log).catch(() => undefined);
          throw error;
        }
      }
      const runParams: Record<string, unknown> = { name, image: release, envFile };
      if (recovery) Object.assign(runParams, { serviceId: ctx.service.id, deploymentId: ctx.deploymentId });
      if (ctx.service.cpuShares > 0) runParams['cpuShares'] = String(ctx.service.cpuShares);
      if (ctx.service.cpuLimitMilli > 0) runParams['cpuLimitMilli'] = String(ctx.service.cpuLimitMilli);
      if (ctx.service.memLimitMb > 0) runParams['memLimitMb'] = String(ctx.service.memLimitMb);
      if (ctx.service.volumeMount) {
        runParams['volume'] = `nd-svc-${ctx.service.slug}-data`;
        runParams['mount'] = ctx.service.volumeMount;
      }
      if (ctx.service.publishedPort && ctx.service.port) {
        runParams['publish'] = `${ctx.service.publishedPort}:${ctx.service.port}`;
      }
      let creationId: string | undefined;
      let creationDispatched = false;
      const recordCreation = (result: { exitCode: number; lines: string[] }) => {
        const ids = result.lines.map(line => line.trim()).filter(line => /^[a-f0-9]{64}$/.test(line));
        if (result.exitCode === 0 && ids.length === 1) creationId = ids[0];
      };
      try {
        // ── 0.16 T4 run shape (D1) ──
        if (runSpec) {
          const volumes = [
            ...(ctx.service.volumeMount ? [{ name: `nd-svc-${ctx.service.slug}-data`, mount: ctx.service.volumeMount, readOnly: false }] : []),
            ...attachments.map((a) => ({ name: a.volumeName, mount: a.containerPath, readOnly: a.readOnly === true })),
          ];
          if (volumes.length > 0) {
            const { missingDatabaseVolumes } = await ensureNodeVolumes(
              agent,
              volumes.map((v) => v.name),
              nodeVolumeLabels({ serviceId: ctx.service.id, userId: ctx.service.ownerUserId ?? null }),
              log,
            );
            if (missingDatabaseVolumes.length > 0) {
              throw new Error(`Database volume ${missingDatabaseVolumes.join(', ')} does not exist on node #${target.serverId}`);
            }
          }
          // 0.16.5: the files are on the target before its container starts.
          const fileMounts = await writeNodeFileMounts(agent, ctx.service, ctx.deploymentId, files, log);
          creationDispatched = true;
          if (recovery) await recovery.blockUnknownCreation();
          recordCreation(await agent(
            'docker.runSpec',
            runSpecParams(ctx.service as never, {
              name,
              image: release,
              envFile,
              envFileName: envName,
              deploymentId: ctx.deploymentId,
              volumes,
              publish: runParams['publish'] as string | undefined,
              fileMounts,
              runtimeOptions,
              network: bridge.network,
              ...(projectJoins.length > 0 ? { projectNetworks: projectJoins } : {}),
            }),
            log,
          ));
        } else {
          creationDispatched = true;
          if (recovery) await recovery.blockUnknownCreation();
          recordCreation(await agent('docker.runEnv', runParams, log));
        }
        // ── end 0.16 T4 ──
      } catch (err) {
        // F116: `docker run -d` that fails after create leaves a Created
        // container under this name, and the catch below records the OLD
        // runtime — nothing would ever reference (or remove) it again. Same
        // cleanup as the primary (remoteDocker r264); never the tracked one.
        if (creationDispatched && name !== target.runtimeId) {
          if (recovery) await recovery.blockUnknownCreation();
          else await agent('docker.rm', { name }, () => undefined).catch(() => undefined);
        }
        throw err;
      } finally {
        await agent('file.deleteEnv', { name: envName }, log).catch(() => undefined);
      }
      if (recovery) {
        if (!creationId) {
          await recovery.blockUnknownCreation();
          throw new Error('Candidate creation identity is unconfirmed; runtimes retained');
        }
        await recovery.captureCandidate(creationId);
      }
      const ok = await waitRunning(agent, name, ctx.service, log);
      if (ok && routed) {
        const result = await promoteRoutedTarget(db, ctx, target, name, primaryRuntimeId!, retire, log, recovery!);
        recoveryReason = result.error;
        if (result.ok) await recovery!.complete();
        results.push(result);
        log(result.ok ? `✓ target node #${target.serverId} is serving ${name} after routing confirmation` : `✗ target node #${target.serverId}: ${result.error}`);
        continue;
      }
      if (!ok && routed) {
        if (name !== target.runtimeId) await retire(name);
        await fail('container did not pass its readiness check');
        log(`✗ target node #${target.serverId}: ${name} failed readiness; previous routing is unchanged`);
        continue;
      }
      if (ok && target.runtimeId && !sequential) await retire(target.runtimeId);
      if (!ok && target.runtimeId && !sequential) {
        // The new generation is not trusted: drop it, keep the proven one.
        await retire(name);
        results.push({ serverId: target.serverId, runtimeId: target.runtimeId, ok: false, error: 'container did not reach running state' });
        log(`✗ target node #${target.serverId}: ${name} failed its container-state check — ${target.runtimeId} keeps serving`);
        continue;
      }
      results.push({ serverId: target.serverId, runtimeId: name, ok, error: ok ? undefined : 'container did not reach running state' });
      log(ok ? `✓ target node #${target.serverId} is serving ${name}` : `✗ target node #${target.serverId}: ${name} failed its container-state check`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recoveryReason = message;
      await fail(message);
      log(`✗ target node #${target.serverId}: ${message} — the primary release is unaffected`);
    } finally {
      if (recovery) await recovery.release(recoveryReason);
    }
  }
  return results;
}

/**
 * r226: a reference the TARGET node can pull. A local primary reports its
 * image as `docker inspect --format {{.Image}}` — the local image ID
 * (`sha256:<hex>`), which a node's `docker pull` reads as
 * `docker.io/library/sha256` and fails, so every target of an image service
 * with a local primary ended in `error`. Resolve the ID to the repo digest the
 * image was pulled by (same bytes on every node), else fall back to the tag.
 */
export async function pullableReleaseRef(image: string, digest: string | undefined): Promise<string> {
  if (!digest) return image;
  if (!/^sha256:[0-9a-f]{64}$/i.test(digest)) return digest;
  try {
    const { capture } = await import('../lib/exec.js');
    const repo = image.replace(/@.*$/, '').replace(/:[^/:]+$/, '');
    // F973: a local metadata read awaited by deploy, rollback and fan-out;
    // capture()'s 30-minute default held them on a wedged daemon. Past the
    // bound the catch falls back to the tag, as on any other inspect failure.
    const digests = (await capture('docker', ['image', 'inspect', digest, '--format', '{{join .RepoDigests " "}}'], { timeoutMs: RELEASE_REF_INSPECT_TIMEOUT_MS }))
      .split(/\s+/)
      .filter(Boolean);
    return digests.find((d) => d.startsWith(`${repo}@`)) ?? digests[0] ?? image;
  } catch {
    return image;
  }
}

/** Tear every target container down (service delete / targets cleared). */
export async function teardownTargets(
  db: DB,
  serviceId: number,
  log: (line: string) => void,
  // r662: the service delete reads its targets BEFORE deleting the row —
  // the FK cascade removes them with it, and reading afterwards found none,
  // so every target container outlived the service on its node.
  knownRows?: FanoutTarget[],
): Promise<void> {
  const rows = knownRows ?? (await targetsForService(db, serviceId));
  for (const target of rows) {
    if (!target.runtimeId) continue;
    const agent: AgentCaller = (op, params, sink, options) => agentOp(db, target.serverId, op, params, sink, options);
    await agent('docker.stop', { name: target.runtimeId }, () => undefined).catch(() => undefined);
    await agent('docker.rm', { name: target.runtimeId }, () => undefined).catch(() => undefined);
    log(`target node #${target.serverId}: removed ${target.runtimeId}`);
  }
  await db.delete(serviceTargets).where(eq(serviceTargets.serviceId, serviceId));
}

/** Persist fan-out outcomes onto the target rows (upsert by (service, server)). */
export async function recordFanoutResults(
  db: DB,
  serviceId: number,
  results: FanoutResult[],
): Promise<void> {
  for (const r of results) {
    if (r.recorded) continue;
    const [existing] = await db
      .select({ id: serviceTargets.id })
      .from(serviceTargets)
      .where(and(eq(serviceTargets.serviceId, serviceId), eq(serviceTargets.serverId, r.serverId)))
      .limit(1);
    const values = {
      runtimeId: r.runtimeId,
      status: r.ok ? ('running' as const) : ('error' as const),
      updatedAt: new Date(),
    };
    if (existing) {
      await db.update(serviceTargets).set(values).where(eq(serviceTargets.id, existing.id));
    } else {
      // The target row was REMOVED while this deploy's fan-out was running
      // (PATCH targets / service delete raced it). Re-inserting would
      // resurrect a row the operator just deleted — and the container this
      // deploy started on the node must not be left running untracked, so
      // retire it best-effort instead (r403).
      if (r.runtimeId) {
        await agentOp(db, r.serverId, 'docker.stop', { name: r.runtimeId }, () => undefined).catch(() => undefined);
        await agentOp(db, r.serverId, 'docker.rm', { name: r.runtimeId }, () => undefined).catch(() => undefined);
      }
    }
  }
}

/** Server rows (operator UI) that a service may fan out to. */
export async function listFanoutCandidates(db: DB): Promise<Array<{ id: number; name: string }>> {
  return db.select({ id: servers.id, name: servers.name }).from(servers);
}
