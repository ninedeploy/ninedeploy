/**
 * X4: the overlay a project's Swarm services share — lib/projectOverlay.ts.
 *
 * Who makes it, who joins it and under which name, who stays off (a node's
 * plain containers, previews, projects without a Swarm service), and that it
 * goes only when nothing needs it. A real database; Docker is a small fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, projects, runMigrations, servers, serviceProjects, services } from '@ninedeploy/db';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  /** Networks that exist, by name: what `network inspect` prints. */
  networks: new Map<string, string>(),
  /** `docker ps -a` by service id. */
  containers: new Map<string, string>(),
  /** The networks a container is on, as `docker inspect` prints them. */
  joined: new Map<string, string>(),
  held: '',
  fail: null as RegExp | null,
}));
vi.mock('../../src/lib/exec.js', async (original) => ({
  ...(await original<typeof import('../../src/lib/exec.js')>()),
  capture: vi.fn(async (_tool: string, args: string[]) => {
    if (args[0] === 'network' && args[1] === 'inspect') {
      const found = h.networks.get(args.at(-1)!);
      if (found === undefined) throw new Error('No such network');
      return found;
    }
    if (args[0] === 'ps') {
      const label = args.find((a) => a.startsWith('label=ninedeploy.service='));
      return label ? (h.containers.get(label.split('=').at(-1)!) ?? '') : h.held;
    }
    if (args[0] === 'inspect') return h.joined.get(args[1]!) ?? '{}';
    return '';
  }),
  run: vi.fn(async (_tool: string, args: string[]) => {
    const line = args.join(' ');
    h.calls.push(line);
    if (h.fail?.test(line)) throw new Error('daemon refused');
    if (args[1] === 'create') h.networks.set(args.at(-1)!, 'overlay|{"encrypted":""}');
  }),
}));

const { deploymentProjectOverlays, joinProjectOverlays, prepareSwarmProjectOverlays, projectOverlayName, projectsWithSwarmService, removeProjectOverlayIfUnused } =
  await import('../../src/lib/projectOverlay.js');
const { isManagedNetwork, isJoinableManagedNetwork } = await import('../../src/lib/managedNamespace.js');

const SHOP = { id: 1, slug: 'shop' };
const OVERLAY = 'overlay|{"encrypted":""}';
let db: DB;
let close: () => void;
const log: string[] = [];
const sink = (line: string) => void log.push(line);
const ids: Record<string, number> = {};

beforeEach(async () => {
  h.calls.length = 0; log.length = 0; h.networks.clear(); h.containers.clear(); h.joined.clear(); h.held = ''; h.fail = null;
  const made = createDb({ url: ':memory:' });
  db = made.db; close = () => made.client.close();
  await runMigrations(db);
  const [shop] = await db.insert(projects).values({ name: 'Shop', slug: 'shop', privateNetwork: true } as never).returning();
  const [off] = await db.insert(projects).values({ name: 'Off', slug: 'off', privateNetwork: false } as never).returning();
  const [node] = await db.insert(servers).values({ name: 'edge', host: 'h', port: 1, tokenEncrypted: 'x' } as never).returning();
  const add = async (slug: string, values: Record<string, unknown>, project = shop!.id) => {
    const [row] = await db.insert(services).values({ name: slug, slug, type: 'docker', image: 'nginx', ...values } as never).returning();
    await db.insert(serviceProjects).values({ serviceId: row!.id, projectId: project } as never);
    ids[slug] = row!.id;
  };
  await add('web', { orchestrator: 'swarm' });
  await add('api', {});
  await add('edge-api', { serverId: node!.id });
  await add('api-pr-1', { isEphemeralPreview: true });
  await add('alone', { orchestrator: 'swarm' }, off!.id);
});
afterEach(() => close());

describe('the name', () => {
  it('is managed, never joined by hand, and none of those the proxy re-attaches itself to', () => {
    const name = projectOverlayName(12);
    expect(name).toBe('nd-projnet-12');
    expect(isManagedNetwork(name)).toBe(true);
    expect(isJoinableManagedNetwork(name)).toBe(false);
    for (const filter of ['nd-svc-', 'ndcmp-', 'nd-swarm-', 'nd-proj-']) expect(name).not.toContain(filter);
  });
});

describe('which projects', () => {
  it('those with the private network on and a Swarm service of their own', async () => {
    expect([...(await projectsWithSwarmService(db))]).toEqual([[1, { id: 1, slug: 'shop', key: '1_shop' }]]);
    expect(await deploymentProjectOverlays(db, ['1_shop', '2_off'])).toEqual([SHOP]);
    expect(await deploymentProjectOverlays(db, [])).toEqual([]);
  });
});

describe('a Swarm deploy', () => {
  it('makes the encrypted overlay and puts the panel host\'s containers on it, each under its service\'s slug', async () => {
    h.containers.set(String(ids['api']), 'api-7\napi-7-r2\n');
    h.containers.set(String(ids['edge-api']), 'edge-api-3\n');
    h.containers.set(String(ids['api-pr-1']), 'api-pr-1-4\n');
    h.joined.set('api-7-r2', '{"nd-projnet-1":{}}');
    expect(await prepareSwarmProjectOverlays(db, ['1_shop'], sink)).toEqual(['nd-projnet-1']);
    expect(h.calls).toEqual([
      'network create --driver overlay --opt encrypted --attachable nd-projnet-1',
      'network connect --alias api --gw-priority -1 nd-projnet-1 api-7',
    ]);
    expect(log.join('\n')).toMatch(/edge-api of project "shop" runs on a node as a plain container/);
  });

  it('leaves the service without it when it cannot be made, or when a network of that name is not ours', async () => {
    h.fail = /network create/;
    expect(await prepareSwarmProjectOverlays(db, ['1_shop'], sink)).toEqual([]);
    expect(log.join('\n')).toMatch(/does not join the private network of project "shop"/);
    h.networks.set('nd-projnet-1', 'overlay|{}');
    expect(await prepareSwarmProjectOverlays(db, ['1_shop'], sink)).toEqual([]);
    expect(log.at(-1)).toMatch(/WITHOUT data-plane encryption/);
  });

  it('a new project that takes a deleted one\'s slug gets a network of its own', async () => {
    await prepareSwarmProjectOverlays(db, ['1_shop'], sink);
    await db.delete(projects);
    await db.insert(projects).values({ name: 'Shop', slug: 'shop', privateNetwork: true } as never);
    const [now] = await db.select().from(projects);
    expect(await prepareSwarmProjectOverlays(db, ['1_shop'], sink)).toEqual([]);
    const [name] = await prepareSwarmProjectOverlays(db, [`${now!.id}_shop`], sink);
    expect(name).toMatch(/^nd-projnet-\d+$/);
    expect(name).not.toBe('nd-projnet-1');
  });

  it('goes on when one container cannot join', async () => {
    h.containers.set(String(ids['api']), 'api-7\napi-8\n');
    h.fail = / api-7$/;
    expect(await prepareSwarmProjectOverlays(db, ['1_shop'], sink)).toEqual(['nd-projnet-1']);
    expect(h.calls.at(-1)).toMatch(/ api-8$/);
    expect(log.join('\n')).toMatch(/api-7 could not join nd-projnet-1/);
  });
});

describe('a Docker deploy on the panel host', () => {
  it('joins the overlay that is there, and never makes one', async () => {
    await joinProjectOverlays([SHOP], 'api-9', 'api', sink);
    expect(h.calls).toEqual([]);
    expect(log.join('\n')).toMatch(/has no Swarm network yet/);
    h.networks.set('nd-projnet-1', OVERLAY);
    await joinProjectOverlays([SHOP], 'api-9', 'api', sink);
    expect(h.calls).toEqual(['network connect --alias api --gw-priority -1 nd-projnet-1 api-9']);
  });

  it('says a join that fails and goes on', async () => {
    h.networks.set('nd-projnet-1', OVERLAY);
    h.fail = /connect/;
    await expect(joinProjectOverlays([SHOP], 'api-9', 'api', sink)).resolves.toBeUndefined();
    expect(log.join('\n')).toMatch(/api-9 could not join nd-projnet-1 \(daemon refused\)/);
  });
});

describe('removal', () => {
  it('waits for the last Swarm service and for every container of this host', async () => {
    h.networks.set('nd-projnet-1', OVERLAY);
    await removeProjectOverlayIfUnused(db, 1, sink);
    expect(h.calls).toEqual([]);
    await db.delete(services);
    h.held = 'api-7\n';
    await removeProjectOverlayIfUnused(db, 1, sink);
    expect(h.calls).toEqual([]);
    expect(log.at(-1)).toMatch(/stays: api-7 still on it/);
    h.held = '';
    await removeProjectOverlayIfUnused(db, 1, sink);
    expect(h.calls).toEqual(['network rm nd-projnet-1']);
  });

  it('asks nothing of a host that has none', async () => {
    await db.delete(services);
    await removeProjectOverlayIfUnused(db, 1, sink);
    expect(h.calls).toEqual([]);
    expect(log).toEqual([]);
  });
});
