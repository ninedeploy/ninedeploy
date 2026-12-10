import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  containerdCliArgs,
  ensureDockerImage,
  isTransientRegistryFailure,
  isTransientSnapshotFailure,
  normalizeContainerdImageRef,
  pullDockerImage,
  recoverImageDirectlyFromRegistry,
} from '../../src/lib/dockerPull.js';

const hostPlatform = `linux/${process.arch === 'x64' ? 'amd64' : process.arch}`;

const h = vi.hoisted(() => ({
  run: vi.fn(),
  capture: vi.fn(),
  sleep: vi.fn(async () => undefined),
}));

vi.mock('../../src/lib/exec.js', () => ({ capture: h.capture, run: h.run, sleep: h.sleep }));

// Pin the containerd socket probe to "absent" so `containerdCliArgs` never
// prepends `--address`: runners where a standalone containerd daemon happens to
// be listening (e.g. GitHub's Ubuntu images since late August 2026) would
// otherwise make every literal ctr argument array below diverge from the
// expectation. Socket discovery itself is covered directly in the
// "targets Docker managed containerd" case above.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  // Only the containerd socket probe is pinned; other paths (the extracted
  // crane binary, F105) answer from the real filesystem.
  return { ...actual, existsSync: (p: string) => !String(p).endsWith('containerd.sock') && actual.existsSync(p) };
});

/** Fake `tar` extraction of crane: really create the binary so the cache sees it. */
function fakeCraneExtraction(cmd: string, args: string[]): boolean {
  if (cmd !== 'tar' || args[0] !== '-xzf') return false;
  writeFileSync(path.join(args[3]!, 'crane'), '');
  return true;
}

describe('pullDockerImage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('recognizes containerd snapshot extraction races', () => {
    expect(isTransientSnapshotFailure(['target snapshot "sha256:abc" already exists'])).toBe(true);
    expect(isTransientSnapshotFailure(['parent snapshot sha256:abc does not exist'])).toBe(true);
    expect(isTransientSnapshotFailure(['unauthorized: authentication required'])).toBe(false);
  });

  it('knows which pull failures a second attempt can get past', () => {
    expect(isTransientRegistryFailure(['received unexpected HTTP status: 503 Service Unavailable'])).toBe(true);
    expect(isTransientRegistryFailure(['Error response from daemon: Get "https://registry-1.docker.io/v2/": EOF'])).toBe(true);
    expect(isTransientRegistryFailure(['toomanyrequests: You have reached your unauthenticated pull rate limit.'])).toBe(true);
    expect(isTransientRegistryFailure(['dial tcp: lookup registry-1.docker.io: no such host'])).toBe(true);
    // Nothing a retry can fix.
    expect(isTransientRegistryFailure(['unauthorized: authentication required'])).toBe(false);
    expect(isTransientRegistryFailure(['manifest unknown'])).toBe(false);
    expect(isTransientRegistryFailure(['failed to prepare extraction snapshot "k": no space left on device'])).toBe(false);
  });

  it('normalizes Docker Hub references without corrupting private registry ports', () => {
    expect(normalizeContainerdImageRef('gitea/gitea:latest')).toBe('docker.io/gitea/gitea:latest');
    expect(normalizeContainerdImageRef('postgres:16')).toBe('docker.io/library/postgres:16');
    expect(normalizeContainerdImageRef('registry.example:5000/acme/app:v1')).toBe('registry.example:5000/acme/app:v1');
  });

  it('does not pull a helper image that already exists locally', async () => {
    h.capture.mockResolvedValueOnce('sha256:local');

    await ensureDockerImage('busybox:1.36', vi.fn());

    // F975: the inspect is bounded (10 s) instead of inheriting capture()'s 30-min default.
    expect(h.capture).toHaveBeenCalledWith('docker', ['image', 'inspect', 'busybox:1.36', '--format', '{{.Id}}'], { timeoutMs: 10_000 });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('routes a missing helper image through the recoverable pull path', async () => {
    h.capture.mockRejectedValueOnce(new Error('No such image'));
    h.run.mockResolvedValueOnce(undefined);
    const log = vi.fn();

    await ensureDockerImage('busybox:1.36', log);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      ['pull', 'busybox:1.36'],
      { heartbeatMs: 20_000, heartbeatLabel: 'Pulling application image busybox:1.36' },
      expect.any(Function),
    );
  });

  it('targets Docker managed containerd when its socket is present', () => {
    expect(containerdCliArgs(['images', 'list'], (candidate) => candidate.includes('/docker/containerd/'))).toEqual([
      '--address', '/var/run/docker/containerd/containerd.sock', '--namespace', 'moby', 'images', 'list',
    ]);
    expect(containerdCliArgs(['images', 'list'], () => false)).toEqual(['--namespace', 'moby', 'images', 'list']);
  });

  it('retries a transient snapshot failure and preserves streamed logs', async () => {
    h.run
      .mockImplementationOnce(async (_cmd, _args, _opts, sink) => {
        sink('unable to prepare extraction snapshot: parent snapshot sha256:abc does not exist');
        throw new Error('docker pull exited 1');
      })
      .mockResolvedValueOnce(undefined);
    const log = vi.fn();

    await pullDockerImage('traefik:3', log);

    expect(h.run).toHaveBeenCalledTimes(2);
    expect(h.sleep).toHaveBeenCalledWith(2000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('retrying (2/3)'));
  });

  it('does not retry a refusal no attempt can get past', async () => {
    h.run.mockImplementationOnce(async (_cmd, _args, _opts, sink) => {
      sink('unauthorized: authentication required');
      throw new Error('docker pull exited 1');
    });

    await expect(pullDockerImage('private/image', vi.fn())).rejects.toThrow('docker pull exited 1');
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
  });

  it('retries a pull the registry refused for a moment, naming what it said', async () => {
    h.run
      .mockImplementationOnce(async (_cmd, _args, _opts, sink) => {
        sink('received unexpected HTTP status: 503 Service Unavailable');
        throw new Error('`docker pull redis:8.8` exited with code 1');
      })
      .mockResolvedValueOnce(undefined);
    const log = vi.fn();

    await pullDockerImage('redis:8.8', log);

    expect(h.run).toHaveBeenCalledTimes(2);
    expect(h.sleep).toHaveBeenCalledWith(2000);
    expect(log).toHaveBeenCalledWith(
      'Pulling redis:8.8 was refused for now (received unexpected HTTP status: 503 Service Unavailable); retrying (2/3)…',
    );
  });

  it('gives up after the bounded attempts and keeps the pull\u2019s own error', async () => {
    h.run.mockImplementation(async (_cmd, _args, _opts, sink) => {
      sink('toomanyrequests: You have reached your unauthenticated pull rate limit.');
      throw new Error('`docker pull redis:8.8` exited with code 1');
    });

    await expect(pullDockerImage('redis:8.8', vi.fn())).rejects.toThrow('exited with code 1');
    expect(h.run).toHaveBeenCalledTimes(3);
    expect(h.sleep).toHaveBeenCalledTimes(2);
  });

  it('stops after the bounded attempt count', async () => {
    h.run.mockImplementation(async (cmd, args, _opts, sink) => {
      if (cmd === 'docker' && args[0] === 'pull') {
        sink('failed to prepare extraction snapshot: parent snapshot sha256:x does not exist');
        throw new Error('still broken');
      }
      throw new Error('native recovery unavailable');
    });

    await expect(pullDockerImage('n8nio/n8n', vi.fn())).rejects.toThrow('still broken');
    expect(h.run).toHaveBeenCalledTimes(5);
    expect(h.sleep).toHaveBeenCalledTimes(2);
  });

  it('bypasses both broken snapshotters with a checksum-verified registry export', async () => {
    h.run.mockImplementation(async (cmd, args, _opts, sink) => {
      if (cmd === 'docker' && args[0] === 'pull') {
        sink('unable to prepare extraction snapshot: target snapshot "sha256:abc" already exists');
        throw new Error('docker pull exited 1');
      }
      if (cmd === 'ctr' && args.includes('native')) throw new Error('native snapshotter exited 1');
      fakeCraneExtraction(cmd, args);
    });
    h.capture
      .mockResolvedValueOnce(JSON.stringify({
        config: {
          Env: ['MYSQL_VERSION=8.4'],
          Entrypoint: ['docker-entrypoint.sh'],
          Cmd: ['mysqld'],
          ExposedPorts: { '3306/tcp': {} },
          Volumes: { '/var/lib/mysql': {} },
        },
      }))
      .mockResolvedValueOnce('sha256:flattened')
      .mockResolvedValueOnce(JSON.stringify({ config: { Cmd: ['postgres'] } }))
      .mockResolvedValueOnce('sha256:flattened-postgres');
    const log = vi.fn();

    await pullDockerImage('mysql:8.4', log, 1);
    await pullDockerImage('postgres:16', log, 1);

    expect(h.run).toHaveBeenCalledWith(
      'sha256sum',
      ['--check', '--strict', '-'],
      {},
      log,
      expect.any(Buffer),
    );
    expect(h.run).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]crane$/),
      expect.arrayContaining(['export', 'mysql:8.4', '--platform', hostPlatform]),
      expect.any(Object),
      log,
    );
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'image', 'import',
        `--platform=${hostPlatform}`,
        '--change', 'ENTRYPOINT ["docker-entrypoint.sh"]',
        '--change', 'CMD ["mysqld"]',
        'mysql:8.4',
      ]),
      expect.any(Object),
      log,
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('containerd extraction was bypassed'));
    expect(h.run.mock.calls.filter(([cmd]) => cmd === 'curl')).toHaveLength(1);
  });

  it('repairs an unused committed overlayfs snapshot before falling back to flattening', async () => {
    const key = `sha256:${'a'.repeat(64)}`;
    let pulls = 0;
    h.run.mockImplementation(async (cmd, args, _opts, sink) => {
      if (cmd === 'docker' && args[0] === 'pull' && pulls++ === 0) {
        sink(`unable to prepare extraction snapshot: target snapshot "${key}" already exists`);
        throw new Error('docker pull exited 1');
      }
    });
    h.capture.mockResolvedValueOnce(JSON.stringify({ Kind: 'Committed', Name: key }));
    const log = vi.fn();

    await pullDockerImage('mysql:8.4', log, 1);

    expect(h.run).toHaveBeenCalledWith(
      'ctr',
      ['--namespace', 'moby', 'snapshots', '--snapshotter', 'overlayfs', 'remove', key],
      {},
      log,
    );
    expect(h.run).toHaveBeenLastCalledWith(
      'docker',
      ['pull', 'mysql:8.4'],
      { heartbeatMs: 20_000, heartbeatLabel: 'Pulling mysql:8.4 after snapshot repair' },
      log,
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('targeted snapshot metadata repair'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('isolated native snapshotter'));
  });

  it('recovers through ctr local mode when the transfer API loses the unpack platform', async () => {
    h.run.mockImplementation(async (cmd, args, _opts, sink) => {
      if (cmd === 'docker' && args[0] === 'pull') {
        sink('unable to prepare extraction snapshot: target snapshot "sha256:abc" already exists');
        throw new Error('docker pull exited 1');
      }
      if (cmd === 'ctr' && args.includes('pull') && !args.includes('--local')) {
        sink('ctr: unable to initialize unpacker: no unpack platforms defined: invalid argument');
        throw new Error('ctr transfer pull exited 1');
      }
    });
    h.capture
      .mockResolvedValueOnce(JSON.stringify({ Target: { Digest: 'sha256:manifest' } }))
      .mockResolvedValueOnce(JSON.stringify({ config: { digest: 'sha256:config' } }))
      .mockResolvedValueOnce(JSON.stringify({
        config: {
          Env: ['USER=git'],
          Entrypoint: ['/usr/bin/entrypoint'],
          Cmd: ['/bin/s6-svscan', '/etc/s6'],
          WorkingDir: '/data',
          User: '1000',
          ExposedPorts: { '3000/tcp': {} },
          Volumes: { '/data': {} },
          Labels: { 'org.opencontainers.image.title': 'Gitea' },
          Healthcheck: { Test: ['CMD', 'wget', '-qO-', 'http://localhost:3000/'], Interval: 30_000_000_000 },
        },
      }))
      .mockResolvedValueOnce('sha256:recovered');
    const log = vi.fn();

    await pullDockerImage('gitea/gitea:latest', log, 1);

    expect(h.run).toHaveBeenCalledWith(
      'ctr',
      [
        '--namespace', 'moby', 'images', 'pull', '--snapshotter', 'native',
        '--platform', hostPlatform, 'docker.io/gitea/gitea:latest',
      ],
      expect.any(Object),
      expect.any(Function),
    );
    expect(h.run).toHaveBeenCalledWith(
      'ctr',
      [
        '--namespace', 'moby', 'images', 'pull', '--local', '--snapshotter', 'native',
        '--platform', hostPlatform, 'docker.io/gitea/gitea:latest',
      ],
      expect.any(Object),
      log,
    );
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'image', 'import',
        `--platform=${hostPlatform}`,
        '--change', 'ENV USER="git"',
        '--change', 'ENTRYPOINT ["/usr/bin/entrypoint"]',
        '--change', 'EXPOSE 3000/tcp',
        '--change', 'VOLUME ["/data"]',
        '--change', 'HEALTHCHECK --interval=30000000000ns CMD ["wget","-qO-","http://localhost:3000/"]',
        'gitea/gitea:latest',
      ]),
      expect.any(Object),
      log,
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('existing Docker state was preserved'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('retrying through ctr local mode'));
    expect(h.sleep).not.toHaveBeenCalled();
  });

  it('fails a disk-full extraction snapshot error immediately instead of retrying and recovering (F104)', async () => {
    h.run.mockImplementation(async (cmd, args, _opts, sink) => {
      if (cmd === 'docker' && args[0] === 'pull') {
        sink('failed to prepare extraction snapshot "extract-1-sha256:ab": mkdir /var/lib/x/new-1: no space left on device');
        throw new Error('docker pull exited 1');
      }
      throw new Error(`recovery step ${cmd} must not run`);
    });

    await expect(pullDockerImage('app:1', vi.fn())).rejects.toThrow(/^docker pull exited 1$/);
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(isTransientSnapshotFailure(['failed to prepare extraction snapshot "k": disk quota exceeded'])).toBe(false);
    expect(isTransientSnapshotFailure(['failed to prepare extraction snapshot "k": read-only file system'])).toBe(false);
    expect(isTransientSnapshotFailure(['failed to prepare extraction snapshot "k": parent snapshot sha256:a does not exist'])).toBe(true);
  });

  it('re-downloads crane when the cached binary was reaped from the temp dir (F105)', async () => {
    const cranes = new Set<string>();
    h.run.mockImplementation(async (cmd, args) => {
      if (fakeCraneExtraction(cmd, args)) cranes.add(path.join(args[3], 'crane'));
    });
    h.capture.mockImplementation(async (cmd: string) => {
      if (cmd.endsWith('crane')) return JSON.stringify({ config: { Cmd: ['app'] } });
      return 'sha256:recovered';
    });
    const spawnedCranes = () => h.capture.mock.calls.map(([cmd]) => cmd as string).filter((cmd) => cmd.endsWith('crane'));

    await recoverImageDirectlyFromRegistry('app:1', vi.fn());
    const first = spawnedCranes().at(-1)!;
    rmSync(first, { force: true }); // the host's tmp reaper ages the binary out
    const log = vi.fn();
    await recoverImageDirectlyFromRegistry('app:2', log);
    const second = spawnedCranes().at(-1)!;

    expect(second).not.toBe(first);
    expect(cranes.has(second)).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('downloading it again'));
    for (const crane of [first, second]) rmSync(path.dirname(crane), { recursive: true, force: true });
  });
});
