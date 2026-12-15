/**
 * X4: a node service's own bridge (lib/nodeServiceBridge.ts) — the remote
 * twin of the panel host's `lib/serviceBridge.ts`. On a node every container
 * used to start on the shared `ninedeploy` network, so one customer's
 * container reached another's by container name.
 *
 * The node is a fake that answers the sealed ping and the four network ops as
 * Docker words them; the database is real migrated SQLite, for the list of
 * bridges the proxy is put back on.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, servers, serviceTargets, services, type DB } from '@ninedeploy/db';

import { connectNodeProxy, ensureNodeServiceBridge, reattachNodeProxy, removeNodeServiceBridge } from '../../src/lib/nodeServiceBridge.js';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));

type Reply = { exitCode: number; lines: string[] };
type Opts = { tolerateExit?: boolean };

/** The node, as the panel sees it. */
const node = {
  /** What the panel asked, in order. */
  calls: Array<{ op: string; params: Record<string, unknown> }>,
  caps: [] as string[],
  /** The bridges the node has. */
  bridges: new Set<string>(),
  /** The bridges its proxy is on; null while no proxy container exists on the node (its first deploy). */
  proxy: null as Set<string> | null,
  /** What `docker network create` says when it refuses a new bridge. */
  refusal: null as string | null,
  /** What `docker network connect` says when the proxy cannot join. */
  connectRefusal: null as string | null,
  /** What `docker network rm` says when a container is still on the bridge. */
  removeRefusal: null as string | null,
  unreachable: false,
  /** The caller throws on a failed op instead of answering it (one that never learned `tolerateExit`). */
  throws: false,
};

async function agent(op: string, params: Record<string, unknown>, sink: (line: string) => void, options?: Opts): Promise<Reply> {
  node.calls.push({ op, params });
  if (node.unreachable) throw new Error('connect ECONNREFUSED 10.0.0.5:4600');
  const answer = (exitCode: number, lines: string[] = []): Reply => {
    for (const line of lines) sink(line);
    if (exitCode !== 0 && (node.throws || !options?.tolerateExit)) throw new Error(`agent ${op} exited with ${exitCode}`);
    return { exitCode, lines };
  };
  switch (op) {
    case 'agent.ping':
      return answer(0, [`ND-AGENT ${JSON.stringify({ version: '0.23.0', caps: node.caps })}`]);
    case 'docker.networkCreate': {
      const name = params['name'] as string;
      if (node.bridges.has(name)) return answer(1, [`Error response from daemon: network with name ${name} already exists`]);
      if (node.refusal) return answer(1, [node.refusal]);
      node.bridges.add(name);
      return answer(0, ['a'.repeat(64)]);
    }
    case 'docker.networkConnect': {
      const network = params['network'] as string;
      if (!node.proxy) return answer(1, ['Error: No such container: ninedeploy-proxy']);
      if (!node.bridges.has(network)) return answer(1, [`Error response from daemon: network ${network} not found`]);
      if (node.connectRefusal) return answer(1, [node.connectRefusal]);
      if (node.proxy.has(network)) return answer(1, [`Error response from daemon: endpoint with name ninedeploy-proxy already exists in network ${network}`]);
      node.proxy.add(network);
      return answer(0);
    }
    case 'docker.networkDisconnect':
      node.proxy?.delete(params['network'] as string);
      return answer(0);
    case 'docker.networkRm': {
      const name = params['name'] as string;
      if (!node.bridges.has(name)) return answer(1, [`Error response from daemon: network ${name} not found`]);
      if (node.removeRefusal) return answer(1, [node.removeRefusal]);
      node.bridges.delete(name);
      return answer(0);
    }
    default:
      throw new Error(`the panel asked ${op}, which this node does not know`);
  }
}

const ops = (): string[] => node.calls.map((call) => call.op);
const networks = (): string[] => node.calls.filter((call) => call.op === 'docker.networkConnect').map((call) => call.params['network']);
const label = '"edge-1" (#4)';

let logs: string[] = [];
const log = (line: string) => logs.push(line);

beforeEach(() => {
  node.calls = [];
  node.caps = ['docker.runSpec'];
  node.bridges = new Set();
  node.proxy = new Set(['ninedeploy']);
  node.refusal = null;
  node.connectRefusal = null;
  node.removeRefusal = null;
  node.unreachable = false;
  node.throws = false;
  logs = [];
});

describe('ensureNodeServiceBridge', () => {
  it("makes the service's bridge and puts the node's proxy on it", async () => {
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'nd-svc-web', isolated: true });
    expect(node.calls).toEqual([
      { op: 'agent.ping', params: {} },
      { op: 'docker.networkCreate', params: { name: 'nd-svc-web', driver: 'bridge' } },
      { op: 'docker.networkConnect', params: { network: 'nd-svc-web', container: 'ninedeploy-proxy' } },
    ]);
    expect(node.proxy).toEqual(new Set(['ninedeploy', 'nd-svc-web']));
    expect(logs).toEqual(["Created the service's own bridge nd-svc-web on the node; its containers start on it and cannot reach the node's other services"]);
  });

  it('a redeploy finds the bridge and the proxy on it, and says nothing', async () => {
    node.bridges.add('nd-svc-web');
    node.proxy!.add('nd-svc-web');
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'nd-svc-web', isolated: true });
    expect(ops()).toEqual(['agent.ping', 'docker.networkCreate', 'docker.networkConnect']);
    expect(logs).toEqual([]);
  });

  it('a caller that throws on a failed op still reads "already exists"', async () => {
    node.throws = true;
    node.bridges.add('nd-svc-web');
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'nd-svc-web', isolated: true });
    expect(logs).toEqual([]);
  });

  it("a node whose proxy is not running yet (its first deploy) has the bridge, and is silent", async () => {
    node.proxy = null;
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'nd-svc-web', isolated: true });
    expect(logs.some((line) => line.includes('node proxy not attached'))).toBe(false);
  });

  it('a proxy that cannot be attached is said, with what it costs', async () => {
    node.connectRefusal = 'Error response from daemon: containerdrive failure';
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer.isolated).toBe(true);
    expect(logs.filter((line) => line.includes('node proxy not attached'))).toEqual([
      '⚠ node proxy not attached to nd-svc-web: Error response from daemon: containerdrive failure — the services on it answer 502 until the next proxy sync attaches it',
    ]);
  });

  it("a node whose address pools are all given out keeps the service on the shared network, and says the remedy", async () => {
    node.refusal = 'Error response from daemon: all predefined address pools have been fully subnetted';
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'ninedeploy', isolated: false });
    // No proxy is attached to a bridge that does not exist.
    expect(ops()).toEqual(['agent.ping', 'docker.networkCreate']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('⚠ "edge-1" (#4): the service\'s own bridge nd-svc-web could not be made (Error response from daemon: all predefined address pools have been fully subnetted)');
    expect(logs[0]).toContain("it starts on the node's shared network, where it can reach every other service on the node by container name");
    expect(logs[0]).toContain('about 30 bridges');
    expect(logs[0]).toContain('default-address-pools');
    expect(logs[0]).toContain('deploy the service again');
  });

  it('an agent without `docker.runSpec` is told to update, and no bridge is made', async () => {
    node.caps = [];
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'ninedeploy', isolated: false });
    expect(ops()).toEqual(['agent.ping']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('the service\'s own bridge nd-svc-web is not made');
    expect(logs[0]).toContain('The agent on node "edge-1" (#4) (version 0.23.0) cannot start a service on its own bridge. Update the node agent to v0.15.2 or newer');
  });

  it('an unsealed transport asks the node nothing and makes nothing', async () => {
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: false }, log);
    expect(answer).toEqual({ network: 'ninedeploy', isolated: false });
    expect(node.calls).toEqual([]);
    expect(logs[0]).toContain('only over the unencrypted transport; start a service on its own bridge is never sent in clear');
  });

  it('a node that does not answer keeps the service on the shared network', async () => {
    node.unreachable = true;
    const answer = await ensureNodeServiceBridge(agent, 'web', { label, sealed: true }, log);
    expect(answer).toEqual({ network: 'ninedeploy', isolated: false });
    expect(logs[0]).toContain('Could not reach the agent on node "edge-1" (#4): connect ECONNREFUSED 10.0.0.5:4600');
  });
});

describe('connectNodeProxy', () => {
  it('is silent about a bridge that was never made on the node', async () => {
    expect(await connectNodeProxy(agent, 'nd-svc-never', log, '  node proxy: back on ')).toBe(false);
    expect(logs).toEqual([]);
  });
  it('says a bridge it put the proxy back on', async () => {
    node.bridges.add('nd-svc-web');
    expect(await connectNodeProxy(agent, 'nd-svc-web', log, '  node proxy: back on ')).toBe(true);
    expect(logs).toEqual(['  node proxy: back on nd-svc-web']);
    // Already on it: nothing more is said.
    expect(await connectNodeProxy(agent, 'nd-svc-web', log, '  node proxy: back on ')).toBe(false);
    expect(logs).toEqual(['  node proxy: back on nd-svc-web']);
  });
});

describe('reattachNodeProxy', () => {
  let db: DB;
  let dir = '';
  let close: (() => void) | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'nd-node-service-bridge-'));
    const created = createDb({ url: `file:${path.join(dir, 't.db').split(path.sep).join('/')}` });
    db = created.db;
    close = () => created.client?.close();
    await migrate(db, { migrationsFolder: MIGRATIONS });
    await db.insert(servers).values([
      { id: 1, name: 'panel', host: 'panel.test', tokenEncrypted: 'fixture' },
      { id: 4, name: 'edge-1', host: 'edge-1.test', tokenEncrypted: 'fixture' },
      { id: 5, name: 'edge-2', host: 'edge-2.test', tokenEncrypted: 'fixture' },
      { id: 9, name: 'edge-3', host: 'edge-3.test', tokenEncrypted: 'fixture' },
    ]);
    await db.insert(services).values([
      { id: 1, name: 'web', slug: 'web', type: 'docker', serverId: 4 },
      // A Swarm service is routed over its own overlay, not a bridge of this file.
      { id: 2, name: 'jobs', slug: 'jobs', type: 'docker', orchestrator: 'swarm', serverId: 4 },
      { id: 3, name: 'site', slug: 'site', type: 'compose', serverId: 4 },
      { id: 4, name: 'other', slug: 'other', type: 'docker', serverId: 5 },
      // Services of other nodes that fan out to this one.
      { id: 5, name: 'fan', slug: 'fan', type: 'docker', serverId: 1 },
      { id: 6, name: 'blog', slug: 'blog', type: 'docker', serverId: 5 },
      { id: 7, name: 'static', slug: 'static', type: 'static', serverId: 4 },
    ]);
    await db.insert(serviceTargets).values([{ serviceId: 5, serverId: 4 }, { serviceId: 6, serverId: 4 }, { serviceId: 4, serverId: 9 }]);
  });
  afterEach(() => {
    close?.();
    try {
      if (dir) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows file lock */
    }
  });

  it("after a proxy is recreated, puts it back on every bridge a service of the node is on — its own, a compose project's default, a fan-out target's — once each", async () => {
    for (const name of ['nd-svc-web', 'ndcmp-site_default', 'nd-svc-fan', 'nd-svc-blog']) node.bridges.add(name);
    await reattachNodeProxy(db, 4, agent, log);
    expect([...networks()].sort()).toEqual(['nd-svc-blog', 'nd-svc-fan', 'nd-svc-web', 'ndcmp-site_default']);
    expect(node.calls.every((call) => call.params['container'] === 'ninedeploy-proxy')).toBe(true);
    expect(logs.sort()).toEqual([
      '  node proxy: back on nd-svc-blog',
      '  node proxy: back on nd-svc-fan',
      '  node proxy: back on nd-svc-web',
      '  node proxy: back on ndcmp-site_default',
    ].sort());
  });

  it('a service that was never deployed on the node has no bridge there, and nothing is said', async () => {
    await reattachNodeProxy(db, 4, agent, log);
    expect(networks().length).toBe(4);
    expect(logs).toEqual([]);
  });

  it('a database that cannot be read is not a failed proxy sync', async () => {
    await reattachNodeProxy({} as never, 4, agent, log);
    expect(node.calls).toEqual([]);
  });
});

describe('removeNodeServiceBridge', () => {
  const db = {} as never;

  it("takes the proxy off the service's bridge and removes it", async () => {
    node.bridges.add('nd-svc-web');
    node.proxy!.add('nd-svc-web');
    await removeNodeServiceBridge(db, 4, 'web', log, agent);
    expect(node.calls).toEqual([
      { op: 'docker.networkDisconnect', params: { network: 'nd-svc-web', container: 'ninedeploy-proxy' } },
      { op: 'docker.networkRm', params: { name: 'nd-svc-web' } },
    ]);
    expect(node.bridges.has('nd-svc-web')).toBe(false);
    expect(node.proxy).toEqual(new Set(['ninedeploy']));
    expect(logs).toEqual(["node #4: removed the service's own bridge nd-svc-web"]);
  });

  it('a container still on the bridge keeps it, and the log says so', async () => {
    node.bridges.add('nd-svc-web');
    node.removeRefusal = 'Error response from daemon: error while removing network: network nd-svc-web has active endpoints';
    await removeNodeServiceBridge(db, 4, 'web', log, agent);
    expect(node.bridges.has('nd-svc-web')).toBe(true);
    expect(logs).toEqual(["node #4: the service's own bridge nd-svc-web stays: Error response from daemon: error while removing network: network nd-svc-web has active endpoints"]);
  });

  it('a bridge that was never made on the node is silent', async () => {
    await removeNodeServiceBridge(db, 4, 'web', log, agent);
    expect(logs).toEqual([]);
  });

  it('a node that does not answer is a log line, never a thrown error', async () => {
    node.unreachable = true;
    await expect(removeNodeServiceBridge(db, 4, 'web', log, agent)).resolves.toBeUndefined();
    expect(logs).toEqual(["node #4: could not remove the service's own bridge nd-svc-web: connect ECONNREFUSED 10.0.0.5:4600"]);
  });
});
