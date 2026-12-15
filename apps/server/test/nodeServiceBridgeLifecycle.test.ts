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
import { createDb, runMigrations, users, servers, services, serviceTargets } from '@ninedeploy/db';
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
