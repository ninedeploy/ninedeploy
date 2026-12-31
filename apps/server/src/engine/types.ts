import type { BuildConfig, DeploymentRuntimeOwner, Service, ServiceVolumeAttachment } from '@ninedeploy/db';
import type { NinedeployManifest } from '@ninedeploy/schemas';
import type { IBuildCache, StackSpec } from '../kernel/types.js';
import type { ComposeRelease } from '../lib/composeRelease.js';

export interface BuildContext {
  /** Normal source builds only: observe the actual node image for a retained artifact. */
  recordDockerArtifact?: boolean;
  /** Swarm updates in place: retain its source image before submitting any new spec. */
  captureSwarmArtifact?: (image: { imageId: string; builtWithNixpacks: boolean; builtStatic: boolean }) => Promise<void>;
  /** Artifact runs prepare every ready/active managed Swarm member before changing the service. */
  requireSwarmMembers?: boolean;
  /** Pipeline-owned journal; the builder submits only its native, revision-fenced operation. */
  prepareSwarmTransition?: (stack: StackSpec, runtime: DeployRuntime, registryAuth?: { username: string; password: string; server?: string }) => Promise<{ submit(): Promise<void> }>;
  /**
   * Trusted encrypted release input, restored without rebuilding. Its images are settled on this host before the
   * builder runs (`settleRestoreImages`); the builder checks once more that each is here.
   */
  restoreComposeRelease?: ComposeRelease;
  /**
   * G5.1: scan a compose stack's images after pull/build and before the
   * running stack is taken down (`null`: they could not be listed). Throws
   * when the gate blocks; resolves true when scanning is on, and `up` must
   * then run only those local images.
   */
  scanComposeImages?: (found: { images: Array<{ imageId: string; services: string[] }>; missing: string[] } | null) => Promise<boolean>;
  /**
   * N15: keeps the last runtime lines of the revision a Compose deploy is
   * about to take down — a Compose project is replaced in place, and its
   * containers are not named for a deployment. A Compose builder calls it
   * once, in the moment before `down` (on a node, before `up`), never earlier:
   * the revision keeps printing while images are pulled and built. Never
   * throws.
   */
  keepReplacedLogs?: () => Promise<void>;
  deploymentId: number;
  service: Service;
  buildConfig?: BuildConfig;
  /** Absolute path to the checked-out working copy. */
  workDir: string;
  /** Resolved commit SHA. */
  commitSha: string;
  /**
   * For image deploys: an explicit image digest to run instead of `service.image`
   * (used by rollback to pin the exact image). When absent, `service.image` is used.
   */
  imageDigest?: string;
  /** Environment variables to inject at runtime (service env vars + attached DB connection strings). */
  env: Record<string, string>;
  /**
   * Names in `env` whose value is a secret: variables flagged secret (service or
   * project), attached-database connection strings and resolved vault
   * references. Build placement refuses to bake them into an image that is
   * pushed to a registry (Nixpacks keeps build env in the image config).
   * Absent = unknown, nothing is refused.
   */
  buildSecretKeys?: string[];
  /**
   * Private-registry credentials (from a registry-type source): username +
   * password used to `docker login` before pulling the image. Absent for
   * public registries.
   */
  registryAuth?: { username: string; password: string; server?: string };
  /**
   * Remote server this service deploys to (null = this host).
   *
   * NOT IMPLEMENTED BY ANY BUILDER YET. docker, pm2 and compose all shell out
   * locally through `lib/exec.ts`, so a deploy with this set would land on the
   * panel host — `runDeployment` therefore refuses it outright
   * (`lib/remoteDeploy.ts`) rather than deploying to the wrong machine. The
   * field and the caller below stay as the seam a remote builder will use.
   */
  serverId?: number;
  /**
   * When serverId is set, the pipeline pre-binds this typed-op caller so
   * builders can run remote operations without touching the DB layer.
   * Currently unused — see the note on `serverId`. The typed agent protocol
   * itself is live: `modules/networks.ts` drives remote hosts through it.
   */
  agentCall?: (op: string, params: Record<string, unknown>, sink: (line: string) => void) => Promise<{ exitCode: number; lines: string[] }>;
  /**
   * Additional named volumes the service mounts alongside its primary
   * `service.volumeMount`. Persistence is handled by Docker; the builder
   * simply adds `-v <volumeName>:<containerPath>[:ro]` for each row. May
   * be empty (then the builder only mounts the primary, if set).
   */
  volumeAttachments?: ServiceVolumeAttachment[];
  /**
   * 0.16.3: files the docker builder bind-mounts read-only (`-v host:container:ro`),
   * already written for this deployment by `prepareFileMounts`. Absent or empty: none.
   */
  fileMounts?: Array<{ hostPath: string; containerPath: string }>;
  /**
   * 0.16.5: a node docker service's files, for the remote builder to write on
   * the node (`file.writeMount`) and mount through `docker.runSpec`. Absent or empty: none.
   */
  nodeFiles?: Array<{ id: number; containerPath: string; content: string }>;
  /**
   * The repo's `.ninedeploy` manifest, when it ships one.
   *
   * The pipeline has already folded the manifest's `build.*` fields into
   * `buildConfig` (panel > manifest > auto-detect) before the builder sees
   * this, so a builder only needs the raw manifest for the sections that
   * cannot be expressed as a BuildConfig — `runtime` and `phases`, which the
   * Docker builder renders into a `nixpacks.toml`.
   */
  manifest?: NinedeployManifest;
  /**
   * Multi-node build placement (0.16 T4, design §6.3 step 5): the image was
   * built on a build server and shipped to this host as `tag` (content
   * address `imageId`). The local docker builder runs it as shipped — no
   * pull, no build. Absent for every service that builds where it runs.
   */
  prebuiltImage?: { tag: string; imageId: string; builtWithNixpacks?: boolean; builtStatic?: boolean };
  // ── 0.16 T6 node databases (D4) ──
  /**
   * Containers of the PANEL-HOST managed databases attached to this service
   * and running (their connection strings are in `env`). The local docker
   * builder connects each to the service's `nd-svc-<slug>` bridge before the
   * container starts: under Model B the service sits on that bridge only, so
   * `nd-db-<slug>` did not resolve from it (D4). Absent or empty: nothing to
   * connect (every non-docker builder ignores it).
   */
  databaseContainers?: string[];
  // ── end 0.16 T6 ──
  /**
   * X4: the network keys (`projectNetworkKey`) of the service's projects whose private network is on. The
   * local docker builder joins each container of the service to
   * `nd-proj-<key>` under the service's slug as the container starts, so the
   * project's other services reach it by name (`http://<slug>:<port>`). Never
   * filled for a preview, a service on a node, or another builder.
   */
  projectNetworks?: string[];
  /** X4: those of `projectNetworks` that hold a Swarm service: a container joins their overlay too (`lib/projectOverlay.ts`). */
  projectOverlays?: Array<{ id: number; slug: string }>;
  /** Append a log line (persisted + broadcast to subscribers). */
  log: (line: string) => void;
  /**
   * Sprint 4 G-01 PR-B: when the operator has `engine.use_buildkit`
   * turned on and a build cache is registered on the kernel, the
   * pipeline populates these two fields so the Docker builder can
   * route the build through `docker buildx` and consult the cache.
   * Absent on hosts that ship the legacy builder only.
   */
  useBuildKit?: boolean;
  buildCache?: IBuildCache;
  /**
   * Sink for `build.cache.*` observations, supplied by the worker so the
   * events carry the key the build actually consulted. The BuildCachePlugin
   * used to synthesise its own key (`service:<id>:no-commit`) that nothing
   * ever stored under, so every deploy published a `miss` that could not
   * have been anything else.
   */
  onBuildCacheEvent?: (event: import('./builders/buildkit.js').BuildCacheEvent) => void;
}

/** Identifies a running workload so the engine can stop/inspect it later. */
export interface DeployRuntime {
  /** Immutable creation receipt for a single node container's readiness checks. */
  nodeReadinessId?: string;
  /** Durable authority for a generation prepared by the ordered node protocol. */
  nodeDeploymentOwner?: DeploymentRuntimeOwner;
  /** Creation receipts bind multi-replica node readiness to immutable containers. */
  nodeTargets?: Array<{ id: string; name: string }>;
  /** Immutable creation receipts for serving replicas and stopped spare capacity. */
  nodeCapacityTargets?: Array<{ id: string; name: string }>;
  /** Buildpack conventions needed to run the same image in another environment. */
  artifactBuild?: { builtWithNixpacks: boolean; builtStatic: boolean };
  /** Resolved secret-bearing model; the pipeline encrypts it in its own table. */
  composeRelease?: ComposeRelease;
  /** Docker container name or PM2 process name. */
  runtimeId: string;
  port: number | null;
  healthPath: string;
  /**
   * 0.16.1: 'running' = no port probe, the container only has to stay up;
   * 0.16.3: 'command' = `healthCommand` must exit 0 inside it (local docker builder).
   */
  healthCheck?: 'running' | 'command' | 'http-strict' | 'tcp';
  healthCommand?: string;
  /** Resolved image digest the runtime is actually running (for exact rollback). */
  imageDigest?: string;
  /** Replica count the deploy actually achieved (primary included). The
   * proxy renders this — never the desired count — so a replica that failed
   * to start does not linger as a dead round-robin backend. */
  replicas?: number;
}

/** A runtime backend (Docker / PM2). Implementations live in ./builders. */
export interface Builder {
  buildAndRun(ctx: BuildContext, previous?: DeployRuntime): Promise<DeployRuntime>;
  isHealthy(runtime: DeployRuntime, timeoutMs?: number, directGraceMs?: number, log?: (line: string) => void, options?: { checkpoint?: () => Promise<void> }): Promise<boolean>;
  stop(runtimeId: string, opts?: { graceSeconds?: number }): Promise<void>;
  /**
   * Start a stopped previous generation again (local docker, host-port
   * deploys stop it before the candidate starts). Resolves true when it
   * started anything. Builders that never stop the previous omit it.
   */
  revive?(runtimeId: string): Promise<boolean>;
}
