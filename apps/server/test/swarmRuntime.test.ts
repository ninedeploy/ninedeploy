import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asUser, buildTestApp, createFakeDb, svcRow } from './helpers.js';

/**
 * Multi-node T7: what reads `services.runtimeId` for a Swarm service (design
 * §7.4 "Where 0.16 handles orchestrator='swarm' explicitly"): logs, stop /
 * start / restart, the terminal's local task, stats, the doctor, the runtime
 * reconcile, deletion. A Swarm runtime id is `nd-<slug>_web`; no other
 * runtime can look like one, so every non-Swarm service keeps its exact
 * behaviour (the existing lifecycle tests pin that). The static case at the
 * end lists every runtimeId reader and requires a Swarm branch or a stated
 * exemption in each, so a new reader cannot silently mistreat a Swarm row.
 */

const h = vi.hoisted(() => ({
  docker: [] as string[][],
  answers: new Map<string, string>(),
}));
vi.mock('../src/lib/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/exec.js')>()),
  capture: vi.fn(async (_c: string, args: string[]) => {
    h.docker.push(args);
    for (const [prefix, out] of h.answers) if (args.join(' ').startsWith(prefix)) return out;
    return '';
  }),
  run: vi.fn(async (_c: string, args: string[]) => {
    h.docker.push(args);
  }),
  sleep: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/agentClient.js', () => ({ agentOp: vi.fn(), agentTransportSealed: vi.fn(async () => true) }));
vi.mock('../src/engine/proxy.js', () => ({
  writeDynamicConfig: vi.fn(async () => undefined),
  getAcmeEmail: vi.fn(async () => null),
  getStickyEnabledForService: vi.fn(async () => false),
  NETWORK: 'ninedeploy',
  TRAEFIK_CONTAINER: 'ninedeploy-traefik',
  TRAEFIK_IMAGE: 'traefik:3',
}));
vi.mock('../src/engine/logs.js', () => ({ deleteLog: vi.fn(() => true) }));

const swarm = await import('../src/lib/swarm.js');
const { servicesRoutes } = await import('../src/modules/services.js');

beforeEach(() => {
  h.docker = [];
  h.answers = new Map();
});

describe('Swarm runtime ids', () => {
  it('nd-<slug>_web is a Swarm runtime; no container, compose or PM2 runtime can look like one', () => {
    expect(swarm.isSwarmRuntimeId('nd-web_web')).toBe(true);
    expect(swarm.swarmSlugOf('nd-my-app_web')).toBe('my-app');
    for (const other of ['web-12', 'web-12-r2', 'nd-web-12', 'ndcmp-web-app-1', 'ndcmp-web-my_web-1', 'nd-app-web', 'web-pr-3-9', null, undefined, '']) {
      expect(swarm.isSwarmRuntimeId(other), String(other)).toBe(false);
    }
    expect([swarm.swarmStackName('web'), swarm.swarmServiceName('web'), swarm.swarmNetworkName('web'), swarm.swarmPreloadLabel('web')]).toEqual([
      'nd-web',
      'nd-web_web',
      'nd-swarm-web',
      'nd.preload.web',
    ]);
  });
});

describe('the managed namespace covers Swarm (review L3)', () => {
  it('nd-swarm-<slug> overlays and nd-<slug>_web.<slot>.<task> task containers are NineDeploy’s', async () => {
    const { isManagedContainer, isManagedNetwork } = await import('../src/lib/managedNamespace.js');
    expect(isManagedNetwork('nd-swarm-web')).toBe(true);
    expect(isManagedNetwork('nd-swarm-probe-0a1b2c3d')).toBe(true);
    expect(isManagedNetwork('my-swarm-web')).toBe(false);
    expect(isManagedContainer('nd-web_web.1.abcdef0123456789')).toBe(true);
    expect(isManagedContainer('nd-my-app_web.12.x')).toBe(true);
    expect(isManagedContainer('nd-web_web')).toBe(false);
    expect(isManagedContainer('web_web.1.x')).toBe(false);
  });
});

describe('swarmRuntimeOf: the one place that decides a row runs on Swarm (review L1)', () => {
  it('a compose service whose container_name is nd-victim_web is never Swarm, so nothing of nd-victim is touched', () => {
    // The compose service's runtime id is its first container's name, which the compose file sets.
    expect(swarm.swarmRuntimeOf({ runtimeId: 'nd-victim_web', slug: 'attacker', type: 'compose', orchestrator: null })).toBeNull();
    expect(swarm.swarmRuntimeOf({ runtimeId: 'nd-victim_web', slug: 'victim', type: 'compose', orchestrator: null })).toBeNull();
    // Any other type: the runtime id must name the service's own stack.
    expect(swarm.swarmRuntimeOf({ runtimeId: 'nd-victim_web', slug: 'attacker', type: 'docker', orchestrator: 'swarm' })).toBeNull();
    expect(swarm.swarmRuntimeOf({ runtimeId: 'web-12', slug: 'web', orchestrator: 'swarm' })).toBeNull();
    // Its own stack: Swarm, also after switching back to containers (until the next deploy retires the stack).
    expect(swarm.swarmRuntimeOf({ runtimeId: 'nd-victim_web', slug: 'victim', type: 'docker', orchestrator: 'swarm' })).toBe('nd-victim_web');
    expect(swarm.swarmRuntimeOf({ runtimeId: 'nd-victim_web', slug: 'victim', type: 'docker', orchestrator: null })).toBe('nd-victim_web');
  });
});

describe('the runtime helpers (lib/swarm.ts)', () => {
  it('scale / restart / logs', async () => {
    await swarm.scaleSwarmService('nd-web_web', 0);
    await swarm.scaleSwarmService('nd-web_web', 50);
    await swarm.restartSwarmService('nd-web_web', 3);
    await swarm.restartSwarmService('nd-web_web', 0);
    await swarm.swarmServiceLogs('nd-web_web');
    await swarm.swarmServiceLogs('nd-web_web', 2000);
    expect(h.docker).toEqual([
      ['service', 'scale', '--detach', 'nd-web_web=0'],
      ['service', 'scale', '--detach', 'nd-web_web=10'],
      // A restart after a Stop must bring the tasks back, not force an update of 0 tasks.
      ['service', 'update', '--force', '--replicas', '3', '--detach', 'nd-web_web'],
      ['service', 'update', '--force', '--replicas', '1', '--detach', 'nd-web_web'],
      ['service', 'logs', '--tail', '300', '--timestamps', 'nd-web_web'],
      ['service', 'logs', '--tail', '2000', '--timestamps', 'nd-web_web'],
    ]);
  });

  it('R2: the log history is in time order, newest `tail` lines (the CLI tails each task and prints them one after another)', async () => {
    // Captured from `docker service logs --timestamps --tail 3` on a real two-task service.
    h.answers.set(
      'service logs',
      [
        '2026-11-06T13:51:40.215274259Z nd-web_web.2.z2qbzmghn2j6@65e06693ce6c    | tick 2 from aa7e3c7f63f6',
        '2026-11-06T13:51:42.216499096Z nd-web_web.2.z2qbzmghn2j6@65e06693ce6c    | tick 3 from aa7e3c7f63f6',
        '2026-11-06T13:51:44.218084204Z nd-web_web.2.z2qbzmghn2j6@65e06693ce6c    | tick 4 from aa7e3c7f63f6',
        '2026-11-06T13:51:40.05085Z nd-web_web.1.t5uaffpngm06@65e06693ce6c    | tick 2 from 2e5d531a5ecc',
        '2026-11-06T13:51:42.052050205Z nd-web_web.1.t5uaffpngm06@65e06693ce6c    | tick 3 from 2e5d531a5ecc',
        '2026-11-06T13:51:44.05355639Z nd-web_web.1.t5uaffpngm06@65e06693ce6c    | tick 4 from 2e5d531a5ecc',
        '',
      ].join('\n'),
    );
    const out = (await swarm.swarmServiceLogs('nd-web_web', 3)).split('\n');
    expect(out.map((l) => l.replace(/^\S+ (\S+?)\.\w+@\S+ +\| /, '$1 '))).toEqual([
      'nd-web_web.2 tick 3 from aa7e3c7f63f6',
      'nd-web_web.1 tick 4 from 2e5d531a5ecc',
      'nd-web_web.2 tick 4 from aa7e3c7f63f6',
    ]);
    // A trimmed nanosecond field sorts as its padded value; a line without a timestamp stays after the line before it.
    expect(swarm.newestLogLines('2026-01-01T00:00:00.5Z b\n2026-01-01T00:00:00.123456789Z a\ncontinued\n', 10).split('\n')).toEqual([
      '2026-01-01T00:00:00.123456789Z a',
      'continued',
      '2026-01-01T00:00:00.5Z b',
    ]);
    expect(swarm.newestLogLines('', 10)).toBe('');
  });

  it('R2: the running tasks wherever they run, and one task’s lines through the manager', async () => {
    h.answers.set('service ps --filter desired-state=running', [
      '9fdlsd9o34fxax3sserg36aj0 nd-web_web.1',
      'rdjoppwox65cdgiy5zx2r7t4m nd-web_web.2',
      'tooshort nd-web_web.3',
      'zzzzzzzzzzzzzzzzzzzzzzzzz nd-other_web.1',
    ].join('\n'));
    expect(await swarm.runningSwarmTasks('nd-web_web')).toEqual([
      { id: '9fdlsd9o34fxax3sserg36aj0', name: 'nd-web_web.1.9fdlsd9o34fx' },
      { id: 'rdjoppwox65cdgiy5zx2r7t4m', name: 'nd-web_web.2.rdjoppwox65c' },
    ]);
    const { run } = await import('../src/lib/exec.js');
    vi.mocked(run).mockImplementationOnce(async (_c, args, _o, onLine) => {
      h.docker.push(args);
      for (const l of ['2026-11-06T13:52:48.361895352Z a', '2026-11-06T13:52:50Z b', '2026-11-06T13:52:52Z c']) onLine?.(l);
    });
    expect(await swarm.swarmTaskLogsSince('9fdlsd9o34fxax3sserg36aj0', '2026-11-06T13:52:00Z', 2)).toEqual(['2026-11-06T13:52:48.361895352Z a', '2026-11-06T13:52:50Z b']);
    expect(h.docker).toContainEqual(['service', 'logs', '--raw', '--timestamps', '--since', '2026-11-06T13:52:00Z', '9fdlsd9o34fxax3sserg36aj0']);
    await expect(swarm.swarmTaskLogsSince('nd-web_web', 'x', 1)).rejects.toThrow(/not a Swarm task id/);
  });

  it('the terminal / job task: a local task by slot, else where the replica runs', async () => {
    h.answers.set('ps --filter label=com.docker.swarm.service.name=nd-web_web', 'nd-web_web.2.xyz\nnd-web_web.1.abc\nother');
    expect(await swarm.localSwarmTaskFor('nd-web_web')).toEqual({ container: 'nd-web_web.1.abc' });
    expect(await swarm.localSwarmTaskFor('nd-web_web', 2)).toEqual({ container: 'nd-web_web.2.xyz' });
    h.answers.set('service ps', 'nd-web_web.3 edge-node');
    expect(await swarm.localSwarmTaskFor('nd-web_web', 3)).toEqual({ refusal: expect.stringMatching(/Replica 3 .* runs on node edge-node, not on the panel host; open a node terminal there/) });
    h.answers.clear();
    expect(await swarm.localSwarmTaskFor('nd-web_web')).toEqual({ refusal: expect.stringMatching(/No replica of this Swarm service runs on the panel host/) });
  });

  it('stats (P1): one task’s worth, the average of every running task wherever it runs; unknown unless each was measured', () => {
    const A = 'a'.repeat(25), B = 'b'.repeat(25), OLD = 'o'.repeat(25);
    const local = new Map([
      [`nd-web_web.1.${A}`, { name: `nd-web_web.1.${A}`, cpuPct: 1.5, memBytes: 100, memLimitBytes: 1000 }],
      [`nd-web_webx.1.${A}`, { name: 'x', cpuPct: 9, memBytes: 9, memLimitBytes: 9 }],
    ]);
    const worker = new Map([
      [`nd-web_web.2.${B}`, { name: `nd-web_web.2.${B}`, cpuPct: 2, memBytes: 50, memLimitBytes: 0 }],
      // A stale sample of a replaced task: no running task matches it.
      [`nd-web_web.2.${OLD}`, { name: `nd-web_web.2.${OLD}`, cpuPct: 90, memBytes: 9000, memLimitBytes: 0 }],
    ]);
    const running = [{ id: A }, { id: B }];
    // Compared with the per-task limit by alerts and sizing hints, like a container's primary.
    expect(swarm.swarmServiceStat('nd-web_web', running, [local, worker])).toEqual({ name: 'nd-web_web', cpuPct: 1.75, memBytes: 75, memLimitBytes: 1000 });
    expect(swarm.swarmServiceStat('nd-web_web', running, [local, worker], 256)).toMatchObject({ memLimitBytes: 256 * 1024 * 1024 });
    // The worker did not answer: unknown, not the panel host's half.
    expect(swarm.swarmServiceStat('nd-web_web', running, [local])).toBeUndefined();
    expect(swarm.swarmServiceStat('nd-web_web', [], [local, worker])).toBeUndefined();
    expect(swarm.swarmServiceStat('nd-api_web', [{ id: A }], [local, worker])).toBeUndefined();
    // A single running task, measured.
    expect(swarm.swarmServiceStat('nd-web_web', [{ id: A }], [new Map([[`nd-web_web.1.${A}`, local.get(`nd-web_web.1.${A}`)!]])])).toBeDefined();
  });

  it('stats (P1): only tasks that run now count, so a replica Swarm cannot place never leaves the service unknown', () => {
    const A = 'a'.repeat(25), P = 'p'.repeat(25), S = 's'.repeat(25), X = 'x'.repeat(25);
    const out = [
      `${A} nd-web_web.1 Running 5 minutes ago`,
      `${P} nd-web_web.2 Pending 2 minutes ago`,
      `${S} nd-web_web.3 Starting 3 seconds ago`,
      `${X} nd-other_web.1 Running 1 minute ago`,
      'garbage',
    ].join('\n');
    const running = swarm.parseMeasurableSwarmTasks(out, 'nd-web_web');
    expect(running).toEqual([{ id: A }]);
    const local = new Map([[`nd-web_web.1.${A}`, { name: `nd-web_web.1.${A}`, cpuPct: 3, memBytes: 30, memLimitBytes: 100 }]]);
    expect(swarm.swarmServiceStat('nd-web_web', running, [local])).toEqual({ name: 'nd-web_web', cpuPct: 3, memBytes: 30, memLimitBytes: 100 });
  });

  it('GET /v1/services/:id/swarm view: null stack off Swarm; counts and tasks on it', async () => {
    expect(await swarm.serviceSwarmView({ runtimeId: 'web-12', slug: 'web' })).toEqual({ stack: null, desired: 0, running: 0, tasks: [] });
    // Review L1: a runtime id naming another service's stack is never that stack.
    expect(await swarm.serviceSwarmView({ runtimeId: 'nd-victim_web', slug: 'web', type: 'compose' })).toEqual({ stack: null, desired: 0, running: 0, tasks: [] });
    expect(h.docker).toEqual([]);
    h.answers.set('service ls', 'nd-web_web 1/2');
    h.answers.set(
      'service ps',
      '{"Node":"panel","CurrentState":"Running 2 minutes ago","Error":"","Image":"nginx:1.27"}\n{"Node":"edge","CurrentState":"Rejected 1 minute ago","Error":"No such image: ninedeploy/web:x","Image":"ninedeploy/web:x"}',
    );
    expect(await swarm.serviceSwarmView({ runtimeId: 'nd-web_web', slug: 'web', orchestrator: 'swarm' })).toEqual({
      stack: 'nd-web',
      desired: 2,
      running: 1,
      tasks: [
        { node: 'panel', state: 'Running 2 minutes ago', error: null, image: 'nginx:1.27' },
        { node: 'edge', state: 'Rejected 1 minute ago', error: 'No such image: ninedeploy/web:x', image: 'ninedeploy/web:x' },
      ],
    });
  });
});

describe('service routes on a Swarm runtime (modules/services.ts)', () => {
  const swarmSvc = (over: Record<string, unknown> = {}) => svcRow({ id: 1, type: 'docker', runtimeId: 'nd-web_web', replicas: 2, status: 'running', orchestrator: 'swarm', ...over });
  async function appFor(svc: Record<string, unknown>) {
    const app = await buildTestApp({ db: createFakeDb({ findFirst: { services: svc }, update: { services: [svc] } } as never) });
    await app.register(servicesRoutes);
    return app;
  }

  it('stop scales to 0, start back to the replicas, restart forces a rolling update at the replicas, logs read every task', async () => {
    const app = await appFor(swarmSvc());
    expect((await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/1/start', headers: asUser() })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() })).statusCode).toBe(200);
    h.answers.set('service logs', 'line-a\nline-b');
    expect((await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() })).json()).toEqual({ lines: 'line-a\nline-b' });
    expect(h.docker).toEqual([
      ['service', 'scale', '--detach', 'nd-web_web=0'],
      ['service', 'scale', '--detach', 'nd-web_web=2'],
      ['service', 'update', '--force', '--replicas', '2', '--detach', 'nd-web_web'],
      ['service', 'logs', '--tail', '300', '--timestamps', 'nd-web_web'],
    ]);
    // Never the container CLI against a name no container has.
    expect(h.docker.some((a) => ['stop', 'start', 'restart', 'logs'].includes(a[0]!))).toBe(false);
  });

  it('review L1: a compose service whose container_name is nd-victim_web never drives the nd-victim stack', async () => {
    const app = await appFor(svcRow({ id: 1, slug: 'attacker', type: 'compose', runtimeId: 'nd-victim_web', status: 'running', orchestrator: null }));
    await app.inject({ method: 'POST', url: '/1/stop', headers: asUser() });
    await app.inject({ method: 'POST', url: '/1/restart', headers: asUser() });
    await app.inject({ method: 'GET', url: '/1/logs', headers: asUser() });
    expect(h.docker.filter((a) => a[0] === 'service' || a[0] === 'stack')).toEqual([]);
  });

  it('limits apply at the next deploy (the stack is redeployed), never by docker update', async () => {
    const app = await appFor(swarmSvc({ memLimitMb: 256 }));
    const res = await app.inject({ method: 'PATCH', url: '/1/limits', headers: asUser(), payload: { memLimitMb: 256 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().liveApplied).toBe(false);
    expect(h.docker.filter((a) => a[0] === 'update')).toEqual([]);
  });
});

// ── the static check (design §7.4: "a static test lists the runtimeId readers") ──
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : [];
  });

/** Every source file that reads `runtimeId`, and how it treats a Swarm service. */
const READERS: Record<string, { branch: true } | { exempt: string }> = {
  // Swarm-aware: each carries a Swarm branch.
  'engine/pipeline.ts': { branch: true },
  'engine/swarmDeploy.ts': { branch: true },
  'engine/previousNative.ts': { branch: true },
  'engine/primaryRecovery.ts': { branch: true },
  'engine/doctor.ts': { branch: true },
  'engine/routingView.ts': { branch: true },
  'engine/doctorDeploy.ts': { exempt: 'only matches containers carrying a docker-builder deployment label against the live generation; Swarm tasks carry none, and the host-port checks skip orchestrator=swarm' },
  'lib/jobRunner.ts': { branch: true },
  'lib/runtimeLogs.ts': { branch: true },
  'lib/swarm.ts': { branch: true },
  'modules/dashboard.ts': { branch: true },
  'modules/deploys.ts': { branch: true },
  'modules/services.ts': { branch: true },
  'modules/serviceTunnel.ts': { branch: true },
  'modules/stats.ts': { branch: true },
  'modules/terminals.ts': { branch: true },
  'plugins/collector.ts': { branch: true },
  'plugins/runtimeState.ts': { branch: true },
  // Exempt, with the reason.
  'engine/autoPrune.ts': { exempt: 'collects in-use container names for the prune; running Swarm tasks keep their images from `image prune` on their own' },
  'engine/builders/compose.ts': { exempt: 'the compose builder; a compose service is refused for Swarm' },
  'engine/builders/docker.ts': { exempt: 'the container builder; the Swarm builder hands it only non-Swarm runtime ids' },
  'engine/builders/nodeAutoscaleDeployment.ts': { exempt: 'node capacity preparation rejects Swarm placement before constructing the runtime' },
  'engine/builders/pm2.ts': { exempt: 'PM2 is refused for Swarm' },
  'engine/builders/remoteCompose.ts': { exempt: 'node-pinned services are refused for Swarm' },
  'engine/builders/remoteDocker.ts': { exempt: 'node-pinned services are refused for Swarm' },
  'lib/sleep.ts': { exempt: 'scale to zero holds Swarm services (sleepHoldReason) before it reads their runtime' },
  'lib/sleepRuntime.ts': { exempt: 'hands lib/sleep.ts a container name to probe; Swarm services never sleep' },
  'lib/runtimeLogHistory.ts': { exempt: 'keeps and lists by a deployment id; the runtime is handed to lib/runtimeLogs.ts (readRuntimeLogsOf), which has the Swarm branch, or the Swarm builder names the deployment itself' },
  'lib/autoscaler.ts': { exempt: 'holds a Swarm service (holdReason) before it reads its runtime' },
  'plugins/autoscaler.ts': { exempt: 'hands every service to lib/autoscaler.ts, which holds Swarm services' },
  'engine/canary.ts': { exempt: 'canary releases are refused for Swarm (canarySkipReason) before a runtime is split' },
  'engine/primaryCanaryTraffic.ts': { exempt: 'canarySkipReason refuses Swarm before this worker binding; node mode also rejects Swarm/native recovery snapshots and observes only journal-captured container identities' },
  'engine/canaryState.ts': { exempt: 'holds the canary route the pipeline set; Swarm services never get one' },
  'engine/builders/remoteRun.ts': { exempt: 'node-pinned services are refused for Swarm' },
  'engine/dockerNames.ts': { exempt: 'names only' },
  'engine/fanout.ts': { exempt: 'fan-out targets are refused for Swarm' },
  'engine/fanoutRecovery.ts': { exempt: 'journals record only plain Docker fan-out target container IDs; the primary runtime is compared as an ownership token, never probed or retired as a container' },
  'engine/previousDocker.ts': { exempt: 'Docker side of a migration only: captures label/history-owned container IDs and retires those IDs; native service operations belong to previousNative/swarmRecovery' },
  'engine/swarmRecovery.ts': { exempt: 'verifies native service ID, exact spec and manager before version-fenced Engine operations; previous Docker generations are delegated to their captured-ID controller' },
  'engine/swarmArtifact.ts': { exempt: 'Swarm-only verifier resolves a native service into immutable task/container IDs and sealed node reads; never uses the service runtime ID as a container' },
  'engine/interruptedRuntime.ts': { exempt: 'removes containers by their deployment label; Swarm task containers carry none (the labels are on the service)' },
  'engine/logShipper.ts': { branch: true },
  'engine/proxy.ts': { exempt: 'renders runtimeId:port — the Swarm VIP resolves on the overlay Traefik joined, so no change is needed (design §7.4 step 7)' },
  'engine/types.ts': { exempt: 'types only' },
  'lib/domainVerification.ts': { exempt: 'asks only whether the other domain\'s service was deployed at all, as the router does; it never uses the id' },
  'lib/imageScan.ts': { exempt: 'scans only docker services on the panel host that are not on Swarm (scannableOnPanel)' },
  'modules/imageScans.ts': { exempt: 'refuses a Swarm service (scannableOnPanel) before it reads its runtime' },
  'lib/restartLimit.ts': { exempt: 'skips a Swarm service (orchestrator swarm) before it reads its runtime' },
  'lib/swarmTaskTarget.ts': { exempt: 'Swarm-only: its callers (the terminal service target and the container routes) pass it a runtime id they checked with swarmRuntimeOf / isSwarmRuntimeId' },
  'lib/nodeDeployHooks.ts': { exempt: 'reached only for a node docker service that is not on Swarm (nodeHookRefusal and the pipeline gate refuse orchestrator swarm before a hook runs)' },
  'lib/nodeRestartLimit.ts': { exempt: 'reached only from enforceRestartLimits, which skips a Swarm service before it reads its runtime; requestNodeRestartStop refuses orchestrator swarm itself' },
  'lib/inventory.ts': { exempt: 'names the owner of a volume or network for display; Swarm services own neither' },
  'lib/composeRelease.ts': { exempt: 'recorded releases are only for panel-host Compose stacks; Swarm services cannot use the Compose builder' },
  'lib/releaseRecords.ts': { exempt: 'assertReleaseTarget requires type compose on the panel host; recorded restores never operate on Swarm services' },
  'lib/nodeMetrics.ts': { exempt: 'node-only telemetry explicitly skips Swarm; Swarm services cannot be pinned to a node' },
  'lib/nodeAutoscaleMetrics.ts': { exempt: 'converts only verified node metric receipts to values; it never executes runtime operations' },
  'lib/nodeAutoscaleDecision.ts': { exempt: 'rejects Swarm and produces decisions without runtime effects' },
  'lib/nodeAutoscaleSample.ts': { exempt: 'rejects Swarm before node reads and checks the service placement and owned replica identities throughout sampling' },
  'lib/nodeAutoscaleAuthority.ts': { exempt: 'scale admission rejects Swarm and requires a running plain Docker node placement; checkpoints retain the same placement and owner' },
  'lib/nodeAutoscaleController.ts': { exempt: 'executes a recorded node scale admission with ownership checkpoints and immutable container identities; it does not operate on a native Swarm service' },
  'lib/nodeAutoscaleWorker.ts': { exempt: 'the scheduler selects only non-Swarm node services, while sampling and scale admission independently reject Swarm before effects' },
  'lib/nodeDeploymentOwner.ts': { exempt: 'node deployment admission requires plain Docker placement; runtimeId only identifies an unfinished node Stop and is never used as a Swarm container' },
  'lib/nodeDeploymentPreparation.ts': { exempt: 'records node-only preparation evidence after rejecting Swarm and verifying deployment ownership' },
  'lib/nodePreparationRecovery.ts': { exempt: 'reads a node-only preparation through its ownership check, which rejects Swarm, before retiring immutable candidate identities' },
  'lib/nodeDeploymentRetirement.ts': { exempt: 'rejects native generations and retires only observed immutable IDs through the node deployment owner and routing checkpoint' },
  'lib/nodeLifecycleIntent.ts': { exempt: 'acceptance and every ownership checkpoint require plain Docker on the captured node; lifecycle intent behavior tests refuse changed Swarm or Compose placement' },
  'lib/localLimitUpdate.ts': { exempt: 'local limit updates explicitly refuse Swarm, non-Docker and node-hosted services before inspecting or modifying containers' },
  'lib/nodeLimitsAuthority.ts': { exempt: 'admission excludes Swarm and requires a stable plain Docker node placement before reserving limit authority' },
  'lib/nodeLimitUpdate.ts': { exempt: 'uses only placements admitted and checked by nodeLimitsAuthority; agent targets are immutable IDs with confirmed service and deployment ownership' },
  'lib/nodeLegacyStopRecovery.ts': { exempt: 'initial Stop recovery explicitly excludes Swarm and requires a plain Docker node placement' },
  'lib/nodeLifecycleController.ts': { exempt: 'consumes durable plain-Docker intents and checks their current placement before and after every asynchronous boundary; Swarm cannot reach its container effects' },
  'lib/nodeLifecycleRuntime.ts': { exempt: 'dispatches captured plain-Docker intents; runtimeId is compared only for public status and retry eligibility, never used as a Swarm container name' },
  'lib/nodeLifecycleAlerts.ts': { exempt: 'notification-only identity comparisons; capability refusals skip Swarm and held-command warnings require current plain-Docker placement, covered by nodeLifecycleAlerts.test.ts' },
  'engine/builders/remoteReplicas.ts': { exempt: 'node replica preparation refuses Swarm and non-node placement; previous generation discovery requires a Docker deployment name and validates managed service and deployment labels before immutable retirement' },
  'lib/localCanaryTraffic.ts': { exempt: 'local plain-Docker observation explicitly refuses source and fresh-row Swarm placement before opening a window; localCanaryTraffic.test.ts proves refusal without Docker or file access' },
  'lib/nodeProxyTrafficClient.ts': { exempt: 'node-only observation refuses Swarm and changed placement before agent operations; runtimeId is an ownership comparison, never a local container command' },
  'lib/nodeServingTrafficSample.ts': { exempt: 'RPS autoscale sampling rejects Swarm and a node-less placement before reading capacity or opening an observation; nodeServingTrafficSample tests prove refusal before the window opens' },
  'lib/nodeServingTrafficContext.ts': { exempt: 'ordinary serving observation rejects Swarm and requires selected plain-Docker node capacity before comparing runtime identities; nodeServingTrafficClient tests prove refusal before agent contact' },
  'lib/nodeIdleScheduler.ts': { exempt: 'read-only node idle scheduling excludes Swarm and never dispatches runtime mutations; eligibility and teardown are covered by nodeIdleScheduler tests' },
  'lib/nodeIdleWatchService.ts': { exempt: 'requires a selected running plain-Docker node generation, then checks immutable serving IDs and deployment labels through sealed reads; Swarm is refused before agent contact' },
  'lib/nodeSleepAuthority.ts': { exempt: 'sleep/wake admission and every journal checkpoint require a selected running plain-Docker node generation; captured targets and higher service-owner epochs fence delayed continuations' },
  'lib/nodeSleepAutomationBlock.ts': { exempt: 'SQL-only comparison of pending node sleep/wake and retained fallback identity against the selected generation; it never dispatches container or Swarm operations' },
  'lib/nodeSleepCoordinator.ts': { exempt: 'new idle admissions skip Swarm before consuming evidence; recovered sleep authority revalidates ordinary node Docker placement before effects, covered by nodeSleepCoordinator placement and recovery tests' },
  'lib/nodeWakeMaintenance.ts': { exempt: 'SQL-only selected fallback reference checks for captured plain-node catcher retirement; this query never selects or dispatches application or Swarm containers' },
  'lib/serviceSleepStatus.ts': { exempt: 'read-only public status returns unsupported for Swarm before consulting node idle observations or journal identities; serviceSleepStatus tests cover the early refusal' },
  'lib/webhookDispatch.ts': { exempt: 'PR previews never run on Swarm (a preview row has no orchestrator)' },
  'modules/ai.ts': { exempt: 'checks only that the service runs; lib/runtimeLogs.ts reads the logs and branches on Swarm' },
  'lib/alertInvestigation.ts': { exempt: 'checks only that the service runs; lib/runtimeLogs.ts reads the logs and branches on Swarm' },
  'lib/swarmFileSecrets.ts': { exempt: 'Swarm only: reads the native service spec by its Swarm service name (`docker service inspect`) to keep the secrets it mounts' },
  'modules/containers.ts': { branch: true },
  'modules/databases.ts': { exempt: 'node database networks; Swarm services cannot attach databases' },
  'modules/demo.ts': { exempt: 'the legacy demo rows' },
  'modules/domainIndex.ts': { exempt: 'display only' },
  'modules/networks.ts': { exempt: 'node container access; Swarm services are never node-pinned' },
  'modules/servers.ts': { exempt: 'the panel host container list (display)' },
  'modules/serviceVolumes.ts': { exempt: 'volumes are refused for Swarm' },
  'modules/topology.ts': { exempt: 'display only' },
  'lib/volumeImport.ts': { exempt: 'a volume import is refused for Swarm services (volumeImportRefusal)' },
  'modules/volumeBackups.ts': { exempt: 'volumes are refused for Swarm' },
  'modules/volumeImports.ts': { exempt: 'a volume import is refused for Swarm services (volumeImportRefusal)' },
  'openapi/specs/services.ts': { exempt: 'documentation' },
  'plugins/worker.ts': { exempt: 'crash recovery removes containers by their deployment label; Swarm task containers carry none' },
  // Release notes moved to changelog.json (not scanned: the walk reads .ts only).
};

describe('every runtimeId reader has a Swarm branch or an exemption (static)', () => {
  const files = walk(SRC)
    .filter((f) => /\bruntimeId\b/.test(readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC, f).replace(/\\/g, '/'))
    .sort();

  it('the list is exactly the readers (a new reader must be classified; a stale entry is removed)', () => {
    expect(files).toEqual(Object.keys(READERS).sort());
  });

  it('each Swarm-aware reader really branches on a Swarm runtime', () => {
    for (const [file, rule] of Object.entries(READERS)) {
      if (!('branch' in rule)) continue;
      const src = readFileSync(path.join(SRC, file), 'utf8');
      expect(src, file).toMatch(/\bswarmRuntimeOf\(|\bisSwarmRuntimeId\(|\bisSwarmService\(|\bswarmSlugOf\(/);
    }
  });

  it("the driver's deployStack has a non-test caller (design §7.9: the flow is wired, not just written)", () => {
    expect(readFileSync(path.join(SRC, 'engine/swarmDeploy.ts'), 'utf8')).toMatch(/driver\.deployStack\(spec/);
    expect(readFileSync(path.join(SRC, 'engine/swarmDeploy.ts'), 'utf8')).toMatch(/new SwarmOrchestrator\(db\)/);
  });
});
