/**
 * X4: what the Doctor says about a node's Docker networks (lib/nodeNetworks.ts).
 * The address arithmetic and the ownership rules on plain values; the scan and
 * the removal on a real migrated SQLite with a fake node.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, projects, runMigrations, serviceProjects, serviceTargets, servers, services, users, workspaces } from '@ninedeploy/db';

const node = vi.hoisted(() => ({ agentOp: vi.fn() }));
vi.mock('../../src/lib/agentClient.js', async (original) => ({ ...await original<typeof import('../../src/lib/agentClient.js')>(), agentOp: node.agentOp }));
const { addressPoolUse, nodeNetworkFindings, parseNodeNetworks, removeNodeNetwork, scanNodeNetworks } = await import('../../src/lib/nodeNetworks.js');
type NodeNetwork = import('../../src/lib/nodeNetworks.js').NodeNetwork;

const net = (name: string, subnet: string | null = null, containers: string[] = [], over: Partial<NodeNetwork> = {}): NodeNetwork =>
  ({ name, driver: 'bridge', scope: 'local', subnets: subnet ? [subnet] : [], containers, ...over });
const answer = (networks: NodeNetwork[], pools: unknown = null) =>
  [`ND-NETPOOLS ${JSON.stringify(pools)}`, ...networks.map((n) => `ND-NETWORK ${JSON.stringify(n)}`), `ND-NETWORKS ${networks.length}`];
const state = (networks: NodeNetwork[], pools: unknown = null) => parseNodeNetworks(answer(networks, pools));
/** The first `n` blocks Docker gives out by default: 172.17 to 172.31, then 192.168.0.0/20 on. */
const blocks = (n: number) => Array.from({ length: n }, (_, i) => net(`app-${i}`, i < 15 ? `172.${17 + i}.0.0/16` : `192.168.${(i - 15) * 16}.0/20`));
const NODE = { id: 4, name: 'edge' };
const nobody = { services: new Set<string>(), projects: new Set<string>() };

describe('the address blocks of a node', () => {
  it('counts Docker\'s own pools: 31 blocks, each network on one', () => {
    expect(addressPoolUse(state([]))).toEqual({ total: 31, taken: 0 });
    expect(addressPoolUse(state(blocks(31)))).toEqual({ total: 31, taken: 31 });
  });

  it('counts the daemon\'s own pools when it has them', () => {
    const pools = [{ Base: '10.10.0.0/16', Size: 24 }, { Base: '10.20.0.0/22', Size: 24 }];
    expect(addressPoolUse(state([net('a', '10.10.7.0/24'), net('b', '10.20.3.0/24'), net('c', '172.18.0.0/16')], pools))).toEqual({ total: 260, taken: 2 });
  });

  it('a subnet outside the pools takes none, a wide one each block it covers, two in one block one, an overlay none', () => {
    expect(addressPoolUse(state([net('own', '10.0.0.0/24')])).taken).toBe(0);
    expect(addressPoolUse(state([net('wide', '192.168.0.0/18')])).taken).toBe(4);
    expect(addressPoolUse(state([net('a', '192.168.1.0/24'), net('b', '192.168.2.0/24')])).taken).toBe(1);
    expect(addressPoolUse(state([net('wide', '192.168.0.0/18'), net('in', '192.168.16.0/20'), net('next', '192.168.64.0/20')])).taken).toBe(5);
    expect(addressPoolUse(state([net('swarm', '172.18.0.0/16', [], { driver: 'overlay', scope: 'swarm' })])).taken).toBe(0);
  });

  it('a pool or a subnet that is not one is left out', () => {
    expect(addressPoolUse(state([net('x', '999.1.1.0/24'), net('y', 'nonsense')], [{ Base: 'nonsense', Size: 24 }, { Base: '10.0.0.0/16', Size: 8 }, { Base: '10.1.0.0/24', Size: 26 }]))).toEqual({ total: 4, taken: 0 });
  });
});

describe('a node close to the end of its address space', () => {
  it('is quiet with six blocks left, says how many at five, and that there is none', () => {
    expect(nodeNetworkFindings(NODE, state(blocks(25)), nobody)).toEqual([]);
    const [five] = nodeNetworkFindings(NODE, state(blocks(26)), nobody);
    expect(five).toMatchObject({ id: 'node_networks_low:4', kind: 'node_networks_low', severity: 'warn', action: null, target: { type: 'host', name: 'edge', id: 4 } });
    expect(five!.title).toContain('room for 5 more Docker networks at most (26 of 31');
    expect(five!.detail).toContain('default-address-pools');
    expect(nodeNetworkFindings(NODE, state(blocks(30)), nobody)[0]!.title).toContain('room for 1 more Docker network at most');
    expect(nodeNetworkFindings(NODE, state(blocks(31)), nobody)[0]!.title).toContain('no room for another');
  });

  it('says nothing when the node\'s Docker did not say which pools it has', () => {
    const unsaid = parseNodeNetworks(answer(blocks(31)).slice(1));
    expect(addressPoolUse(unsaid)).toEqual({ total: 0, taken: 0 });
    expect(nodeNetworkFindings(NODE, unsaid, nobody)).toEqual([]);
  });

  it('a small pool is not reported while most of it is free', () => {
    const pools = [{ Base: '10.1.0.0/22', Size: 24 }];
    expect(nodeNetworkFindings(NODE, state([], pools), nobody)).toEqual([]);
    expect(nodeNetworkFindings(NODE, state([net('a', '10.1.0.0/24'), net('b', '10.1.1.0/24'), net('c', '10.1.2.0/24')], pools), nobody)).toHaveLength(1);
  });
});

describe('a leftover network on a node', () => {
  const owners = { services: new Set(['web']), projects: new Set(['shop']) };

  it('names a bridge whose service or project is not on the node, and leaves the others alone', () => {
    const found = nodeNetworkFindings(NODE, state([
      net('bridge'), net('ninedeploy'), net('nd-dbnet-main'), net('nd-swarm-old'), net('customer_default'),
      net('nd-svc-web'), net('nd-proj-shop'), net('ndcmp-web_default'), net('ndcmp-web_front'),
      net('nd-svc-old', null, ['ninedeploy-proxy']), net('nd-proj-gone'), net('ndcmp-old_default'),
    ]), owners);
    expect(found.map((f) => [f.id, f.kind, f.action, f.target.id])).toEqual([
      ['node_orphan_network:4:nd-svc-old', 'node_orphan_network', 'remove_node_network', 4],
      ['node_orphan_network:4:nd-proj-gone', 'node_orphan_network', 'remove_node_network', 4],
      ['node_orphan_network:4:ndcmp-old_default', 'node_orphan_network', 'remove_node_network', 4],
    ]);
  });

  it('one a container still needs is named with it, not offered for removal', () => {
    const [f] = nodeNetworkFindings(NODE, state([net('nd-proj-gone', null, ['api-7'])]), owners);
    expect(f).toMatchObject({ action: null });
    expect(f!.detail).toContain('api-7');
  });

  it('an agent on the panel\'s own Docker does not call the panel host\'s networks leftovers', () => {
    expect(nodeNetworkFindings(NODE, state([net('ninedeploy', null, ['ninedeploy-traefik']), net('nd-svc-local')]), owners)).toEqual([]);
  });
});

it('an answer that was cut short is not read as fewer networks', () => {
  expect(() => parseNodeNetworks(answer([net('a'), net('b')]).slice(0, -1))).toThrow('incomplete');
  expect(() => parseNodeNetworks([])).toThrow('incomplete');
});

describe('with the database', () => {
  let c: ReturnType<typeof createDb>;
  let networks: Record<number, NodeNetwork[] | Error>;
  let asked: Array<[number, string, Record<string, unknown>]>;

  beforeEach(async () => {
    asked = []; networks = {};
    c = createDb({ url: 'file::memory:' }); await c.ready; await runMigrations(c.db);
    await c.db.insert(users).values({ id: 1, email: 'operator@example.test', passwordHash: 'fixture', isInstanceOperator: true });
    const row = (id: number, name: string, over: object = {}) => ({ id, name, host: `${name}.test`, tokenEncrypted: 'fixture', status: 'online' as const, agentCaps: ['docker.networkList'], ...over });
    await c.db.insert(servers).values([row(4, 'edge'), row(5, 'far'), row(6, 'old', { agentCaps: ['docker.runSpec'] }), row(7, 'down', { status: 'offline' as const })]);
    await c.db.insert(workspaces).values({ id: 1, name: 'W', slug: 'w', ownerId: 1 });
    await c.db.insert(projects).values([
      { id: 1, workspaceId: 1, name: 'Shop', slug: 'shop', privateNetwork: true, networkById: false },
      { id: 2, workspaceId: 1, name: 'Open', slug: 'open', privateNetwork: false },
    ]);
    await c.db.insert(services).values({ id: 1, ownerUserId: 1, name: 'Web', slug: 'web', type: 'docker', serverId: 4, status: 'stopped' });
    await c.db.insert(serviceProjects).values([{ projectId: 1, serviceId: 1 }, { projectId: 2, serviceId: 1 }]);
    node.agentOp.mockReset();
    node.agentOp.mockImplementation(async (_db, id: number, op: string, params: Record<string, unknown>) => {
      asked.push([id, op, params]);
      const list = networks[id] ?? [];
      if (list instanceof Error) throw list;
      return { exitCode: 0, lines: answer(list) };
    });
  });
  afterEach(() => { c.client?.close(); });

  it('asks the online nodes whose agent can answer, and one that does not costs the others nothing', async () => {
    networks = { 4: new Error('timed out'), 5: [net('nd-svc-web'), net('nd-proj-shop')] };
    expect((await scanNodeNetworks(c.db)).map((f) => f.id)).toEqual(['node_orphan_network:5:nd-svc-web', 'node_orphan_network:5:nd-proj-shop']);
    expect(asked.map(([id]) => id).sort()).toEqual([4, 5]);
  });

  it('a service owns its bridges on its node and on each fan-out target; a project only with its network on', async () => {
    await c.db.insert(serviceTargets).values({ serviceId: 1, serverId: 5, runtimeId: null });
    const all = [net('nd-svc-web'), net('nd-proj-shop'), net('nd-proj-open')];
    networks = { 4: all, 5: all };
    expect((await scanNodeNetworks(c.db)).map((f) => f.id)).toEqual(['node_orphan_network:4:nd-proj-open', 'node_orphan_network:5:nd-proj-open']);
  });

  it('removes a leftover once the proxy is off it, and puts the proxy back when Docker keeps it', async () => {
    const calls: string[] = [];
    let refusal: string | null = null;
    const agent = async (op: string) => { calls.push(op); return op === 'docker.networkRm' && refusal ? { exitCode: 1, lines: [refusal] } : { exitCode: 0, lines: [] }; };
    await expect(removeNodeNetwork(c.db, 4, 'nd-svc-old', () => undefined, agent)).resolves.toBeNull();
    expect(calls).toEqual(['docker.networkDisconnect', 'docker.networkRm']);
    refusal = 'Error response from daemon: network nd-svc-old has active endpoints';
    calls.length = 0;
    await expect(removeNodeNetwork(c.db, 4, 'nd-svc-old', () => undefined, agent)).resolves.toContain('active endpoints');
    expect(calls).toEqual(['docker.networkDisconnect', 'docker.networkRm', 'docker.networkConnect']);
    refusal = 'Error response from daemon: network nd-svc-old not found';
    await expect(removeNodeNetwork(c.db, 4, 'nd-svc-old', () => undefined, agent)).resolves.toBeNull();
    await expect(removeNodeNetwork(c.db, 4, 'customer_default', () => undefined, agent)).rejects.toThrow('refusing');
  });
});
