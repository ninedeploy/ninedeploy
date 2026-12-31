/**
 * Single source of truth for the NineDeploy-managed Docker namespace.
 *
 * Network and container names NineDeploy owns MUST go through this module —
 * scattered `name.startsWith('nd-svc-')` literals are a refactor trap and the
 * place where the deletion guard story is most likely to drift.
 *
 * Two predicates:
 *   - `isManagedNetwork(name)` — names NineDeploy creates and re-attaches every
 *     service to. Deletion would break the shared mesh and the panel's DNS.
 *   - `isManagedContainer(name)` — reserved legacy prefixes and panel names.
 *     Current app runtimes also need a placement-record ownership check in
 *     the caller; their slug-deploymentId names are not a reserved namespace.
 *
 * Use the typed error `ManagedNamespaceError` for 409s so the audit log and
 * the UI message line up.
 */
import { NETWORK, TRAEFIK_CONTAINER } from '../engine/proxy.js';

/**
 * Networks NineDeploy creates and depends on. Deletion is forbidden.
 * - `ninedeploy`: the shared mesh (Traefik + probe container + any standalone
 *   database that has no service attached yet).
 * - `nd-svc-<slug>`: a per-service private bridge created by
 *   `lib/serviceBridge.ts`. Each managed service runs on exactly one of
 *   these; deleting it would either break Traefik routing (still possible,
 *   Traefik auto-discovers) or break the service's own DB connectivity.
 * - `nd-proj-<project id>_<slug>` / `ndcmp-<slug>_<network>`: see {@link isJoinableManagedNetwork}.
 */
export const MANAGED_NETWORKS: ReadonlySet<string> = new Set([NETWORK]);
const PER_SERVICE_BRIDGE_PREFIX = /^nd-svc-/;
/** 0.16 T7 (security review L3): each Swarm service's encrypted overlay `nd-swarm-<slug>`. */
const SWARM_OVERLAY_PREFIX = /^nd-swarm-/;
/** X4: the overlay a project's Swarm services share (`lib/projectOverlay.ts`). */
const PROJECT_OVERLAY_PREFIX = /^nd-projnet-/;

/** A project's private bridge (`lib/projectNetwork.ts`) and a compose stack's networks. */
const JOINABLE_NETWORK_PREFIX = /^(?:nd-proj-|ndcmp-)/;

/** Container-name prefixes NineDeploy reserves for its own fleet. */
const MANAGED_CONTAINER_PREFIXES: readonly RegExp[] = [
  /^nd-svc-/, // service app containers (engine/builders/docker.ts, modules/databases.ts)
  /^nd-db-/, // database containers (modules/databases.ts, engine/database.ts)
  /^nd-[a-z0-9][a-z0-9-]*_web\.\d+\./, // 0.16 T7: Swarm task containers `nd-<slug>_web.<slot>.<task>` (Swarm owns them)
];

/** Container-name literals that are managed but don't follow a prefix. */
const MANAGED_CONTAINER_LITERALS: ReadonlySet<string> = new Set([
  TRAEFIK_CONTAINER, // 'ninedeploy-traefik'
  NETWORK, // the panel container itself, when NineDeploy is run as a container
]);

/** True when the given Docker network name is owned by NineDeploy. */
export function isManagedNetwork(name: string): boolean {
  if (MANAGED_NETWORKS.has(name)) return true;
  if (PER_SERVICE_BRIDGE_PREFIX.test(name)) return true;
  if (SWARM_OVERLAY_PREFIX.test(name)) return true;
  if (PROJECT_OVERLAY_PREFIX.test(name)) return true;
  return isJoinableManagedNetwork(name);
}

/**
 * A managed network the operator may put a container of their own on: a
 * project's bridge or a compose stack's network. Like every managed network it
 * is never deleted by hand — Docker removes one that only stopped containers
 * need, and those never start again. The Doctor removes one whose project or
 * stack is gone.
 */
export function isJoinableManagedNetwork(name: string): boolean {
  return JOINABLE_NETWORK_PREFIX.test(name);
}

/** Reserved managed name; current runtime ownership also needs placement context. */
export function isManagedContainer(name: string): boolean {
  if (MANAGED_CONTAINER_LITERALS.has(name)) return true;
  return MANAGED_CONTAINER_PREFIXES.some((re) => re.test(name));
}

/**
 * Thrown when a route tries to act on a managed network or container in a way
 * that would break NineDeploy. The route maps it to a 409 with this message.
 */
export class ManagedNamespaceError extends Error {
  readonly kind: 'network' | 'container';
  readonly target: string;
  constructor(kind: 'network' | 'container', target: string, message: string) {
    super(message);
    this.name = 'ManagedNamespaceError';
    this.kind = kind;
    this.target = target;
  }
}
