import { ne } from 'drizzle-orm';
import { and, eq, or, projects, serviceProjects, serviceTargets, services, type DB } from '@ninedeploy/db';
import { capabilityRefusal } from './agentCapabilities.js';
import { agentOp } from './agentClient.js';
import { projectBridgeName, projectNetworkKey } from './projectNetwork.js';
import type { NodeNetworkCaller } from './nodeServiceBridge.js';

/**
 * X4: a project's private network on a node — `lib/projectNetwork.ts`'s
 * remote twin.
 *
 * A service of a project with **Private network** on joins, on the panel
 * host, the project's own bridge under an alias that is its slug. On a node
 * the agent starts the container (`docker.runSpec`), so the join travels in
 * the request: each project's bridge is made on the node first, and every
 * container of the generation — the primary, a plain replica, the ordered
 * capacity, a fan-out target on another node — carries
 * `{ network, alias }` in its `extraNetworks` and is joined between its
 * creation and its start, as on the panel host. The node's proxy never joins
 * it: it reaches the service over the service's own bridge.
 *
 * Nothing here fails a deployment. A node whose agent cannot join a container
 * under a name (`docker.networkAlias`, agents 0.24.0 and newer) would refuse
 * the request, so it is sent nothing: the service starts as it is, the
 * project's other services cannot reach it by name from that node, and the
 * log says to update the agent. A bridge the node cannot make — Docker's
 * address pools all given out — is left out the same way, and the other
 * projects' are joined.
 */

/** One bridge a service's containers join on a node before they start, and the name they answer on it. */
export interface NodeProjectJoin {
  network: string;
  alias: string;
}

/** What a refusal names: the feature an agent without `docker.networkAlias` cannot give. */
export const NODE_PROJECT_NETWORK_FEATURE = 'join a service to its project\'s private network under its own name';
const NOT_JOINED = 'the project\'s other services cannot reach it by name from this node';

/** Docker's "it is already so" answer to a second `network create`. */
const alreadyDone = (lines: readonly string[]): boolean => lines.some((line) => /already exists/i.test(line));

const tail = (lines: readonly string[]): string => lines.join(' ').replace(/\s+/g, ' ').trim().slice(-300);

/**
 * Make every project's bridge on the node and say how the service's containers
 * join them. Asked first: whether the agent can join under a name of the
 * panel's choosing. Idempotent: a bridge that is there is silent.
 */
export async function nodeProjectJoins(
  agent: NodeNetworkCaller,
  projectKeys: readonly string[],
  alias: string,
  opts: { label: string; sealed: boolean },
  log: (line: string) => void,
): Promise<NodeProjectJoin[]> {
  if (projectKeys.length === 0) return [];
  const refusal = await capabilityRefusal(agent, opts.label, opts.sealed, { cap: 'docker.networkAlias', feature: NODE_PROJECT_NETWORK_FEATURE, sealedRequired: true })
    .catch((err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }));
  if (refusal) {
    log(`⚠ ${opts.label}: the service is not joined to its project's private network — ${NOT_JOINED}. ${refusal.message}`);
    return [];
  }
  const joins: NodeProjectJoin[] = [];
  for (const projectKey of projectKeys) {
    const name = projectBridgeName(projectKey);
    const lines: string[] = [];
    let made = false;
    let failure: string | null = null;
    try {
      const res = await agent('docker.networkCreate', { name, driver: 'bridge' }, (line) => lines.push(line), { tolerateExit: true });
      if (res.exitCode === 0) made = true;
      else if (!alreadyDone(res.lines)) failure = tail(res.lines);
    } catch (err) {
      if (!alreadyDone([err instanceof Error ? err.message : String(err)])) failure = err instanceof Error ? err.message : String(err);
    }
    if (failure !== null) {
      log(
        `⚠ ${opts.label}: the project's bridge ${name} could not be made (${failure}) — ${NOT_JOINED}. ` +
        'Docker\'s default address pools have room for about 30 bridges in all: give the node more address space ' +
        '("/etc/docker/daemon.json" → "default-address-pools", then restart Docker), or remove networks the node no longer needs, and deploy the service again.',
      );
      continue;
    }
    if (made) log(`Created the project's bridge ${name} on ${opts.label}`);
    joins.push({ network: name, alias });
  }
  return joins;
}

/**
 * The network keys of the projects whose bridge a node needs: private network on, and
 * a Docker service of the project placed there, as its primary or as a fan-out
 * target. `leaving` is a service on its way off the node, not counted.
 */
export async function nodeProjectsInUse(db: DB, serverId: number, leaving?: number): Promise<Set<string>> {
  const rows = await db
    .select({ id: projects.id, slug: projects.slug, networkById: projects.networkById })
    .from(projects)
    .innerJoin(serviceProjects, eq(serviceProjects.projectId, projects.id))
    .innerJoin(services, eq(services.id, serviceProjects.serviceId))
    .leftJoin(serviceTargets, eq(serviceTargets.serviceId, services.id))
    .where(and(
      eq(projects.privateNetwork, true),
      eq(services.type, 'docker'),
      or(eq(services.serverId, serverId), eq(serviceTargets.serverId, serverId)),
      leaving === undefined ? undefined : ne(services.id, leaving),
    ));
  return new Set(rows.map(projectNetworkKey));
}

/**
 * Take each project's bridge off a node the service no longer runs on — after
 * a delete, a move away, or a fan-out target removal. A container still on it
 * keeps it, and so does another service of the project placed on the node: its
 * containers may be stopped, and Docker lets a bridge go that only stopped
 * containers need — they could not start again. Best effort and never throwing:
 * the service is already gone from the node, and a bridge that stays costs one
 * slice of the node's address space.
 */
export async function removeNodeProjectBridges(
  db: DB,
  serverId: number,
  projectKeys: readonly string[],
  log: (line: string) => void,
  leaving: number,
  agent: NodeNetworkCaller = (op, params, sink, options) => agentOp(db, serverId, op, params, sink, options),
): Promise<void> {
  if (projectKeys.length === 0) return;
  const note = (text: string) => log(`node #${serverId}: ${text}`);
  let needed: Set<string>;
  try {
    needed = await nodeProjectsInUse(db, serverId, leaving);
  } catch (err) {
    note(`the project bridges stay: could not read which services need them: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const projectKey of projectKeys) {
    const name = projectBridgeName(projectKey);
    if (needed.has(projectKey)) {
      note(`the project's bridge ${name} stays: another service of the project is on this node`);
      continue;
    }
    try {
      const removed = await agent('docker.networkRm', { name }, () => undefined, { tolerateExit: true });
      if (removed.exitCode === 0) note(`removed the project's bridge ${name}`);
      else if (!/not found/i.test(removed.lines.join(' '))) note(`the project's bridge ${name} stays: ${tail(removed.lines)}`);
    } catch (err) {
      note(`could not remove the project's bridge ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
