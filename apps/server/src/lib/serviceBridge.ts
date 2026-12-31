/**
 * Per-service Docker bridge lifecycle.
 *
 * Model B: each NineDeploy-managed service gets its own bridge named
 * `nd-svc-<slug>`. The service container and any databases attached to it
 * live on that bridge. Traefik is `connect`ed to every per-slug bridge so it
 * can still reverse-proxy to every service. Result: a service cannot reach
 * other services over the Docker network — the only way in/out is Traefik.
 *
 * The shared `ninedeploy` bridge remains for Traefik + the probe container
 * + any standalone database that is not yet attached to a service.
 *
 * Every helper here is idempotent: safe to call on every deploy.
 */
import { eq } from 'drizzle-orm';
import { type DB, projects, serviceProjects, services } from '@ninedeploy/db';
import { capture, run } from './exec.js';
// From the leaf module, not from `proxy` — importing them from there
// closes a cycle whose top-level `RESERVED_NETWORKS` evaluation crashed
// the server on boot with a temporal-dead-zone ReferenceError.
import { NETWORK, TRAEFIK_CONTAINER } from '../engine/dockerNames.js';
import { projectBridgeName, projectNetworkKey } from './projectNetwork.js';

const swallow = (): void => undefined;

/**
 * F320: the docker builder's health prober (engine/builders/docker.ts
 * `PROBE_CONTAINER`) joins every runtime bridge and stays there. Like Traefik
 * it is platform plumbing, not a tenant: it must not keep a bridge alive.
 */
const PROBE_CONTAINER = 'ninedeploy-prober';

/** F321: docker's own "this network does not exist" answer (old + new CLI wording). */
const isMissingNetwork = (err: unknown): boolean =>
  /no such network|network \S+ not found/i.test(err instanceof Error ? err.message : String(err));

/** Canonical name for a service's private bridge. */
export const serviceBridgeName = (slug: string): string => `nd-svc-${slug}`;

/**
 * Make sure `nd-svc-<slug>` exists and Traefik is on it. Creates the bridge
 * if missing, then connects Traefik if it is not already a member. No-op when
 * both are true. Errors are surfaced; the deploy must not silently fall back
 * to a shared mesh (that would defeat the isolation).
 */
export async function ensureServiceBridge(slug: string, log: (line: string) => void): Promise<string> {
  const name = serviceBridgeName(slug);
  const list = await capture('docker', ['network', 'ls', '--filter', `name=^${name}$`, '--format', '{{.Name}}']);
  if (!list.includes(name)) {
    log(`creating per-service bridge ${name}`);
    await run('docker', ['network', 'create', name], {}, log);
  }
  // Traefik may be down during the first deploy of an instance; in that case
  // `inspect` fails and we treat it as "not connected yet". The next Traefik
  // startup (or next service deploy) will pick it up via `reapTraefikNetworks`.
  const traefikState = await capture('docker', [
    'inspect', TRAEFIK_CONTAINER,
    '--format', '{{json .NetworkSettings.Networks}}',
  ]).catch(() => '');
  if (traefikState && !traefikState.includes(`"${name}"`)) {
    log(`attaching traefik to ${name}`);
    await run('docker', ['network', 'connect', name, TRAEFIK_CONTAINER], {}, log);
  }
  return name;
}

/**
 * Connect a running container to a per-slug bridge. Idempotent. No-op when
 * already connected.
 */
export async function connectContainerToServiceBridge(
  container: string,
  slug: string,
  log: (line: string) => void,
): Promise<void> {
  const name = serviceBridgeName(slug);
  const state = await capture('docker', [
    'inspect', container, '--format', '{{json .NetworkSettings.Networks}}',
  ]).catch(() => '');
  if (state && state.includes(`"${name}"`)) return;
  log(`connecting ${container} to ${name}`);
  await run('docker', ['network', 'connect', name, container], {}, log);
}

/**
 * Re-attach Traefik to every existing per-slug bridge. Called on Traefik
 * (re)start so a Traefik restart does not silently lose routing to services
 * that joined the per-slug mesh while the previous instance was down.
 */
export async function reapTraefikNetworks(log: (line: string) => void): Promise<void> {
  // Per-slug bridges (`nd-svc-*`) plus compose project defaults
  // (`ndcmp-<slug>_default`) — both must survive a Traefik restart.
  //
  // Docker's `--filter name=<value>` is a SUBSTRING match, not a regex:
  // the `^` and `$` anchors are literal characters. `name=^nd-svc-` would
  // only match a network whose name literally contains the string `^nd-svc-`
  // (none in practice), so the filter silently returned zero bridges and
  // Traefik was never re-attached after a restart. Strip the anchors and
  // match the real bridge shapes NineDeploy creates.
  // ── 0.16 T7 swarm ── and each Swarm service's attachable overlay
  // (`nd-swarm-<slug>`), or its routes 502 after a Traefik restart.
  const nameFilters = ['nd-svc-', 'ndcmp-', 'nd-swarm-'];
  // ── end 0.16 T7 ──
  const bridges: string[] = [];
  for (const filter of nameFilters) {
    const ls = await capture('docker', [
      'network', 'ls', '--filter', `name=${filter}`, '--format', '{{.Name}}',
    ]).catch(() => '');
    bridges.push(...ls.split('\n').map((s) => s.trim()).filter(Boolean));
  }
  for (const name of bridges) {
    const state = await capture('docker', [
      'inspect', TRAEFIK_CONTAINER,
      '--format', '{{json .NetworkSettings.Networks}}',
    ]).catch(() => '');
    if (state && !state.includes(`"${name}"`)) {
      log(`re-attaching traefik to ${name}`);
      await run('docker', ['network', 'connect', name, TRAEFIK_CONTAINER], {}, log).catch(() => undefined);
    }
  }
}

/**
 * Attach Traefik to a compose project's default network
 * (`ndcmp-<slug>_default`) so the dynamic config can target the stack's main
 * container by name. Idempotent; safe on every deploy. Tolerates a missing
 * Traefik (first-boot reaping attaches later).
 */
export async function connectTraefikToComposeNetwork(slug: string, log: (line: string) => void): Promise<void> {
  const name = `ndcmp-${slug}_default`;
  const state = await capture('docker', [
    'inspect', TRAEFIK_CONTAINER,
    '--format', '{{json .NetworkSettings.Networks}}',
  ]).catch(() => '');
  if (!state || state.includes(`"${name}"`)) return;
  log(`attaching traefik to ${name}`);
  await run('docker', ['network', 'connect', name, TRAEFIK_CONTAINER], {}, log);
}

/**
 * Remove the per-slug bridge if it has no non-Traefik endpoints. Disconnects
 * Traefik first (required to remove a network with active members), then
 * inspects the bridge. Safe to call when the bridge is already gone.
 */
export async function removeServiceBridgeIfEmpty(slug: string, log: (line: string) => void): Promise<void> {
  const name = serviceBridgeName(slug);
  // Traefik must be off the bridge before we can `network rm` it. Tolerate
  // the case where Traefik is not connected to this bridge.
  await run('docker', ['network', 'disconnect', name, TRAEFIK_CONTAINER], {}, swallow).catch(() => undefined);
  // Count non-Traefik endpoints; if zero, the bridge is reapable.
  const members = await capture('docker', [
    'network', 'inspect', name, '--format', '{{range .Containers}}{{.Name}} {{end}}',
  ]).catch(() => '');
  const hasNonTraefik = members
    .split(/\s+/)
    .filter(Boolean)
    .some((c) => c !== TRAEFIK_CONTAINER && c !== PROBE_CONTAINER);
  if (hasNonTraefik) {
    // Reconnect Traefik (we just disconnected) and leave the bridge in place.
    await run('docker', ['network', 'connect', name, TRAEFIK_CONTAINER], {}, swallow).catch(() => undefined);
    return;
  }
  // F320: the prober is an active endpoint too; `network rm` refuses while it
  // is attached. It rejoins on demand at the next sibling healthcheck.
  await run('docker', ['network', 'disconnect', name, PROBE_CONTAINER], {}, swallow).catch(() => undefined);
  try {
    await run('docker', ['network', 'rm', name], {}, log);
    log(`removed per-service bridge ${name}`);
  } catch (err) {
    // Re-attach Traefik even on failure so we do not leave routing half-broken.
    await run('docker', ['network', 'connect', name, TRAEFIK_CONTAINER], {}, swallow).catch(() => undefined);
    throw err;
  }
}

/**
 * Networks the panel and probe container live on. After Model B, only the
 * shared `ninedeploy` mesh and any per-slug bridge that the probe needs
 * should be returned. Today the probe stays on `ninedeploy`; callers that
 * need to also attach it to a per-slug bridge for cross-network health
 * probes can call `connectContainerToServiceBridge` directly.
 */
export const RESERVED_NETWORKS = [NETWORK] as const;

/**
 * r240: the IPv4 subnets of a project's local service bridges: the source
 * networks an egress SNAT rule has to match. Remote-node services are skipped
 * (their traffic never leaves through this host), as are bridges that do not
 * exist yet (a never-deployed service). X4: a project with its private network
 * on names its own bridge too — its services carry a second address there, and
 * a daemon without gateway priorities sends their outbound traffic from it.
 */
export async function projectBridgeCidrs(db: DB, projectId: number): Promise<string[]> {
  const rows = await db
    .select({ slug: services.slug, serverId: services.serverId })
    .from(serviceProjects)
    .innerJoin(services, eq(services.id, serviceProjects.serviceId))
    .where(eq(serviceProjects.projectId, projectId));
  const cidrs: string[] = [];
  for (const row of rows) {
    if (row.serverId != null) continue;
    cidrs.push(...(await subnetsOf(serviceBridgeName(row.slug))));
  }
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { id: true, slug: true, privateNetwork: true, networkById: true } });
  if (project?.privateNetwork) cidrs.push(...(await subnetsOf(projectBridgeName(projectNetworkKey(project)))));
  return cidrs;
}

/** A bridge's IPv4 subnets; none when no deploy has made it yet. */
async function subnetsOf(name: string): Promise<string[]> {
  try {
    const out = await capture('docker', ['network', 'inspect', name, '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}']);
    return out.split(/\s+/).filter((subnet) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(subnet));
  } catch (err) {
    // Bridge not created yet. F321: any other failure must surface — the
    // egress driver persists this list as the rule set it applied.
    if (!isMissingNetwork(err)) throw err;
    return [];
  }
}

