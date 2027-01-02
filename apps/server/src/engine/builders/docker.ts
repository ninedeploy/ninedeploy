import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import type { BuildContext, Builder } from '../types.js';
import type { BuildConfig, ServicePortMapping, ServiceRuntimeOptions } from '@ninedeploy/db';
import { runtimeOptionArgs } from '../../lib/runtimeOptionArgs.js';
import { dockerLabelKeyProblem, dockerLabelValue, formatPortMapping, type NinedeployManifest } from '@ninedeploy/schemas';
import { generateNixpacksToml } from '../../lib/ninedeployToNixpacks.js';
import { buildEnv, capture, run, sleep } from '../../lib/exec.js';
import { composeScalar, dotenvValue } from './compose.js';
import { ensureDockerImage, pullDockerImage } from '../../lib/dockerPull.js';
import { NETWORK } from '../proxy.js';
import { MAX_REPLICAS, deploymentLabels, replicaNames } from '../dockerNames.js';
import { connectContainerToServiceBridge, ensureServiceBridge } from '../../lib/serviceBridge.js';
import { joinProjectNetworks } from '../../lib/projectNetwork.js';
import { joinProjectOverlays } from '../../lib/projectOverlay.js';
import { buildWithBuildKit } from './buildkit.js';
import { buildStaticSite } from './staticSite.js';
import { buildProbeUrl, safeProbePath } from '../../lib/probeUrl.js';
import { CONTAINER_HTTP_PROBE } from '../../lib/containerProbe.js';
import { writeSecretFile, type SecretFile } from '../../lib/secretFile.js';
import { pullableReleaseRef } from '../fanout.js';
import { BUILDPACK_BUILDERS, isBuildpackPack, type BuildpackPack } from '../../lib/buildPacks.js';
import { repoRelative, resolveInRepo } from '../../lib/repoPath.js';
import { acquireRegistryLock, registryLockKey } from '../../lib/registryLock.js';
import { deployAborted } from '../../lib/deployAbort.js';
import { confirmedNodeProbe } from '../../lib/nodeProbeReceipt.js';
import { startStoppedGeneration } from '../interruptedRuntime.js';

/**
 * Find a Dockerfile inside a repo when the user kept `baseDir: '/'` and
 * did not set an explicit `dockerfilePath` — the common monorepo shape
 * (`/Dockerfile` for infra, `/apps/api/Dockerfile` for the app). Search is
 * intentionally shallow (top 2 directory levels) so a giant checkout cannot
 * stall the build on a multi-second walk, and the closest Dockerfile to the
 * root wins so a stray tool's build artefact never hijacks the build.
 *
 * Returns the relative path to the Dockerfile (e.g. `apps/api/Dockerfile`)
 * and the relative baseDir (e.g. `apps/api`) it lives in. Both are returned
 * as repo-relative POSIX paths for direct use with `docker build -f`.
 */
export function findDockerfileInRepo(
  workDir: string,
  log: (line: string) => void,
): { dockerfilePath: string; baseDir: string } | null {
  const MAX_DEPTH = 2;
  const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', '.cache', 'vendor', '.venv']);
  let best: { rel: string; depth: number; dirRel: string } | null = null;

  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (best && best.depth <= depth) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    // Check for Dockerfile at this level first — the shallowest hit wins.
    for (const e of entries) {
      if (e.isFile() && (e.name === 'Dockerfile' || e.name === 'dockerfile')) {
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (!best || depth < best.depth) {
          best = { rel, depth, dirRel: relDir };
        }
        return;
      }
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.name.startsWith('.')) continue;
      const childRel = relDir ? `${relDir}/${e.name}` : e.name;
      walk(path.join(absDir, e.name), childRel, depth + 1);
    }
  };

  walk(workDir, '', 0);
  if (!best) return null;
  // `best` is captured by the closure but TypeScript narrows it back to
  // `never` once `walk` returns because the inner reassignments live in a
  // separate function scope. Re-bind through a local for type-safe access.
  const found: { rel: string; depth: number; dirRel: string } = best;
  // The Dockerfile itself is always in its directory — baseDir is that dir.
  const baseDir = found.dirRel;
  log(`📁 Auto-detected Dockerfile at ${found.rel} (depth ${found.depth})`);
  return { dockerfilePath: found.rel, baseDir: baseDir || '.' };
}

/**
 * r666: the `docker build -f` operand for a Dockerfile build.
 *
 * The Settings field reads the Dockerfile path relative to the base
 * directory, and the existence check (`hasDockerfile`) always looked there —
 * but the build passed `-f` relative to the repository ROOT (docker resolves
 * `-f` against its cwd, the checkout). With `baseDir: apps/web` and the
 * default `Dockerfile` the check found `apps/web/Dockerfile` and the build
 * then failed on a repo without a root Dockerfile (or built the root one).
 *
 * Upgrade-safe resolution: a repo-root-relative file that exists keeps
 * winning, so every service that built before builds the SAME file now
 * (`baseDir` + a root Dockerfile, `baseDir` + a root-relative
 * `apps/web/Dockerfile`, and `baseDir` unset, where both readings agree);
 * only when it does not exist is the base-directory one used — the case that
 * could never build. Both candidates go through the symlink-refusing
 * `resolveInRepo`.
 */
export function resolveBuildDockerfile(
  workDir: string,
  baseDir: string | undefined,
  dockerfilePath: string,
  log: (line: string) => void = () => undefined,
): string {
  const rootRelative = repoRelative(workDir, dockerfilePath);
  const underBase = resolveInRepo(workDir, baseDir, dockerfilePath);
  const baseRelative = path.relative(path.resolve(workDir), underBase).split(path.sep).join('/') || '.';
  if (baseRelative === rootRelative) return rootRelative;
  if (existsSync(resolveInRepo(workDir, dockerfilePath))) {
    if (existsSync(underBase)) {
      log(
        `Both ${rootRelative} and ${baseRelative} exist — building ${rootRelative} (the path from the repository root), as earlier releases did. ` +
          `To build ${baseRelative} instead, set the build pack to "dockerfile" and the Dockerfile path to "${baseRelative}".`,
      );
    }
    return rootRelative;
  }
  return existsSync(underBase) ? baseRelative : rootRelative;
}

const swallow = () => {};
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const PROBE_IMAGE = 'busybox:1.36';
const PROBE_CONTAINER = 'ninedeploy-prober';
const DEPLOY_HEARTBEAT_MS = 20_000;
const DEFAULT_NIXPACKS_PORT = 3000;

/** Valid docker --restart values: the fixed policies plus on-failure:N. */
const RE_RESTART = /^(no|always|unless-stopped|on-failure(?::\d{1,3})?)$/;
const safeRestartPolicy = (raw: string | undefined): string =>
  raw && RE_RESTART.test(raw) ? raw : 'unless-stopped';

const validPort = (raw: string | undefined): number | null => {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
};

let probeContainerReady = false;
let probeContainerInit: Promise<void> | null = null;

/** Keep one tiny network probe container instead of creating one per retry. */
async function ensureProbeContainer(log: (line: string) => void): Promise<void> {
  if (probeContainerReady) return;
  if (probeContainerInit) return probeContainerInit;
  probeContainerInit = (async () => {
    // F972: every docker call on the sibling-probe path is bounded (see
    // PROBE_SETUP_TIMEOUT_MS); a timeout fails this attempt and isHealthy retries.
    const state = await capture('docker', [
      'inspect', PROBE_CONTAINER,
      '--format', '{{.State.Running}}|{{json .NetworkSettings.Networks}}',
    ], { timeoutMs: DOCKER_READ_TIMEOUT_MS }).catch(() => '');
    if (!state) {
      await ensureDockerImage(PROBE_IMAGE, log);
      await run('docker', [
        'run', '-d', '--name', PROBE_CONTAINER, '--restart', 'unless-stopped',
        '--network', NETWORK, PROBE_IMAGE, 'sh', '-c', 'while :; do sleep 3600; done',
      ], { timeoutMs: PROBE_SETUP_TIMEOUT_MS }, log);
    } else {
      if (!state.startsWith('true|')) await run('docker', ['start', PROBE_CONTAINER], { timeoutMs: PROBE_SETUP_TIMEOUT_MS }, log);
      if (!state.includes(`"${NETWORK}"`)) {
        await run('docker', ['network', 'connect', NETWORK, PROBE_CONTAINER], { timeoutMs: PROBE_SETUP_TIMEOUT_MS }, log).catch(() => undefined);
      }
    }
    probeContainerReady = true;
  })().finally(() => {
    probeContainerInit = null;
  });
  return probeContainerInit;
}

/** All user-defined networks a container is attached to (empty on inspect failure). */
async function containerNetworks(name: string): Promise<string[]> {
  try {
    const raw = await capture('docker', ['inspect', name, '--format', '{{json .NetworkSettings.Networks}}'], { timeoutMs: DOCKER_READ_TIMEOUT_MS });
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown> | null;
    return parsed ? Object.keys(parsed) : [];
  } catch {
    return [];
  }
}

/**
 * Model B puts every runtime on its own `nd-svc-<slug>` bridge, and Docker
 * drops traffic BETWEEN different bridges (DOCKER-ISOLATION chains). The probe
 * container lives on the shared `ninedeploy` mesh, so without joining the
 * runtime's bridge its `nc` times out against every container IP — and any app
 * that binds its port after the direct-probe grace period (first boot, DB
 * migrations) fails its healthcheck while perfectly healthy. Idempotent:
 * networks the prober already sits on are skipped; membership persists across
 * deploys, mirroring how Traefik is attached to every bridge.
 */
async function ensureProbeNetworks(runtimeId: string, log: (line: string) => void): Promise<void> {
  const runtimeNets = await containerNetworks(runtimeId);
  if (runtimeNets.length === 0) return;
  const joined = new Set(await containerNetworks(PROBE_CONTAINER));
  for (const network of runtimeNets) {
    if (joined.has(network)) continue;
    await run('docker', ['network', 'connect', network, PROBE_CONTAINER], { timeoutMs: PROBE_SETUP_TIMEOUT_MS }, log).catch(
      (err: unknown) => log(
        `warning: could not attach ${PROBE_CONTAINER} to ${network}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }
}

/**
 * Write runtime env vars to a private temp file (mode 0600, inside a 0700
 * mkdtemp directory) which docker then loads via its env-file option. Keeping
 * secrets in a file — rather than on the command line — keeps them out of
 * process listings and container inspection; the private directory keeps a
 * local user from pre-planting a symlink at the path (see lib/secretFile.ts).
 */
export function writeEnvFile(env: Record<string, string>): SecretFile | null {
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  // docker --env-file cannot contain physical newlines inside a value. Store
  // them as explicit escape sequences so subsequent lines cannot be parsed as
  // attacker-controlled keys and the convention matches the Compose builder.
  const body = entries.map(([k, v]) => `${k}=${v.replace(/\r\n?|\n/g, '\\n')}`).join('\n');
  return writeSecretFile('nd-env', 'service.env', `${body}\n`);
}

/**
 * r465: true when any resolved env value spans lines (PEM keys, JSON
 * documents). docker's `--env-file` parser cannot carry a physical newline —
 * such services used to receive a literal "\n" and choke on their own
 * credentials. Those services start through the compose bridge below instead,
 * whose dotenv parser decodes the escapes into REAL newlines (the same
 * byte-verified format the compose and remote-compose builders use).
 */
export function hasMultiLineEnv(env: Record<string, string>): boolean {
  return Object.values(env).some((v) => v.includes('\n'));
}

/** The compose-dotenv twin of the runtime env file: quoted, escape-decoded. */
export function writeComposeEnvFile(env: Record<string, string>): SecretFile | null {
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  const body = entries.map(([k, v]) => `${k}=${dotenvValue(v)}`).join('\n');
  return writeSecretFile('nd-env', 'service.compose.env', `${body}\n`);
}

interface RuntimeComposeInput {
  /** Container name — also the compose service key, so the network alias the
   * bridge provides equals the name `docker run` would have given. */
  name: string;
  image: string;
  restart: string;
  /** The service's own `nd-svc-<slug>` bridge, joined as an external network. */
  bridge: string;
  cpuShares: number;
  cpuLimitMilli: number;
  memLimitMb: number;
  dataVolume: string | null;
  dataMount: string | null;
  attachments: Array<{ volumeName: string; containerPath: string; readOnly?: boolean | null }>;
  /** 0.16.3: read-only file binds (absent on older callers). */
  fileMounts?: Array<{ hostPath: string; containerPath: string }>;
  publishedPort: number | null;
  containerPort: number | null;
  dockerSocket: boolean;
  cmd: string[] | null;
  envFile: string | null;
  /** r593: container labels (deployment / service ids) — see dockerNames.ts. */
  labels?: Array<[string, string]>;
  /** 0.16.1 operator container options (see {@link runtimeOptionArgs}). */
  runtimeOptions?: ServiceRuntimeOptions | null;
  /** 0.16.1 extra host ports, TCP/UDP, ranges, optional host IP (see {@link portMappingArgs}). */
  portMappings?: ServicePortMapping[] | null;
}

/**
 * 0.16.1: one `-p` operand per port mapping. The values were range-, overlap-
 * and IP-checked by the `portMappings` schema when they were saved.
 */
export function portMappingArgs(mappings: readonly ServicePortMapping[] | null | undefined): string[] {
  return publishedByContainer(mappings).flatMap((m) => ['-p', formatPortMapping(m)]);
}

/** The mappings the container publishes itself: every one without an allow list (those go through lib/portProxy.ts). */
export function publishedByContainer(mappings: readonly ServicePortMapping[] | null | undefined): ServicePortMapping[] {
  return (mappings ?? []).filter((m) => !m.allowFrom?.length);
}

// 0.16.6: shared with the node agent's docker.runSpec.
export { runtimeOptionArgs } from '../../lib/runtimeOptionArgs.js';

/** The same options as compose service keys, for the compose bridge (r465). */
function runtimeOptionCompose(opts: ServiceRuntimeOptions | null | undefined): string[] {
  if (!opts) return [];
  const out: string[] = [];
  if (opts.shmSizeMb != null) out.push(`    shm_size: ${JSON.stringify(`${opts.shmSizeMb}m`)}`);
  if (opts.init) out.push('    init: true');
  if (opts.ulimitNofile != null) {
    out.push('    ulimits:', '      nofile:', `        soft: ${opts.ulimitNofile}`, `        hard: ${opts.ulimitNofile}`);
  }
  if (opts.capAdd?.length) {
    out.push('    cap_add:');
    for (const cap of opts.capAdd) out.push(`      - ${JSON.stringify(cap)}`);
  }
  if (opts.gpus != null) {
    out.push(
      '    deploy:',
      '      resources:',
      '        reservations:',
      '          devices:',
      '            - driver: "nvidia"',
      `              count: ${opts.gpus === 'all' ? '"all"' : opts.gpus}`,
      '              capabilities: ["gpu"]',
    );
  }
  return out;
}

/**
 * One-service compose file that reproduces the `docker run` invocation line
 * for line (r465). Everything downstream of "container exists" — blue-green
 * naming, health probes, Traefik routing, stop/rm — keys on the container
 * NAME, which this renders identically. Scalars are JSON-quoted: a JSON
 * string is a valid YAML double-quoted scalar, so template-controlled values
 * (image, command items, paths) can never break out of their field.
 */
export function renderRuntimeCompose(input: RuntimeComposeInput): string {
  const svc: string[] = [];
  svc.push(`  ${JSON.stringify(input.name)}:`);
  svc.push(`    image: ${composeScalar(input.image)}`);
  svc.push(`    container_name: ${JSON.stringify(input.name)}`);
  svc.push(`    restart: ${JSON.stringify(input.restart)}`);
  svc.push('    networks:', '      - default');
  const volumes: string[] = [];
  if (input.dataVolume && input.dataMount) volumes.push(`${input.dataVolume}:${input.dataMount}`);
  for (const a of input.attachments) volumes.push(`${a.volumeName}:${a.containerPath}${a.readOnly ? ':ro' : ''}`);
  for (const f of input.fileMounts ?? []) volumes.push(`${f.hostPath}:${f.containerPath}:ro`);
  if (input.dockerSocket) volumes.push('/var/run/docker.sock:/var/run/docker.sock');
  if (volumes.length > 0) {
    svc.push('    volumes:');
    for (const v of volumes) svc.push(`      - ${composeScalar(v)}`);
  }
  const ports = [
    ...(input.publishedPort && input.containerPort ? [`${input.publishedPort}:${input.containerPort}`] : []),
    ...publishedByContainer(input.portMappings).map(formatPortMapping),
  ];
  if (ports.length > 0) {
    svc.push('    ports:');
    for (const p of ports) svc.push(`      - ${JSON.stringify(p)}`);
  }
  if (input.cpuShares > 0) svc.push(`    cpu_shares: ${input.cpuShares}`);
  if (input.cpuLimitMilli > 0) svc.push(`    cpus: ${input.cpuLimitMilli / 1000}`);
  if (input.memLimitMb > 0) {
    svc.push(`    mem_limit: ${JSON.stringify(`${input.memLimitMb}m`)}`);
    // Parity with the `docker run` line (--memory-swap = --memory): without
    // this the compose-run twin of a service could balloon into swap on the
    // same box where the docker-run original could not.
    svc.push(`    memswap_limit: ${JSON.stringify(`${input.memLimitMb}m`)}`);
  }
  if (input.cmd?.length) {
    svc.push('    command:');
    for (const c of input.cmd) svc.push(`      - ${composeScalar(c)}`);
  }
  if (input.envFile) svc.push(`    env_file: ${JSON.stringify(input.envFile)}`);
  if (input.labels?.length) {
    svc.push('    labels:');
    for (const [k, v] of input.labels) svc.push(`      ${JSON.stringify(k)}: ${composeScalar(v)}`);
  }
  svc.push(...runtimeOptionCompose(input.runtimeOptions));

  const out: string[] = ['services:', ...svc];
  out.push('networks:', '  default:', `    name: ${JSON.stringify(input.bridge)}`, '    external: true');
  const namedVolumes = [
    ...(input.dataVolume && input.dataMount ? [input.dataVolume] : []),
    ...input.attachments.map((a) => a.volumeName),
  ];
  if (namedVolumes.length > 0) {
    out.push('volumes:');
    for (const v of new Set(namedVolumes)) out.push(`  ${JSON.stringify(v)}:`, '    external: true');
  }
  return `${out.join('\n')}\n`;
}

/**
 * Nixpacks' CLI has no env-file option: build-time variables travel as
 * repeatable `--env KEY=VALUE` argv. Nixpacks parses on the FIRST `=`, so
 * values may freely contain `=` (base64 secrets), and turns them into
 * `--build-arg`s consumed by an `ARG`/`ENV` pair it emits before the build
 * phases — which is what makes `NEXT_PUBLIC_*` inlining and NIXPACKS_*
 * version pins work during `next build`. Values reuse the runtime env-file's
 * literal `\n` escaping so a multi-line variable behaves identically at
 * build and run time. Note Nixpacks bakes these into the image config as
 * ENV; the runtime env-file overrides with the same values either way.
 */
export function nixpacksEnvArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v.replace(/\r\n?|\n/g, '\\n')}`]);
}

/**
 * 0.16.1: the `--build-arg` argv for a Dockerfile build — the env-var names the
 * service opted in (Service → Settings → Build → Build arguments) with their
 * deploy-time values. Before this, a Dockerfile build received no service env
 * at all, so `ARG NEXT_PUBLIC_API_URL` stayed empty while a Nixpacks build of
 * the same repository saw it.
 *
 * Values travel as argv, like Nixpacks' `--env`, not through the docker CLI's
 * own environment: there a name such as PATH or LD_PRELOAD would steer the
 * panel's docker process itself. lib/exec.ts masks the values wherever the
 * command line is shown. A listed name with no value in the environment is
 * skipped and named; a secret is passed but flagged, because build arguments
 * stay readable in the image history.
 */
export function dockerBuildArgs(
  names: readonly string[] | null | undefined,
  env: Record<string, string>,
  log: (line: string) => void,
  secretKeys: readonly string[] = [],
): string[] {
  return Object.entries(dockerBuildArgValues(names, env, log, secretKeys)).flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]);
}

/** The build arguments a Dockerfile build gets, by name (a node build sends them to `docker.buildWith`). */
export function dockerBuildArgValues(
  names: readonly string[] | null | undefined,
  env: Record<string, string>,
  log: (line: string) => void,
  secretKeys: readonly string[] = [],
): Record<string, string> {
  if (!names || names.length === 0) return {};
  const passed: string[] = [];
  const missing: string[] = [];
  // No prototype: a build argument called `__proto__` is a key like any other.
  const args: Record<string, string> = Object.create(null);
  for (const name of new Set(names)) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    passed.push(name);
    args[name] = value;
  }
  if (passed.length > 0) log(`Build arguments: ${passed.join(', ')}`);
  if (missing.length > 0) {
    log(`⚠ Build argument(s) with no value in the service environment, not passed: ${missing.join(', ')}`);
  }
  const secrets = passed.filter((name) => secretKeys.includes(name));
  if (secrets.length > 0) {
    log(
      `⚠ ${secrets.join(', ')} ${secrets.length === 1 ? 'is a secret' : 'are secrets'}: build arguments stay readable in the image history (docker history). ` +
        'Prefer a BuildKit secret mount for credentials.',
    );
  }
  return args;
}

/** Shared no-op sinks (EPIPE guards / best-effort log drains). */
const swallowLine = (line: string): void => void line;
const swallowErr = (): void => undefined;

/** F870: per-call bound for containerIp's `docker inspect` (a local metadata read). */
const CONTAINER_IP_TIMEOUT_MS = 10_000;

// A service's initial bridge is the route contract, not the alphabetical first
// network. Docker may store that bridge as a name or an immutable network ID;
// its legacy "default" mode names the built-in "bridge" endpoint. Do not fall
// back to a database/private network when the primary endpoint is detached.
const PRIMARY_NETWORK_IP_FORMAT = '{{$mode := .HostConfig.NetworkMode}}{{if eq $mode "default"}}{{$mode = "bridge"}}{{end}}' +
  '{{range $name, $net := .NetworkSettings.Networks}}{{if or (eq $name $mode) (eq $net.NetworkID $mode)}}{{$net.IPAddress}}{{end}}{{end}}';

/** F871/F936/F937: the same bound for the other local reads on the deploy and
 * health path (`docker inspect`, `docker logs --tail`). capture()/run() default
 * to 30 minutes, so one call on a wedged daemon outlived isHealthy's deadline. */
const DOCKER_READ_TIMEOUT_MS = 10_000;

/** F972: sibling-probe daemon mutations (`docker start` / `run -d` of the local
 * busybox prober, `docker network connect`) wire veth, iptables and DNS and can
 * take seconds on a busy host, so they get 3x a read. Unbounded, one of them on
 * a wedged daemon held isHealthy (and the deploy) 30 minutes past its deadline. */
const PROBE_SETUP_TIMEOUT_MS = 30_000;

/** F972: Bound the CLI-to-daemon exec create/start/attach separately from the
 * probe's deadline inside the container. */
const PROBE_EXEC_TIMEOUT_MS = 10_000;

/** Probe the same HTTP endpoint from the runtime's bridge when the panel
 * cannot reach container IPs (Docker Desktop). An open TCP socket alone is
 * not readiness: applications commonly listen while migrations still return
 * 502/503. Read only the status line and do not follow redirects. */
async function probeSiblingHttp(ip: string, port: number, healthPath: string): Promise<void> {
  let status: number | undefined;
  await run('docker', [
    'exec', PROBE_CONTAINER, 'sh', '-c',
    `address="$2"; port="$3"; host="$address:$port"; ${CONTAINER_HTTP_PROBE}`,
    'probe', healthPath, ip, String(port),
  ], { timeoutMs: PROBE_EXEC_TIMEOUT_MS }, (line) => {
    const match = /^HTTP\/1\.[01] (\d{3})(?:\s|$)/.exec(line);
    if (match && status === undefined) status = Number(match[1]);
  });
  // Keep the ordinary HTTP mode's existing acceptance of 4xx (for apps that
  // require authentication); http-strict still requires 2xx/3xx.
  if (status === undefined || status < 200 || status >= 500) {
    throw new Error(status === undefined ? 'HTTP readiness received no valid HTTP response' : `HTTP readiness received status ${status}`);
  }
}

/**
 * Resolve a container's primary-network IPv4 address, or null when that
 * endpoint is unavailable or the container is not running. The host can route
 * to bridge-network IPs
 * directly, which lets us healthcheck a container WITHOUT publishing any host
 * port — so blue-green never fights over `127.0.0.1:<port>` and rollback probes
 * always resolve the current address fresh from the runtime id.
 */
export async function containerIp(name: string): Promise<string | null> {
  try {
    // F870: bounded — capture()'s 30-minute default would let one inspect on a
    // wedged daemon outlive isHealthy's whole deadline (and leave a 30-minute
    // child behind every dashboard poll). Past the bound it reads "not running".
    const out = await capture('docker', [
      'inspect', name,
      '--format', `{{.State.Status}}|${PRIMARY_NETWORK_IP_FORMAT}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}`,
    ], { timeoutMs: CONTAINER_IP_TIMEOUT_MS });
    const [status, ip, health] = out.trim().split('|');
    return status === 'running' && ip && isIP(ip) === 4 && !ip.startsWith('127.') && ip !== '0.0.0.0' &&
      (health === undefined || health === 'none' || health === 'healthy') ? ip : null;
  } catch {
    return null;
  }
}

type DockerContainerState = {
  Status?: string;
  ExitCode?: number;
  OOMKilled?: boolean;
  Error?: string;
};

/** Keep runtime diagnostics useful without echoing common credential shapes. */
export function sanitiseRuntimeLogs(raw: string): string {
  return raw
    .replace(/:\/\/([^:\s/@]+):([^@\s/]+)@/g, '://$1:[REDACTED]@')
    .replace(
      /((?:["']?)(?:password|passwd|token|secret|api[_-]?key)(?:["']?)\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi,
      '$1[REDACTED]',
    )
    .split('\n')
    .slice(-30)
    .join('\n')
    .slice(-8_000);
}

/** Inspect and log why a container is not reachable. Returns its state. */
/** 0.16.1 `healthCheck: running`: consecutive 1 s samples the container must hold `running` without a restart. */
export const RUNNING_STABLE_SAMPLES = 10;

/**
 * The healthcheck of a service with no port to probe (UDP game servers,
 * VoIP, workers): the container must reach `running` and stay there, with an
 * unchanged restart count, for {@link RUNNING_STABLE_SAMPLES} samples. A
 * crash on boot under `--restart unless-stopped` shows up as `restarting` or
 * a new restart count and starts the count again; an exit fails at once.
 */
export async function holdsRunning(runtimeId: string, timeoutMs: number, log: (line: string) => void): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  let restarts: string | null = null;
  while (Date.now() < deadline && !deployAborted()) {
    let status = '';
    let count = '';
    try {
      const raw = await capture('docker', ['inspect', runtimeId, '--format', '{{.State.Status}} {{.RestartCount}}'], { timeoutMs: Math.min(DOCKER_READ_TIMEOUT_MS, Math.max(1, deadline - Date.now())) });
      [status = '', count = ''] = raw.trim().split(/\s+/);
    } catch {
      /* still being created */
    }
    if (Date.now() >= deadline || deployAborted()) break;
    if (status === 'exited' || status === 'dead') {
      await logContainerDiagnostic(runtimeId, log);
      return false;
    }
    if (status === 'running' && (restarts === null || count === restarts)) stable += 1;
    else stable = 0;
    restarts = status === 'running' ? count : null;
    if (stable >= RUNNING_STABLE_SAMPLES) return true;
    await sleep(1000);
  }
  await logContainerDiagnostic(runtimeId, log);
  return false;
}

/** 0.16.3: a service's custom labels in a stable order; anything a save would refuse is dropped. */
export function userDockerLabels(labels: Record<string, string> | null | undefined): Array<[string, string]> {
  return Object.entries(labels ?? {})
    .filter(([k, v]) => dockerLabelKeyProblem(k) === null && dockerLabelValue.safeParse(v).success)
    .sort(([a], [b]) => a.localeCompare(b));
}

/** 0.16.3 `healthCheck: command`: seconds between attempts, and the most one attempt may take. */
export const COMMAND_HEALTH_INTERVAL_MS = 2_000;
export const COMMAND_HEALTH_ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * The 'command' healthcheck: `sh -c <command>` inside the container until it
 * exits 0. The container exiting fails at once, like the other checks; a
 * failing attempt's output is logged when it changes, so a typo shows up in
 * the deploy log instead of only as a timeout.
 */
export async function commandSucceeds(runtimeId: string, command: string, timeoutMs: number, log: (line: string) => void): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let lastFailure = '';
  while (Date.now() < deadline && !deployAborted()) {
    let status = '';
    try {
      status = (await capture('docker', ['inspect', runtimeId, '--format', '{{.State.Status}}'], { timeoutMs: Math.min(DOCKER_READ_TIMEOUT_MS, Math.max(1, deadline - Date.now())) })).trim();
    } catch {
      /* still being created */
    }
    if (Date.now() >= deadline || deployAborted()) break;
    if (status === 'exited' || status === 'dead') {
      await logContainerDiagnostic(runtimeId, log);
      return false;
    }
    if (status === 'running') {
      try {
        await capture('docker', ['exec', runtimeId, 'sh', '-c', command], { timeoutMs: Math.min(COMMAND_HEALTH_ATTEMPT_TIMEOUT_MS, Math.max(1, deadline - Date.now())) });
        if (Date.now() >= deadline || deployAborted()) break;
        log('Healthcheck command exited 0');
        return true;
      } catch (err) {
        const failure = (err instanceof Error ? err.message : String(err)).split('\n').slice(0, 3).join(' ').slice(0, 300);
        if (failure !== lastFailure) log(`Healthcheck command failed: ${failure}`);
        lastFailure = failure;
      }
    }
    await sleep(COMMAND_HEALTH_INTERVAL_MS);
  }
  await logContainerDiagnostic(runtimeId, log);
  return false;
}

async function logContainerDiagnostic(name: string, log: (line: string) => void): Promise<DockerContainerState | null> {
  try {
    // F936: bounded — past it the diagnostic is skipped (null), never the deploy held.
    const state = JSON.parse((await capture('docker', ['inspect', name, '--format', '{{json .State}}'], { timeoutMs: DOCKER_READ_TIMEOUT_MS })).trim()) as DockerContainerState;
    log(`container ${name} is ${state.Status ?? 'unavailable'} (exit ${state.ExitCode ?? 'unknown'}${state.OOMKilled ? ', OOM-killed' : ''})`);
    if (state.Error) log(`container runtime error: ${state.Error}`);
    try {
      // `capture` returns stdout only and `docker logs` exits 0, so anything the
      // app wrote to stderr used to vanish here — exactly the output a crashed
      // boot explains itself with. Stream both streams through run's sink.
      let tail = '';
      await run('docker', ['logs', '--tail', '30', name], { timeoutMs: DOCKER_READ_TIMEOUT_MS }, (line) => {
        tail += `${line}\n`;
      });
      const cleaned = sanitiseRuntimeLogs(tail);
      if (cleaned.trim()) log(`Recent container logs:\n${cleaned}`);
    } catch {
      /* the state line is still actionable when logs cannot be read */
    }
    return state;
  } catch {
    return null;
  }
}

/** TCP ports declared by the image/container metadata (for safe port recovery). */
export async function containerExposedTcpPorts(name: string): Promise<number[]> {
  try {
    const raw = await capture('docker', [
      'inspect', name,
      '--format', '{{json .Config.ExposedPorts}}',
    ], { timeoutMs: DOCKER_READ_TIMEOUT_MS }); // F972
    const exposed = JSON.parse(raw.trim()) as Record<string, unknown> | null;
    if (!exposed) return [];
    return [...new Set(
      Object.keys(exposed)
        .map((key) => /^(\d+)\/tcp$/.exec(key)?.[1])
        .filter((port): port is string => !!port)
        .map(Number)
        .filter((port) => port >= 1 && port <= 65535),
    )].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/**
 * Build a source dir into a Docker image with Nixpacks — the buildpack path
 * for repos that ship no Dockerfile (e.g. a plain Next.js app). install/build/
 * start commands from the build config override Nixpacks' own detection, so
 * `npm ci` / `npm run build` / `npm start` style customizations work the same
 * way they do on Dokploy/Coolify. The service's resolved environment is
 * injected into the build too (`nixpacksEnvArgs`) — without it, `NEXT_PUBLIC_*`
 * and version pins like `NIXPACKS_NODE_VERSION` from the panel would only
 * exist at runtime and never reach `next build`.
 */
/**
 * r520: why the `railpack` build pack cannot run on THIS installation, or null.
 *
 * install.sh provisions the Railpack CLI on a bare-metal host, but the panel's
 * container image (Dockerfile) ships Nixpacks only — a container install
 * accepted `buildPack: railpack`, cloned the repository and then failed
 * mid-build on a missing binary. The container case is known without probing,
 * so it is also refused where the build pack is SAVED
 * ({@link railpackRefusedForInstall}); the probe covers a bare-metal host whose
 * install predates Railpack.
 *
 * r582: the image now ships the same pinned CLI as install.sh, so a container
 * is no longer a reason on its own (only an image WITHOUT the CLI is). What
 * neither install provided is the BuildKit daemon `railpack build` connects
 * to: it reads BUILDKIT_HOST and exits "BUILDKIT_HOST environment variable is
 * not set" without it — and buildEnv() never passed it on, so every railpack
 * build failed after the checkout on every install. The operator points
 * BUILDKIT_HOST at a BuildKit daemon in the panel's environment; until then
 * the pack is refused with that fix named, at save and at deploy time.
 */
export const RAILPACK_CONTAINER_REASON =
  'The railpack build pack is not available on this installation: this NineDeploy container image has no Railpack CLI (the official image bundles it since 0.10.38). ' +
  'Run the official image, or switch the build pack to auto, nixpacks or dockerfile (Service → Settings → Build) and redeploy.';
const RAILPACK_MISSING_REASON =
  'Railpack CLI is unavailable. Re-run the NineDeploy installer to provision it, or switch the build pack.';
export const RAILPACK_BUILDKIT_REASON =
  'The railpack build pack needs a BuildKit daemon, and BUILDKIT_HOST is not set for the panel. ' +
  'Start one (docker run -d --name buildkit --restart unless-stopped --privileged moby/buildkit), set BUILDKIT_HOST=docker-container://buildkit ' +
  "in the panel's environment (the install directory's .env on bare metal, the container's environment for a docker install) and restart the panel — " +
  'or switch the build pack to auto, nixpacks or dockerfile (Service → Settings → Build).';

const buildkitHostSet = (value: string | undefined) => !!value?.trim();

/** Save-time half of r520/r582: refuse railpack where it cannot build. */
export function railpackRefusedForInstall(buildkitHost: string | undefined = process.env['BUILDKIT_HOST']): string | null {
  return buildkitHostSet(buildkitHost) ? null : RAILPACK_BUILDKIT_REASON;
}

/** Deploy-time half of r520/r582: probe the CLI (and BuildKit address) before anything is cloned or built. */
export async function railpackUnavailableReason(
  inContainer = existsSync('/.dockerenv'),
  buildkitHost: string | undefined = process.env['BUILDKIT_HOST'],
): Promise<string | null> {
  try {
    await capture('railpack', ['--version']);
  } catch {
    return inContainer ? RAILPACK_CONTAINER_REASON : RAILPACK_MISSING_REASON;
  }
  return buildkitHostSet(buildkitHost) ? null : RAILPACK_BUILDKIT_REASON;
}

/**
 * Railpack source build (buildPack: 'railpack'). Railpack auto-detects the
 * stack and builds via its own BuildKit connection — NineDeploy passes the
 * image name and the runtime env; custom install/build commands are NOT
 * forwarded (railpack's plan handles them itself, and NineDeploy does not
 * translate nixpacks conventions onto railpack's config format).
 */
async function buildWithRailpack(
  target: string,
  baseDir: string,
  workDir: string,
  env: Record<string, string>,
  log: (line: string) => void,
): Promise<void> {
  const unavailable = await railpackUnavailableReason();
  if (unavailable) throw new Error(unavailable);

  const envArgs: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    envArgs.push('--env', `${key}=${value}`);
  }

  log(`⚡ railpack CLI build: ${baseDir} …`);
  await run(
    'railpack',
    ['build', baseDir, '--name', target, ...envArgs],
    { cwd: workDir, heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Building ${target} with Railpack` },
    log,
  );
}

/**
 * G4.4: Cloud Native Buildpacks through the `pack` CLI — the `paketo` and
 * `heroku` build packs. Each builder image is pinned by digest, the way the
 * Nixpacks and Railpack CLIs are pinned by checksum; moving to a newer
 * builder is a code change. Paketo's base builder is amd64 only, Heroku's is
 * multi-arch.
 *
 * Builds run on the panel host only (nodes refuse with BUILDPACKS_NODE_REASON,
 * lib/buildPacks.ts). The service env reaches the build through a 0600
 * `--env-file`, never argv: `ps` on the host would otherwise list every
 * secret. Unlike Nixpacks, buildpacks do not write build env into the image
 * config (Paketo and Heroku only keep the `BP_*` / build-time values their
 * buildpacks choose to export).
 */
export const PACK_CONTAINER_REASON =
  'The paketo and heroku build packs need the pack CLI, and this NineDeploy container image has none. ' +
  'Run an image built with it, or switch the build pack to auto, nixpacks, railpack or dockerfile (Service → Settings → Build) and redeploy.';
const PACK_MISSING_REASON =
  'The pack CLI (Cloud Native Buildpacks) is unavailable. Re-run the NineDeploy installer to provision it, or switch the build pack.';

/** Deploy-time check: why `pack` cannot run here, or null. */
export async function packUnavailableReason(
  inContainer = existsSync('/.dockerenv'),
  pack: string | null | undefined = null,
  arch: string = process.arch,
): Promise<string | null> {
  // Paketo's base builder has no arm64 image; pack would fail mid-pull.
  if (pack === 'paketo' && buildpacksPlatform(arch) !== 'linux/amd64') return PAKETO_ARCH_REASON;
  try {
    await capture('pack', ['version']);
    return null;
  } catch {
    return inContainer ? PACK_CONTAINER_REASON : PACK_MISSING_REASON;
  }
}

export const PAKETO_ARCH_REASON =
  'The paketo build pack needs an amd64 panel host (Paketo publishes its base builder for amd64 only). Use the heroku build pack, which also builds on arm64.';

/**
 * The platform `pack build` targets: the panel host's own. Without it pack
 * resolves a multi-arch builder or run image itself, and on Docker's
 * containerd image store (the default since Docker 29) it then fails with
 * "failed to fetch base layers" for the heroku builder.
 */
export function buildpacksPlatform(arch: string = process.arch): string {
  return arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
}

/** `KEY=value` lines for `pack --env-file`; values with a newline cannot be expressed and are skipped with a note. */
export function packEnvFile(env: Record<string, string>, log: (line: string) => void): string {
  const lines: string[] = [];
  const skipped: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (/[\r\n]/.test(value)) skipped.push(key);
    else lines.push(`${key}=${value}`);
  }
  if (skipped.length > 0) log(`⚠ not passed to the buildpacks build (multi-line values): ${skipped.join(', ')}`);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

async function buildWithBuildpacks(
  pack: BuildpackPack,
  target: string,
  baseDir: string,
  workDir: string,
  env: Record<string, string>,
  log: (line: string) => void,
): Promise<void> {
  const unavailable = await packUnavailableReason(undefined, pack);
  if (unavailable) throw new Error(unavailable);
  const builder = BUILDPACK_BUILDERS[pack];
  const envFile = writeSecretFile('nd-pack-env', 'build.env', packEnvFile(env, log));
  try {
    log(`📦 ${pack === 'paketo' ? 'Paketo' : 'Heroku'} buildpacks build: ${baseDir} (builder ${builder.split('@')[0]}) …`);
    let imageStoreFault = false;
    const sink = (line: string) => {
      if (line.includes('failed to fetch base layers')) imageStoreFault = true;
      log(line);
    };
    await run(
      'pack',
      [
        'build', target,
        '--path', path.join(workDir, baseDir),
        '--builder', builder,
        // pack trusts its suggested builders (Paketo, Heroku) by default and
        // then runs ONE container with the Docker socket mounted, in which the
        // repository's own code (install scripts, build hooks) runs: a
        // member's repo would own the host. Untrusted, the build phase runs
        // without the socket; only analyze/export (lifecycle code) get it.
        '--trust-builder=false',
        '--env-file', envFile.path,
        // The builder is digest-pinned, so a cached copy is the same image.
        '--pull-policy', 'if-not-present',
        '--platform', buildpacksPlatform(),
        // pack names its cache volumes after the full image name, tag
        // included, and every deploy is tagged with its commit: one new pair
        // of volumes per deploy, never removed. One pair per service instead.
        ...buildpacksCacheArgs(target),
        '--no-color',
      ],
      { cwd: workDir, heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Building ${target} with buildpacks` },
      sink,
    ).catch((err: unknown) => {
      throw imageStoreFault ? new Error(BUILDPACKS_IMAGE_STORE_REASON) : err;
    });
  } finally {
    envFile.cleanup();
  }
}

/**
 * `--cache` flags for a target `repo:tag`: build and launch volumes named
 * after the repository only. Two flags: in one combined string pack names
 * only the last cache and gives the other its tag-based default name.
 */
export function buildpacksCacheArgs(target: string): string[] {
  const [build, launch] = buildpacksCacheVolumes(target);
  return ['--cache', `type=build;format=volume;name=${build}`, '--cache', `type=launch;format=volume;name=${launch}`];
}

function buildpacksCacheVolumes(target: string): [string, string] {
  const repo = target.replace(/:[^:/]*$/, '').replace(/[^A-Za-z0-9_.-]/g, '_');
  return [`nd-pack-${repo}-build`, `nd-pack-${repo}-launch`];
}

/** Remove a service's buildpacks cache volumes; a missing one is fine. */
export async function removeBuildpacksCache(target: string): Promise<void> {
  for (const volume of buildpacksCacheVolumes(target)) {
    await capture('docker', ['volume', 'rm', volume], { timeoutMs: DOCKER_READ_TIMEOUT_MS }).catch(() => undefined);
  }
}

/**
 * Buildpacks and Docker's containerd image store (the default for new
 * installs since Docker 29) do not work together for every builder: the
 * export fails with "failed to fetch base layers". Seen with the heroku
 * builder whenever the build has env (paketo/spring-boot#586). There is no
 * pack-side fix yet; the host's Docker has to use the classic store.
 */
export const BUILDPACKS_IMAGE_STORE_REASON =
  "The buildpacks build failed with 'failed to fetch base layers': a known incompatibility between buildpacks and Docker's containerd image store, " +
  'the default for new Docker 29 installs. Turn the containerd image store off on the panel host ' +
  '("features": {"containerd-snapshotter": false} in /etc/docker/daemon.json, then restart Docker; images are pulled again) — ' +
  'or use the paketo build pack, or another build pack.';

/**
 * r274: first line of every nixpacks.toml the builder generates. The file is
 * written into the REUSED working dir and nothing removed it, so the next
 * deploy read it as "repo already ships a nixpacks.toml — keeping it" and
 * every later manifest runtime/phases change was ignored. The marker tells
 * our own file (regenerated each deploy) from one the repository commits
 * (which still wins).
 */
export const GENERATED_NIXPACKS_MARKER =
  '# Generated by NineDeploy from .ninedeploy runtime/phases on every deploy — commit your own nixpacks.toml to take over.';

async function isGeneratedNixpacksToml(workDir: string, tomlPath: string): Promise<boolean> {
  try {
    if (readFileSync(tomlPath, 'utf8').startsWith(GENERATED_NIXPACKS_MARKER)) return true;
  } catch {
    return false;
  }
  // r274: files generated before the marker existed carry no marker. The
  // checkout itself is the arbiter: a nixpacks.toml the repository does not
  // TRACK can only be one an earlier deploy wrote. `git ls-files` prints the
  // path for a tracked file and nothing for an untracked one; a non-git
  // working dir (it throws) keeps the file, as before.
  try {
    const rel = path.relative(path.resolve(workDir), tomlPath).split(path.sep).join('/');
    return (await capture('git', ['ls-files', '--', rel], { cwd: workDir, timeoutMs: 15_000 })).trim() === '';
  } catch {
    return false;
  }
}

async function buildWithNixpacks(
  target: string,
  baseDir: string,
  buildConfig: BuildConfig | undefined,
  workDir: string,
  log: (line: string) => void,
  manifest?: NinedeployManifest,
  env: Record<string, string> = {},
): Promise<void> {
  // `runtime` and `phases` cannot be expressed as CLI flags — they become a
  // `nixpacks.toml` written next to the source. docs/NINEDEPLOY_MANIFEST.md
  // §6.1 has described this since the manifest shipped, but the generator was
  // never called: every `runtime`/`phases` block was validated and then
  // silently dropped.
  const generated = manifest ? generateNixpacksToml(manifest) : undefined;
  for (const w of generated?.warnings ?? []) log(`⚠ .ninedeploy nixpacks: ${w}`);
  const toml = generated?.toml;
  if (toml) {
    // `baseDir` here is REPO-RELATIVE (it is the operand handed to the
    // nixpacks CLI, which runs with cwd=workDir). Writing to it directly
    // would land the file next to the server process, not in the checkout —
    // re-anchor through `resolveInRepo`, which also refuses a path that
    // escapes the repository.
    const tomlPath = resolveInRepo(workDir, baseDir, 'nixpacks.toml');
    if (existsSync(tomlPath) && !(await isGeneratedNixpacksToml(workDir, tomlPath))) {
      // A hand-written nixpacks.toml in the repo is a deliberate, more
      // specific choice than the manifest — leave it alone and say so, rather
      // than overwriting a file the author committed.
      log('📋 .ninedeploy: repo already ships a nixpacks.toml — keeping it, manifest runtime/phases ignored');
    } else {
      writeFileSync(tomlPath, `${GENERATED_NIXPACKS_MARKER}\n${toml}`, 'utf8');
      const lineCount = toml.split('\n').length;
      log(`📋 .ninedeploy: generated nixpacks.toml from runtime/phases (${lineCount} lines)`);
    }
  } else {
    // r274: the working dir is reused across deploys, and an untracked file
    // survives the checkout. A manifest that no longer carries runtime/phases
    // (or no manifest at all) must not keep building with the stale file we
    // generated last time. Best-effort: a baseDir resolveInRepo refuses has
    // nothing of ours to remove.
    try {
      const tomlPath = resolveInRepo(workDir, baseDir, 'nixpacks.toml');
      if (existsSync(tomlPath) && (await isGeneratedNixpacksToml(workDir, tomlPath))) {
        rmSync(tomlPath, { force: true });
        log('📋 .ninedeploy: removed the nixpacks.toml generated by an earlier deploy');
      }
    } catch {
      /* nothing of ours to clean up */
    }
  }

  let hasCli = false;
  try {
    await capture('nixpacks', ['--version']);
    hasCli = true;
  } catch {
    hasCli = false;
  }

  const customArgs: string[] = [];
  if (buildConfig?.installCmd) customArgs.push('--install-cmd', buildConfig.installCmd);
  if (buildConfig?.buildCmd) customArgs.push('--build-cmd', buildConfig.buildCmd);
  if (buildConfig?.startCmd) customArgs.push('--start-cmd', buildConfig.startCmd);

  if (hasCli) {
    const envArgs = nixpacksEnvArgs(env);
    if (envArgs.length > 0) {
      log(`Injecting ${envArgs.length / 2} environment variable(s) into the Nixpacks build (values are never logged)`);
    }
    const args = ['build', baseDir, '--name', target, ...customArgs, ...envArgs];
    log(`⚡ nixpacks CLI build: ${baseDir} …`);
    await run(
      'nixpacks',
      args,
      { cwd: workDir, heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Building ${target} with Nixpacks` },
      log,
    );
  } else {
    throw new Error(
      'Nixpacks CLI is unavailable. Re-run the NineDeploy installer to provision the checksum-verified source build tool.',
    );
  }
}

// ── 0.16 T4 build placement: the build half ──
/**
 * The source-build half of {@link dockerBuilder}'s `buildAndRun`, moved out
 * unchanged (multi-node T4) so build placement can build on the panel host
 * and ship the image to the host that runs the service (design §6.3). Builds
 * `target` with the service's pack (static, Railpack, Nixpacks, a Dockerfile,
 * BuildKit) and says which pack produced it, for the port rules of the run.
 */
export async function buildSourceImage(
  ctx: BuildContext,
  target: string,
): Promise<{ builtWithNixpacks: boolean; builtStatic: boolean }> {
  const { service, buildConfig, workDir, commitSha, env, imageDigest, log } = ctx;
  let builtWithNixpacks = false;
  let builtStatic = false;
  // r520: set by every build pack that produces the image ITSELF (static,
  // railpack). The Dockerfile / Nixpacks dispatch below runs only when no
  // pack did — railpack used to fall through to a plain `docker build` that
  // failed on the Dockerfile-less repo railpack exists for, or silently
  // replaced the railpack image when the repo happened to ship one.
  let builtByPack = false;
  // Both fields are user-supplied and use a leading slash to mean "repo
  // root". `path.resolve` would read that as the FILESYSTEM root, so
  // `baseDir: "/etc"` used to make the host's /etc the build context —
  // re-anchor and containment-check them instead (lib/repoPath.ts).
  const pack = buildConfig?.buildPack ?? 'auto';
  // 'auto' resolves per-repo: an existing Dockerfile wins, otherwise fall
  // through to Nixpacks so Dockerfile-less repos (plain Next.js etc.) build
  // without any repo-side changes.
  //
  // Monorepo handling: when the user kept the defaults (`baseDir: '/'`,
  // no `dockerfilePath`), the previous logic only checked the repo root
  // and silently dropped to Nixpacks for repos whose Dockerfile lives in
  // a subdir. Auto-discover a Dockerfile up to 2 levels deep so private
  // monorepos "just work" without forcing the user to learn the fields.
  let baseDir = repoRelative(workDir, buildConfig?.baseDir);
  let dockerfile = resolveBuildDockerfile(workDir, buildConfig?.baseDir, buildConfig?.dockerfilePath || 'Dockerfile', log); // r666
  const explicitDockerfilePath = !!buildConfig?.dockerfilePath?.trim();
  const hasDockerfile = existsSync(resolveInRepo(workDir, buildConfig?.baseDir, buildConfig?.dockerfilePath || 'Dockerfile'));
  let useNixpacks = pack === 'nixpacks' || (pack === 'auto' && !hasDockerfile);
  if (pack === 'static') {
    // Static build pack: host-executed build commands, then the output
    // dir ships inside nginx:alpine. The runtime/health/routing phases
    // below run unchanged — only the build differs.
    await buildStaticSite(
      { workDir, baseDir: path.join(workDir, baseDir), buildConfig, env, log },
      target,
    );
    builtStatic = true;
    builtByPack = true;
  } else if (pack === 'railpack') {
    // Railpack auto-detects the stack and builds via its own BuildKit
    // connection — no host install/build commands run for it, so the
    // dispatch order places it before the nixpacks/Dockerfile checks.
    await buildWithRailpack(target, baseDir, workDir, env, log);
    builtByPack = true;
  } else if (isBuildpackPack(pack)) {
    // G4.4: Cloud Native Buildpacks detect and build the app themselves.
    await buildWithBuildpacks(pack, target, baseDir, workDir, env, log);
    builtByPack = true;
  } else if (pack === 'auto' && !hasDockerfile && !explicitDockerfilePath) {
    // Only auto-discover when the user did not already pin a path. A
    // pinned `dockerfilePath` is a deliberate choice and overrides.
    const discovered = findDockerfileInRepo(workDir, log);
    if (discovered) {
      baseDir = discovered.baseDir;
      dockerfile = discovered.dockerfilePath;
      useNixpacks = false;
    }
  }
  // The static and railpack packs already built their own image above —
  // the Dockerfile / Nixpacks strategies below apply to everything else.
  if (!builtByPack) {
    log(`Building image ${target} …`);
    if (useNixpacks) {
      builtWithNixpacks = true;
      await buildWithNixpacks(target, baseDir, buildConfig, workDir, log, ctx.manifest, env);
    } else {
      // Sprint 4 G-01 PR-B: when the `engine.use_buildkit` config flag
      // is on (default off), route the Dockerfile build through the
      // BuildKit driver so the build can consult / populate the
      // `IBuildCache` registered on the kernel. The legacy
      // `docker build` path stays the default until an operator
      // opts in, because the BuildKit invocation is incompatible
      // with hosts that ship the legacy builder only.
      const buildArgs = dockerBuildArgs(buildConfig?.buildArgs, env, log, ctx.buildSecretKeys);
      // 0.16.2: stop at a named stage of a multi-stage Dockerfile.
      const buildTarget = buildConfig?.buildTarget ?? null;
      if (buildTarget) log(`Building stage "${buildTarget}" of ${dockerfile}`);
      if (ctx.useBuildKit) {
        const result = await buildWithBuildKit({
          workDir,
          dockerfilePath: dockerfile,
          baseDir,
          target,
          commitSha,
          lastBuildDigest: imageDigest,
          serviceId: service.id,
          cache: ctx.buildCache,
          onCacheEvent: ctx.onBuildCacheEvent,
          buildArgs,
          buildTarget,
          log,
        });
        log(`BuildKit finished: ${result.imageDigest}${result.cacheHit ? ' (cache hit)' : ''}`);
      } else {
        await run(
          'docker',
          ['build', '-t', target, '-f', dockerfile, ...buildArgs, ...(buildTarget ? ['--target', buildTarget] : []), baseDir],
          {
            cwd: workDir,
            env: { DOCKER_BUILDKIT: '1' },
            heartbeatMs: DEPLOY_HEARTBEAT_MS,
            heartbeatLabel: `Building Docker image ${target}`,
          },
          log,
        );
      }
    }
  }
  return { builtWithNixpacks, builtStatic };
}
// ── end 0.16 T4 ──

/** Docker builder: BuildKit image build + container run/stop via the docker CLI. */
export const dockerBuilder: Builder = {
  async buildAndRun(ctx, previous) {
    const { service, buildConfig, deploymentId, commitSha, env, imageDigest, registryAuth, log } = ctx;
    const name = `${service.slug}-${deploymentId}`;
    void previous;

    // Private registry: docker login (password via stdin, never argv) before
    // pulling, logout afterwards so the credential never lingers.
    const server = registryAuth?.server ?? '';
    let loggedIn = false;
    // r230: hold this registry's credential store for the whole login →
    // pull/build → logout window (see lib/registryLock.ts).
    const releaseRegistry = registryAuth ? await acquireRegistryLock(registryLockKey(null, server)) : null;
    try {
    if (registryAuth) {
      const loginArgs = ['login', '--username', registryAuth.username, '--password-stdin'];
      if (server) loginArgs.push(server);
      log(`Authenticating to registry ${server || '(default)'} …`);
      const { spawn } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => {
        // Isolated env (same allowlist as every other exec) so host secrets
        // like the master key never leak into the login child.
        const child = spawn('docker', loginArgs, { env: buildEnv() });
        const swallow = swallowErr; // child gone / EPIPE on stdin
        child.stdin.on('error', swallow);
        child.stdin.write(`${registryAuth.password}\n`);
        child.stdin.end();
        // A registry that accepts TCP then stalls must not hang the pipeline
        // (and with it this registry's lock — every later deploy queues
        // behind it). Every other subprocess here is bounded by lib/exec's
        // 30-minute timeout; this hand-rolled spawn had none.
        const LOGIN_TIMEOUT_MS = 120_000;
        let settled = false;
        const finish = (err: Error | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) {
            child.kill('SIGKILL');
            reject(err);
          } else {
            resolve();
          }
        };
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          finish(new Error(`docker login timed out after ${LOGIN_TIMEOUT_MS / 1000}s (registry ${server || '(default)'} unreachable or stalling)`));
        }, LOGIN_TIMEOUT_MS);
        child.on('exit', (code) => (code === 0 ? finish(null) : finish(new Error(`docker login failed with exit code ${code}`))));
        child.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      });
      loggedIn = true;
    }
    } catch (err) {
      releaseRegistry?.();
      throw err;
    }

    // Determine the image to run: a pre-built image (template/one-click) or build from source.
    let target: string;
    let builtWithNixpacks = false;
    let builtStatic = false;
    let resolvedPort: number | null = service.port ?? validPort(env.PORT);
    try {
    // ── 0.16 T4 prebuilt image ──
    // Built on a build server and shipped to the panel host (design §6.2,
    // §6.3 step 5): run it as shipped — no pull, no build. Unset for every
    // service that builds where it runs, so they take the branches below.
    if (ctx.prebuiltImage) {
      target = ctx.prebuiltImage.tag;
      builtWithNixpacks = ctx.prebuiltImage.builtWithNixpacks === true;
      builtStatic = ctx.prebuiltImage.builtStatic === true;
      log(`Running recorded image ${target} without pulling or building …`);
    } else
    // ── end 0.16 T4 ──
    if (service.image) {
      // On rollback, pin the exact image by digest instead of the mutable
      // tag. r397: a stored imageDigest on OLD rows is the LOCAL image id —
      // `docker pull sha256:<id>` resolves to docker.io/library/sha256 and
      // always fails, after which rollback fell back to the local copy that
      // autoPrune may have removed after a week. Resolve the id to its
      // pullable repo digest while the local image still exists; rows written
      // since r397 already store the repo digest directly.
      target = await pullableReleaseRef(service.image, imageDigest ?? '');
      if (imageDigest) log(`Rollback pin ${imageDigest.slice(0, 24)}… → ${target}`);
      log(`Pulling image ${target} …`);
      try {
        await pullDockerImage(target, log);
      } catch (pullErr) {
        // A failed pull is only tolerable when the image exists locally
        // (local-only images). Otherwise a stale tag must NOT silently deploy
        // old code — and a missing image can never start anyway.
        let local = false;
        try {
          // F988: bounded; a timeout reads as "not local" and rethrows the pull error.
          await capture('docker', ['image', 'inspect', target, '--format', '{{.Id}}'], { timeoutMs: DOCKER_READ_TIMEOUT_MS });
          local = true;
        } catch {
          local = false;
        }
        if (!local) throw pullErr;
        log(`pull failed, using local image ${target} (${pullErr instanceof Error ? pullErr.message : String(pullErr)})`);
      }
    } else {
      target = `ninedeploy/${service.slug}:${commitSha.slice(0, 7) || 'latest'}`;
      // 0.16 T4: the build itself is buildSourceImage (a pure move), shared
      // with build placement's panel-host builds.
      ({ builtWithNixpacks, builtStatic } = await buildSourceImage(ctx, target));
    }

    // One canonical internal port drives the process, healthcheck and Traefik.
    // Explicit service configuration wins, followed by an existing PORT env.
    // Nixpacks apps follow the buildpack $PORT convention, so Dockerfile-less
    // source deploys get a deterministic 3000 default instead of completing
    // with a null port and therefore no Traefik route.
    if (!resolvedPort && builtWithNixpacks) {
      resolvedPort = DEFAULT_NIXPACKS_PORT;
      log(`No container port configured; using Nixpacks default ${resolvedPort}/tcp for runtime, healthcheck and Traefik`);
    }
    if (builtWithNixpacks && env.PORT === undefined) env.PORT = String(resolvedPort);
    // Static images listen on nginx's port 80 — no build-time PORT convention
    // applies, so the default is fixed rather than adopted from the env.
    if (builtStatic && !resolvedPort) {
      resolvedPort = 80;
      log(`Static image: using container port 80/tcp for runtime, healthcheck and Traefik`);
    }

    // Dockerfile/image deploys often declare exactly one EXPOSE port. Adopt it
    // automatically while leaving ambiguous multi-port images for the user to
    // select explicitly in Service → Network.
    if (!resolvedPort) {
      const exposedPorts = await containerExposedTcpPorts(target);
      if (exposedPorts.length === 1) {
        resolvedPort = exposedPorts[0]!;
        log(`Detected container port ${resolvedPort}/tcp from image metadata`);
      }
    }
    // Backward compatibility for direct-port-only services created before the
    // internal-port field was exposed in the UI.
    resolvedPort ??= service.publishedPort ?? null;
    } finally {
      if (loggedIn) {
        const logoutArgs = ['logout', ...(server ? [server] : [])];
        try {
          await run('docker', logoutArgs, {}, swallowLine);
        } catch {
          /* best-effort logout */
        }
      }
      releaseRegistry?.();
    }

    // BLUE-GREEN: the previous container is intentionally NOT stopped here. It
    // keeps serving traffic (Traefik still routes to it by name) until the new
    // container passes its healthcheck. The pipeline stops the previous one
    // (finalize) only after success; on failure it stops the NEW container,
    // leaving the old one running — a zero-downtime rollback.

    // EXCEPTION — host-published ports cannot run blue-green: Docker refuses to
    // bind the same host port twice, so EVERY redeploy after the first would
    // die on "port is already allocated" and the service would be stuck on its
    // first version forever. Prepare the stopped candidate first, then stop
    // the previous runtime immediately before candidate start. Preparation
    // failures must not interrupt the still-serving application.
    // It is STOPPED, not removed: a stopped container holds no
    // port, and a candidate that fails its healthcheck (or a cancel) gets the
    // previous one started again by the pipeline (`revive`). Removing it here
    // left the service with no runtime at all and services.runtimeId naming a
    // container that no longer existed — every request a 502 from then on.
    const hostPorts = [
      ...(service.publishedPort ? [String(service.publishedPort)] : []),
      // Allow-listed ones are held by the port proxy, not by this container.
      ...publishedByContainer(service.portMappings).map(formatPortMapping),
    ];
    const portHandoff = hostPorts.length > 0 && !!previous?.runtimeId && previous.runtimeId !== name;
    const stopPreviousForPorts = async () => {
      if (!portHandoff || !previous) return;
      if (deployAborted()) throw new Error('Deployment cancelled before host-port handoff');
      log(
        `Host port${hostPorts.length === 1 ? '' : 's'} ${hostPorts.join(', ')} ${hostPorts.length === 1 ? 'is' : 'are'} published — stopping previous runtime ${previous.runtimeId} before start (sequential deploy, no blue-green; it is started again if this deploy fails)`,
      );
      const grace = buildConfig?.stopGraceSeconds;
      await run('docker', ['stop', '-t', String(typeof grace === 'number' && grace >= 0 ? Math.min(Math.floor(grace), 300) : 5), ...replicaNames(previous.runtimeId, MAX_REPLICAS)], {}, swallowLine)
        .catch(() => undefined); // a missing replica name fails the batch; the rest are stopped
    };

    // A worker/host crash can leave this deployment's candidate container
    // behind before DB finalization. The deployment ID makes the name exact;
    // remove only that retry candidate, never the previous live runtime.
    // The batch also sweeps the candidate's -r2..-rN replicas, which would
    // otherwise linger forever: the next deploy gets a new deployment ID and
    // would never touch them again.
    if (previous?.runtimeId !== name) {
      try {
        await run('docker', ['rm', '-f', ...replicaNames(name, MAX_REPLICAS)], {}, swallowLine);
        log(`Removed interrupted deployment candidate ${name}`);
      } catch {
        // Missing container is the normal first-deploy path.
      }
    }

    // Model B: each service runs on its own `nd-svc-<slug>` bridge. Traefik is
    // attached to it (see `ensureServiceBridge`) so the proxy can still reach
    // the service by name; other services cannot, because they are not on
    // this bridge. The shared `ninedeploy` mesh is no longer a fan-in point
    // for app traffic — only Traefik + the probe container still live there.
    const bridge = await ensureServiceBridge(service.slug, log);
    // ── 0.16 T6 node databases (D4) ──
    // Every attached, running panel-host database joins this bridge before
    // the container starts, so `nd-db-<slug>` resolves from the app. Model B
    // put the service on its bridge only, and nothing but the template
    // reconcile ever connected a database to it. Idempotent; the detach
    // route takes it off again. A failed join is logged, never fatal: the
    // deploy behaves as before rather than failing on an upgrade.
    for (const container of ctx.databaseContainers ?? []) {
      await connectContainerToServiceBridge(container, service.slug, log).catch((err: unknown) =>
        log(`⚠ could not connect database ${container} to ${bridge}: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    // ── end 0.16 T6 ──
    // r465: multi-line env values cannot ride docker's --env-file (they would
    // arrive as a literal "\n"). Such services start through a one-service
    // compose file whose dotenv parser decodes the escapes into REAL
    // newlines — container name, bridge, volumes, limits and lifecycle stay
    // byte-identical to the docker run path.
    const multiLine = hasMultiLineEnv(env);
    const args = ['run', '-d', '--name', name, '--restart', safeRestartPolicy(buildConfig?.restartPolicy), '--network', bridge];
    if (ctx.prebuiltImage) args.push('--pull', 'never');
    // r593: label the generation with its deployment (and service) id so a
    // panel restart mid-deploy can find and remove exactly this candidate at
    // boot. Replicas clone `args`, so they carry the same labels.
    // 0.16.3: then the service's own labels (reserved prefixes are refused
    // at save, so they never shadow the recovery labels).
    const labels: Array<[string, string]> = [['ninedeploy.managed', 'service'], ...deploymentLabels(deploymentId, service.id), ...userDockerLabels(service.dockerLabels)];
    for (const [k, v] of labels) args.push('--label', `${k}=${v}`);
    // NOTE: no `-p` host port is published at all. Public traffic enters
    // exclusively through Traefik, which reaches the container by name over the
    // shared network; healthchecks probe the container's network IP directly
    // (see isHealthy). This keeps blue-green conflict-free — two versions can
    // run side by side without fighting over a host port — and removes the
    // loopback exposure entirely.
    if (service.cpuShares > 0) args.push('--cpu-shares', String(service.cpuShares));
    // Hard CPU cap — unlike --cpu-shares this throttles even without contention.
    if (service.cpuLimitMilli > 0) args.push('--cpus', String(service.cpuLimitMilli / 1000));
    // memory-swap pinned to memory: without it Docker allows swap = 2× the
    // limit, so a "512 MiB" service could really take 512 MiB RAM + 512 MiB
    // swap. A limit means a limit.
    if (service.memLimitMb > 0) args.push('--memory', `${service.memLimitMb}m`, '--memory-swap', `${service.memLimitMb}m`);
    // 0.16.1 operator container options (GPUs, /dev/shm, init, ulimit, caps).
    const optionArgs = runtimeOptionArgs(service.runtimeOptions);
    if (optionArgs.length > 0) {
      log(`Container options: ${optionArgs.join(' ')}`);
      args.push(...optionArgs);
    }
    if (service.volumeMount) args.push('-v', `nd-svc-${service.slug}-data:${service.volumeMount}`);
    // r321: the Volumes tab's attachments. The pipeline loads them into
    // ctx.volumeAttachments and the attach route queues a redeploy for them,
    // but only the compose builder ever read the list — on a docker service
    // an attach "succeeded", redeployed, and mounted nothing. Names and paths
    // are validated by the attachment schema; argv, never a shell. Replicas
    // clone these args, so every replica mounts them too.
    for (const a of ctx.volumeAttachments ?? []) {
      args.push('-v', `${a.volumeName}:${a.containerPath}${a.readOnly ? ':ro' : ''}`);
    }
    // 0.16.3 file mounts: read-only binds of files the pipeline wrote under
    // the data directory. Replicas clone these args too.
    for (const f of ctx.fileMounts ?? []) args.push('-v', `${f.hostPath}:${f.containerPath}:ro`);
    // Direct host port mapping (e.g. 8080:3000) for domain-less external access.
    if (service.publishedPort) {
      const containerPort = resolvedPort ?? service.publishedPort;
      args.push('-p', `${service.publishedPort}:${containerPort}`);
    }
    // 0.16.1 extra host ports (UDP, ranges, a dedicated IP). Stripped from
    // replicas below with the direct port: only the primary may bind them.
    args.push(...portMappingArgs(service.portMappings));
    // Template-only flag (registry is admin-controlled): expose Docker control.
    if (service.dockerSocket) args.push('-v', '/var/run/docker.sock:/var/run/docker.sock');

    const composeEnvFile = multiLine ? writeComposeEnvFile(env) : null;
    const composeSpec = multiLine && composeEnvFile
      ? writeSecretFile(
          'nd-env',
          'runtime-compose.yml',
          renderRuntimeCompose({
            name,
            image: target,
            restart: safeRestartPolicy(buildConfig?.restartPolicy),
            bridge,
            cpuShares: service.cpuShares ?? 0,
            cpuLimitMilli: service.cpuLimitMilli ?? 0,
            memLimitMb: service.memLimitMb ?? 0,
            dataVolume: service.volumeMount ? `nd-svc-${service.slug}-data` : null,
            dataMount: service.volumeMount ?? null,
            attachments: ctx.volumeAttachments ?? [],
            fileMounts: ctx.fileMounts ?? [],
            publishedPort: service.publishedPort ?? null,
            containerPort: service.publishedPort ? (resolvedPort ?? service.publishedPort) : null,
            dockerSocket: service.dockerSocket === true,
            cmd: service.cmd?.length ? service.cmd : null,
            envFile: composeEnvFile.path,
            labels,
            runtimeOptions: service.runtimeOptions,
            portMappings: service.portMappings,
          }),
        )
      : null;
    // Compose declares named volumes as external and refuses to start when one
    // is missing; `docker run -v` auto-creates. Match the run semantics with
    // an idempotent create before up.
    if (composeSpec) {
      const ensureVolumes = new Set<string>([
        ...(service.volumeMount ? [`nd-svc-${service.slug}-data`] : []),
        ...(ctx.volumeAttachments ?? []).map((a) => a.volumeName),
      ]);
      for (const vol of ensureVolumes) {
        await run('docker', ['volume', 'create', vol], {}, swallowLine).catch(() => undefined);
      }
    }

    const envFile = composeSpec ? null : writeEnvFile(env);
    if (envFile) args.push('--env-file', envFile.path);
    // F526: where the image sits in `args` — everything after it is the
    // container's own command, which replica cloning must copy verbatim.
    const imageIndex = args.length;
    if (!composeSpec) {
      args.push(target);
      // Template-defined command (argv after the image) — e.g. minio needs
      // `server /data` because its bare entrypoint just prints help and exits.
      if (service.cmd?.length) args.push(...service.cmd);
    }

    // X4: a service of a project with a private network joins it between its
    // creation and its start, so its first lookup of a sibling's name answers.
    // Nothing changes for a service of no such project: `docker run` as before.
    const projectNetworks = ctx.projectNetworks ?? [];
    const prepared = portHandoff || projectNetworks.length > 0;
    log(`${prepared ? 'Preparing' : 'Starting'} container ${name} …`);
    try {
      if (composeSpec) {
        if (prepared) {
          // Creation validates the candidate while the serving application
          // still owns its ports. No candidate process or healthcheck starts.
          await run('docker', ['compose', '-p', `ndrt-${name}`, '-f', composeSpec.path, 'create', '--no-build', '--pull', 'never'],
            { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Preparing application container ${name}` }, log);
          if (portHandoff) await stopPreviousForPorts();
          await joinProjectNetworks(projectNetworks, name, service.slug, log);
          await joinProjectOverlays(ctx.projectOverlays ?? [], name, service.slug, log);
          log(`Starting prepared container ${name} …`);
        }
        await run(
          'docker',
          ['compose', '-p', `ndrt-${name}`, '-f', composeSpec.path, ...(prepared ? ['start'] : ['up', '-d', '--no-build', ...(ctx.prebuiltImage ? ['--pull', 'never'] : [])])],
          { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Starting application container ${name} (compose bridge: real newlines in env)` },
          log,
        );
      } else {
        if (prepared) {
          await run('docker', ['create', ...args.slice(2)],
            { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Preparing application container ${name}` }, log);
          if (portHandoff) await stopPreviousForPorts();
          await joinProjectNetworks(projectNetworks, name, service.slug, log);
          await joinProjectOverlays(ctx.projectOverlays ?? [], name, service.slug, log);
          log(`Starting prepared container ${name} …`);
        }
        await run(
          'docker',
          prepared ? ['start', name] : args,
          { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Starting application container ${name}` },
          log,
        );
      }
    } catch (err) {
      // F524: `docker run -d` / `compose up` create the container before
      // starting it, so a failed start leaves this deployment's candidate
      // behind — and buildAndRun throwing means the pipeline never learns its
      // runtime id to stop it. Remove exactly the name this deploy owns.
      await run('docker', ['rm', '-f', name], {}, swallowLine).catch(swallowErr);
      throw err;
    } finally {
      envFile?.cleanup();
      composeEnvFile?.cleanup();
      composeSpec?.cleanup();
    }

    // Horizontal replicas: N-1 extra containers of the SAME image/env on the
    // same bridge, started best-effort AFTER the primary (a primary failure
    // must not leave orphans behind). Traefik load-balances across them via
    // the multi-server render + healthCheck in renderDynamicConfig. Replicas
    // are clones of a container that already passed `docker run`; per-replica
    // health gates would 10x the boot time for no real safety.
    // 0.16.10 autoscaling: every container up to the maximum is created, and
    // as many as served before (within the bounds) keep running; the
    // autoscaler starts and stops the rest without a redeploy.
    const autoscale = service.autoscale ?? null;
    const replicaCount = autoscale
      ? Math.max(1, Math.min(autoscale.maxReplicas, MAX_REPLICAS))
      : Math.max(1, Math.min(service.replicas ?? 1, MAX_REPLICAS));
    const servingCount = autoscale
      ? Math.max(autoscale.minReplicas, Math.min(service.runtimeReplicas ?? autoscale.minReplicas, replicaCount))
      : replicaCount;
    // Achieved count starts at 1 (the primary is up) and grows per replica
    // that actually started — the proxy renders THIS, so a replica that
    // failed to start never becomes a dead round-robin backend.
    let achievedReplicas = 1;
    if (replicaCount > 1) {
      // The primary's env files were cleaned up above — replicas need their
      // own. One env file serves every replica; the values are identical.
      const replicaEnvFile = composeSpec ? writeComposeEnvFile(env) : writeEnvFile(env);
      // docker-run path: `args` still carries everything except the primary's
      // name, env-file path and host port publishing; swap the first two per
      // replica and strip the third — only the primary may own the published
      // host port (Docker refuses a second `-p` bind on the same port, so
      // clones inheriting it fail to start and scaling silently collapses to
      // 1). Public traffic reaches replicas over the shared bridge via
      // Traefik. Compose path (r465): render per replica, ports omitted for
      // the same reason, each in its own project so `up` cannot treat the
      // previous replica as an orphan.
      const cloneArgs = (replicaName: string): string[] => {
        const out: string[] = [];
        for (let i = 0; i < args.length; i++) {
          // F526: only a `docker run` option (before the image) — a `-p` in
          // the container command (`memcached -p 11212`) is the app's own.
          if (args[i] === '-p' && i + 1 < imageIndex) {
            i++; // skip the host:container port pair
            continue;
          }
          if (i === 3) out.push(replicaName);
          else if (args[i] === envFile?.path && replicaEnvFile) out.push(replicaEnvFile.path);
          else out.push(args[i]!);
        }
        return out;
      };
      // X4: a replica of a project with a private network is created, joined to
      // the project's bridges under the service's slug, and only then started —
      // as the primary is — so its first lookup of a sibling's name answers, and
      // the name answers every container that serves. A spare one the autoscaler
      // starts later is on them too.
      const joinFirst = projectNetworks.length > 0;
      let replicaComposeSpec: SecretFile | null = null;
      for (let i = 2; i <= replicaCount; i++) {
        const replicaName = `${name}-r${i}`;
        try {
          if (composeSpec && replicaEnvFile) {
            replicaComposeSpec = writeSecretFile(
              'nd-env',
              'runtime-compose.yml',
              renderRuntimeCompose({
                name: replicaName,
                image: target,
                restart: safeRestartPolicy(buildConfig?.restartPolicy),
                bridge,
                cpuShares: service.cpuShares ?? 0,
                cpuLimitMilli: service.cpuLimitMilli ?? 0,
                memLimitMb: service.memLimitMb ?? 0,
                dataVolume: service.volumeMount ? `nd-svc-${service.slug}-data` : null,
                dataMount: service.volumeMount ?? null,
                attachments: ctx.volumeAttachments ?? [],
                publishedPort: null,
                containerPort: null,
                dockerSocket: service.dockerSocket === true,
                cmd: service.cmd?.length ? service.cmd : null,
                envFile: replicaEnvFile.path,
                labels,
                runtimeOptions: service.runtimeOptions,
              }),
            );
            if (joinFirst) {
              await run(
                'docker',
                ['compose', '-p', `ndrt-${replicaName}`, '-f', replicaComposeSpec.path, 'create', '--no-build', ...(ctx.prebuiltImage ? ['--pull', 'never'] : [])],
                { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Preparing replica ${replicaName}` },
                log,
              );
              await joinProjectNetworks(projectNetworks, replicaName, service.slug, log);
              await joinProjectOverlays(ctx.projectOverlays ?? [], replicaName, service.slug, log);
            }
            await run(
              'docker',
              ['compose', '-p', `ndrt-${replicaName}`, '-f', replicaComposeSpec.path, ...(joinFirst ? ['start'] : ['up', '-d', '--no-build', ...(ctx.prebuiltImage ? ['--pull', 'never'] : [])])],
              { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Starting replica ${replicaName}` },
              log,
            );
          } else {
            if (joinFirst) {
              await run(
                'docker',
                ['create', ...cloneArgs(replicaName).slice(2)],
                { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Preparing replica ${replicaName}` },
                log,
              );
              await joinProjectNetworks(projectNetworks, replicaName, service.slug, log);
              await joinProjectOverlays(ctx.projectOverlays ?? [], replicaName, service.slug, log);
            }
            await run(
              'docker',
              joinFirst ? ['start', replicaName] : cloneArgs(replicaName),
              { heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Starting replica ${replicaName}` },
              log,
            );
          }
          achievedReplicas++;
          log(`Replica ${replicaName} started (${i}/${replicaCount})`);
          } catch (err) {
            log(`warning: replica ${replicaName} failed to start — continuing with fewer replicas (${msg(err)})`);
            // F525: the proxy routes `replicaNames(id, achieved)` — the
            // CONTIGUOUS names -r2..-rN. Starting -r(i+1) after -ri failed
            // would route the dead -ri and leave the live one unrouted, so
            // drop the failed candidate and stop at the achieved prefix.
            await run('docker', ['rm', '-f', replicaName], {}, swallowLine).catch(swallowErr);
            break;
          } finally {
            replicaComposeSpec?.cleanup();
            replicaComposeSpec = null;
          }
        }
        replicaEnvFile?.cleanup();
      }
    if (autoscale && achievedReplicas > servingCount) {
      const spare = replicaNames(name, achievedReplicas).slice(servingCount);
      try {
        await run('docker', ['stop', '-t', '5', ...spare], {}, swallowLine);
        log(`Autoscaling: ${servingCount} of ${achievedReplicas} containers serve; ${spare.join(', ')} ${spare.length === 1 ? 'is' : 'are'} ready to start`);
        achievedReplicas = servingCount;
      } catch (err) {
        // All of them run and the proxy routes them all; the autoscaler stops
        // the extra ones at its next look.
        log(`warning: could not stop the spare containers (${msg(err)}); all ${achievedReplicas} serve for now`);
      }
    }

    // Capture the resolved image reference so rollback can later pin this
    // exact image. r397: prefer the REPO digest (`repo@sha256:…`, pullable
    // from any host forever) — `{{.Image}}` is the local config digest,
    // which no registry can pull and autoPrune deletes with the local copy.
    // Locally built images (nixpacks/static, never pushed) have no
    // RepoDigests and keep the local id, whose rollback stays local-only.
    let digest: string | undefined;
    try {
      // F937: bounded — the digest is best-effort and must not hold the deploy.
      const imageId = (await capture('docker', ['inspect', name, '--format', '{{.Image}}'], { timeoutMs: DOCKER_READ_TIMEOUT_MS })).trim() || undefined;
      if (imageId && service.image) {
        const pullable = await pullableReleaseRef(service.image, imageId);
        digest = pullable && pullable !== service.image ? pullable : imageId;
      } else {
        digest = imageId;
      }
    } catch {
      /* non-fatal — digest is best-effort */
    }

    return {
      runtimeId: name,
      port: resolvedPort,
      healthPath: service.healthPath ?? '/',
      ...(service.healthCheck === 'http-strict' || service.healthCheck === 'tcp' ? { healthCheck: service.healthCheck } : {}),
      ...(service.healthCheck === 'running' ? { healthCheck: 'running' as const } : {}),
      ...(service.healthCheck === 'command' && service.healthCommand ? { healthCheck: 'command' as const, healthCommand: service.healthCommand } : {}),
      imageDigest: digest,
      artifactBuild: { builtWithNixpacks, builtStatic },
      replicas: achievedReplicas,
    };
  },

  // 5-minute deadline: first boots (model downloads, DB migrations) are slow.
  async isHealthy(runtime, timeoutMs = 300_000, directGraceMs = 10_000, log: (line: string) => void = () => undefined, options = {}) {
    if (runtime.healthCheck === 'http-strict' || runtime.healthCheck === 'tcp') {
      if (!runtime.port) return false;
      const { probeContainer } = await import('../../lib/containerProbe.js');
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !deployAborted()) {
        await options.checkpoint?.();
        const eligible = await containerIp(runtime.runtimeId);
        await options.checkpoint?.();
        const remaining = deadline - Date.now();
        if (remaining <= 0 || deployAborted()) break;
        if (!eligible) {
          await sleep(Math.min(1000, remaining));
          continue;
        }
        let ready = false;
        try {
          const protocol = runtime.healthCheck === 'tcp' ? 'tcp' : 'http';
          const lines: string[] = [];
          const exitCode = await probeContainer({ name: runtime.runtimeId, port: runtime.port,
            protocol, path: runtime.healthPath }, line => lines.push(line), { timeoutMs: remaining, address: eligible });
          ready = confirmedNodeProbe(lines, exitCode, protocol);
          if (ready && Date.now() < deadline && !deployAborted()) ready = await containerIp(runtime.runtimeId) === eligible;
        } catch { /* retry until the readiness deadline */ }
        await options.checkpoint?.();
        if (Date.now() >= deadline || deployAborted()) break;
        if (ready) return true;
        const waitMs = Math.min(1000, deadline - Date.now());
        if (waitMs > 0) await sleep(waitMs);
      }
      log(`${runtime.runtimeId} did not pass ${runtime.healthCheck} readiness`);
      return false;
    }
    // Sanitised, then assembled structurally — a stored healthPath must not
    // be able to redirect the probe at another host (see lib/probeUrl.ts).
    // 0.16.1: a service with nothing to probe only has to stay up.
    if (runtime.healthCheck === 'running') {
      log(`Healthcheck: container running (no port probe) — waiting for ${runtime.runtimeId} to stay up ${RUNNING_STABLE_SAMPLES}s`);
      return holdsRunning(runtime.runtimeId, timeoutMs, log);
    }
    // 0.16.3: the service's own readiness command, inside the container.
    if (runtime.healthCheck === 'command' && runtime.healthCommand) {
      log(`Healthcheck: running "${runtime.healthCommand}" in ${runtime.runtimeId} until it exits 0`);
      const deadline = Date.now() + timeoutMs;
      const succeeded = await commandSucceeds(runtime.runtimeId, runtime.healthCommand, timeoutMs, log);
      if (!succeeded || !runtime.port) return succeeded;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || deployAborted()) return false;
      log('Healthcheck command succeeded; waiting for the configured application port before routing');
      return dockerBuilder.isHealthy({ ...runtime, healthCheck: 'tcp' }, remaining, 0, log, options);
    }
    const healthPath = safeProbePath(runtime.healthPath);
    const deadline = Date.now() + timeoutMs;
    // Direct host→container-IP probing works on Linux bridges but NOT on
    // Docker Desktop (macOS/Windows), where container IPs are unreachable
    // from the host. After a grace period of failed direct probes, fall back
    // to probing from a throwaway sibling container on the shared network —
    // name-based DNS works everywhere the app itself will be reached.
    const start = Date.now();
    let fallbackPorts: number[] | null = null;
    let restartDiagnosticWritten = false;
    let siblingTopologyLogged = false;
    while (Date.now() < deadline && !deployAborted()) {
      await options.checkpoint?.();
      if (Date.now() >= deadline || deployAborted()) break;
      // Resolve the container's network address fresh on every attempt: null
      // when it is not running (a process that exits right after `docker run -d`
      // must not pass), and always the CURRENT address — which is exactly what
      // makes blue-green and rollback probes correct without persisting ports.
      const ip = await containerIp(runtime.runtimeId);
      await options.checkpoint?.();
      if (Date.now() >= deadline || deployAborted()) break;
      if (!ip) {
        const elapsed = Date.now() - start;
        // A process that has exited cannot recover. A restart loop gets a
        // short grace period for transient dependency startup, then fails with
        // its real logs instead of printing five minutes of TCP probe noise.
        try {
          // F871: bounded — a timeout lands in the catch ("still transitioning").
          const raw = await capture('docker', ['inspect', runtime.runtimeId, '--format', '{{json .State}}'], { timeoutMs: DOCKER_READ_TIMEOUT_MS });
          const state = JSON.parse(raw.trim()) as DockerContainerState;
          const terminal = state.Status === 'exited' || state.Status === 'dead';
          const restartLoop = state.Status === 'restarting' && elapsed >= 30_000;
          if (terminal || restartLoop) {
            await logContainerDiagnostic(runtime.runtimeId, log);
            return false;
          }
          if (state.Status === 'restarting' && !restartDiagnosticWritten) {
            log(`container ${runtime.runtimeId} is restarting; waiting briefly before declaring startup failure`);
            restartDiagnosticWritten = true;
          }
        } catch {
          /* container can still be transitioning into the running state */
        }
        const waitMs = Math.min(1000, deadline - Date.now());
        if (waitMs > 0 && !deployAborted()) await sleep(waitMs);
        continue;
      }
      if (runtime.port) {
        if (Date.now() - start < directGraceMs) {
          // Probe the HTTP endpoint with a short per-attempt timeout so a server
          // that accepts TCP but never responds can't stall the whole deadline.
          let ready = false;
          try {
            const res = await fetch(buildProbeUrl(ip, runtime.port, healthPath), {
              signal: AbortSignal.timeout(Math.max(1, Math.min(3000, deadline - Date.now()))),
              redirect: 'manual',
            });
            // Always drain/cancel the body so the undici connection is released
            // instead of leaking one socket per probe iteration.
            try {
              await res.body?.cancel();
            } catch {
              /* body already consumed */
            }
            ready = res.status >= 200 && res.status < 500;
          } catch {
            /* not up yet — retry until the grace period ends */
          }
          await options.checkpoint?.();
          if (Date.now() >= deadline || deployAborted()) break;
          if (ready) return true;
          const waitMs = Math.min(1000, deadline - Date.now());
          if (waitMs > 0) await sleep(waitMs);
          continue;
        }
        // Change the probe's vantage point, never its HTTP readiness contract.
        // Use the inspected IP (container names can wildcard-resolve) and a
        // raw HTTP request so redirects cannot move the probe to another host.
        let siblingReady = false;
        try {
          await ensureProbeContainer(log);
          // Without this the prober cannot route into the runtime's per-slug
          // bridge at all (inter-bridge traffic is dropped by default), which
          // turned every post-grace healthcheck into 5 minutes of blind nc
          // timeouts against a perfectly healthy container.
          await ensureProbeNetworks(runtime.runtimeId, log);
          await probeSiblingHttp(ip, runtime.port, healthPath);
          siblingReady = true;
        } catch (probeErr) {
          probeContainerReady = false;
          // First failure: show where prober and container actually sit — a
          // prober stranded on the wrong bridge fails as a bare nc exit code.
          if (!siblingTopologyLogged) {
            siblingTopologyLogged = true;
            const runtimeNets = await containerNetworks(runtime.runtimeId);
            const proberNets = await containerNetworks(PROBE_CONTAINER);
            log(`sibling probe: container ${runtime.runtimeId} is on [${runtimeNets.join(', ')}], ${PROBE_CONTAINER} is on [${proberNets.join(', ')}]`);
          }
          // Surface WHY the sibling probe failed — healthcheck debugging
          // otherwise degrades to a bare "did not become ready".
          log(`sibling probe failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`);
        }
        await options.checkpoint?.();
        if (Date.now() >= deadline || deployAborted()) break;
        if (siblingReady) return true;
        // Image deploys commonly advertise their real internal port (for
        // example n8n exposes 5678/tcp). If the stored port is wrong, probe
        // those declared alternatives from the same Docker network. A
        // successful alternative becomes the runtime port and is persisted by
        // the pipeline, so Traefik and future deploys use the repaired value.
        fallbackPorts ??= (await containerExposedTcpPorts(runtime.runtimeId))
          .filter((port) => port !== runtime.port);
        for (const candidate of fallbackPorts) {
          let candidateReady = false;
          try {
            await probeSiblingHttp(ip, candidate, healthPath);
            candidateReady = true;
          } catch {
            /* candidate is not accepting connections yet — retry next loop */
          }
          await options.checkpoint?.();
          if (Date.now() >= deadline || deployAborted()) break;
          if (candidateReady) {
            log(`detected healthy image port ${candidate}/tcp; replacing incorrect configured port ${runtime.port}`);
            runtime.port = candidate;
            return true;
          }
        }
        if (Date.now() >= deadline || deployAborted()) break;
        const waitMs = Math.min(3000, deadline - Date.now());
        if (waitMs > 0) await sleep(waitMs);
      } else {
        // No HTTP port to probe — a live container is the strongest signal available.
        return true;
      }
    }
    await logContainerDiagnostic(runtime.runtimeId, log);
    return false;
  },

  // The generation a host-port deploy stopped (see buildAndRun).
  revive: (runtimeId) => startStoppedGeneration(runtimeId),

  async stop(runtimeId, opts) {
    // F527: 0 is a valid grace (schema min 0) — test for a number, not truthiness.
    const g = opts?.graceSeconds;
    const grace = typeof g === 'number' && g >= 0 ? Math.min(Math.floor(g), 300) : 5;
    // One batched rm covers the generation: the primary plus its `-r2..-rN`
    // replicas (deterministic names — see replicaNames). docker rm -f on a
    // missing name is an error per name but the batch still removes the rest,
    // and single-container services simply have no siblings to remove.
    const targets = replicaNames(runtimeId, MAX_REPLICAS);
    try {
      await run('docker', ['stop', '-t', String(grace), ...targets], {}, swallow);
    } catch {
      /* already gone */
    }
    try {
      await run('docker', ['rm', '-f', ...targets], {}, swallow);
    } catch {
      /* already gone */
    }
  },
};
