import type { BuildContext, DeployRuntime } from '../types.js';
import type { AgentCall } from './remoteDocker.js';
import { confirmedNodeEnvFile } from '../../lib/nodeEnvReceipt.js';
import { formatPortMapping } from '@ninedeploy/schemas';
import { capabilityRefusal } from '../../lib/agentCapabilities.js';
import {
  ensureNodeVolumes,
  NODE_PORTS_FEATURE,
  NODE_RUN_SPEC_FEATURE,
  nodeFileMountChecks,
  type NodeVolumeAttachment,
  nodeRunCapabilities,
  nodeRunExtras,
  nodeRunExtrasChecks,
  nodeRunNeeds,
  nodeRuntimeOptions,
  nodeVolumeLabels,
} from '../../lib/remoteVolumes.js';
import type { ServiceRuntimeOptions } from '@ninedeploy/db';
import { type NodeFileMount, type NodeServiceFile, writeNodeFileMounts } from '../../lib/serviceFiles.js';
import { runRemoteReplicas } from './remoteReplicas.js';
import { NODE_PROJECT_NETWORK_FEATURE, type NodeProjectJoin } from '../../lib/nodeProjectNetwork.js';

/**
 * The RUN phase of a remote docker deploy: write the env-file on the node,
 * start the container with `docker.runEnv`, and clean up after it.
 *
 * Moved out of `remoteDocker.ts` unchanged (multi-node T1, a pure move) so the
 * node-volume work (T5, `docker.runSpec` for attachments, `cmd` and the
 * socket) changes this file alone. Every op, parameter and log line is
 * exactly what `remoteDocker.ts` sent before the move.
 *
 * Multi-node T5 (design §4.2): a container that needs a command, the Docker
 * socket or volume attachments starts with `docker.runSpec` instead, after
 * every missing managed volume it mounts was created on the node. A service
 * that needs none of these takes the `docker.runEnv` path byte-for-byte as
 * before, on any agent — the regression baseline.
 *
 * X4: a service on its own bridge (`input.network`, from
 * `lib/nodeServiceBridge.ts`) takes `docker.runSpec` too — only that op names
 * a network — so today only a node that could not make the bridge, or a
 * caller that names none, takes the `docker.runEnv` path.
 */

/**
 * r267: the env map as it must travel to an agent's `file.writeEnv`. The
 * agent refuses any value containing a newline (a physical newline would let
 * the rest of the value be parsed as further env-file keys), while the panel
 * accepts multi-line values and the local builder (`writeEnvFile` in
 * docker.ts) stores them as literal `\n` escapes — so a service with a PEM
 * key or a multi-line JSON secret deployed locally and failed on every node.
 * Escaping here, panel-side, applies the local convention and works with
 * agents already in the field.
 */
export function envForAgent(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(/\r\n?|\n/g, '\\n')]));
}

export interface RemoteRunInput {
  /** Internal replica preparation keeps ambiguous failures for immutable recovery. */
  immutableFailureCleanup?: true;
  service: BuildContext['service'];
  deploymentId: number;
  env: Record<string, string>;
  /** This generation's container name (`<slug>-<deploymentId>`). */
  name: string;
  /** The image to run: the pulled release or the tag built on the node. */
  image: string;
  previous?: DeployRuntime;
  log: (line: string) => void;
  // ── 0.16 T5 node volumes ──
  /**
   * The service's volume attachments (`ctx.volumeAttachments`). Absent or
   * empty: no attachment is mounted — a service with attachments is refused
   * at queue time unless its caller passes them here.
   */
  volumeAttachments?: readonly NodeVolumeAttachment[];
  /** How refusals name the node (`"edge-1" (#4)`); default `#<serverId>`. */
  nodeLabel?: string;
  /**
   * Whether the panel reaches the node over the sealed transport. Default
   * true: an agent answers its capabilities only inside a sealed ping, so an
   * unsealed one reads as "update the node agent" and nothing is sent.
   */
  sealed?: boolean;
  // ── end 0.16 T5 ──
  /** 0.16.5: the service's file mounts (`ctx.nodeFiles`); absent or empty: none. */
  files?: readonly NodeServiceFile[];
  /**
   * X4: the node network the container starts on — the service's own bridge
   * (`nd-svc-<slug>`), as `ensureNodeServiceBridge` answered it. Absent, or the
   * node's shared network: as before. Only `docker.runSpec` names a network, so
   * a service on its own bridge takes that op even when it needs nothing else.
   */
  network?: string;
  /**
   * X4: the project's bridges the container joins before it starts, under the
   * service's slug (`nodeProjectJoins` made each of them on the node). Absent:
   * none.
   */
  projectNetworks?: readonly NodeProjectJoin[];
}

/** One volume a `docker.runSpec` container mounts. */
interface SpecVolume {
  name: string;
  mount: string;
  readOnly: boolean;
}

export interface RemoteRunResult {
  port: number | null;
  containerId?: string;
  replicas?: number;
  targets?: Array<{ id: string; name: string }>;
}

/** Start a complete manual replica set, retaining the single-container compatibility path. */
export async function runRemoteContainer(agent: AgentCall, input: RemoteRunInput): Promise<RemoteRunResult> {
  if ((input.service.replicas ?? 1) > 1) return runRemoteReplicas(agent, input, runRemoteContainer);
  const { service, deploymentId, env, name, image: target, previous, log } = input;
  const sink = (line: string) => log(line);

  // 0.16.1 port mappings travel as `docker.runSpec`'s `ports`, which only an
  // agent advertising `docker.ports` accepts; an older one is told to update
  // before the env-file reaches the node.
  // The allow-list proxy is a panel-host feature; the PATCH route refuses it on a node.
  if (service.portMappings?.some((m) => m.allowFrom?.length)) {
    throw new Error('A port mapping with an allow list works on the panel host only in this release.');
  }
  const ports = (service.portMappings ?? []).map(formatPortMapping);
  if (ports.length > 0) {
    const refusal = await capabilityRefusal(agent, input.nodeLabel ?? `#${service.serverId ?? '?'}`, input.sealed ?? true, {
      cap: ['docker.runSpec', 'docker.ports'],
      feature: NODE_PORTS_FEATURE,
      sealedRequired: true,
    });
    if (refusal) throw new Error(refusal.message);
  }

  // ── 0.16 T5 node volumes ──
  // Decided, checked and prepared BEFORE the env-file is written, so a
  // refused deploy leaves no secret on the node and starts nothing.
  const attachments = input.volumeAttachments ?? [];
  const files = input.files ?? [];
  // 0.16.6: applied when the agent can; otherwise the container starts without them, as before.
  const runtimeOptions = await nodeRuntimeOptions(agent, input.nodeLabel ?? `#${service.serverId ?? '?'}`, input.sealed ?? true, service, log);
  const ownBridge = input.network !== undefined && input.network !== 'ninedeploy';
  const projectNetworks = input.projectNetworks ?? [];
  const runSpec = nodeRunNeeds(service, attachments, files.length).length > 0 || runtimeOptions !== null || ownBridge || projectNetworks.length > 0;
  const specVolumes: SpecVolume[] = [];
  let fileMounts: NodeFileMount[] = [];
  if (runSpec) {
    const label = input.nodeLabel ?? `#${service.serverId ?? '?'}`;
    // 0.16.4: custom labels and the command healthcheck, each named on its own (0.16.5: file mounts too).
    for (const check of [...nodeRunExtrasChecks(service), ...nodeFileMountChecks(files.length)]) {
      const refusal = await capabilityRefusal(agent, label, input.sealed ?? true, { ...check, sealedRequired: true });
      if (refusal) throw new Error(refusal.message);
    }
    const refusal = await capabilityRefusal(agent, label, input.sealed ?? true, {
      cap: nodeRunCapabilities(service, attachments),
      feature: NODE_RUN_SPEC_FEATURE,
      sealedRequired: true,
    });
    if (refusal) throw new Error(refusal.message);
    // X4: a named join is refused by an agent without `docker.networkAlias`; the pipeline sends none to such a node,
    // and this guards the seam.
    if (projectNetworks.length > 0) {
      const named = await capabilityRefusal(agent, label, input.sealed ?? true, { cap: 'docker.networkAlias', feature: NODE_PROJECT_NETWORK_FEATURE, sealedRequired: true });
      if (named) throw new Error(named.message);
    }
    if (service.volumeMount) specVolumes.push({ name: `nd-svc-${service.slug}-data`, mount: service.volumeMount, readOnly: false });
    for (const a of attachments) specVolumes.push({ name: a.volumeName, mount: a.containerPath, readOnly: a.readOnly === true });
    if (specVolumes.length > 0) {
      const { missingDatabaseVolumes } = await ensureNodeVolumes(
        agent,
        specVolumes.map((v) => v.name),
        nodeVolumeLabels({ serviceId: service.id, userId: service.ownerUserId ?? null }),
        log,
      );
      if (missingDatabaseVolumes.length > 0) {
        throw new Error(
          `Database volume ${missingDatabaseVolumes.join(', ')} does not exist on node ${label}. A database volume is created by its database on the same host, never by a service that attaches it.`,
        );
      }
    }
    // 0.16.5: the files are on the node before its container starts.
    fileMounts = await writeNodeFileMounts(agent, service, deploymentId, files, log);
  }
  // ── end 0.16 T5 ──

  // Environment reaches the node as a 0600 env-file written by the agent,
  // never as argv: `docker.runEnv` mounts it with --env-file, so no secret
  // is visible in the node's process table.
  const envFileName = `${service.slug}-${deploymentId}`;
  const wrote = await agent('file.writeEnv', { name: envFileName, env: envForAgent(env) }, sink);
  const envFile = confirmedNodeEnvFile(wrote, envFileName);

  const resolvedPort = service.port ?? null;
  const runParams: Record<string, unknown> = { name, image: target, envFile, serviceId: service.id, deploymentId };
  if (service.cpuShares > 0) runParams['cpuShares'] = String(service.cpuShares);
  if (service.cpuLimitMilli > 0) runParams['cpuLimitMilli'] = String(service.cpuLimitMilli);
  if (service.memLimitMb > 0) runParams['memLimitMb'] = String(service.memLimitMb);
  if (service.volumeMount) {
    runParams['volume'] = `nd-svc-${service.slug}-data`;
    runParams['mount'] = service.volumeMount;
  }
  // A published port is only needed for direct, domain-less access. Domain
  // traffic goes through the NODE's Traefik over the service's network, so the
  // common case publishes nothing.
  if (service.publishedPort && resolvedPort) {
    runParams['publish'] = `${service.publishedPort}:${resolvedPort}`;
  }

  // r264: a host-published port cannot run blue-green — Docker refuses to
  // bind the same host port twice, so every redeploy after the first died
  // on "port is already allocated" (leaving a Created container behind)
  // while the old generation kept the port. Same rule as the local builder
  // (docker.ts) and the fan-out (fanout.ts): retire the previous runtime
  // FIRST and deploy sequentially.
  if ((runParams['publish'] !== undefined || ports.length > 0) && previous?.runtimeId && previous.runtimeId !== name) {
    const held = [...(runParams['publish'] !== undefined ? [String(service.publishedPort)] : []), ...ports];
    log(
      `Host port${held.length === 1 ? '' : 's'} ${held.join(', ')} ${held.length === 1 ? 'is' : 'are'} published — retiring previous runtime ${previous.runtimeId} on the node before start (sequential deploy, no blue-green)`,
    );
    await agent('docker.rm', { name: previous.runtimeId }, sink).catch((err: unknown) =>
      log(
        `warning: could not remove ${previous.runtimeId}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  log(`Starting ${name} on the node …`);
  let containerId: string | undefined;
  const creationId = (lines: string[]) => {
    const ids = lines.map(line => line.trim()).filter(line => /^[a-f0-9]{64}$/.test(line));
    return ids.length === 1 ? ids[0] : undefined;
  };
  try {
    // ── 0.16 T5 node volumes ──
    if (runSpec) {
      const result = await agent(
        'docker.runSpec',
        runSpecParams(service, {
          name,
          image: target,
          envFile,
          envFileName,
          deploymentId,
          volumes: specVolumes,
          publish: runParams['publish'] as string | undefined,
          ports,
          fileMounts,
          runtimeOptions,
          ...(ownBridge ? { network: input.network } : {}),
          ...(projectNetworks.length > 0 ? { projectNetworks } : {}),
        }),
        sink,
      );
      containerId = creationId(result.lines);
    } else {
      const result = await agent('docker.runEnv', runParams, sink);
      containerId = creationId(result.lines);
    }
    // ── end 0.16 T5 ──
  } catch (err) {
    // r264: `docker run -d` that fails after create (a port conflict, a bad
    // mount) leaves a Created container under this deployment's name, and
    // the pipeline has no runtime to stop. Remove it; the run error is
    // still what fails the deployment.
    if (!input.immutableFailureCleanup) await agent('docker.rm', { name }, () => undefined).catch(() => undefined);
    throw err;
  } finally {
    // The env-file has been consumed by `docker run`; leaving decrypted
    // secrets on the node's disk after that is pure exposure.
    await agent('file.deleteEnv', { name: envFileName }, sink).catch(() => undefined);
  }

  return { port: resolvedPort, ...(containerId ? { containerId } : {}) };
}

// ── 0.16 T5 node volumes ──
/**
 * The `docker.runSpec` request (agentOps/runSpec.ts validates every field):
 * the restart policy, network, resources, env-file and published port
 * `docker.runEnv` gives, plus the volumes, the command and the socket. The
 * agent adds the r593 recovery labels (`ninedeploy.managed`, the deployment
 * and service ids) itself.
 */
export function runSpecParams(
  service: RemoteRunInput['service'],
  run: {
    name: string;
    image: string;
    envFile: string;
    envFileName: string;
    deploymentId: number;
    volumes: readonly SpecVolume[];
    publish?: string;
    /** 0.16.1 `-p` operands of the service's port mappings (`docker.ports`). */
    ports?: readonly string[];
    /** 0.16.5 (`docker.fileMounts`): the files `file.writeMount` wrote. */
    fileMounts?: readonly NodeFileMount[];
    /** 0.16.6 (`docker.runtimeOptions`): the container options, when the agent applies them. */
    runtimeOptions?: ServiceRuntimeOptions | null;
    /** X4: the service's own bridge on the node (`nd-svc-<slug>`); absent = the node's shared network. */
    network?: string;
    /** X4 (`docker.networkAlias`): the project's bridges joined before the start, each under the service's slug. */
    projectNetworks?: readonly NodeProjectJoin[];
  },
): Record<string, unknown> {
  // runSpec accepts only the agent's own env-file shape, which is what
  // `file.writeEnv` answers (`.agent-env/<name>.env`).
  const envFile = /^\.agent-env\/[^/]+\.env$/.test(run.envFile) ? run.envFile : `.agent-env/${run.envFileName}.env`;
  const spec: Record<string, unknown> = {
    name: run.name,
    image: run.image,
    envFile,
    restart: 'unless-stopped',
    network: run.network ?? 'ninedeploy',
    deploymentId: run.deploymentId,
    serviceId: service.id,
  };
  if (run.volumes.length > 0) {
    spec['volumes'] = run.volumes.map((v) => (v.readOnly ? { name: v.name, mount: v.mount, readOnly: true } : { name: v.name, mount: v.mount }));
  }
  if (service.dockerSocket) spec['dockerSocket'] = true;
  if (service.cmd?.length) spec['cmd'] = [...service.cmd];
  if (run.publish !== undefined) spec['publish'] = run.publish;
  if (run.ports?.length) spec['ports'] = [...run.ports];
  if (run.fileMounts?.length) spec['fileMounts'] = run.fileMounts.map((f) => ({ file: f.file, mount: f.mount }));
  if (run.runtimeOptions) spec['runtimeOptions'] = { ...run.runtimeOptions };
  // X4: sent only when the service is of a project with its private network on.
  if (run.projectNetworks?.length) spec['extraNetworks'] = run.projectNetworks.map((join) => ({ network: join.network, alias: join.alias }));
  // 0.16.4 (`docker.userLabels`, `docker.healthCmd`): sent only when set, so
  // an older agent never sees a field it would refuse.
  Object.assign(spec, nodeRunExtras(service));
  if (service.cpuShares > 0) spec['cpuShares'] = service.cpuShares;
  if (service.cpuLimitMilli > 0) spec['cpuLimitMilli'] = service.cpuLimitMilli;
  if (service.memLimitMb > 0) spec['memLimitMb'] = service.memLimitMb;
  return spec;
}
// ── end 0.16 T5 ──
