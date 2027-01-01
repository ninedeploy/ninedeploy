import { z } from '@oxog/vld';
import { id } from './common.js';
import { serviceOrchestrator, volumeEntry } from './service.js';
export { serviceOrchestrator } from './service.js';

// ── Multi-node (the 0.16 theme, shipped in the 0.15.x series) ──────────────
// Contracts for remote nodes that match the panel host: build placement and
// image transfer, server roles, node volumes, Swarm, and the agent capability
// view. These are SHAPE checks; the server authorises every request and
// re-checks every capability. Design: .temp_files/run_0.16/DESIGN.md §1–§7.
//
// Every stored default reproduces 0.15: a NULL `buildOn` builds where the
// service runs, a NULL `orchestrator` runs plain containers, a server is not
// a build server, and a database or volume with no `serverId` lives on the
// panel host.

// ── agent capabilities (§1.1) ──────────────────────────────────────────────

/**
 * The capabilities a multi-node agent advertises in its sealed `agent.ping`,
 * appended in this order after the 0.15 list so the 0.15 prefix check holds.
 * The agent's `AGENT_CAPABILITIES` must end with exactly this list.
 */
export const MULTI_NODE_CAPABILITIES = [
  'stream',
  'docker.runSpec',
  'volume.manage',
  'image.manage',
  'build.nixpacks',
  'build.railpack',
  'git.sshkey',
  'db.manage',
  'swarm',
  // 0.16.1: `docker.runSpec` takes `ports` (UDP, ranges, a host IP).
  'docker.ports',
  // 0.16.4: `docker.runSpec` takes `userLabels` (custom labels) and `healthCmd` (the command healthcheck).
  'docker.userLabels',
  'docker.healthCmd',
  // 0.16.5: `docker.runSpec` takes `fileMounts`, written by `file.writeMount`.
  'docker.fileMounts',
  // 0.16.6: `docker.runSpec` takes `runtimeOptions` (GPUs, shared memory, init, ulimit, capabilities).
  'docker.runtimeOptions',
  'docker.probe',
  'docker.logsSince',
  'proxy.routingAck',
  'docker.recovery',
  'docker.containerTools',
  'volume.files',
  'db.client',
  'db.studio',
  'proxy.traffic',
  'docker.readiness',
  'docker.metrics',
  'docker.lifecycle',
  'docker.lifecycle.generations',
  'docker.lifecycle.creationFence',
  'docker.lifecycle.retire',
  'docker.mutations',
  'docker.prepareAttemptEnv',
  'docker.retireHandoff',
  'docker.limits',
  'docker.startSet',
  // G4.2: `host.packages` reads the host's pending OS updates and switches automatic security updates.
  'host.packages',
  // G4.3 security review: `agent.rekey` replaces the agent's shared-key hash (sealed).
  'agent.rekey',
  // G1.8 ClickHouse / Meilisearch / RabbitMQ backups of node databases
  'db.dump.extra',
  // G5.1 Trivy image scans of node services
  'image.scan',
  // G3.1 compose stack volumes listed, created and transferred when a stack moves with its data
  'volume.compose',
  // G5.8 TCP tunnels to node service containers (sealed tunnel.open + /agent/tunnel)
  'tunnel.tcp',
  // G4.5 GitHub Actions just-in-time runners on a node (opt-in on the node)
  'gha.runner',
  // `docker.buildWith`: a Dockerfile build with a stage (`--target`) and build arguments
  'docker.buildOptions',
  // ROADMAP item 10: public access to a node database (a TCP sidecar behind an IP allow-list)
  'db.publicAccess',
  // ROADMAP item 10: PgBouncer for a node database (a sidecar on the database's own bridge)
  'db.pgbouncer',
  'proxy.orderedWrite',
  'proxy.servingTraffic',
  // R2 node scale to zero: long chained serving windows (docs/NODE_SLEEP_WAKE.md)
  'proxy.idleWatch',
  'wake.catcher',
  // Non-destructive replacement preparation; promotion and retirement remain panel-owned.
  'wake.catcher.prepare',
  'wake.catcher.retire',
  'wake.catcher.inventory',
  // P2: maintenance mode and custom error pages served on the node (agentOps/nodePages.ts)
  'proxy.pages',
  // P2: pre-deploy and post-deploy hooks in a one-off container from the release image (agentOps/deployHooks.ts)
  'docker.hooks',
  // N04: typed PostgreSQL WAL archive control and sealed snapshot export.
  'db.pitr.archive',
  // N12: a major upgrade of a node database — the panel's journal, the node's hands (stop, copy, compare, switch, rollback).
  'db.upgrade',
  // N12: a standby replica of a node's PostgreSQL database — the panel's journal, the node's hands (facts, a statement by name, a measure, the standby's volume, a stop).
  'db.standby',
  // N13: a dump of the application database alone over `db.dump` (`scope: 'application'`), for a preview copy of a MySQL or MariaDB database that runs on a node
  'db.dump.scope',
  // X4: `docker.runSpec` takes an `{ network, alias }` in its `extraNetworks` — a project's private network on a node, joined under the service's slug.
  'docker.networkAlias',
  // X4: the node's Docker networks with their subnets and containers (`docker.networkList`), for the Doctor.
  'docker.networkList',
  // O1: a point-in-time recovery of a node's PostgreSQL database, replayed on the node into a new database there (agentOps/pitrRecover.ts).
  'db.pitr.recover',
] as const;
export const multiNodeCapability = z.enum(MULTI_NODE_CAPABILITIES);
export type MultiNodeCapability = z.infer<typeof multiNodeCapability>;

/** Required together for a public single-replica node canary; rechecked live before deployment. */
export const NODE_CANARY_CAPABILITIES = ['proxy.traffic', 'proxy.routingAck', 'docker.recovery', 'docker.probe', 'docker.readiness'] as const satisfies readonly MultiNodeCapability[];

export const primaryRecoveryEntry = z.object({
  id: z.number().int().positive(), serverId: z.number().int().positive().nullable(), deploymentId: z.number().int().positive(),
  phase: z.enum(['ready', 'routing', 'retiring', 'retained']), previousRuntimeId: z.string().nullable(), candidateRuntimeId: z.string(),
  desiredRuntimeId: z.string().nullable(), interrupted: z.boolean(), reason: z.string().nullable(), busy: z.boolean(),
  attempts: z.number().int().nonnegative(), nextAttemptAt: z.string(), updatedAt: z.string(),
});
export type PrimaryRecoveryEntry = z.infer<typeof primaryRecoveryEntry>;
export interface PrimaryRecoveryResult { recovered: number; held: number; entry: PrimaryRecoveryEntry | null }

export const swarmRecoveryEntry = z.object({
  id: z.number().int().positive(), deploymentId: z.number().int().positive(),
  phase: z.enum(['prepared', 'submitted', 'ready', 'routing', 'retained']), interrupted: z.boolean(), reason: z.string().nullable(), busy: z.boolean(),
  attempts: z.number().int().nonnegative(), nextAttemptAt: z.string(), updatedAt: z.string(),
});
export type SwarmRecoveryEntry = z.infer<typeof swarmRecoveryEntry>;
export interface SwarmRecoveryResult { recovered: number; held: number; entry: SwarmRecoveryEntry | null }

export const fanoutRecoveryEntry = z.object({
  id: z.number().int().positive(), serverId: z.number().int().positive(), deploymentId: z.number().int().positive(),
  phase: z.enum(['preparing', 'routing', 'retiring', 'retained', 'blocked']),
  previousRuntimeId: z.string().nullable(), candidateRuntimeId: z.string(), reason: z.string().nullable(),
  busy: z.boolean(), attempts: z.number().int().nonnegative(), nextAttemptAt: z.string(), updatedAt: z.string(),
});
export type FanoutRecoveryEntry = z.infer<typeof fanoutRecoveryEntry>;
export interface FanoutRecoveryResult { recovered: number; held: number; entries: FanoutRecoveryEntry[] }

/**
 * Error codes the multi-node routes answer with. `node_agent_outdated` (422)
 * is the one refusal every feature shares when the node's agent predates it.
 */
export const multiNodeErrorCode = z.enum([
  'node_agent_outdated',
  // T2: a current agent whose owner switched the feature off (a node kill switch).
  'node_feature_disabled',
  'node_transport_unsealed',
  'node_unreachable',
  'node_placement_operator_only',
  'node_volume_exists',
  'server_not_online',
  'server_hosts_databases',
  'attachment_host_mismatch',
  'fanout_database_host',
  'remote_database',
  // T5: a volume backup taken on another host (restore needs `?acrossHosts=true`).
  'backup_host_mismatch',
  // T5: the volume file manager works on panel-host volumes only.
  'node_volume_files_unsupported',
  // T7 (review M2): a current agent whose owner has not opted in to Swarm (NINEDEPLOY_AGENT_SWARM_MANAGER unset).
  'node_swarm_not_enabled',
  // ── 0.16 T8 surfaces ── codes the 0.15.4 Swarm routes already answer with.
  // 502: the manager could not confirm the node a join reported (modules/swarm.ts).
  'swarm_node_unverified',
  // 502: the panel host's daemon cannot create an encrypted overlay (init, join).
  'swarm_overlay_unavailable',
  // 409: DELETE /v1/servers/:id of a node still in the swarm (lib/serverDependents.ts).
  'server_swarm_member',
  // Swarm cluster routes (modules/swarm.ts).
  // 409: POST /v1/swarm/init on a daemon already in a swarm.
  'swarm_already_active',
  // 409: enable or join while the panel host is not an active manager (or has no join address).
  'swarm_not_manager',
  // 409: join of a node already linked; leave of a node not in the swarm.
  'swarm_already_joined',
  'swarm_not_joined',
  // 502: a swarm op failed on the node's agent; `docker swarm init` or the drain failed on the panel host.
  'node_swarm_failed',
  'swarm_init_failed',
  'swarm_drain_failed',
  // 502: the panel host's daemon did not answer `docker info`. Only POST /v1/swarm/init answers it
  // today (no general error enum exists), so it lives here with the route that emits it.
  'docker_unreachable',
  // Placement (modules/servicePlacement.ts).
  // 422: switching to Swarm for a service Swarm cannot run, or while Swarm is disabled.
  'swarm_unsupported',
  'swarm_disabled',
  // 400: a placement the service or the chosen nodes cannot take.
  'placement_unsupported',
  // ── end 0.16 T8 ──
]);
export type MultiNodeErrorCode = z.infer<typeof multiNodeErrorCode>;

/** `GET /v1/servers` → `agent`: the persisted capability cache (advisory). */
export const serverAgentInfo = z.object({
  /** null = the agent answered without a version (an older release). */
  version: z.string().nullable(),
  capabilities: z.array(z.string()),
  checkedAt: z.string().datetime().nullable(),
});
export type ServerAgentInfo = z.infer<typeof serverAgentInfo>;

/** `GET /v1/servers` → `terminal` (0.15): what the node's agent offers terminals. */
export const serverTerminalCapability = z.object({
  host: z.boolean(),
  container: z.boolean(),
  /** Why a capability is missing (an older agent, an unreachable node). */
  reason: z.string().optional(),
});

/** `GET /v1/servers` → `features`: what the node can do today, and why not. */
export const serverFeatures = z.object({
  containerTools: z.boolean().optional(),
  volumeFiles: z.boolean().optional(),
  databaseClients: z.boolean().optional(),
  readinessProbe: z.boolean().optional(),
  logDrains: z.boolean().optional(),
  nixpacks: z.boolean(),
  railpack: z.boolean(),
  privateClones: z.boolean(),
  volumes: z.boolean(),
  databases: z.boolean(),
  imageTransfer: z.boolean(),
  swarm: z.boolean(),
  /** The "update the node agent" hint when any feature is off. */
  reason: z.string().optional(),
});
export type ServerFeatures = z.infer<typeof serverFeatures>;

// ── build placement and image transfer (§6) ────────────────────────────────

export const BUILD_CONCURRENCY_MIN = 1;
export const BUILD_CONCURRENCY_MAX = 8;
export const IMAGE_TRANSFERS_LIMIT_MAX = 100;

/** Mirrors `serviceBuildOn` in `@ninedeploy/db`. */
export const buildOn = z.enum(['target', 'panel', 'server']);
export type BuildOn = z.infer<typeof buildOn>;

/** Mirrors `serviceOrchestrator` in `@ninedeploy/db`. */
export type ServiceOrchestrator = z.infer<typeof serviceOrchestrator>;

/** A registry repository path (`team/app`), no host and no tag. */
export const pushRepository = z
  .string()
  .max(255)
  .regex(/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/, 'must be a repository path such as team/app');

/**
 * `PUT /v1/services/:id/placement` (operator). Partial: only the named keys
 * change; `null` restores the 0.15 default for that key.
 */
export const servicePlacement = z
  .object({
    /** null = `target` (build where the service runs). */
    buildOn: buildOn.nullable(),
    buildServerId: id.nullable(),
    pushRegistrySourceId: id.nullable(),
    pushRepository: pushRepository.nullable(),
    /** null = `container` (plain containers). */
    orchestrator: serviceOrchestrator.nullable(),
  })
  .partial()
  .strict();
export type ServicePlacementInput = z.infer<typeof servicePlacement>;

/** `GET /v1/services/:id/placement`, and `placement` on the service response. */
export const servicePlacementView = z.object({
  buildOn: buildOn.nullable(),
  buildServerId: id.nullable(),
  pushRegistrySourceId: id.nullable(),
  pushRepository: z.string().nullable(),
  orchestrator: serviceOrchestrator.nullable(),
});
export type ServicePlacementView = z.infer<typeof servicePlacementView>;

/** The build placement a stored value means: NULL is today's `target`. */
export function effectiveBuildOn(value: BuildOn | null | undefined): BuildOn {
  return value ?? 'target';
}

/**
 * 0.16.5: where a service's image is built when its `build_on` is not chosen.
 * NULL is `target` — except a node docker service built from a repository
 * with Git LFS on: its LFS files are fetched into the panel's checkout (a
 * node's own clone would hold pointer files), so it builds on the panel and
 * the image is shipped to the node, as a fan-out target's already is. Such a
 * deploy was refused before. A chosen placement is always kept.
 *
 * 0.16.7: the same for a node docker service whose code is an uploaded
 * archive ({@link uploadBuildsOnPanel}): the archive is kept on the panel and
 * no node can fetch it.
 */
export function serviceBuildOn(service: {
  buildOn?: string | null;
  gitLfs?: boolean | null;
  serverId?: number | null;
  type?: string | null;
  repoUrl?: string | null;
  image?: string | null;
  composeContent?: string | null;
}): BuildOn {
  if (lfsBuildsOnPanel(service) || uploadBuildsOnPanel(service)) return 'panel';
  return effectiveBuildOn((service.buildOn ?? null) as BuildOn | null);
}

/**
 * 0.16.7: whether {@link serviceBuildOn} moves this service's build to the
 * panel because its code is an uploaded archive: a node docker service with
 * no repository, image or inline stack, and no placement chosen. The shape
 * must name all three source fields; a partial one (a save-time check that
 * passes only `serverId`) is never read as an upload.
 */
export function uploadBuildsOnPanel(service: Parameters<typeof serviceBuildOn>[0]): boolean {
  return (
    service.buildOn == null &&
    service.serverId != null &&
    service.type === 'docker' &&
    service.repoUrl !== undefined &&
    service.image !== undefined &&
    service.composeContent !== undefined &&
    !service.repoUrl &&
    !service.image &&
    !service.composeContent
  );
}

/** Whether {@link serviceBuildOn} moves this service's build to the panel for Git LFS. */
export function lfsBuildsOnPanel(service: Parameters<typeof serviceBuildOn>[0]): boolean {
  return (
    service.buildOn == null &&
    service.gitLfs === true &&
    service.serverId != null &&
    (service.type ?? 'docker') === 'docker' &&
    !!service.repoUrl &&
    !service.image
  );
}

/** The orchestrator a stored value means: NULL is today's `container`. */
export function effectiveOrchestrator(value: ServiceOrchestrator | null | undefined): ServiceOrchestrator {
  return value ?? 'container';
}

/** `PATCH /v1/servers/:id` (operator): the build-server role. */
export const serverRoles = z
  .object({
    isBuildServer: z.boolean(),
    buildConcurrency: z.number().int().min(BUILD_CONCURRENCY_MIN).max(BUILD_CONCURRENCY_MAX),
  })
  .partial()
  .strict();
export type ServerRolesInput = z.infer<typeof serverRoles>;

/** Mirrors `imageTransferMethod` in `@ninedeploy/db`. */
export const imageTransferMethod = z.enum(['stream', 'registry', 'preload']);
export type ImageTransferMethod = z.infer<typeof imageTransferMethod>;

/** Mirrors `imageTransferStatus` in `@ninedeploy/db`. */
export const imageTransferStatus = z.enum(['running', 'completed', 'failed']);
export type ImageTransferStatus = z.infer<typeof imageTransferStatus>;

/** One `image_transfers` row as the API returns it. A NULL server is the panel host. */
export const imageTransfer = z.object({
  id,
  deploymentId: id.nullable(),
  serviceId: id,
  sourceServerId: id.nullable(),
  targetServerId: id.nullable(),
  method: imageTransferMethod,
  imageRef: z.string(),
  imageId: z.string().nullable(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  status: imageTransferStatus,
  error: z.string().nullable(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().nullable(),
});
export type ImageTransfer = z.infer<typeof imageTransfer>;

/** `GET /v1/services/:id/image-transfers` query. Query strings arrive as text. */
export const imageTransfersQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(IMAGE_TRANSFERS_LIMIT_MAX).default(20),
  })
  .strict();
export type ImageTransfersQuery = z.infer<typeof imageTransfersQuery>;

// ── node volumes (§4) ──────────────────────────────────────────────────────

/** A managed volume name: `nd-svc-*` or `nd-db-*` (bind mounts are never attachable). */
export const managedVolumeName = z
  .string()
  .max(128)
  .regex(/^nd-(?:svc|db)-[a-z0-9][a-z0-9_.-]*$/, 'must be a managed volume name (nd-svc-* or nd-db-*)');

/** `?serverId=` on the volume routes: absent = the panel host (today's response). */
export const volumeHostQuery = z
  .object({
    serverId: z.coerce.number().int().positive().optional(),
  })
  .strict();
export type VolumeHostQuery = z.infer<typeof volumeHostQuery>;

/** `POST /v1/volumes` (operator). `serverId` null or absent = the panel host. */
export const volumeCreate = z
  .object({
    name: managedVolumeName,
    serverId: id.nullable().optional(),
  })
  .strict();
export type VolumeCreateInput = z.infer<typeof volumeCreate>;

/** A volume list item with the host it lives on (null = the panel host). */
export const hostVolumeEntry = volumeEntry.extend({ serverId: id.nullable() });
export type HostVolumeEntry = z.infer<typeof hostVolumeEntry>;

// ── Swarm (§7) ─────────────────────────────────────────────────────────────

/** Step-up password, as on the other step-up routes. */
const stepUpPassword = z.string().min(1).max(1024).optional();

/** `POST /v1/swarm/init` (operator, interactive, step-up). */
export const swarmInit = z
  .object({
    advertiseAddr: z.union([z.ipv4(), z.ipv6()]),
    password: stepUpPassword,
  })
  .strict();
export type SwarmInitInput = z.infer<typeof swarmInit>;

/** `PUT /v1/swarm/settings` (operator; step-up to enable). */
export const swarmSettings = z
  .object({
    enabled: z.boolean(),
    password: stepUpPassword,
  })
  .strict();
export type SwarmSettingsInput = z.infer<typeof swarmSettings>;

export const swarmNodeRole = z.enum(['manager', 'worker']);
export type SwarmNodeRole = z.infer<typeof swarmNodeRole>;

/** One Swarm node; `serverId` links it to a NineDeploy node (null = the panel host or a foreign node). */
export const swarmNode = z.object({
  id: z.string(),
  hostname: z.string(),
  role: swarmNodeRole,
  availability: z.string(),
  state: z.string(),
  serverId: id.nullable(),
  /** T7 (review M2): e.g. the node's agent switched the Docker socket off while the node is still in the swarm. */
  warnings: z.array(z.string()).optional(),
});
export type SwarmNode = z.infer<typeof swarmNode>;

/** `GET /v1/swarm` (operator). Join tokens are never returned. */
export const swarmStatus = z.object({
  enabled: z.boolean(),
  /** `docker info` `.Swarm.LocalNodeState`: inactive, pending, active, error, locked. */
  localState: z.string(),
  controlAvailable: z.boolean(),
  managerAddr: z.string().nullable(),
  nodes: z.array(swarmNode),
  /** T7 (review M1b): things the operator must do, e.g. firewall 2377/tcp when the management port binds every interface. */
  warnings: z.array(z.string()).optional(),
});
export type SwarmStatus = z.infer<typeof swarmStatus>;

/** `GET /v1/services/:id/swarm` (viewer). */
export const serviceSwarmStatus = z.object({
  /** null = the service has no stack (not on Swarm, or not deployed yet). */
  stack: z.string().nullable(),
  desired: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  tasks: z.array(
    z.object({
      node: z.string(),
      state: z.string(),
      error: z.string().nullable(),
      image: z.string(),
    }),
  ),
});
export type ServiceSwarmStatus = z.infer<typeof serviceSwarmStatus>;

// ── 0.16 T8 surfaces: response shapes for the OpenAPI document ─────────────

/**
 * One `GET /v1/servers` entry (operator). Every field after `createdAt` is
 * additive and absent on older panels: `terminal` (0.15), then the agent
 * capability cache and features, the build-server role, the hosted database
 * count and the Swarm membership recorded on join. Never the agent token.
 */
export const serverListItem = z.object({
  id,
  name: z.string(),
  host: z.string(),
  port: z.number().int(),
  /** `online` turns into `offline` at read time when the node was not seen for 5 minutes. */
  status: z.string(),
  lastSeenAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  terminal: serverTerminalCapability.optional(),
  /** null until a sealed `agent.ping` answered. */
  agent: serverAgentInfo.nullable().optional(),
  features: serverFeatures.optional(),
  isBuildServer: z.boolean().optional(),
  buildConcurrency: z.number().int().min(BUILD_CONCURRENCY_MIN).max(BUILD_CONCURRENCY_MAX).optional(),
  /** Managed databases hosted on the node. */
  databases: z.number().int().nonnegative().optional(),
  /** The node's swarm id once it joined; null = not in the swarm. */
  swarmNodeId: z.string().nullable().optional(),
  swarmRole: swarmNodeRole.nullable().optional(),
});
export type ServerListItem = z.infer<typeof serverListItem>;
