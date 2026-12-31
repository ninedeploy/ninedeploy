/**
 * X4: a node service's bridge leaves the node with the service
 * (modules/services.ts → lib/nodeServiceBridge.ts `removeNodeServiceBridge`):
 * deleted, moved to another node, or dropped as a fan-out target — and only
 * there. The node it moves to, and a node it keeps as a target, are not asked.
 *
 * Real migrated SQLite, the real services routes, a fake node that records
 * what it is asked. The panel host's own Docker throws: nothing about a node
 * row may touch it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, runMigrations, users, servers, services, serviceTargets, projects, serviceProjects, workspaces } from '@ninedeploy/db';
import { asUser, buildTestApp } from './helpers.js';
import { servicesRoutes } from '../src/modules/services.js';

const node = vi.hoisted(() => ({ agentOp: vi.fn(), agentTransportSealed: vi.fn(async () => true), writeDynamicConfig: vi.fn(async () => undefined) }));
vi.mock('../src/lib/agentClient.js', async original => ({ ...await original<typeof import('../src/lib/agentClient.js')>(), agentOp: node.agentOp, agentTransportSealed: node.agentTransportSealed }));
vi.mock('../src/engine/proxy.js', async original => ({ ...await original<typeof import('../src/engine/proxy.js')>(), writeDynamicConfig: node.writeDynamicConfig }));
vi.mock('../src/lib/exec.js', async original => ({
  ...await original<typeof import('../src/lib/exec.js')>(),
  run: async (cmd: string, args: string[]) => { throw new Error(`local docker must not run: ${cmd} ${args.join(' ')}`); },
  capture: async (cmd: string, args: string[]) => { throw new Error(`local docker must not run: ${cmd} ${args.join(' ')}`); },
}));

let c: ReturnType<typeof createDb>;
/** What the panel asked the nodes, in order: the node, the op, its operands. */
let asked: Array<[number, string, Record<string, unknown>]>;
const instances: Awaited<ReturnType<typeof buildTestApp>>[] = [];
const opsOn = (serverId: number) => asked.filter(([id]) => id === serverId).map(([, op]) => op);
const bridgeOps = () => asked.filter(([, op]) => op === 'docker.networkDisconnect' || op === 'docker.networkRm');
const leaving = (serverId: number) => [
  [serverId, 'docker.networkDisconnect', { network: 'nd-svc-web', container: 'ninedeploy-proxy' }],
  [serverId, 'docker.networkRm', { name: 'nd-svc-web' }],
];

beforeEach(async () => {
  asked = []; vi.clearAllMocks();
  node.agentTransportSealed.mockResolvedValue(true); node.writeDynamicConfig.mockResolvedValue(undefined);
  c = createDb({ url: 'file::memory:' }); await c.ready; await runMigrations(c.db);
  await c.db.insert(users).values({ id: 1, email: 'operator@example.test', passwordHash: 'fixture', isInstanceOperator: true });
  await c.db.insert(servers).values([
    { id: 4, name: 'Node', host: 'node.test', tokenEncrypted: 'fixture' },
    { id: 5, name: 'Edge', host: 'edge.test', tokenEncrypted: 'fixture' },
    { id: 6, name: 'Far', host: 'far.test', tokenEncrypted: 'fixture' },
  ]);
  await c.db.insert(services).values({ id: 1, ownerUserId: 1, name: 'Web', slug: 'web', type: 'docker', image: 'nginx:1', serverId: 4, status: 'idle' });
  node.agentOp.mockImplementation(async (_db, serverId: number, op: string, params: Record<string, unknown>) => {
    asked.push([serverId, op, params]);
    if (op === 'agent.ping') return { exitCode: 0, lines: [`ND-AGENT ${JSON.stringify({ version: '0.19.0', caps: ['workspace.remove'] })}`] };
    // A move asks the node it moves to whether a deleted service's data volume is still there: it is not.
    if (op === 'docker.volumeInspect') return { exitCode: 1, lines: ['Error: No such volume'] };
    return { exitCode: 0, lines: [] };
  });
});
afterEach(async () => {
  await Promise.all(instances.splice(0).map(instance => instance.close()));
  c.client?.close();
});
async function app() {
  const instance = await buildTestApp({ db: c.db }); instances.push(instance);
  await instance.register(servicesRoutes);
  return instance;
}

describe("a node service's bridge leaves the node with the service", () => {
  it('deleting the service takes the bridge off every node it ran on — the primary and a fan-out target — after each checkout', async () => {
    await c.db.insert(serviceTargets).values({ serviceId: 1, serverId: 5, runtimeId: null });

    const response = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });

    expect(response.statusCode).toBe(204);
    expect(bridgeOps()).toEqual([...leaving(4), ...leaving(5)]);
    for (const serverId of [4, 5]) {
      const ops = opsOn(serverId);
      expect(ops).toContain('workspace.remove');
      // The proxy leaves the bridge before the bridge goes, and the checkout is gone before either.
      expect(ops.indexOf('workspace.remove')).toBeLessThan(ops.indexOf('docker.networkDisconnect'));
      expect(ops.indexOf('docker.networkDisconnect')).toBeLessThan(ops.indexOf('docker.networkRm'));
    }
    expect(opsOn(6)).toEqual([]);
  });

  it('moving the service to another node takes the bridge off the node it leaves, and asks nothing of the node it moves to', async () => {
    const response = await (await app()).inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { serverId: 5 } });

    expect(response.statusCode, response.body).toBe(200);
    expect(bridgeOps()).toEqual(leaving(4));
    expect(opsOn(4)).toContain('workspace.remove');
    expect(opsOn(5)).not.toContain('docker.networkRm');
    expect(opsOn(5)).not.toContain('docker.networkDisconnect');
    expect(opsOn(5)).not.toContain('workspace.remove');
  });

  it('dropping a fan-out target takes the bridge off that node; a target that stays keeps its own', async () => {
    await c.db.insert(serviceTargets).values([{ serviceId: 1, serverId: 5, runtimeId: null }, { serviceId: 1, serverId: 6, runtimeId: null }]);

    const response = await (await app()).inject({ method: 'PATCH', url: '/1/targets', headers: asUser(), payload: { serverIds: [6] } });

    expect(response.statusCode).toBe(200);
    expect(bridgeOps()).toEqual(leaving(5));
    expect(opsOn(5)).toContain('workspace.remove');
    expect(opsOn(6)).not.toContain('docker.networkRm');
    expect(opsOn(4)).not.toContain('docker.networkRm');
  });

  it('a node that does not answer keeps the delete from failing', async () => {
    vi.clearAllMocks(); asked = [];
    node.agentOp.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const response = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });

    expect(response.statusCode).toBe(204);
  });
});

/**
 * X4: a project's bridge leaves the node with the service too
 * (lib/nodeProjectNetwork.ts `removeNodeProjectBridges`) — after the service's
 * own bridge, on the nodes the service leaves, and only for a service of a
 * project with its private network on.
 */
describe("a project's bridge leaves the node with the service", () => {
  /** A project with its private network on, the service in it. */
  const privateProject = async () => {
    await c.db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: 1 });
    await c.db.insert(projects).values({ id: 3, workspaceId: 1, name: 'Shop', slug: 'shop', privateNetwork: true, networkById: true });
    await c.db.insert(serviceProjects).values({ projectId: 3, serviceId: 1 });
  };
  const projectRms = () => asked.filter(([, op, params]) => op === 'docker.networkRm' && (params as { name: string }).name === 'nd-proj-3_shop');

  it('deleting the service takes it off every node it ran on, after each service bridge', async () => {
    await privateProject();
    await c.db.insert(serviceTargets).values({ serviceId: 1, serverId: 5, runtimeId: null });

    const response = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });

    expect(response.statusCode).toBe(204);
    expect(projectRms()).toEqual([[4, 'docker.networkRm', { name: 'nd-proj-3_shop' }], [5, 'docker.networkRm', { name: 'nd-proj-3_shop' }]]);
    for (const serverId of [4, 5]) {
      const rms = asked.filter(([id, op]) => id === serverId && op === 'docker.networkRm').map(([, , params]) => (params as { name: string }).name);
      expect(rms).toEqual(['nd-svc-web', 'nd-proj-3_shop']);
    }
    expect(opsOn(6)).toEqual([]);
  });

  it('moving the service to another node takes it off the node it leaves, and asks nothing of the node it moves to', async () => {
    await privateProject();

    const response = await (await app()).inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { serverId: 5 } });

    expect(response.statusCode, response.body).toBe(200);
    expect(projectRms()).toEqual([[4, 'docker.networkRm', { name: 'nd-proj-3_shop' }]]);
    expect(opsOn(4).filter((op) => op === 'docker.networkRm')).toHaveLength(2);
    expect(opsOn(5)).not.toContain('docker.networkRm');
  });

  it('dropping a fan-out target takes it off that node; a target that stays keeps it', async () => {
    await privateProject();
    await c.db.insert(serviceTargets).values([{ serviceId: 1, serverId: 5, runtimeId: null }, { serviceId: 1, serverId: 6, runtimeId: null }]);

    const response = await (await app()).inject({ method: 'PATCH', url: '/1/targets', headers: asUser(), payload: { serverIds: [6] } });

    expect(response.statusCode).toBe(200);
    expect(projectRms()).toEqual([[5, 'docker.networkRm', { name: 'nd-proj-3_shop' }]]);
    expect(opsOn(6)).not.toContain('docker.networkRm');
    expect(opsOn(4)).not.toContain('docker.networkRm');
  });

  // F2244: a stopped container is no endpoint, so Docker lets its bridge go, and the container never starts again.
  it('F2244: a bridge another service of the project needs on that node stays, on every exit', async () => {
    await privateProject();
    await c.db.insert(services).values({ id: 2, name: 'Api', slug: 'api', type: 'docker', serverId: 4, ownerUserId: 1, status: 'stopped', runtimeId: 'api-7' });
    await c.db.insert(serviceProjects).values({ projectId: 3, serviceId: 2 });
    await c.db.insert(serviceTargets).values([{ serviceId: 1, serverId: 5, runtimeId: null }, { serviceId: 2, serverId: 5, runtimeId: 'api-7' }]);

    const dropped = await (await app()).inject({ method: 'PATCH', url: '/1/targets', headers: asUser(), payload: { serverIds: [] } });
    expect(dropped.statusCode, dropped.body).toBe(200);
    expect(projectRms()).toEqual([]);

    const moved = await (await app()).inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { serverId: 6 } });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(projectRms()).toEqual([]);

    // On node 6 nothing else of the project runs: the delete takes the bridge away there.
    const deleted = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(deleted.statusCode).toBe(204);
    expect(projectRms()).toEqual([[6, 'docker.networkRm', { name: 'nd-proj-3_shop' }]]);
  });

  it('a project with its network off names no bridge, on any exit', async () => {
    await c.db.insert(workspaces).values({ name: 'W', slug: 'w', ownerId: 1 });
    await c.db.insert(projects).values({ id: 3, workspaceId: 1, name: 'Shop', slug: 'shop', privateNetwork: false });
    await c.db.insert(serviceProjects).values({ projectId: 3, serviceId: 1 });

    const response = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });

    expect(response.statusCode).toBe(204);
    expect(projectRms()).toEqual([]);
  });

  it('a node that does not answer keeps the delete from failing', async () => {
    await privateProject();
    node.agentOp.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const response = await (await app()).inject({ method: 'DELETE', url: '/1', headers: asUser() });

    expect(response.statusCode).toBe(204);
  });
});
