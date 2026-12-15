import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asUser, buildTestApp, createFakeDb, svcRow } from './helpers.js';

/**
 * r225: a service with `serverId` runs on a remote node, so its lifecycle,
 * logs and teardown must go through that node's agent. They used to run the
 * LOCAL docker CLI: stop "succeeded" on a missing container while the node
 * kept serving, start/restart flagged the service `error`, logs were empty,
 * and delete left the node's container running.
 */
const execMocks = vi.hoisted(() => ({
  capture: vi.fn(async () => ''),
  run: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/exec.js', () => execMocks);

/**
 * The real agentOp contract: output reaches the sink, a non-zero exit THROWS
 * unless the caller tolerates it. `docker.volumeInspect` answers 1 (no such
 * volume) unless a test says otherwise.
 */
const nodeVolume = vi.hoisted(() => ({ exists: false, createdAt: '2020-01-01T00:00:00Z' }));
const agentImpl = vi.hoisted(
  () =>
    async (_db: unknown, _serverId: number, op: string, _params: unknown, sink: (l: string) => void, opts?: { tolerateExit?: boolean }) => {
      if (op === 'docker.volumeInspect') {
        const lines = nodeVolume.exists ? ['[{', `"CreatedAt": "${nodeVolume.createdAt}",`, '"Name": "nd-svc-web-data"}]'] : ['Error: No such volume'];
        for (const l of lines) sink(l);
        const exitCode = nodeVolume.exists ? 0 : 1;
        if (exitCode !== 0 && !opts?.tolerateExit) throw new Error(`agent ${op} exited with ${exitCode}`);
        return { exitCode, lines };
      }
      sink('ok');
      return { exitCode: 0, lines: ['ok'] };
    },
);
const agent = vi.hoisted(() => ({ agentOp: vi.fn(agentImpl), agentTransportSealed: vi.fn(async () => true) }));
vi.mock('../src/lib/agentClient.js', () => agent);

vi.mock('../src/engine/proxy.js', () => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  getAcmeEmail: vi.fn(async () => null),
  getStickyEnabledForService: vi.fn(async () => false),
  NETWORK: 'ninedeploy',
  TRAEFIK_CONTAINER: 'ninedeploy-traefik',
  TRAEFIK_IMAGE: 'traefik:3',
}));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true) }));
const files = vi.hoisted(() => ({ removeServiceFilesDir: vi.fn() }));
vi.mock('../src/lib/serviceFiles.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/serviceFiles.js')>()),
  removeServiceFilesDir: files.removeServiceFilesDir,
}));

// G2.2: whether the service has panel-served pages that keep it on the panel host.
const pages = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock('../src/lib/maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/maintenance.js')>()),
  panelHostOnlyRefusal: vi.fn(async () => pages.refusal),
}));

const restart = vi.hoisted(() => ({ limit: null as { maxRestarts: number; windowMinutes: number } | null }));
vi.mock('../src/lib/restartLimit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/restartLimit.js')>()),
  getRestartLimit: vi.fn(async () => restart.limit),
}));

const { servicesRoutes } = await import('../src/modules/services.js');

const remote = (over: Record<string, unknown> = {}) =>
  svcRow({ id: 1, type: 'docker', runtimeId: 'web-1-17', replicas: 2, serverId: 4, status: 'running', ...over });

async function appFor(svc: Record<string, unknown>) {
  const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: svc } }) });
  await app.register(servicesRoutes);
  return app;
}

const ops = () => agent.agentOp.mock.calls.map((c) => `${c[1]} ${c[2]} ${JSON.stringify(c[3])}`);

beforeEach(() => {
  vi.clearAllMocks();
  agent.agentOp.mockReset().mockImplementation(agentImpl);
  nodeVolume.exists = false;
});

// Plain-Docker node Start/Stop/Restart and capacity cases moved to
// nodeServiceLifecycle.test.ts, with real migrated SQLite and the durable dispatcher.
describe('remote-node service lifecycle (r225)', () => {


  const scaled = () => remote({ replicas: 1, runtimeReplicas: 3,
    autoscale: { metric: 'cpu', target: 50, minReplicas: 1, maxReplicas: 4, scaleUpSeconds: 60, scaleDownSeconds: 300 } });
  // X4: the service's bridge leaves the node with it — the proxy off it first, then the bridge.
  const bridgeGone = ['4 docker.networkDisconnect {"network":"nd-svc-web","container":"ninedeploy-proxy"}', '4 docker.networkRm {"name":"nd-svc-web"}'];



  it('removes stopped autoscale capacity together with serving containers on delete', async () => {
    const app = await appFor(scaled());
    expect((await app.inject({ method: 'DELETE', url: '/1', headers: asUser() })).statusCode).toBe(204);
    expect(ops()).toEqual([
      ...['web-1-17', 'web-1-17-r2', 'web-1-17-r3', 'web-1-17-r4'].map(name => `4 docker.rm ${JSON.stringify({ name })}`),
      '4 workspace.remove {"workspace":"web"}',
      ...bridgeGone,
    ]);
  });
  it('stops all autoscale capacity on the panel host too', async () => {
    const app = await appFor({ ...scaled(), serverId: null });
    expect((await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() })).statusCode).toBe(200);
    expect(execMocks.capture).toHaveBeenCalledWith('docker', ['stop', '-t', '5', 'web-1-17', 'web-1-17-r2', 'web-1-17-r3', 'web-1-17-r4']);
    expect(agent.agentOp).not.toHaveBeenCalled();
  });
  it('starts only the recorded autoscale serving count on the panel host', async () => {
    const app = await appFor({ ...scaled(), serverId: null });
    expect((await app.inject({ method: 'POST', url: '/1/start', headers: asUser() })).statusCode).toBe(200);
    expect(execMocks.capture).toHaveBeenCalledWith('docker', ['start', 'web-1-17', 'web-1-17-r2', 'web-1-17-r3']);
    expect(agent.agentOp).not.toHaveBeenCalled();
  });
  it('quiesces spare capacity before restarting serving members on the panel host', async () => {
    const app = await appFor({ ...scaled(), serverId: null });
    expect((await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() })).statusCode).toBe(200);
    expect(execMocks.capture.mock.calls).toEqual([
      ['docker', ['stop', '-t', '5', 'web-1-17-r4']],
      ['docker', ['restart', 'web-1-17', 'web-1-17-r2', 'web-1-17-r3']],
    ]);
  });








  it('reads logs from the node', async () => {
    agent.agentOp.mockImplementationOnce(async (_d, _s, _o, _p, sink) => {
      sink('2026-09-18T10:00:00Z hello from the node');
      return { exitCode: 0, lines: [] };
    });
    const app = await appFor(remote());
    const res = await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(res.json().lines).toContain('hello from the node');
  });

  it('removes the node containers on delete', async () => {
    const app = await appFor(remote());
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect([200, 204]).toContain(res.statusCode);
    // r662: …and the service's checkout on the node goes with them.
    expect(ops()).toEqual([
      '4 docker.rm {"name":"web-1-17"}',
      '4 docker.rm {"name":"web-1-17-r2"}',
      '4 workspace.remove {"workspace":"web"}',
      ...bridgeGone,
    ]);
  });

  it('0.16.5: removes the copies of its file mounts on the node on delete, only when it had files; an older agent does not fail it', async () => {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: remote() }, counts: { serviceFiles: [{ n: 2 }] } }) });
    await app.register(servicesRoutes);
    agent.agentOp.mockImplementation(async (_d, _s, op, params, sink, opts) => {
      if (op === 'file.removeMounts') throw new Error('agent file.removeMounts failed (400): {"error":{"code":"unknown_op"}}');
      return agentImpl(_d, _s, op, params, sink, opts);
    });
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
    expect(ops().slice(-4)).toEqual(['4 workspace.remove {"workspace":"web"}', ...bridgeGone, '4 file.removeMounts {"service":"web"}']);
  });

  it('0.16.5: a panel-host service without a port proxy has its file copies removed too (they stayed behind in 0.16.3–0.16.4)', async () => {
    const app = await appFor(remote({ serverId: null }));
    expect((await app.inject({ method: 'DELETE', url: '/1', headers: asUser() })).statusCode).toBe(204);
    expect(files.removeServiceFilesDir).toHaveBeenCalledWith('web');
  });

  it('takes a remote compose stack down by its project on delete', async () => {
    const app = await appFor(remote({ type: 'compose', slug: 'shop', replicas: 1 }));
    await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(ops()).toEqual(['4 docker.composeDown {"project":"ndcmp-shop"}', '4 workspace.remove {"workspace":"shop"}']);
  });

  it('retires the runtime where it runs when an operator moves the service to another node', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: remote({ replicas: 1 }), servers: { id: 5 } },
        update: { services: [remote({ serverId: 5, runtimeId: null, status: 'idle' })] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser({ isOperator: true }), payload: { serverId: 5 } });
    expect(res.statusCode).toBe(200);
    // r662: the destination is asked about a retained volume first, and the
    // old node's checkout is removed after the runtime.
    expect(ops()).toEqual([
      '5 docker.volumeInspect {"name":"nd-svc-web-data"}',
      '4 docker.rm {"name":"web-1-17"}',
      '4 workspace.remove {"workspace":"web"}',
      ...bridgeGone,
    ]);
  });
});

/**
 * r662: the slug-volume guard (r351/r466) only ran at CREATE. Moving a
 * service later mounted whatever `nd-svc-<slug>-data` the destination held —
 * a deleted service's data on that node — and every node kept the checkout
 * of every service ever built there.
 */
describe('r662: moving and deleting remote services', () => {
  const movingApp = async (svc = remote({ replicas: 1 })) => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: svc, servers: { id: 5 } },
        update: { services: [remote({ serverId: 5, runtimeId: null, status: 'idle' })] },
      }),
    });
    await app.register(servicesRoutes);
    return app;
  };

  it("refuses a move onto a node that holds a DELETED service's volume of the same slug, before retiring anything", async () => {
    nodeVolume.exists = true;
    nodeVolume.createdAt = '2020-01-01T00:00:00Z'; // older than the service row
    const app = await movingApp();
    const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser({ isOperator: true }), payload: { serverId: 5 } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_volume_retained');
    expect(ops()).toEqual(['5 docker.volumeInspect {"name":"nd-svc-web-data"}']);
  });

  it('refuses a move to a node while maintenance mode or custom error pages are on, before retiring anything (G2.2)', async () => {
    pages.refusal = 'Turn maintenance mode off before the service runs on a node';
    try {
      const app = await movingApp();
      const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser({ isOperator: true }), payload: { serverId: 5 } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({ code: 'move_panel_host_only', message: pages.refusal });
      expect(ops()).toEqual([]);
    } finally {
      pages.refusal = null;
    }
  });

  it('refuses a move with the restart-loop limit on to a node whose agent cannot take the ordered Stop (G1.3, P2)', async () => {
    restart.limit = { maxRestarts: 3, windowMinutes: 10 };
    try {
      const app = await movingApp();
      const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser({ isOperator: true }), payload: { serverId: 5 } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({ code: 'move_panel_host_only', message: expect.stringContaining('restart-loop limit') });
      // Only the target's capabilities were read; nothing was retired.
      expect(ops()).toEqual(['5 agent.ping {}']);
    } finally {
      restart.limit = null;
    }
  });

  it("allows a move back onto the node that holds the service's OWN volume (created after the row)", async () => {
    nodeVolume.exists = true;
    nodeVolume.createdAt = new Date(Date.now() + 60_000).toISOString();
    const app = await movingApp(remote({ replicas: 1, createdAt: new Date() }));
    const res = await app.inject({ method: 'PATCH', url: '/1', headers: asUser({ isOperator: true }), payload: { serverId: 5 } });
    expect(res.statusCode).toBe(200);
  });

  it('a node agent too old for workspace.remove does not fail the delete', async () => {
    agent.agentOp.mockImplementation(async (_d, _s, op, params, sink, opts) => {
      if (op === 'workspace.remove') throw new Error('agent workspace.remove failed (400): {"error":{"code":"unknown_op"}}');
      return agentImpl(_d, _s, op, params, sink, opts);
    });
    const app = await appFor(remote());
    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(204);
  });

  it('removes the checkout from a node that stops being a fan-out target', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: remote({ replicas: 1, image: 'nginx:1' }), servers: { id: 5 } },
        select: { serviceTargets: [{ id: 1, serverId: 5, runtimeId: null }, { id: 2, serverId: 6, runtimeId: null }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/targets', headers: asUser({ isOperator: true }), payload: { serverIds: [5] } });
    expect(res.statusCode).toBe(200);
    expect(ops()).toContain('6 workspace.remove {"workspace":"web"}');
    expect(ops()).not.toContain('5 workspace.remove {"workspace":"web"}');
  });

  it('refuses a NEW fan-out node while panel-served pages are on, and still keeps the ones it has (G2.2)', async () => {
    pages.refusal = 'Turn maintenance mode off before the service runs on a node';
    try {
      const app = await buildTestApp({
        db: createFakeDb({
          findFirst: { services: remote({ serverId: null, replicas: 1, image: 'nginx:1' }), servers: { id: 7 } },
          select: { serviceTargets: [{ id: 1, serverId: 5, runtimeId: null }] },
        }),
      });
      await app.register(servicesRoutes);
      const added = await app.inject({ method: 'PATCH', url: '/1/targets', headers: asUser({ isOperator: true }), payload: { serverIds: [5, 7] } });
      expect(added.statusCode).toBe(400);
      expect(added.json().error).toMatchObject({ code: 'move_panel_host_only', message: pages.refusal });
      expect(ops()).toEqual([]);
      const kept = await app.inject({ method: 'PATCH', url: '/1/targets', headers: asUser({ isOperator: true }), payload: { serverIds: [5] } });
      expect(kept.statusCode).toBe(200);
    } finally {
      pages.refusal = null;
    }
  });

  it("tears down fan-out targets read BEFORE the row's cascade removed them", async () => {
    // Model the FK cascade: once the service row is deleted, its target rows are gone.
    let cascaded = false;
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: remote({ replicas: 1 }) },
        select: { serviceTargets: () => (cascaded ? [] : [{ serverId: 6, runtimeId: 'web-t6-17' }]) },
        delete: {
          services: () => {
            cascaded = true;
            return [{ id: 1 }];
          },
        },
      }),
    });
    await app.register(servicesRoutes);
    const response = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(response.statusCode).toBe(204);
    expect(ops()).toEqual(
      expect.arrayContaining([
        '6 docker.stop {"name":"web-t6-17"}',
        '6 docker.rm {"name":"web-t6-17"}',
        '6 workspace.remove {"workspace":"web"}',
        '4 workspace.remove {"workspace":"web"}',
      ]),
    );
  });

  // F840: fanout.ts mounts `nd-svc-<slug>-data` on every target node — adding
  // one must ask that node the same question a move does, before any change.
  it("F840: refuses a new fan-out target that holds a DELETED service's volume, before tearing anything down", async () => {
    nodeVolume.exists = true;
    nodeVolume.createdAt = '2020-01-01T00:00:00Z'; // older than the service row
    const app = await buildTestApp({
      db: createFakeDb({
        findFirst: { services: remote({ replicas: 1, image: 'nginx:1' }), servers: { id: 5 } },
        select: { serviceTargets: [{ id: 2, serverId: 6, runtimeId: null }] },
      }),
    });
    await app.register(servicesRoutes);
    const res = await app.inject({ method: 'PATCH', url: '/1/targets', headers: asUser({ isOperator: true }), payload: { serverIds: [5] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_volume_retained');
    // Node 6 (being replaced) is untouched: the probe is the only agent call.
    expect(ops()).toEqual(['5 docker.volumeInspect {"name":"nd-svc-web-data"}']);
  });

  // F842: pm2 is exempt from the guard while docker cannot answer, so a pm2
  // row may never have been checked — leaving pm2 runs it on the service's node.
  it('F842: re-checks the node volume when a pinned pm2 service switches to docker', async () => {
    nodeVolume.exists = true;
    nodeVolume.createdAt = '2020-01-01T00:00:00Z';
    const app = await appFor(remote({ type: 'pm2', runtimeId: null, replicas: 1 }));
    const res = await app.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser({ isOperator: true }),
      payload: { type: 'docker', image: 'nginx:1', volumeMount: '/data' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_volume_retained');
    expect(ops()).toEqual(['4 docker.volumeInspect {"name":"nd-svc-web-data"}']);
  });
});

/** r667: `--tail 300` bounds lines, not bytes — the local logs read is byte-capped too. */
describe('r667: local container logs are byte-bounded', () => {
  it('passes an output ceiling to the docker logs capture', async () => {
    const app = await appFor(remote({ serverId: null }));
    await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(execMocks.capture).toHaveBeenCalledWith(
      'docker',
      ['logs', '--tail', '300', '--timestamps', 'web-1-17'],
      { maxOutputBytes: 8 * 1024 * 1024 },
    );
  });
});

/** 0.16.3: `?tail=N` for search and download in the panel, clamped to 1..5000. */
describe('runtime logs ?tail', () => {
  it('reads the asked number of lines locally, clamped; an unusable value reads as 300', async () => {
    const app = await appFor(remote({ serverId: null }));
    for (const [query, tail] of [['?tail=2000', '2000'], ['?tail=99999', '5000'], ['?tail=all', '300']] as const) {
      execMocks.capture.mockClear();
      await app.inject({ method: 'GET', url: `/1/logs${query}`, headers: asUser() });
      expect(execMocks.capture).toHaveBeenCalledWith('docker', ['logs', '--tail', tail, '--timestamps', 'web-1-17'], { maxOutputBytes: 8 * 1024 * 1024 });
    }
  });

  it('passes it to the node agent as a string', async () => {
    const app = await appFor(remote());
    await app.inject({ method: 'GET', url: '/1/logs?tail=1000', headers: asUser() });
    expect(ops()).toContain('4 docker.logs {"name":"web-1-17","tail":"1000"}');
  });
});
