import { eq, or, serviceTargets, services, type DB } from '@ninedeploy/db';
import { capabilityRefusal } from './agentCapabilities.js';
import { agentOp } from './agentClient.js';
import { NETWORK } from '../engine/dockerNames.js';
import { serviceBridgeName } from './serviceBridge.js';

/**
 * X4: a node service's own bridge — `lib/serviceBridge.ts`'s remote twin.
 *
 * On the panel host every Docker service has its own bridge (`nd-svc-<slug>`)
 * and cannot reach another one over the Docker network. On a node every
 * container used to start on the node's shared `ninedeploy` network, so one
 * customer's container reached another's by container name. Now the pipeline
 * makes the service's bridge on the node before anything is built; every
 * container of the generation, the ordered capacity and the deploy hooks start
 * on it (only `docker.runSpec` names a network, so a service that needs nothing
 * else takes that op too), and the node's proxy is put on it, as it is on the
 * panel host.
 *
 * Nothing here fails a deployment. A node that cannot make the bridge — an
 * agent without `docker.runSpec`, or Docker's address pools all given out (a
 * default daemon has room for about 30 bridges in all) — keeps the service on
 * the shared network, and the deploy log says so with the remedy: isolation on
 * a node is new, and a deploy that worked must not start failing over it. On
 * the panel host a bridge that cannot be made still fails the deploy, as it
 * always did.
 *
 * Every helper is idempotent, and best effort once the bridge exists.
 */

/** The node's proxy container (`proxy.ensure` on the agent). */
export const NODE_PROXY_CONTAINER = 'ninedeploy-proxy';

/** A typed-op caller bound to one node, allowed to answer a failed op instead of throwing. */
export type NodeNetworkCaller = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
  options?: { tolerateExit?: boolean; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ exitCode: number; lines: string[] }>;

/** What a service's containers start on at a node. */
export interface NodeServiceNetwork {
  /** The service's own bridge, or the node's shared network. */
  network: string;
  /** True on the service's own bridge. */
  isolated: boolean;
}

const BRIDGE_FEATURE = 'start a service on its own bridge';
const NOT_ISOLATED = 'it starts on the node\'s shared network, where it can reach every other service on the node by container name';

/** Docker's "it is already so" answers to a second `network create` or `network connect`. */
const alreadyDone = (lines: readonly string[]): boolean =>
  lines.some((line) => /already exists|already attached|endpoint with name/i.test(line));

/** Nothing to attach: the proxy is not running on the node yet, or the bridge was never made there. */
const nothingToAttach = (lines: readonly string[]): boolean =>
  lines.some((line) => /no such container|no such network|network \S+ not found|is not running/i.test(line));

const tail = (lines: readonly string[]): string => lines.join(' ').replace(/\s+/g, ' ').trim().slice(-300);

/**
 * Make the service's bridge on the node and put the node's proxy on it.
 *
 * Asked first: whether the agent can start a container on a named network.
 * `docker.runEnv`, the op a service that needs nothing else used to take,
 * hardcodes the shared network on the agent; without `docker.runSpec` there is
 * nothing to move, and no bridge is made at all (each one is a slice of the
 * node's address space).
 *
 * Idempotent: an existing bridge is silent, a proxy already on it too. The
 * proxy is attached here, before the service exists, because a container must
 * not start on a bridge the proxy is not on; a proxy that is not running (a
 * node's first deploy) is attached by the next `proxy.ensure`
 * (`reattachNodeProxy`).
 */
export async function ensureNodeServiceBridge(
  agent: NodeNetworkCaller,
  slug: string,
  opts: { label: string; sealed: boolean },
  log: (line: string) => void,
): Promise<NodeServiceNetwork> {
  const name = serviceBridgeName(slug);
  const refusal = await capabilityRefusal(agent, opts.label, opts.sealed, { cap: 'docker.runSpec', feature: BRIDGE_FEATURE, sealedRequired: true })
    .catch((err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }));
  if (refusal) {
    log(`⚠ ${opts.label}: the service's own bridge ${name} is not made — ${NOT_ISOLATED}. ${refusal.message}`);
    return { network: NETWORK, isolated: false };
  }
  const lines: string[] = [];
  let failure: string | null = null;
  try {
    const res = await agent('docker.networkCreate', { name, driver: 'bridge' }, (line) => lines.push(line), { tolerateExit: true });
    if (res.exitCode !== 0) failure = tail(res.lines);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  if (failure !== null && !alreadyDone([...lines, failure])) {
    log(
      `⚠ ${opts.label}: the service's own bridge ${name} could not be made (${failure}) — ${NOT_ISOLATED}. ` +
      'Docker\'s default address pools have room for about 30 bridges in all, and every service on the node has one: ' +
      'give the node more address space ("/etc/docker/daemon.json" → "default-address-pools", then restart Docker), ' +
      'or remove networks the node no longer needs, and deploy the service again.',
    );
    return { network: NETWORK, isolated: false };
  }
  if (failure === null) log(`Created the service's own bridge ${name} on the node; its containers start on it and cannot reach the node's other services`);
  await connectNodeProxy(agent, name, log);
  return { network: name, isolated: true };
}

/**
 * Put the node's proxy on a network. Idempotent; "already attached" and
 * "nothing to attach" are silent. Any other answer goes to the log with what
 * it costs: every service on that network answers 502 until the proxy is on it
 * (the next proxy sync puts it there).
 */
export async function connectNodeProxy(agent: NodeNetworkCaller, network: string, log: (line: string) => void, prefix?: string): Promise<boolean> {
  const lines: string[] = [];
  let failure: string | null = null;
  try {
    const res = await agent('docker.networkConnect', { network, container: NODE_PROXY_CONTAINER }, (line) => lines.push(line), { tolerateExit: true });
    if (res.exitCode !== 0) failure = tail(res.lines);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  if (failure === null) {
    if (prefix) log(`${prefix}${network}`);
    return true;
  }
  if (!alreadyDone([...lines, failure]) && !nothingToAttach([...lines, failure])) {
    log(`⚠ node proxy not attached to ${network}: ${failure} — the services on it answer 502 until the next proxy sync attaches it`);
  }
  return false;
}

/** The networks a service of a node lives on, by its type; none for a service that is not routed by container name. */
function networksOf(row: { slug: string; type: string; orchestrator: string | null }): string[] {
  // A compose project makes its own default network (`ndcmp-<slug>_default`), as on the panel host.
  if (row.type === 'compose') return [`ndcmp-${row.slug}_default`];
  if (row.type === 'docker' && row.orchestrator !== 'swarm') return [serviceBridgeName(row.slug)];
  return [];
}

/**
 * After `proxy.ensure` — which recreates the node's proxy on the shared
 * network alone — put it back on every bridge a service of this node is on:
 * each Docker service's own, and each compose project's default (which used to
 * lose its proxy whenever the static configuration changed). A service that was
 * never deployed on the node has no bridge there; that answer is silent.
 */
export async function reattachNodeProxy(db: DB, serverId: number, agent: NodeNetworkCaller, log: (line: string) => void): Promise<void> {
  let rows: Array<{ slug: string; type: string; orchestrator: string | null }>;
  try {
    rows = await db
      .select({ slug: services.slug, type: services.type, orchestrator: services.orchestrator })
      .from(services)
      .leftJoin(serviceTargets, eq(serviceTargets.serviceId, services.id))
      .where(or(eq(services.serverId, serverId), eq(serviceTargets.serverId, serverId)));
  } catch {
    return;
  }
  for (const network of new Set(rows.flatMap(networksOf))) {
    await connectNodeProxy(agent, network, log, '  node proxy: back on ');
  }
}

/**
 * Take a service's bridge off a node it no longer runs on — after a delete, a
 * move away, or a fan-out target removal. The proxy leaves it first (a network
 * with a member cannot be removed). Best effort and never throwing: the
 * service is already gone from the node, and a bridge that stays — a container
 * is still on it, the node is unreachable — costs one slice of the node's
 * address space, nothing more.
 */
export async function removeNodeServiceBridge(
  db: DB,
  serverId: number,
  slug: string,
  log: (line: string) => void,
  agent: NodeNetworkCaller = (op, params, sink, options) => agentOp(db, serverId, op, params, sink, options),
): Promise<void> {
  const name = serviceBridgeName(slug);
  const note = (text: string) => log(`node #${serverId}: ${text}`);
  try {
    await agent('docker.networkDisconnect', { network: name, container: NODE_PROXY_CONTAINER }, () => undefined, { tolerateExit: true });
    const removed = await agent('docker.networkRm', { name }, () => undefined, { tolerateExit: true });
    if (removed.exitCode === 0) note(`removed the service's own bridge ${name}`);
    else if (!/not found/i.test(removed.lines.join(' '))) note(`the service's own bridge ${name} stays: ${tail(removed.lines)}`);
  } catch (err) {
    note(`could not remove the service's own bridge ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
