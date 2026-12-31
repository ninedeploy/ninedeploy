/**
 * X4: a project's private network — lib/projectNetwork.ts on the panel host.
 *
 * The bridge's name, which projects a service joins, and the three Docker
 * calls a deploy makes: the bridge, the join under the service's slug with a
 * lower gateway priority, and the removal that a member stops. Docker is a
 * map from argv to its answer; the database is the shared fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slug } from '@ninedeploy/schemas';
import { createFakeDb } from '../helpers.js';

const execState = vi.hoisted(() => ({
  byArgs: new Map<string, { stdout?: string; throw?: Error }>(),
  runCalls: [] as Array<{ tool: string; args: string[] }>,
}));

vi.mock('../../src/lib/exec.js', () => ({
  capture: vi.fn(async (tool: string, args: string[] = []) => {
    const key = `${tool} ${args.join(' ')}`;
    const answer = execState.byArgs.get(key);
    if (answer?.throw) throw answer.throw;
    return answer?.stdout ?? '';
  }),
  run: vi.fn(async (tool: string, args: string[] = []) => {
    execState.runCalls.push({ tool, args });
    const key = `${tool} ${args.join(' ')}`;
    const answer = execState.byArgs.get(key);
    if (answer?.throw) throw answer.throw;
  }),
}));

import {
  deploymentProjectNetworks,
  ensureProjectBridge,
  joinProjectBridge,
  joinProjectNetworks,
  privateNetworkProjects,
  projectBridgeName,
  projectNetworkKey,
  removeProjectBridgeIfEmpty,
} from '../../src/lib/projectNetwork.js';

const LIST = 'docker network ls --filter name=^nd-proj-shop$ --format {{.Name}}';
const CREATE = 'docker network create nd-proj-shop';
const MEMBERS = 'docker ps -a --filter network=nd-proj-shop --format {{.Names}}';
const INSPECT = 'docker inspect web-3 --format {{json .NetworkSettings.Networks}}';
const JOIN = 'docker network connect --alias web --gw-priority -1 nd-proj-shop web-3';
const JOIN_PLAIN = 'docker network connect --alias web nd-proj-shop web-3';

beforeEach(() => {
  execState.byArgs.clear();
  execState.runCalls.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('projectBridgeName', () => {
  it('names the bridge after the project', () => {
    expect(projectBridgeName('shop')).toBe('nd-proj-shop');
  });
});

describe('F2504: projectNetworkKey', () => {
  it('carries the id, so a later project of the same slug has a bridge of its own', () => {
    const first = projectNetworkKey({ id: 12, slug: 'shop', networkById: true });
    const second = projectNetworkKey({ id: 31, slug: 'shop', networkById: true });
    expect(projectBridgeName(first)).toBe('nd-proj-12_shop');
    expect(second).not.toBe(first);
  });

  it('a project from before keeps its bridge, and no new project can be named into it', () => {
    expect(projectNetworkKey({ id: 12, slug: 'shop', networkById: false })).toBe('shop');
    // An underscore is in every new key and in no slug.
    expect(slug.safeParse(projectNetworkKey({ id: 12, slug: 'shop', networkById: true })).success).toBe(false);
  });
});

describe('privateNetworkProjects', () => {
  it('names the projects of the service whose private network is on', async () => {
    const db = createFakeDb({ select: { service_projects: [{ slug: 'shop' }, { slug: 'internal' }] } });
    expect(await privateNetworkProjects(db, 7)).toEqual(['shop', 'internal']);
  });

  it('names none for a service of no such project', async () => {
    expect(await privateNetworkProjects(createFakeDb(), 7)).toEqual([]);
  });
});

describe('deploymentProjectNetworks', () => {
  const local = { id: 7, type: 'docker', serverId: null, isEphemeralPreview: false, previewParentServiceId: null };
  const asked = createFakeDb({ select: { service_projects: [{ slug: 'shop' }] } });

  it('a docker service of the panel host joins the projects whose network is on', async () => {
    expect(await deploymentProjectNetworks(asked, local)).toEqual(['shop']);
  });

  it('a preview never joins — ephemeral or kept — nor another type', async () => {
    const none = createFakeDb({ select: { service_projects: [{ slug: 'shop' }] } });
    for (const service of [
      { ...local, isEphemeralPreview: true, previewParentServiceId: 3 },
      { ...local, previewParentServiceId: 3 },
      { ...local, type: 'compose' },
    ]) {
      expect(await deploymentProjectNetworks(none, service)).toEqual([]);
    }
  });

  it('a node service carries its projects too — there the agent joins each bridge (lib/nodeProjectNetwork.ts)', async () => {
    expect(await deploymentProjectNetworks(asked, { ...local, serverId: 4 })).toEqual(['shop']);
  });
});

describe('ensureProjectBridge', () => {
  it('makes the bridge when it is not there, and says so', async () => {
    const log = vi.fn();
    expect(await ensureProjectBridge('shop', log)).toBe('nd-proj-shop');
    expect(execState.runCalls).toEqual([{ tool: 'docker', args: ['network', 'create', 'nd-proj-shop'] }]);
    expect(log).toHaveBeenCalledWith('creating the project\'s bridge nd-proj-shop');
  });

  it('asks Docker for the exact name and is silent when the bridge exists', async () => {
    execState.byArgs.set(LIST, { stdout: 'nd-proj-shop\nnd-proj-shop-2\n' });
    const log = vi.fn();
    expect(await ensureProjectBridge('shop', log)).toBe('nd-proj-shop');
    expect(execState.runCalls).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('joinProjectBridge', () => {
  it('makes the bridge and joins the container under its alias with a lower gateway priority', async () => {
    const log = vi.fn();
    await joinProjectBridge('shop', 'web-3', 'web', log);
    expect(execState.runCalls.map((call) => call.args)).toEqual([
      ['network', 'create', 'nd-proj-shop'],
      ['network', 'connect', '--alias', 'web', '--gw-priority', '-1', 'nd-proj-shop', 'web-3'],
    ]);
    expect(log).toHaveBeenCalledWith('joining web-3 to nd-proj-shop as "web"');
  });

  it('joins nothing when the container is already on the bridge', async () => {
    execState.byArgs.set(INSPECT, { stdout: JSON.stringify({ 'nd-svc-web': {}, 'nd-proj-shop': {} }) });
    await joinProjectBridge('shop', 'web-3', 'web', vi.fn());
    expect(execState.runCalls).toEqual([]);
  });

  it('on a daemon without gateway priorities, joins without the flag', async () => {
    execState.byArgs.set(LIST, { stdout: 'nd-proj-shop\n' });
    execState.byArgs.set(JOIN, { throw: new Error('unknown flag: --gw-priority') });
    await joinProjectBridge('shop', 'web-3', 'web', vi.fn());
    expect(execState.runCalls.map((call) => call.args)).toEqual([
      ['network', 'connect', '--alias', 'web', '--gw-priority', '-1', 'nd-proj-shop', 'web-3'],
      ['network', 'connect', '--alias', 'web', 'nd-proj-shop', 'web-3'],
    ]);
  });

  it('any other refusal is the caller\'s to hear', async () => {
    execState.byArgs.set(JOIN, { throw: new Error('Error response from daemon: No such container: web-3') });
    await expect(joinProjectBridge('shop', 'web-3', 'web', vi.fn())).rejects.toThrow(/No such container/);
    expect(execState.runCalls).toHaveLength(2);
  });
});

describe('joinProjectNetworks', () => {
  it('joins every bridge of the list in order', async () => {
    await joinProjectNetworks(['shop', 'internal'], 'web-3', 'web', vi.fn());
    expect(execState.runCalls.filter((call) => call.args[0] === 'network' && call.args[1] === 'connect').map((call) => call.args[6])).toEqual([
      'nd-proj-shop',
      'nd-proj-internal',
    ]);
  });

  it('a refused join is said with the next step and the deploy goes on', async () => {
    execState.byArgs.set(JOIN, { throw: new Error('Error response from daemon: No such container: web-3') });
    execState.byArgs.set(JOIN_PLAIN, { throw: new Error('Error response from daemon: No such container: web-3') });
    const log = vi.fn();
    await expect(joinProjectNetworks(['shop', 'internal'], 'web-3', 'web', log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('⚠ web-3 could not join the project\'s bridge nd-proj-shop'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cannot reach it by name until its next deploy.'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('nd-proj-internal'));
  });

  it('when the address pools are full, says so with the remedy', async () => {
    execState.byArgs.set(CREATE, { throw: new Error('could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network: all predefined address pools have been fully subnetted') });
    const log = vi.fn();
    await joinProjectNetworks(['shop'], 'web-3', 'web', log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('about 30 bridges in all'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"default-address-pools"'));
  });
});

describe('removeProjectBridgeIfEmpty', () => {
  it('removes the bridge when nothing runs on it', async () => {
    execState.byArgs.set(MEMBERS, { stdout: '' });
    const log = vi.fn();
    await removeProjectBridgeIfEmpty('shop', log);
    expect(execState.runCalls).toEqual([{ tool: 'docker', args: ['network', 'rm', 'nd-proj-shop'] }]);
    expect(log).toHaveBeenCalledWith('removed the project\'s bridge nd-proj-shop');
  });

  it('keeps the bridge while a container is on it, and names it', async () => {
    execState.byArgs.set(MEMBERS, { stdout: 'web-3\napi-2\n' });
    const log = vi.fn();
    await removeProjectBridgeIfEmpty('shop', log);
    expect(execState.runCalls).toEqual([]);
    expect(log).toHaveBeenCalledWith('the project\'s bridge nd-proj-shop stays: web-3, api-2 still on it');
  });

  it('F2244: a stopped container keeps the bridge — `network inspect` does not name it, and without the bridge it never starts again', async () => {
    execState.byArgs.set('docker network inspect nd-proj-shop --format {{range .Containers}}{{.Name}} {{end}}', { stdout: ' ' });
    execState.byArgs.set(MEMBERS, { stdout: 'stopped-api-7\n' });
    const log = vi.fn();
    await removeProjectBridgeIfEmpty('shop', log);
    expect(execState.runCalls).toEqual([]);
    expect(log).toHaveBeenCalledWith('the project\'s bridge nd-proj-shop stays: stopped-api-7 still on it');
  });

  it('F2244: keeps the bridge when Docker does not say what is on it', async () => {
    execState.byArgs.set(MEMBERS, { throw: new Error('Cannot connect to the Docker daemon') });
    const log = vi.fn();
    await expect(removeProjectBridgeIfEmpty('shop', log)).resolves.toBeUndefined();
    expect(execState.runCalls).toEqual([]);
    expect(log.mock.calls.flat().join('\n')).toContain('Cannot connect to the Docker daemon');
  });

  it('is silent when the bridge is already gone', async () => {
    execState.byArgs.set(MEMBERS, { stdout: '' });
    execState.byArgs.set('docker network rm nd-proj-shop', { throw: new Error('network nd-proj-shop not found') });
    const log = vi.fn();
    await expect(removeProjectBridgeIfEmpty('shop', log)).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});
