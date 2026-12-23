/** X4: `docker.networkList` — the node's networks as facts, stopped containers counted. Docker is a scripted spawn. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../../src/lib/spawnValidated.js', () => ({ spawnValidated: h.spawn }));
const { networkOps } = await import('../../src/agentOps/networks.js');
const { AGENT_OPS, registeredCapabilities } = await import('../../src/agentOps/index.js');
const { isSealedOnlyAgentOp } = await import('../../src/lib/agentClient.js');
const { parseNodeNetworks } = await import('../../src/lib/nodeNetworks.js');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
type Answer = [number, string[]];
let answers: { info: Answer; ls: Answer; inspect: Answer[]; ps: Answer };

beforeEach(() => {
  h.spawn.mockReset();
  answers = {
    info: [0, ['null']],
    ls: [0, [A, B]],
    inspect: [[0, [
      JSON.stringify({ id: A, name: 'nd-svc-web', driver: 'bridge', scope: 'local', ipam: [{ Subnet: '172.18.0.0/16' }, { Subnet: 'fd00::/64' }] }),
      JSON.stringify({ id: B, name: 'host', driver: 'host', scope: 'local', ipam: null }),
    ]]],
    ps: [0, [
      JSON.stringify({ names: 'web-3', networks: 'nd-svc-web,ninedeploy' }),
      JSON.stringify({ names: 'web-3-r2,alias', networks: 'nd-svc-web' }),
      JSON.stringify({ names: 'none', networks: '' }),
    ]],
  };
  h.spawn.mockImplementation(async (_exe: string, args: string[], onLine: (line: string) => void) => {
    const [code, lines] = args[0] === 'info' ? answers.info : args[0] === 'ps' ? answers.ps
      : args[1] === 'ls' ? answers.ls : (answers.inspect.length > 1 ? answers.inspect.shift()! : answers.inspect[0]!);
    for (const line of lines) onLine(line);
    return code;
  });
});

const run = async () => {
  const out: string[] = [];
  const code = await networkOps.ops['docker.networkList']!.run({}, (line) => out.push(line), { sealed: true });
  expect(code).toBe(0);
  return out;
};

describe('docker.networkList', () => {
  it('is registered, advertised and sent sealed only', () => {
    expect(AGENT_OPS.get('docker.networkList')).toMatchObject({ cap: 'docker.networkList', sealedOnly: true });
    expect(registeredCapabilities()).toContain('docker.networkList');
    expect(isSealedOnlyAgentOp('docker.networkList')).toBe(true);
  });

  it('answers each network with its IPv4 subnets and every container that names it', async () => {
    const state = parseNodeNetworks(await run());
    expect(state.networks).toEqual([
      { name: 'nd-svc-web', driver: 'bridge', scope: 'local', subnets: ['172.18.0.0/16'], containers: ['web-3', 'web-3-r2'] },
      { name: 'host', driver: 'host', scope: 'local', subnets: [], containers: [] },
    ]);
    // Stopped containers are asked for: `network inspect` does not name them.
    expect(h.spawn.mock.calls.map((call) => call[1] as string[]).find((args) => args[0] === 'ps')).toContain('-a');
  });

  it('carries the daemon\'s own address pools; a Docker that cannot say has none counted for it', async () => {
    answers.info = [0, ['[{"Base":"10.10.0.0/16","Size":24}]']];
    expect(parseNodeNetworks(await run()).pools).toEqual([{ base: '10.10.0.0/16', size: 24 }]);
    answers.info = [1, ['template: :1:7: can\'t evaluate field DefaultAddressPools']];
    const unsaid = parseNodeNetworks(await run());
    expect(unsaid.pools).toEqual([]);
    expect(unsaid.networks).toHaveLength(2);
  });

  it('reads the list again when a network goes between the two calls, and fails when it never settles', async () => {
    const good = answers.inspect[0]!;
    answers.inspect = [[1, ['Error response from daemon: network x not found']], good];
    expect(parseNodeNetworks(await run()).networks).toHaveLength(2);
    answers.inspect = [[1, ['Error response from daemon: network x not found']]];
    await expect(run()).rejects.toThrow('network x not found');
  });

  it('answers a node without networks, and never an empty list for a Docker that does not answer', async () => {
    answers.ls = [0, []];
    expect(await run()).toEqual(['ND-NETPOOLS null', 'ND-NETWORKS 0']);
    answers.ls = [1, ['Cannot connect to the Docker daemon']];
    await expect(run()).rejects.toThrow('Cannot connect');
    answers.ls = [0, [A]];
    answers.ps = [1, ['Cannot connect to the Docker daemon']];
    await expect(run()).rejects.toThrow('Cannot connect');
  });
});
