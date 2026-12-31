import { eq } from 'drizzle-orm';
import { servers, serviceTargets, services, type DB } from '@ninedeploy/db';
import type { DoctorFinding } from '@ninedeploy/schemas';
import { z } from '@oxog/vld';
import { TRAEFIK_CONTAINER } from '../engine/dockerNames.js';
import { agentOp } from './agentClient.js';
import { nodeProjectsInUse } from './nodeProjectNetwork.js';
import { NODE_PROXY_CONTAINER, connectNodeProxy, type NodeNetworkCaller } from './nodeServiceBridge.js';

/**
 * X4: what the Doctor says about a node's Docker networks.
 *
 * Every Docker service on a node has its own bridge, and every private project
 * one more; each takes a block of the daemon's address pools, about 30 in all
 * by default. When none is left a service starts on the shared network, where
 * the node's other services reach it, so a node close to the end is named
 * before that. And a bridge whose service or project left the node while it did
 * not answer stays there and holds its block: it is named, and removed on the
 * operator's word when no container needs it.
 *
 * The agent answers facts (`docker.networkList`, agentOps/networks.ts); the
 * counting and the ownership are decided here.
 */

/** A node that does not answer in this time is left out of the scan; its agent gives each Docker call ten seconds. */
const NODE_WAIT_MS = 12_000;
/** Named when this many blocks or fewer are left (fewer still on a small pool). */
const LOW_BLOCKS = 5;

/** Docker's own local pools (moby `ipamutils`): 31 blocks, the default bridge's among them. */
const DOCKER_POOLS: readonly AddressPool[] = [
  { base: '172.17.0.0/16', size: 16 },
  { base: '172.18.0.0/16', size: 16 },
  { base: '172.19.0.0/16', size: 16 },
  { base: '172.20.0.0/14', size: 16 },
  { base: '172.24.0.0/14', size: 16 },
  { base: '172.28.0.0/14', size: 16 },
  { base: '192.168.0.0/16', size: 20 },
];

export interface AddressPool { base: string; size: number }
const nodeNetwork = z.object({
  name: z.string(),
  driver: z.string(),
  scope: z.string(),
  subnets: z.array(z.string()),
  containers: z.array(z.string()),
});
export type NodeNetwork = z.infer<typeof nodeNetwork>;
/** `pools` is empty when the node's Docker did not say which it has: nothing is counted then. */
export interface NodeNetworks { pools: readonly AddressPool[]; networks: NodeNetwork[] }

const daemonPools = z.array(z.object({ Base: z.string(), Size: z.number().int() })).nullable();

/** Read the agent's answer; throws on one that is cut short or not in its shape. */
export function parseNodeNetworks(lines: readonly string[]): NodeNetworks {
  const after = (tag: string) => lines.filter((line) => line.startsWith(`${tag} `)).map((line) => line.slice(tag.length + 1));
  const networks = after('ND-NETWORK').map((json) => nodeNetwork.parse(JSON.parse(json)));
  if (Number(after('ND-NETWORKS')[0] ?? NaN) !== networks.length) throw new Error('the node\'s network list is incomplete');
  const said = after('ND-NETPOOLS')[0];
  if (said === undefined) return { pools: [], networks };
  const own = daemonPools.parse(JSON.parse(said));
  return { pools: own?.length ? own.map((pool) => ({ base: pool.Base, size: pool.Size })) : DOCKER_POOLS, networks };
}

/** An IPv4 network as its first and last address; null when it is not one. */
function ipv4Range(cidr: string): { first: number; last: number; bits: number } | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) return null;
  const [a, b, c, d, bits] = match.slice(1).map(Number) as [number, number, number, number, number];
  if (a > 255 || b > 255 || c > 255 || d > 255 || bits > 32) return null;
  const span = 2 ** (32 - bits);
  const first = Math.floor((((a * 256 + b) * 256 + c) * 256 + d) / span) * span;
  return { first, last: first + span - 1, bits };
}

/**
 * How many blocks the pools hold and how many a network of the node is on. A
 * subnet somebody chose outside the pools takes none; one wider than a block
 * takes each it covers. A Swarm overlay's addresses come from another pool.
 */
export function addressPoolUse({ pools, networks }: NodeNetworks): { total: number; taken: number } {
  const used = networks
    .filter((net) => net.scope === 'local')
    .flatMap((net) => net.subnets)
    .flatMap((subnet) => ipv4Range(subnet) ?? []);
  let total = 0;
  let taken = 0;
  for (const { base, size } of pools) {
    const pool = ipv4Range(base);
    if (!pool || size < pool.bits || size > 32) continue;
    const block = 2 ** (32 - size);
    total += 2 ** (size - pool.bits);
    const spans = used
      .filter((net) => net.first <= pool.last && net.last >= pool.first)
      .map((net) => [
        Math.floor((Math.max(net.first, pool.first) - pool.first) / block),
        Math.floor((Math.min(net.last, pool.last) - pool.first) / block),
      ] as const)
      .sort((x, y) => x[0] - y[0]);
    let next = 0;
    for (const [from, to] of spans) {
      if (to < next) continue;
      taken += to - Math.max(from, next) + 1;
      next = to + 1;
    }
  }
  return { total, taken };
}

/** What the panel says a node needs: the services placed there, and the private projects among them. */
export interface NodeNetworkOwners { services: ReadonlySet<string>; projects: ReadonlySet<string> }

/** The kind of a network the panel makes on a node and whose it is; null for any other. */
function panelNetwork(name: string): { project: boolean; slug: string } | null {
  // The slug of a project's network is its key (`projectNetworkKey`), as the owners give it.
  if (name.startsWith('nd-proj-')) return { project: true, slug: name.slice('nd-proj-'.length) };
  if (name.startsWith('nd-svc-')) return { project: false, slug: name.slice('nd-svc-'.length) };
  // `ndcmp-<slug>_<network>`; a slug has no underscore.
  if (name.startsWith('ndcmp-')) return { project: false, slug: name.slice('ndcmp-'.length).replace(/_.*$/, '') };
  return null;
}

export function nodeNetworkFindings(node: { id: number; name: string }, state: NodeNetworks, owners: NodeNetworkOwners): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const { total, taken } = addressPoolUse(state);
  const free = total - taken;
  if (total > 0 && free <= Math.min(LOW_BLOCKS, Math.ceil(total / 5))) {
    findings.push({
      id: `node_networks_low:${node.id}`,
      kind: 'node_networks_low',
      severity: 'warn',
      title: free > 0
        ? `Node "${node.name}" has room for ${free} more Docker network${free === 1 ? '' : 's'} at most (${taken} of ${total} address blocks are taken)`
        : `Node "${node.name}" has no room for another Docker network (all ${total} address blocks are taken)`,
      detail:
        'Every Docker service on a node has its own bridge, and a project with a private network one more. With no address block left, ' +
        'the next new service starts on the node\'s shared network, where the node\'s other services can reach it. ' +
        'Give the node more address space ("/etc/docker/daemon.json" → "default-address-pools", then restart Docker), or remove networks it no longer needs.',
      target: { type: 'host', name: node.name, id: node.id },
      action: null,
      sizeBytes: null,
    });
  }
  // An agent on the panel's own Docker lists the panel host's networks, which the host's check answers for.
  if (state.networks.some((net) => net.containers.includes(TRAEFIK_CONTAINER))) return findings;
  for (const net of state.networks) {
    const owned = panelNetwork(net.name);
    if (!owned || (owned.project ? owners.projects : owners.services).has(owned.slug)) continue;
    const held = net.containers.filter((name) => name !== NODE_PROXY_CONTAINER);
    findings.push({
      id: `node_orphan_network:${node.id}:${net.name}`,
      kind: 'node_orphan_network',
      severity: 'info',
      title: `${owned.project ? 'Project network' : 'Network'} ${net.name} on node "${node.name}" has no owner${held.length ? ` but ${held.length} container(s) still need it` : ''}`,
      detail: held.length
        ? `Containers (${held.slice(0, 5).join(', ')}${held.length > 5 ? ', …' : ''}) are on it, running or stopped; nothing in the panel claims the network on this node any more.`
        : owned.project
          ? 'A leftover no container needs: the project is gone, has its private network off, or has no service on this node any more. It holds a block of the node\'s address space.'
          : 'A leftover no container needs: its service is gone or runs elsewhere. It holds a block of the node\'s address space.',
      target: { type: 'network', name: net.name, id: node.id },
      action: held.length ? null : 'remove_node_network',
      sizeBytes: null,
    });
  }
  return findings;
}

async function nodeNetworkOwners(db: DB, serverId: number): Promise<NodeNetworkOwners> {
  const [primaries, targets, projects] = await Promise.all([
    db.select({ slug: services.slug }).from(services).where(eq(services.serverId, serverId)),
    db.select({ slug: services.slug }).from(serviceTargets).innerJoin(services, eq(services.id, serviceTargets.serviceId)).where(eq(serviceTargets.serverId, serverId)),
    nodeProjectsInUse(db, serverId),
  ]);
  return { services: new Set([...primaries, ...targets].map((row) => row.slug)), projects };
}

/**
 * The findings of every node that is online and whose agent can list its
 * networks. Best effort: a node that does not answer in time says nothing
 * here, and never fails the scan. The owners are read after the node answers,
 * so a bridge a deploy made meanwhile already has its service.
 */
export async function scanNodeNetworks(db: DB): Promise<DoctorFinding[]> {
  const rows = await db
    .select({ id: servers.id, name: servers.name, status: servers.status, caps: servers.agentCaps })
    .from(servers);
  const found = await Promise.all(rows
    .filter((row) => row.status === 'online' && row.caps?.includes('docker.networkList'))
    .map(async (row) => {
      try {
        const res = await agentOp(db, row.id, 'docker.networkList', {}, () => undefined, { timeoutMs: NODE_WAIT_MS });
        return nodeNetworkFindings(row, parseNodeNetworks(res.lines), await nodeNetworkOwners(db, row.id));
      } catch {
        return [];
      }
    }));
  return found.flat();
}

/**
 * Remove a leftover network from a node: the proxy leaves it first (a network
 * with a running member cannot be removed) and goes back when Docker refuses.
 * The caller has just scanned the node again, so no container needed it then.
 * Answers Docker's reason when it stays, null when it is gone.
 */
export async function removeNodeNetwork(
  db: DB,
  serverId: number,
  name: string,
  log: (line: string) => void,
  agent: NodeNetworkCaller = (op, params, sink, options) => agentOp(db, serverId, op, params, sink, options),
): Promise<string | null> {
  if (!panelNetwork(name)) throw new Error('refusing to remove a network the panel did not make');
  const left = await agent('docker.networkDisconnect', { network: name, container: NODE_PROXY_CONTAINER }, () => undefined, { tolerateExit: true });
  const removed = await agent('docker.networkRm', { name }, log, { tolerateExit: true });
  if (removed.exitCode === 0 || /not found/i.test(removed.lines.join(' '))) return null;
  if (left.exitCode === 0) await connectNodeProxy(agent, name, log);
  return removed.lines.join(' ').replace(/\s+/g, ' ').trim().slice(-300);
}
