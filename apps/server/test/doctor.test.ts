import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTestApp, asUser, createFakeDb } from './helpers.js';
import { doctorRoutes } from '../src/modules/doctor.js';
import { fixDoctorFinding, panelExposureFinding, sandboxNetworkFinding, scanDoctor, templatesSourceFinding } from '../src/engine/doctor.js';
import { SandboxPlugin } from '../src/kernel/sandbox/sandboxPlugin.js';

const ex = vi.hoisted(() => ({ capture: vi.fn(), run: vi.fn() }));
const ap = vi.hoisted(() => ({
  getDiskUsage: vi.fn(() => ({ diskUsedPercent: 45, diskTotalBytes: 100 * 1024 * 1024 * 1024, diskFreeBytes: 55 * 1024 * 1024 * 1024 })),
  executeAutoPrune: vi.fn(async () => ({ ok: true as const, freedBytes: 1234, diskUsedPercentAfter: 40, details: {} })),
}));

const nodeNets = vi.hoisted(() => ({ scan: vi.fn(async (): Promise<unknown[]> => []), remove: vi.fn(async (): Promise<string | null> => null) }));
vi.mock('../src/lib/nodeNetworks.js', () => ({ scanNodeNetworks: nodeNets.scan, removeNodeNetwork: nodeNets.remove }));
vi.mock('../src/lib/exec.js', () => ({ capture: ex.capture, run: ex.run, sleep: vi.fn() }));
vi.mock('../src/engine/autoPrune.js', () => ({
  getDiskUsage: ap.getDiskUsage,
  executeAutoPrune: ap.executeAutoPrune,
  DEFAULT_AUTOPRUNE_CONFIG: {},
  parseReclaimedBytes: () => 0,
}));
vi.mock('../src/lib/dockerPull.js', () => ({
  pullDockerImage: vi.fn(async () => undefined),
  ensureDockerImage: vi.fn(async () => undefined),
}));
// r575: host/port are mutable so the plaintext-exposure check can be driven;
// the default (loopback) keeps every other scan free of that finding.
const cfg = vi.hoisted(() => ({ paths: { dataDir: '/tmp/nd-doctor-test' }, host: '127.0.0.1', port: 3000 }));
vi.mock('../src/config.js', () => ({ config: cfg }));
// The routing check reads the written Traefik file; its rewrite is the fix.
const proxyState = vi.hoisted(() => ({ file: '/nonexistent/nd-doctor-test/ninedeploy.yml', write: vi.fn(async () => undefined) }));
vi.mock('../src/engine/proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/engine/proxy.js')>()),
  generatedConfigPath: () => proxyState.file,
  writeDynamicConfig: proxyState.write,
}));
const fsState = vi.hoisted(() => ({ dockerenv: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, existsSync: (p: Parameters<typeof real.existsSync>[0]) => (p === '/.dockerenv' ? fsState.dockerenv : real.existsSync(p)) };
});

/** The docker facade the scan reads. */
const host = {
  containers: [] as Array<{ Names: string; State: string; Image: string; Labels?: string }>,
  /** Names only the fix's fresh `containerRunning` probe sees (a container that came back mid-fix). */
  cameBack: [] as string[],
  volumeLs: '',
  networks: 'ninedeploy\n',
  networkMembers: {} as Record<string, string>,
  /** Stopped containers of a network: `docker ps -a` names them, `network inspect` does not. */
  networkStopped: {} as Record<string, string>,
  images: '',
  df: '',
  /** Labels of every volume the scan inspects (JSON), for the version check of a database without one. */
  volumeLabels: '{}',
};

beforeEach(() => {
  vi.clearAllMocks();
  cfg.host = '127.0.0.1';
  fsState.dockerenv = false;
  host.containers = [];
  host.cameBack = [];
  host.volumeLs = '';
  host.networks = 'ninedeploy\n';
  host.networkMembers = {};
  host.networkStopped = {};
  host.images = '';
  host.df = JSON.stringify({ Type: 'Images', Size: '2.207GB' });
  host.volumeLabels = '{}';
  ex.run.mockResolvedValue(undefined);
  // clearAllMocks keeps implementations — re-arm the defaults per test so a
  // test-level override (disk pressure) cannot leak into the next one.
  ap.getDiskUsage.mockImplementation(() => ({ diskUsedPercent: 45, diskTotalBytes: 100 * 1024 * 1024 * 1024, diskFreeBytes: 55 * 1024 * 1024 * 1024 }));
  ap.executeAutoPrune.mockImplementation(async () => ({ ok: true as const, freedBytes: 1234, diskUsedPercentAfter: 40, details: {} }));
  ex.capture.mockImplementation(async (_cmd: string, args: string[]) => {
    const a = args as string[];
    if (a[0] === 'ps') {
      const network = a.find((x) => x.startsWith('network='))?.slice('network='.length);
      if (network !== undefined) return `${host.networkMembers[network] ?? ''} ${host.networkStopped[network] ?? ''}`.split(/\s+/).filter(Boolean).join('\n');
      // `ps --filter name=^X$ -q` (containerRunning) answers bare ids for the
      // matching name only; the plain `ps -a --format` dump is JSON lines.
      if (a.includes('-q')) {
        const filter = (a.find((x) => x.startsWith('name=^')) ?? '').slice('name=^'.length).replace(/\$$/, '');
        if (host.cameBack.includes(filter)) return `id-${filter}`;
        return host.containers.filter((c) => c.Names === filter).map((c) => `id-${c.Names}`).join('\n');
      }
      return host.containers.map((c) => JSON.stringify(c)).join('\n');
    }
    if (a[0] === 'volume' && a[1] === 'ls') return host.volumeLs;
    if (a[0] === 'volume' && a[1] === 'inspect' && a.includes('--format')) return host.volumeLabels;
    if (a[0] === 'volume' && a[1] === 'inspect') return 'Error: No such volume';
    if (a[0] === 'network' && a[1] === 'ls') return host.networks;
    if (a[0] === 'network' && a[1] === 'inspect') return host.networkMembers[String(a[2])] ?? '';
    if (a[0] === 'images') return host.images;
    if (a[0] === 'inspect' && a.includes('{{.State.Status}}')) {
      const c = host.containers.find((x) => x.Names === a[1]);
      if (!c) throw new Error(`No such object: ${a[1]}`);
      return c.State;
    }
    if (a[0] === 'system') return host.df;
    if (a[0] === 'run') return '1048576 /v'; // du sidecar for orphan volume sizing
    return '';
  });
});

const svcRow = (over: Record<string, unknown> = {}) => ({
  id: 1, ownerUserId: 1, name: 'Web', slug: 'web', status: 'running',
  runtimeId: 'nd-web-1', type: 'docker', ...over,
});
const dbRow = (over: Record<string, unknown> = {}) => ({
  id: 1, ownerUserId: 1, name: 'DB', slug: 'web-db', engine: 'postgres', status: 'running',
  containerName: 'nd-db-web-db', volumeName: 'nd-db-web-db-data', createdAt: new Date(), ...over,
});

describe('doctor scan', () => {
  it('reports a healthy host when nothing is stale', async () => {
    host.containers = [{ Names: 'ninedeploy-traefik', State: 'running', Image: 'traefik:3' }];
    const report = await scanDoctor(createFakeDb());
    expect(report.healthy).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('flags an exited Hub container nothing claims as removable junk', async () => {
    host.containers = [{ Names: 'nd-old-deploy', State: 'exited', Image: 'nginx:1' }];
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'exited_container');
    expect(f).toMatchObject({ id: 'exited_container:nd-old-deploy', action: 'remove_container', severity: 'info' });
    expect(report.healthy).toBe(true); // info-only host is still healthy
  });

  it('flags a running service whose runtime container is gone (critical desync)', async () => {
    host.containers = [];
    const report = await scanDoctor(createFakeDb({ select: { services: [svcRow()] } }));
    const f = report.findings.find((x) => x.kind === 'service_runtime_desync');
    expect(f).toMatchObject({ id: 'service_runtime_desync:1', severity: 'critical', action: 'sync_service' });
    expect(report.healthy).toBe(false);
    expect(report.totals.critical).toBe(1);
  });

  it('r228: never flags a PM2 process or a remote-node container as a local desync', async () => {
    host.containers = [];
    const report = await scanDoctor(createFakeDb({
      select: {
        services: [
          svcRow({ id: 1, type: 'pm2', runtimeId: 'web-pm2' }),
          svcRow({ id: 2, type: 'docker', runtimeId: 'api-2-9', serverId: 4 }),
        ],
      },
    }));
    expect(report.findings.filter((x) => x.kind === 'service_runtime_desync')).toEqual([]);
  });

  it('flags a database marked running with a dead container, and stuck creating rows', async () => {
    host.containers = [{ Names: 'nd-db-web-db', State: 'exited', Image: 'postgres:18' }];
    const report = await scanDoctor(createFakeDb({
      select: { databases: [dbRow(), dbRow({ id: 2, status: 'creating', containerName: 'nd-db-slow', updatedAt: new Date(Date.now() - 3 * 3600_000) })] },
    }));
    expect(report.findings.find((x) => x.kind === 'database_down')).toMatchObject({ id: 'database_down:1', action: 'start_database' });
    expect(report.findings.find((x) => x.kind === 'database_stuck')).toMatchObject({ id: 'database_stuck:2', action: 'mark_database_error' });
  });

  it('mentions point-in-time recovery that was turned off an hour ago or more, as information (N12)', async () => {
    const ago = new Date(Date.now() - 2 * 3600_000);
    const report = await scanDoctor(createFakeDb({
      select: { databases: [dbRow({ pitrDisabledAt: ago }), dbRow({ id: 2, pitrDisabledAt: new Date(Date.now() - 5 * 60_000) }), dbRow({ id: 3 }), dbRow({ id: 4, pitrEnabled: true, pitrDisabledAt: ago })] },
    }));
    // The row off for five minutes is an upgrade in progress, or a choice just made: not mentioned yet.
    expect(report.findings.filter((x) => x.kind === 'pitr_off')).toEqual([expect.objectContaining({ id: 'pitr_off:1', severity: 'info', action: null, target: { type: 'database', name: 'DB', id: 1 } })]);
    expect(report.findings.find((x) => x.kind === 'pitr_off')?.detail).toContain('only its dumps to recover from');
  });
  it('names a database without a version whose volume was not created by the default image, and nothing else (N12)', async () => {
    // mysql:8.0 created the volume; the default is 9.7: a Start would upgrade the data in place.
    host.volumeLabels = JSON.stringify({ 'ninedeploy.database.image': 'mysql:8.0' });
    const report = await scanDoctor(createFakeDb({
      select: { databases: [dbRow({ engine: 'mysql' }), dbRow({ id: 2, version: '8.0', engine: 'mysql' }), dbRow({ id: 3, engine: 'mysql', containerName: null }), dbRow({ id: 4, engine: 'mysql', status: 'running' })] },
    }));
    // A row with a version, or without a container, is not named. One marked running whose container is gone is: starting it again is the very Start.
    const named = report.findings.filter((x) => x.kind === 'database_version_unknown');
    expect(named.map((x) => x.id)).toEqual(['database_version_unknown:1', 'database_version_unknown:4']);
    expect(named[0]).toMatchObject({ severity: 'warn', action: null, target: { type: 'database', id: 1 } });
    expect(named[0]?.title).toContain('a Start would run mysql:9.7 on data created by mysql:8.0');
    expect(named[0]?.detail).toContain('ninedeploy databases version set <id> <release>');
    // Created by the default image: the pin takes it; nothing to name.
    host.volumeLabels = JSON.stringify({ 'ninedeploy.database.image': 'mysql:9.7' });
    expect((await scanDoctor(createFakeDb({ select: { databases: [dbRow({ engine: 'mysql' })] } }))).findings.filter((x) => x.kind === 'database_version_unknown')).toEqual([]);
  });
  it('names a release given by hand until the server has run on it, and nothing while its trial runs (N12)', async () => {
    const ago = new Date(Date.now() - 3600_000);
    const scan = async (rows: ReturnType<typeof dbRow>[]) => (await scanDoctor(createFakeDb({ select: { databases: rows } }))).findings.filter((x) => x.kind === 'database_version_unknown');
    // Stopped, or in error from a start that did not stay up: the same finding either way.
    for (const status of ['stopped', 'error']) {
      const named = await scan([dbRow({ engine: 'mysql', status, version: '8.0', versionNamedAt: ago })]);
      expect(named.map((x) => x.id)).toEqual(['database_version_unknown:1']);
      expect(named[0]).toMatchObject({ severity: 'warn', action: null, target: { type: 'database', name: 'DB', id: 1 } });
      expect(named[0]?.title).toBe('Database "DB" was given release 8.0 by hand, and has not run on it yet');
      expect(named[0]?.detail).toContain('The first start tries that release; one the server does not stay up in is undone, and a release can be named again.');
      expect(named[0]?.detail).toContain('ninedeploy databases version set <id> <release>');
    }
    // Its trial is running: nothing to say yet. A version the server ran on, or one the pin wrote, is not a name by hand.
    for (const row of [dbRow({ engine: 'mysql', status: 'running', version: '8.0', versionNamedAt: ago }), dbRow({ engine: 'mysql', version: '8.0' }), dbRow({ engine: 'mysql', versionNamedAt: ago })]) {
      expect(await scan([row]), JSON.stringify(row)).toEqual([]);
    }
  });
  it('names a standby the database is set to wait for that does not stream, in the engine’s words, and one on a node too; nothing while it streams, is not waited for, or is down (N12)', async () => {
    const standby = (over: Record<string, unknown> = {}) => ({ id: 1, databaseId: 1, status: 'ready', containerName: 'nd-db-web-db-standby', volumeName: 'nd-db-web-db-data-sb1', baseBackup: '', phase: null, ...over });
    const scan = async (rows: ReturnType<typeof standby>[], engine = 'postgres', database: Record<string, unknown> = {}) =>
      (await scanDoctor(createFakeDb({ select: { databases: [dbRow({ engine, ...database })], databaseStandbys: rows } }))).findings.filter((x) => x.kind === 'standby_sync_waiting');
    // The standby runs (so it is not the one that is down), and does not stream.
    host.containers = [{ Names: 'nd-db-web-db-standby', State: 'running', Image: 'postgres:18' }];
    expect(await scan([standby({ synchronous: true, streaming: true })])).toEqual([]);
    expect(await scan([standby({ synchronous: false, streaming: false })])).toEqual([]);
    expect(await scan([standby({ streaming: false })])).toEqual([]);
    const waiting = await scan([standby({ synchronous: true, streaming: false })]);
    expect(waiting.map((x) => x.id)).toEqual(['standby_sync_waiting:1']);
    expect(waiting[0]).toMatchObject({ severity: 'warn', action: null, target: { type: 'database', name: 'DB', id: 1 } });
    expect(waiting[0]?.title).toBe('The standby of "DB" does not stream, and the database is set to wait for it (synchronous replication)');
    expect(waiting[0]?.detail).toBe(
      'A commit on the database waits for the standby while it is connected, and the panel lifts that within one pass (thirty seconds). Until the standby streams again the database writes alone, and what it committed since is lost if the primary fails. Bring the standby back, or turn synchronous replication off.',
    );
    for (const engine of ['redis', 'valkey']) {
      expect((await scan([standby({ synchronous: true, streaming: false })], engine))[0]?.detail, engine).toBe(
        'The database refuses a write while the standby is away, and the panel lifts that within one pass (thirty seconds). Until the standby is linked again the database writes alone, and what it wrote since is missing if the database fails. Bring the standby back, or turn synchronous replication off.',
      );
    }
    // Down: that is the finding, and this one keeps out of its way.
    host.containers = [];
    const all = (await scanDoctor(createFakeDb({ select: { databases: [dbRow()], databaseStandbys: [standby({ synchronous: true, streaming: false })] } }))).findings.filter((x) => x.kind.startsWith('standby'));
    expect(all.map((x) => x.kind)).toEqual(['standby_down']);
    // On a node too: its row says whether it streams (its container is on the node's Docker).
    const onNode = dbRow({ containerName: null, volumeName: null, nodeContainerName: 'nd-db-web-db', nodeVolumeName: 'nd-db-web-db-data', serverId: 3 });
    expect((await scan([standby({ synchronous: true, streaming: false })], 'postgres', onNode)).map((x) => x.id)).toEqual(['standby_sync_waiting:1']);
  });
  it('names a standby of a database that is not running, and nothing while it replays or is not ready yet (N12)', async () => {
    const standby = (over: Record<string, unknown> = {}) => ({ id: 1, databaseId: 1, status: 'ready', containerName: 'nd-db-web-db-standby', volumeName: 'nd-db-web-db-data-sb1', baseBackup: 'nd-20261128T110000000Z', phase: null, ...over });
    const scan = async (rows: ReturnType<typeof standby>[]) => (await scanDoctor(createFakeDb({ select: { databases: [dbRow()], databaseStandbys: rows } }))).findings.filter((x) => x.kind === 'standby_down');
    const gone = await scan([standby()]);
    expect(gone.map((x) => x.id)).toEqual(['standby_down:1']);
    expect(gone[0]).toMatchObject({ severity: 'warn', action: null, target: { type: 'database', name: 'DB', id: 1 } });
    expect(gone[0]?.title).toBe('The standby of "DB" is not running (its container is gone)');
    expect(gone[0]?.detail).toContain('Remove the standby and create it again');
    // Replaying: nothing to say. Being built, being promoted, or already promoted: not its state to report.
    host.containers = [{ Names: 'nd-db-web-db-standby', State: 'running', Image: 'postgres:18' }];
    expect(await scan([standby()])).toEqual([]);
    host.containers = [];
    for (const s of [standby({ status: 'building' }), standby({ status: 'promoting' }), standby({ status: 'promoted' })]) {
      expect(await scan([s]), JSON.stringify(s)).toEqual([]);
    }
    // A standby of a Redis database receives the database's writes: said in its words (Valkey the same).
    for (const engine of ['redis', 'valkey']) {
      const replica = await scanDoctor(createFakeDb({ select: { databases: [dbRow({ engine })], databaseStandbys: [standby()] } }));
      expect(replica.findings.find((x) => x.kind === 'standby_down')?.detail, engine).toBe('It stopped receiving the database\u2019s writes, so a promotion now would miss everything since. Remove the standby and create it again.');
    }
  });
  it('says nothing of a standby that lives on a node: its container is on the node\u2019s Docker, not on the panel host\u2019s (a node\u2019s database is skipped the same way)', async () => {
    host.containers = [];
    const standby = () => ({ id: 1, databaseId: 1, status: 'ready', containerName: 'nd-db-web-db-standby', volumeName: 'nd-db-web-db-data-sb1', baseBackup: '', phase: null });
    const onNode = dbRow({ containerName: null, volumeName: null, nodeContainerName: 'nd-db-web-db', nodeVolumeName: 'nd-db-web-db-data', serverId: 3 });
    const scan = await scanDoctor(createFakeDb({ select: { databases: [onNode], databaseStandbys: [standby()] } }));
    expect(scan.findings.filter((x) => x.kind === 'standby_down' || x.kind === 'database_down')).toEqual([]);
    // The same standby on the panel host is named.
    expect((await scanDoctor(createFakeDb({ select: { databases: [dbRow()], databaseStandbys: [standby()] } }))).findings.map((x) => x.kind)).toContain('standby_down');
  });

  it('names a database that failed over by itself and has no standby, and says of an armed one that the panel acts (N12)', async () => {
    const standby = (over: Record<string, unknown> = {}) => ({
      id: 1, databaseId: 1, status: 'promoted', containerName: 'nd-db-web-db-standby', volumeName: 'nd-db-web-db-data-sb1', baseBackup: 'nd-20261128T110000000Z', phase: null,
      promotedAt: new Date('2026-11-28T11:07:00Z'), failoverReason: 'The primary did not answer: its container is restarting.', autoFailover: false, pauseAfter: 3, ...over,
    });
    const on = (volumeName: string) => dbRow({ volumeName });
    const scan = async (rows: ReturnType<typeof standby>[], dbs: ReturnType<typeof dbRow>[] = [on('nd-db-web-db-data-sb1')]) =>
      (await scanDoctor(createFakeDb({ select: { databases: dbs, databaseStandbys: rows } }))).findings.filter((x) => x.kind === 'standby_failover' || x.kind === 'standby_failover_paused');
    const failed = await scan([standby({ previousVolume: 'nd-db-web-db-data' })]);
    expect(failed.map((x) => x.id)).toEqual(['standby_failover:1']);
    expect(failed[0]).toMatchObject({ severity: 'warn', action: null, target: { type: 'database', name: 'DB', id: 1 } });
    expect(failed[0]?.title).toBe('Database "DB" failed over to its standby on its own (2026-11-28 11:07 UTC): nothing takes over if it fails again');
    expect(failed[0]?.detail).toBe(
      "What the panel saw of the primary: The primary did not answer: its container is restarting. The database runs on the standby's volume, nd-db-web-db-data-sb1, " +
        'and the volume it ran on before, nd-db-web-db-data, is kept until finalize. Create a standby again, and arm it, to be protected.',
    );
    // Without a volume kept from before.
    expect((await scan([standby()]))[0]?.detail).toContain('nd-db-web-db-data-sb1. Create a standby again');
    // A promotion by hand, a finalized one, and one followed by a standby built since (or being built): nothing to say.
    expect(await scan([standby({ failoverReason: null })])).toEqual([]);
    expect(await scan([standby({ status: 'finalized' })])).toEqual([]);
    expect(await scan([standby(), standby({ id: 2, status: 'ready', autoFailover: true })])).toEqual([]);
    expect(await scan([standby(), standby({ id: 2, status: 'building' })])).toEqual([]);
    // Only the newest automatic failover of a database is reported.
    expect((await scan([standby(), standby({ id: 2 })])).map((x) => x.id)).toEqual(['standby_failover:2']);

    // A standby built since and not armed (nobody armed it): it does not take over by itself.
    const unarmed = await scan([standby(), standby({ id: 2, status: 'ready', autoFailover: false })]);
    expect(unarmed[0]).toMatchObject({ id: 'standby_failover:1', kind: 'standby_failover' });
    expect(unarmed[0]?.title).toBe('Database "DB" failed over to its standby on its own (2026-11-28 11:07 UTC): its standby is not armed');
    expect(unarmed[0]?.detail).toBe('A standby is ready, and not armed: nothing takes over by itself. Arm it to be protected.');

    // Three automatic failovers in 24 hours: the panel stopped arming, and that is said as the pause it is.
    const now = Date.now();
    const recent = (id: number) => standby({ id, previousVolume: `nd-db-web-db-old${id}`, promotedAt: new Date(now - id * 60_000) });
    const paused = await scan([recent(1), recent(2), recent(3), standby({ id: 4, status: 'ready', autoFailover: false, promotedAt: null, failoverReason: null })]);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ id: 'standby_failover:3', kind: 'standby_failover_paused', severity: 'warn', action: null });
    expect(paused[0]?.title).toBe('Database "DB" failed over to its standby on its own 3 times in 24 hours: the automatic failover is paused');
    expect(paused[0]?.detail).toBe('A standby is ready, and not armed: each failover costs what the primary had not archived, and the panel stopped arming standbys after 3. Find the cause, then arm the standby again.');
    // A standby of a Redis or Valkey database: what the database had not passed on.
    for (const engine of ['redis', 'valkey']) {
      const replica = await scanDoctor(createFakeDb({ select: { databases: [dbRow({ engine })], databaseStandbys: [recent(1), recent(2), { ...recent(3), pauseAfter: 2 }, standby({ id: 5, status: 'ready', autoFailover: false, promotedAt: null, failoverReason: null })] } }));
      expect(replica.findings.find((x) => x.kind === 'standby_failover_paused')?.detail, engine).toBe(
        'A standby is ready, and not armed: each failover costs what the database had not passed on, and the panel stopped arming standbys after 3. Find the cause, then arm the standby again.',
      );
    }
    // An armed standby built since: protected again, whatever went before.
    expect(await scan([recent(1), recent(2), recent(3), standby({ id: 4, status: 'ready', autoFailover: true, promotedAt: null, failoverReason: null })])).toEqual([]);
    // The number is the standby's: one told to pause after two is paused at two, and one told after five is not paused at three.
    const unarmedSince = { id: 5, status: 'ready', autoFailover: false, promotedAt: null, failoverReason: null };
    const kinds = async (rows: ReturnType<typeof standby>[]) => (await scan(rows)).map((f) => f.kind);
    expect(await kinds([recent(1), { ...recent(2), pauseAfter: 2 }, standby({ ...unarmedSince })])).toEqual(['standby_failover_paused']);
    expect(await kinds([recent(1), recent(2), recent(3), standby({ ...unarmedSince })])).toEqual(['standby_failover_paused']);
    expect(await kinds([recent(1), recent(2), { ...recent(3), pauseAfter: 5 }, standby({ ...unarmedSince })])).toEqual(['standby_failover']);

    // An armed standby that is down: the automatic failover cannot happen. A database that is down with an armed standby: the panel acts.
    const both = await scanDoctor(createFakeDb({ select: { databases: [dbRow()], databaseStandbys: [standby({ status: 'ready', promotedAt: null, failoverReason: null, autoFailover: true })] } }));
    const byKind = Object.fromEntries(both.findings.map((f) => [f.kind, f]));
    expect(byKind.standby_down.detail).toContain('the automatic failover cannot happen while it is down');
    expect(byKind.database_down.detail).toContain('the panel starts the database again itself when its container was stopped, and promotes the standby if it does not come back within two minutes');
    // Not armed: the advice is to start it by hand.
    const plain = await scanDoctor(createFakeDb({ select: { databases: [dbRow()], databaseStandbys: [standby({ status: 'ready', promotedAt: null, failoverReason: null })] } }));
    expect(Object.fromEntries(plain.findings.map((f) => [f.kind, f])).database_down.detail).toBe('Every attached service is failing its connections. Start it again from here or the database panel.');
  });
  it('flags orphan volumes with their retained origin and size', async () => {
    host.volumeLs = 'nd-svc-ghost-data\n';
    ex.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const a = args as string[];
      if (a[0] === 'volume' && a[1] === 'ls') return host.volumeLs;
      if (a[0] === 'volume' && a[1] === 'inspect' && a.includes('--format')) {
        return JSON.stringify({ 'ninedeploy.managed': 'database', 'ninedeploy.database.name': 'Ghost DB', 'ninedeploy.database.engine': 'mysql' });
      }
      if (a[0] === 'volume' && a[1] === 'inspect') return 'not exists';
      if (a[0] === 'run') return '2097152 /v';
      return '';
    });
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'orphan_volume');
    expect(f).toMatchObject({ id: 'orphan_volume:nd-svc-ghost-data', action: 'delete_volume', sizeBytes: 2097152 });
    expect(f?.detail).toContain('Previously "Ghost DB" (mysql)');
    expect(report.totals.reclaimableBytes).toBeGreaterThan(0);
  });

  it('never marks the shared network or foreign networks as orphans', async () => {
    host.networks = 'bridge\nhost\nnone\nninedeploy\nndcmp-web\tbridge\ndocker\tbridge\n';
    host.networkMembers['ndcmp-web'] = 'web-1 ';
    const report = await scanDoctor(createFakeDb({ select: { services: [svcRow()] } }));
    expect(report.findings.filter((f) => f.kind === 'orphan_network')).toEqual([]);
  });

  it('recognizes a live compose stack through its <slug>_default network', async () => {
    host.networks = 'ndcmp-web_default\tbridge\n';
    host.networkMembers['ndcmp-web_default'] = 'web-1 ';
    const report = await scanDoctor(createFakeDb({ select: { services: [svcRow()] } }));
    expect(report.findings.filter((f) => f.kind === 'orphan_network')).toEqual([]);
  });

  it('flags an empty compose network whose service is gone, suffix and all', async () => {
    host.networks = 'ndcmp-gone_default\tbridge\n';
    host.networkMembers['ndcmp-gone_default'] = '';
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'orphan_network');
    expect(f).toMatchObject({ id: 'orphan_network:ndcmp-gone_default', action: 'remove_network' });
  });

  it('flags an empty compose network whose service is gone', async () => {
    host.networks = 'ndcmp-gone\tbridge\n';
    host.networkMembers['ndcmp-gone'] = '';
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'orphan_network');
    expect(f).toMatchObject({ id: 'orphan_network:ndcmp-gone', action: 'remove_network' });
  });

  it('X4: a project network is kept while its project has its private network on', async () => {
    host.networks = 'nd-proj-shop\tbridge\n';
    host.networkMembers['nd-proj-shop'] = '';
    const report = await scanDoctor(createFakeDb({ select: { projects: [{ id: 1, slug: 'shop', name: 'Shop', on: true }] } }));
    expect(report.findings.filter((f) => f.kind === 'orphan_network')).toEqual([]);
  });

  it('X4: flags a project network whose project is gone, or has its private network off', async () => {
    host.networks = 'nd-proj-shop\tbridge\n';
    host.networkMembers['nd-proj-shop'] = '';
    const off = await scanDoctor(createFakeDb({ select: { projects: [{ id: 1, slug: 'shop', name: 'Shop', on: false }] } }));
    const gone = await scanDoctor(createFakeDb());
    for (const report of [off, gone]) {
      const f = report.findings.find((x) => x.kind === 'orphan_network');
      expect(f).toMatchObject({ id: 'orphan_network:nd-proj-shop', action: 'remove_network' });
      expect(f?.title).toContain('Project network');
    }
  });

  it('X4: a project network that still holds containers is named, not offered for removal', async () => {
    host.networks = 'nd-proj-shop\tbridge\n';
    host.networkMembers['nd-proj-shop'] = 'web-3 ';
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'orphan_network');
    expect(f).toMatchObject({ id: 'orphan_network:nd-proj-shop', action: null });
    expect(f?.detail).toContain('next deploy');
  });

  it('X4: a project\'s Swarm network is kept while the project has a Swarm service, and named once it has none', async () => {
    host.networks = 'nd-projnet-1\toverlay\n';
    host.networkMembers['nd-projnet-1'] = '';
    const kept = await scanDoctor(createFakeDb({ select: { projects: [{ id: 1, slug: 'shop', name: 'Shop', on: true }] } }));
    expect(kept.findings.filter((f) => f.kind === 'orphan_network')).toEqual([]);
    const f = (await scanDoctor(createFakeDb())).findings.find((x) => x.kind === 'orphan_network');
    expect(f).toMatchObject({ id: 'orphan_network:nd-projnet-1', action: 'remove_network' });
    expect(f?.detail).toContain('no Swarm service any more');
  });

  it('F2244: a network a stopped container needs is named, not offered for removal', async () => {
    host.networks = 'nd-proj-shop\tbridge\n';
    host.networkMembers['nd-proj-shop'] = '';
    host.networkStopped['nd-proj-shop'] = 'api-7';
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'orphan_network');
    expect(f).toMatchObject({ id: 'orphan_network:nd-proj-shop', action: null });
    expect(f?.detail).toContain('api-7');
    await expect(fixDoctorFinding(createFakeDb(), 'orphan_network:nd-proj-shop', vi.fn())).resolves.toBeNull();
    expect(ex.run).not.toHaveBeenCalled();
  });

  it('F2245: a compose stack\'s own named networks belong to it, not only its default one', async () => {
    host.networks = 'ndcmp-web_frontend\tbridge\nndcmp-web_data_tier\tbridge\nndcmp-gone_frontend\tbridge\n';
    const report = await scanDoctor(createFakeDb({ select: { services: [svcRow()] } }));
    expect(report.findings.filter((f) => f.kind === 'orphan_network').map((f) => f.id)).toEqual(['orphan_network:ndcmp-gone_frontend']);
  });

  it('X4: a leftover network on a node is in the report, and its fix goes to that node, never to the panel host\'s Docker', async () => {
    const leftover = { id: 'node_orphan_network:4:nd-svc-old', kind: 'node_orphan_network', severity: 'info', title: 't', detail: 'd', target: { type: 'network', name: 'nd-svc-old', id: 4 }, action: 'remove_node_network', sizeBytes: null };
    nodeNets.scan.mockResolvedValue([leftover]);
    try {
      const db = createFakeDb();
      expect((await scanDoctor(db)).findings).toContainEqual(leftover);
      await expect(fixDoctorFinding(db, leftover.id, vi.fn())).resolves.toMatchObject({ fixed: true, action: 'remove_node_network' });
      expect(nodeNets.remove).toHaveBeenCalledWith(db, 4, 'nd-svc-old', expect.any(Function));
      expect(ex.run).not.toHaveBeenCalled();
      nodeNets.remove.mockResolvedValueOnce('network nd-svc-old has active endpoints');
      await expect(fixDoctorFinding(db, leftover.id, vi.fn())).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      nodeNets.scan.mockResolvedValue([]);
    }
  });

  it('counts dangling images and disk pressure as reclaimable findings', async () => {
    host.images = [JSON.stringify({ Repository: '<none>', Tag: '<none>', Size: '500MB' }), JSON.stringify({ Repository: 'nginx', Tag: '1', Size: '100MB' })].join('\n');
    ap.getDiskUsage.mockReturnValue({ diskUsedPercent: 92, diskTotalBytes: 100, diskFreeBytes: 8 });
    const report = await scanDoctor(createFakeDb());
    expect(report.findings.find((x) => x.kind === 'dangling_images')?.action).toBe('prune_dangling_images');
    expect(report.findings.find((x) => x.kind === 'disk_pressure')).toMatchObject({ severity: 'critical', action: 'run_autoprune' });
    expect(report.host.dockerImagesBytes).toBeGreaterThan(0);
  });

  it('F528: an unreadable `docker ps` fails the scan instead of reporting every running service as gone', async () => {
    host.containers = [{ Names: 'nd-web-1', State: 'running', Image: 'nginx' }];
    const base = ex.capture.getMockImplementation()!;
    ex.capture.mockImplementation(async (cmd: string, args: string[]) => {
      if (args[0] === 'ps') throw new Error('Cannot connect to the Docker daemon');
      return base(cmd, args);
    });
    const updates: Array<Record<string, unknown>> = [];
    const db = createFakeDb({
      select: { services: [svcRow()] },
      update: { services: (value) => { updates.push(value); return [value]; } },
    });
    await expect(scanDoctor(db)).rejects.toThrow('Cannot connect to the Docker daemon');
    await expect(fixDoctorFinding(db, 'service_runtime_desync:1', vi.fn())).rejects.toThrow('Cannot connect');
    expect(updates).toEqual([]);
  });

  it('F529: exited siblings of a live compose stack are not removable junk; a deleted stack\'s leftovers are', async () => {
    host.containers = [
      { Names: 'ndcmp-shop-app-1', State: 'running', Image: 'shop' },
      { Names: 'ndcmp-shop-db-1', State: 'exited', Image: 'postgres:17' },
      { Names: 'ndcmp-gone-app-1', State: 'exited', Image: 'x' },
    ];
    const db = createFakeDb({ select: { services: [svcRow({ id: 9, slug: 'shop', type: 'compose', runtimeId: 'ndcmp-shop-app-1' })] } });
    const report = await scanDoctor(db);
    expect(report.findings.filter((f) => f.kind === 'exited_container').map((f) => f.id)).toEqual(['exited_container:ndcmp-gone-app-1']);
    await expect(fixDoctorFinding(db, 'exited_container:ndcmp-shop-db-1', vi.fn())).resolves.toBeNull();
    expect(ex.run).not.toHaveBeenCalled();
  });

  it('flags a deploy frozen in queued past the stale window', async () => {
    const report = await scanDoctor(createFakeDb({
      select: { deployments: [{ id: 55, status: 'queued', createdAt: new Date(Date.now() - 10 * 3600_000) }] },
    }));
    expect(report.findings.find((x) => x.kind === 'stuck_deployment')).toMatchObject({ id: 'stuck_deployment:55', action: 'cancel_deployment' });
  });
});

describe('doctor fix', () => {
  it('removes an exited Hub container for real', async () => {
    host.containers = [{ Names: 'nd-old', State: 'exited', Image: 'nginx' }];
    const log = vi.fn();
    const res = await fixDoctorFinding(createFakeDb(), 'exited_container:nd-old', log);
    expect(res?.fixed).toBe(true);
    expect(res?.action).toBe('remove_container');
    expect(ex.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'nd-old'], {}, expect.any(Function));
  });

  it('deletes an orphan volume (and keeps its label-driven provenance in the log path)', async () => {
    host.volumeLs = 'nd-db-gone-data\n';
    const res = await fixDoctorFinding(createFakeDb(), 'orphan_volume:nd-db-gone-data', vi.fn());
    expect(res?.action).toBe('delete_volume');
    expect(ex.run).toHaveBeenCalledWith('docker', ['volume', 'rm', 'nd-db-gone-data'], {}, expect.any(Function));
  });

  it('syncs a lying service row to error', async () => {
    host.containers = [];
    const updates: Array<Record<string, unknown>> = [];
    const db = createFakeDb({
      select: { services: [svcRow()] },
      update: { services: (value) => { updates.push(value); return [value]; } },
    });
    const res = await fixDoctorFinding(db, 'service_runtime_desync:1', vi.fn());
    expect(res?.action).toBe('sync_service');
    expect(updates).toContainEqual(expect.objectContaining({ status: 'error' }));
  });

  it('starts a stopped runtime instead of marking the service errored', async () => {
    // A host-port deploy stopped the previous generation and nothing started it again.
    host.containers = [{ Names: 'nd-web-1', State: 'exited', Image: 'nginx' }];
    ex.run.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'start') host.cameBack = [String(args[1])];
    });
    const updates: Array<Record<string, unknown>> = [];
    const db = createFakeDb({
      select: { services: [svcRow()] },
      update: { services: (value) => { updates.push(value); return [value]; } },
    });
    const report = await scanDoctor(db);
    expect(report.findings.map((f) => f.kind)).toContain('service_runtime_stopped');
    expect(report.findings.map((f) => f.kind)).not.toContain('service_runtime_desync');
    const res = await fixDoctorFinding(db, 'service_runtime_stopped:1', vi.fn());
    expect(res?.action).toBe('start_service_runtime');
    expect(ex.run).toHaveBeenCalledWith('docker', ['start', 'nd-web-1'], {}, expect.any(Function));
    expect(updates).toEqual([]);
  });

  it('removes a running candidate a failed deploy left behind, and re-validates first', async () => {
    host.containers = [
      { Names: 'web-11', State: 'running', Image: 'web:sha', Labels: 'ninedeploy.managed=service,ninedeploy.deployment=11,ninedeploy.service=1' },
    ];
    const db = createFakeDb({ select: { services: [svcRow()], deployments: [{ id: 11, status: 'failed', createdAt: new Date() }] } });
    const res = await fixDoctorFinding(db, 'deploy_leftover_container:web-11', vi.fn());
    expect(res?.action).toBe('remove_deploy_leftover');
    expect(ex.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'web-11'], {}, expect.any(Function));
    // The same container while its deploy is still building is not a leftover.
    vi.clearAllMocks();
    const busy = createFakeDb({ select: { services: [svcRow()], deployments: [{ id: 11, status: 'building', createdAt: new Date() }] } });
    await expect(fixDoctorFinding(busy, 'deploy_leftover_container:web-11', vi.fn())).resolves.toBeNull();
    expect(ex.run).not.toHaveBeenCalled();
  });

  it('switches a UDP-only service to the running readiness check', async () => {
    const updates: Array<Record<string, unknown>> = [];
    host.containers = [{ Names: 'nd-web-1', State: 'running', Image: 'pbx' }];
    const db = createFakeDb({
      select: { services: [svcRow({ port: 5060, portMappings: [{ hostPort: 5060, containerPort: 5060, protocol: 'udp' }] })] },
      update: { services: (value) => { updates.push(value); return [value]; } },
    });
    const res = await fixDoctorFinding(db, 'healthcheck_unpassable:1', vi.fn());
    expect(res?.action).toBe('set_healthcheck_running');
    expect(updates).toEqual([{ healthCheck: 'running' }]);
  });

  it('cancels a stuck queued deploy', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const db = createFakeDb({
      select: { deployments: [{ id: 55, status: 'queued', createdAt: new Date(Date.now() - 10 * 3600_000) }] },
      update: { deployments: (value) => { updates.push(value); return [value]; } },
    });
    const res = await fixDoctorFinding(db, 'stuck_deployment:55', vi.fn());
    expect(res?.action).toBe('cancel_deployment');
    expect(updates[0]).toMatchObject({ status: 'cancelled' });
  });

  it('runs auto-prune for disk pressure', async () => {
    ap.getDiskUsage.mockReturnValue({ diskUsedPercent: 95, diskTotalBytes: 100, diskFreeBytes: 5 });
    const res = await fixDoctorFinding(createFakeDb(), 'disk_pressure', vi.fn());
    expect(res?.action).toBe('run_autoprune');
    expect(ap.executeAutoPrune).toHaveBeenCalledTimes(1);
  });

  it('refuses with null when the finding no longer exists (stale report guard)', async () => {
    await expect(fixDoctorFinding(createFakeDb(), 'orphan_volume:nd-never-existed', vi.fn())).resolves.toBeNull();
  });

  it('answers 409 (not 500) when the container came back up mid-fix — the state moved on', async () => {
    // The scan finds no container (desync finding exists), but by the time the
    // fix's fresh `containerRunning` probe looks, it is up again — exactly the
    // race the guard exists for. (An exited one is service_runtime_stopped.)
    host.cameBack = ['nd-web-1'];
    const db = createFakeDb({ select: { services: [svcRow()] } });
    const err = await fixDoctorFinding(db, 'service_runtime_desync:1', vi.fn()).catch((e: unknown) => e);
    expect((err as { statusCode?: number }).statusCode).toBe(409);
    expect((err as Error).message).toContain('back up');
  });

  it('answers 409 instead of lying about success when a volume rm fails and the volume survives', async () => {
    host.volumeLs = 'nd-db-stuck-data\n';
    ex.run.mockRejectedValueOnce(new Error('volume is in use'));
    // removeVolume swallows the rm failure, but the post-delete verification
    // probe still finds the volume — the fix must refuse with 409, not report
    // success while the volume is still on disk.
    ex.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const a = args as string[];
      if (a[0] === 'volume' && a[1] === 'ls') return host.volumeLs;
      if (a[0] === 'volume' && a[1] === 'inspect') return 'nd-db-stuck-data';
      if (a[0] === 'run') return '0 /v';
      return '';
    });
    const err = await fixDoctorFinding(createFakeDb(), 'orphan_volume:nd-db-stuck-data', vi.fn()).catch((e: unknown) => e);
    expect((err as { statusCode?: number }).statusCode).toBe(409);
    expect((err as Error).message).toContain('could not be deleted');
  });

  it('keeps genuine docker failures as plain 500-class errors', async () => {
    host.containers = [{ Names: 'nd-old', State: 'exited', Image: 'nginx' }];
    ex.run.mockRejectedValueOnce(new Error('docker daemon unreachable'));
    const err = await fixDoctorFinding(createFakeDb(), 'exited_container:nd-old', vi.fn()).catch((e: unknown) => e);
    expect((err as { statusCode?: number }).statusCode).toBeUndefined();
    expect((err as Error).message).toContain('docker daemon unreachable');
  });
});

describe('doctor routes', () => {
  it('returns the scan report to operators', async () => {
    host.containers = [{ Names: 'nd-old', State: 'exited', Image: 'nginx' }];
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(doctorRoutes);
    const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.healthy).toBe(true);
    expect(body.findings[0]).toMatchObject({ id: 'exited_container:nd-old', action: 'remove_container' });
  });

  it('rejects non-admin callers', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(doctorRoutes);
    const res = await app.inject({ method: 'GET', url: '/', headers: asUser({ id: 7, isOperator: false }) });
    expect(res.statusCode).toBe(403);
  });

  it('answers 409 (not a destructive action) when a fix targets a vanished finding', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(doctorRoutes);
    const res = await app.inject({ method: 'POST', url: '/fix', headers: asUser(), payload: { findingId: 'orphan_volume:nd-nope' } });
    expect(res.statusCode).toBe(409);
  });

  it('surfaces state-moved-on refusals as 409 with the reason, not a 500', async () => {
    host.cameBack = ['nd-web-1'];
    const app = await buildTestApp({ db: createFakeDb({ select: { services: [svcRow()] } }) });
    await app.register(doctorRoutes);
    const res = await app.inject({ method: 'POST', url: '/fix', headers: asUser(), payload: { findingId: 'service_runtime_desync:1' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain('back up');
  });

  it('validates the fix body', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(doctorRoutes);
    const res = await app.inject({ method: 'POST', url: '/fix', headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(422);
  });
});

// ── r575: plaintext panel port on a non-loopback address ──────────────
describe('doctor: panel plaintext exposure (r575)', () => {
  it('warns when the panel listens on 0.0.0.0 over plain HTTP (the bare-metal default)', async () => {
    cfg.host = '0.0.0.0';
    host.containers = [{ Names: 'ninedeploy-traefik', State: 'running', Image: 'traefik:3' }];
    const report = await scanDoctor(createFakeDb());
    const f = report.findings.find((x) => x.kind === 'panel_plaintext_exposure');
    expect(f).toMatchObject({ id: 'panel_plaintext_exposure', severity: 'warn', action: null, target: { type: 'host', name: '0.0.0.0:3000' } });
    expect(f?.detail).toContain('NINEDEPLOY_HOST=127.0.0.1');
    // Traefik reaches the panel through the Docker gateway: loopback would cut off the domain.
    expect(f?.detail).toContain('Do not bind it to loopback while using the domain');
    expect(report.healthy).toBe(false);
  });

  it('is silent on loopback binds', async () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.2']) {
      cfg.host = h;
      const report = await scanDoctor(createFakeDb());
      expect(report.findings.filter((x) => x.kind === 'panel_plaintext_exposure'), h).toEqual([]);
    }
  });

  it('is silent inside a container (the compose file decides the published bind)', async () => {
    cfg.host = '0.0.0.0';
    fsState.dockerenv = true;
    const report = await scanDoctor(createFakeDb());
    expect(report.findings.filter((x) => x.kind === 'panel_plaintext_exposure')).toEqual([]);
  });

  it('names a specific interface bind and tolerates an unset host/port', () => {
    expect(panelExposureFinding('10.0.0.5', 8080, false)?.title).toBe('The panel listens on 10.0.0.5:8080 over plain HTTP');
    expect(panelExposureFinding('10.0.0.5', undefined, false)?.target.name).toBe('10.0.0.5:3000');
    expect(panelExposureFinding(undefined, 3000, false)).toBeNull();
  });
});

// ── r600: grandfathered sandbox plugins with unrestricted network ─────
describe('doctor: sandbox plugin network (r600)', () => {
  const sb = (id: string, enabled = true) => ({ id, enabled, manifest: { source: 'sandbox', target: id, code: 'x' } });

  it('warns about ENABLED sandbox plugins when this Node cannot deny network (wired into the scan)', async () => {
    const spy = vi.spyOn(SandboxPlugin, 'networkDenied').mockReturnValue(false);
    try {
      const db = createFakeDb({
        select: { installed_plugins: [sb('acme'), sb('off', false), { id: 'mk', enabled: true, manifest: { source: 'marketplace' } }] },
      });
      const report = await scanDoctor(db);
      const f = report.findings.find((x) => x.kind === 'sandbox_plugin_network');
      expect(f).toMatchObject({ id: 'sandbox_plugin_network', severity: 'warn', action: null, target: { type: 'host', name: 'acme' } });
      expect(f?.detail).toContain(process.version);
      expect(f?.detail).toContain('Node.js to 25 or newer');
      expect(f?.detail).not.toContain('off');
      expect(report.healthy).toBe(false);

      spy.mockReturnValue(true);
      const clean = await scanDoctor(db);
      expect(clean.findings.filter((x) => x.kind === 'sandbox_plugin_network')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('is silent with no enabled sandbox plugins', () => {
    expect(sandboxNetworkFinding([], false)).toBeNull();
    expect(sandboxNetworkFinding([sb('off', false)], false)).toBeNull();
    expect(sandboxNetworkFinding([sb('a'), sb('b')], false, 'v24.1.0')?.title).toBe(
      '2 sandbox plugin(s) have unrestricted network access on Node v24.1.0',
    );
  });
});

// ── r655: plaintext remote template registry ──────────────────────────
describe('doctor: plaintext template source (r655)', () => {
  it('warns about a stored http:// template source (wired into the scan)', async () => {
    const db = createFakeDb({
      findFirst: { settings: () => ({ key: 'templates_source', value: 'http://registry.example.com/r.json' }) },
    });
    const report = await scanDoctor(db);
    const f = report.findings.find((x) => x.kind === 'templates_source_plaintext');
    expect(f).toMatchObject({ severity: 'warn', action: null, target: { type: 'host', name: 'templates_source' } });
    expect(f?.detail).toContain('http://registry.example.com/r.json');
    expect(f?.detail).toContain('https://');
  });

  it('is silent for https, local and unset sources', async () => {
    expect(templatesSourceFinding(null)).toBeNull();
    expect(templatesSourceFinding('https://registry.example.com/r.json')).toBeNull();
    expect(templatesSourceFinding('/var/lib/ninedeploy/registry.json')).toBeNull();
    expect(templatesSourceFinding('HTTP://registry.example.com/r.json')?.kind).toBe('templates_source_plaintext');
    const clean = await scanDoctor(createFakeDb());
    expect(clean.findings.filter((x) => x.kind === 'templates_source_plaintext')).toEqual([]);
  });
});

describe('doctor: live routing (domains through Traefik, host ports through Docker)', () => {
  const tmpDir = path.join(os.tmpdir(), `nd-doctor-routing-${process.pid}`);
  const routeTo = (runtime: string) => writeFileSync(proxyState.file, [
    'http:', '  routers:', '    web_3:', '      rule: "Host(`web.test`)"', '      service: svc_web_3',
    '  services:', '    svc_web_3:', '      loadBalancer:', '        servers:', `          - url: "http://${runtime}:8080"`, '',
  ].join('\n'));
  const inspectPorts = { value: {} as Record<string, unknown> };
  const routedDb = (over: Record<string, unknown> = {}) => createFakeDb({ select: {
    services: [svcRow({ runtimeId: 'web-5', port: 8080, serverId: null, ...over })],
    domains: [{ id: 3, serviceId: 1, hostname: 'web.test', path: null, ssl: false, status: 'active' }],
  } });

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
    proxyState.file = path.join(tmpDir, 'ninedeploy.yml');
    inspectPorts.value = {};
    host.containers = [{ Names: 'web-5', State: 'running', Image: 'web:5' }];
    const base = ex.capture.getMockImplementation()!;
    ex.capture.mockImplementation(async (cmd: string, args: string[]) => (args[0] === 'inspect' && args.includes('--type')
      ? JSON.stringify([{ State: { Status: 'running' }, NetworkSettings: { Ports: inspectPorts.value, Networks: {} } }])
      : base(cmd, args)));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    proxyState.file = '/nonexistent/nd-doctor-test/ninedeploy.yml';
  });

  it('flags a domain Traefik still routes to an old container and rewrites the file to fix it', async () => {
    routeTo('web-4');
    const report = await scanDoctor(routedDb());
    const f = report.findings.find((x) => x.kind === 'http_route_broken');
    expect(f).toMatchObject({ id: 'http_route_broken:1:3', severity: 'critical', action: 'rewrite_proxy_config', detail: expect.stringContaining('web-4') });

    const res = await fixDoctorFinding(routedDb(), 'http_route_broken:1:3', vi.fn());
    expect(res).toMatchObject({ fixed: true, action: 'rewrite_proxy_config' });
    expect(proxyState.write).toHaveBeenCalledOnce();
  });

  it('stays quiet for a correct route, and while a deploy of the service runs', async () => {
    routeTo('web-5');
    expect((await scanDoctor(routedDb())).findings.filter((x) => x.kind === 'http_route_broken')).toEqual([]);
    routeTo('web-4');
    const deploying = createFakeDb({ select: {
      services: [svcRow({ runtimeId: 'web-5', port: 8080, serverId: null })],
      domains: [{ id: 3, serviceId: 1, hostname: 'web.test', path: null, ssl: false, status: 'active' }],
      deployments: [{ id: 12, serviceId: 1, status: 'deploying', createdAt: new Date() }],
    } });
    expect((await scanDoctor(deploying)).findings.filter((x) => x.kind === 'http_route_broken')).toEqual([]);
  });

  it('flags a UDP port mapping Docker did not bind', async () => {
    routeTo('web-5');
    inspectPorts.value = { '5060/udp': null };
    const report = await scanDoctor(routedDb({ portMappings: [{ hostPort: 5060, containerPort: 5060, protocol: 'udp' }] }));
    expect(report.findings.find((x) => x.kind === 'host_port_unbound')).toMatchObject({
      id: 'host_port_unbound:1:*:5060/udp', severity: 'critical', action: null, detail: expect.stringContaining('redeploy'),
    });
    inspectPorts.value = { '5060/udp': [{ HostIp: '0.0.0.0', HostPort: '5060' }] };
    const bound = await scanDoctor(routedDb({ portMappings: [{ hostPort: 5060, containerPort: 5060, protocol: 'udp' }] }));
    expect(bound.findings.filter((x) => x.kind === 'host_port_unbound')).toEqual([]);
  });
});
