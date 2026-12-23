/**
 * X4: a project's private network on a node (lib/nodeProjectNetwork.ts) — the
 * remote twin of the panel host's `lib/projectNetwork.ts`. The node is a fake
 * that answers the sealed ping and the two network ops as Docker words them.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { createFakeDb } from '../helpers.js';
import { nodeProjectJoins, removeNodeProjectBridges } from '../../src/lib/nodeProjectNetwork.js';

type Reply = { exitCode: number; lines: string[] };
type Opts = { tolerateExit?: boolean };

/** The node, as the panel sees it. */
const node = {
  /** What the panel asked, in order. */
  calls: Array<{ op: string; params: Record<string, unknown> }>,
  caps: ['docker.runSpec', 'docker.networkAlias'],
  /** The bridges the node has. */
  bridges: new Set<string>(),
  /** What `docker network create` says for one bridge when the node refuses it. */
  refusal: null as string | null,
  /** What `docker network rm` says for one bridge a container is still on. */
  removeRefusal: null as string | null,
  unreachable: false,
  /** The caller throws on a failed op instead of answering it (one that never learned `tolerateExit`). */
  throws: false,
};
const log = { lines: [] as string[], say: (line: string) => log.lines.push(line) };
const said = () => log.lines.join('\n');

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
      return answer(0, [`ND-AGENT ${JSON.stringify({ version: '0.24.0', caps: node.caps })}`]);
    case 'docker.networkCreate': {
      const name = params['name'] as string;
      if (node.bridges.has(name)) return answer(1, [`Error response from daemon: network with name ${name} already exists`]);
      if (node.refusal && name === 'nd-proj-full') return answer(1, [node.refusal]);
      node.bridges.add(name);
      return answer(0, ['a'.repeat(64)]);
    }
    case 'docker.networkRm': {
      const name = params['name'] as string;
      if (!node.bridges.has(name)) return answer(1, [`Error response from daemon: network ${name} not found`]);
      if (node.removeRefusal && name === 'nd-proj-busy') return answer(1, [node.removeRefusal]);
      node.bridges.delete(name);
      return answer(0, [name]);
    }
    default:
      throw new Error(`unexpected op ${op}`);
  }
}
const opts = { label: 'edge-1 (#4)', sealed: true };

beforeEach(() => {
  node.calls = [];
  node.caps = ['docker.runSpec', 'docker.networkAlias'];
  node.bridges = new Set();
  node.refusal = null;
  node.removeRefusal = null;
  node.unreachable = false;
  node.throws = false;
  log.lines = [];
});

describe('nodeProjectJoins', () => {
  it('asks a node nothing when the service is of no such project', async () => {
    expect(await nodeProjectJoins(agent, [], 'web', opts, log.say)).toEqual([]);
    expect(node.calls).toEqual([]);
    expect(said()).toBe('');
  });

  it('makes each project\'s bridge on the node and names the join after the service', async () => {
    expect(await nodeProjectJoins(agent, ['shop', 'internal'], 'web', opts, log.say)).toEqual([
      { network: 'nd-proj-shop', alias: 'web' },
      { network: 'nd-proj-internal', alias: 'web' },
    ]);
    expect(node.calls.map((call) => [call.op, call.params])).toEqual([
      ['agent.ping', {}],
      ['docker.networkCreate', { name: 'nd-proj-shop', driver: 'bridge' }],
      ['docker.networkCreate', { name: 'nd-proj-internal', driver: 'bridge' }],
    ]);
    expect([...node.bridges]).toEqual(['nd-proj-shop', 'nd-proj-internal']);
    expect(said()).toBe('Created the project\'s bridge nd-proj-shop on edge-1 (#4)\nCreated the project\'s bridge nd-proj-internal on edge-1 (#4)');
  });

  it('a bridge the node already has is silent, and joined', async () => {
    node.bridges.add('nd-proj-shop');
    expect(await nodeProjectJoins(agent, ['shop'], 'web', opts, log.say)).toEqual([{ network: 'nd-proj-shop', alias: 'web' }]);
    expect(said()).toBe('');
  });

  it('an agent without docker.networkAlias is sent nothing, joins nothing, and the log says to update', async () => {
    node.caps = ['docker.runSpec', 'docker.ports'];
    expect(await nodeProjectJoins(agent, ['shop'], 'web', opts, log.say)).toEqual([]);
    expect(node.calls.map((call) => call.op)).toEqual(['agent.ping']);
    expect(node.bridges.size).toBe(0);
    expect(said()).toMatch(/^⚠ edge-1 \(#4\): the service is not joined to its project's private network — the project's other services cannot reach it by name from this node\. The agent on node edge-1 \(#4\) \(version 0\.24\.0\) cannot join a service to its project's private network under its own name\. Update the node agent/);
  });

  it('over an unsealed transport nothing is sent either', async () => {
    expect(await nodeProjectJoins(agent, ['shop'], 'web', { label: 'edge-1 (#4)', sealed: false }, log.say)).toEqual([]);
    expect(node.calls).toEqual([]);
    expect(said()).toMatch(/never sent in clear/);
  });

  it('a bridge the node cannot make is left out with the remedy; the other project is joined', async () => {
    node.refusal = 'Error response from daemon: all predefined address pools have been fully subnetted';
    expect(await nodeProjectJoins(agent, ['full', 'shop'], 'web', opts, log.say)).toEqual([{ network: 'nd-proj-shop', alias: 'web' }]);
    expect([...node.bridges]).toEqual(['nd-proj-shop']);
    expect(said()).toMatch(/⚠ edge-1 \(#4\): the project's bridge nd-proj-full could not be made \(Error response from daemon: all predefined address pools have been fully subnetted\) — the project's other services cannot reach it by name from this node\. Docker's default address pools have room for about 30 bridges/);
  });

  it('a caller that throws on a failed op is answered the same way', async () => {
    node.throws = true;
    node.refusal = 'Error response from daemon: all predefined address pools have been fully subnetted';
    expect(await nodeProjectJoins(agent, ['full', 'shop'], 'web', opts, log.say)).toEqual([{ network: 'nd-proj-shop', alias: 'web' }]);
    expect(said()).toMatch(/nd-proj-full could not be made/);
  });

  it('a node that cannot be reached joins nothing, and nothing fails', async () => {
    node.unreachable = true;
    expect(await nodeProjectJoins(agent, ['shop'], 'web', opts, log.say)).toEqual([]);
    expect(said()).toMatch(/Could not reach the agent on node edge-1 \(#4\)/);
  });
});

describe('removeNodeProjectBridges', () => {
  it('asks a node nothing when the service joined no project', async () => {
    await removeNodeProjectBridges({} as never, 4, [], log.say, 1, agent);
    expect(node.calls).toEqual([]);
  });

  it('takes each bridge off the node', async () => {
    node.bridges.add('nd-proj-shop');
    node.bridges.add('nd-proj-internal');
    await removeNodeProjectBridges(createFakeDb(), 4, ['shop', 'internal'], log.say, 1, agent);
    expect(node.calls.map((call) => [call.op, call.params])).toEqual([
      ['docker.networkRm', { name: 'nd-proj-shop' }],
      ['docker.networkRm', { name: 'nd-proj-internal' }],
    ]);
    expect(node.bridges.size).toBe(0);
    expect(said()).toBe('node #4: removed the project\'s bridge nd-proj-shop\nnode #4: removed the project\'s bridge nd-proj-internal');
  });

  it('a bridge a container is still on stays, and the log says so; one that is already gone is silent', async () => {
    node.bridges.add('nd-proj-busy');
    node.removeRefusal = 'Error response from daemon: network nd-proj-busy has active endpoints';
    await removeNodeProjectBridges(createFakeDb(), 4, ['busy', 'gone'], log.say, 1, agent);
    expect(node.bridges.has('nd-proj-busy')).toBe(true);
    expect(said()).toBe('node #4: the project\'s bridge nd-proj-busy stays: Error response from daemon: network nd-proj-busy has active endpoints');
  });

  it('F2244: a bridge another service of the project needs there stays, and so does every one when that cannot be read', async () => {
    node.bridges.add('nd-proj-shop');
    node.bridges.add('nd-proj-internal');
    await removeNodeProjectBridges(createFakeDb({ select: { projects: [{ slug: 'shop' }] } }), 4, ['shop', 'internal'], log.say, 1, agent);
    expect([...node.bridges]).toEqual(['nd-proj-shop']);
    expect(said()).toContain('nd-proj-shop stays: another service of the project is on this node');
    await removeNodeProjectBridges({ select: () => { throw new Error('database is locked'); } } as never, 4, ['shop'], log.say, 1, agent);
    expect([...node.bridges]).toEqual(['nd-proj-shop']);
    expect(said()).toContain('database is locked');
  });

  it('never throws', async () => {
    node.throws = true;
    node.unreachable = true;
    await expect(removeNodeProjectBridges(createFakeDb(), 4, ['shop'], log.say, 1, agent)).resolves.toBeUndefined();
    expect(said()).toBe('node #4: could not remove the project\'s bridge nd-proj-shop: connect ECONNREFUSED 10.0.0.5:4600');
  });
});
