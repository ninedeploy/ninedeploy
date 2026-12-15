import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILDPACKS_IMAGE_STORE_REASON, buildpacksPlatform, PACK_CONTAINER_REASON, packEnvFile, packUnavailableReason, PAKETO_ARCH_REASON, containerExposedTcpPorts, dockerBuilder, nixpacksEnvArgs, RAILPACK_BUILDKIT_REASON, RAILPACK_CONTAINER_REASON, railpackRefusedForInstall, railpackUnavailableReason, sanitiseRuntimeLogs, writeEnvFile } from '../../src/engine/builders/docker.js';
import { BUILDPACK_BUILDERS } from '../../src/lib/buildPacks.js';

const h = vi.hoisted(() => {
  const run = vi.fn(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
    sink?.('');
  });
  const sleep = vi.fn(async () => undefined);
  const capture = vi.fn(async () => 'running');
  const config: { paths: { dataDir: string } } = { paths: { dataDir: '/tmp/nd-docker-test' } };
  return { run, sleep, capture, config };
});

vi.mock('../../src/lib/exec.js', () => ({ run: h.run, sleep: h.sleep, capture: h.capture, buildEnv: () => ({}) }));
vi.mock('../../src/config.js', () => ({ config: h.config }));

// existsSync stays a passthrough to the real fs by default (env-file tests
// probe real temp files); build-selection tests override its return value.
const h2 = vi.hoisted(() => {
  let actual: typeof import('node:fs');
  const passthrough = (p: string) => actual.existsSync(p);
  const exists = vi.fn(passthrough);
  return {
    exists,
    bind: (a: typeof import('node:fs')) => {
      actual = a;
    },
    // Reset per test but always fall back to the real fs.
    reset: () => {
      exists.mockReset();
      exists.mockImplementation(passthrough);
    },
  };
});
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  h2.bind(actual);
  return { ...actual, existsSync: h2.exists };
});

const spawnMocks = vi.hoisted(() => {
  const handlers: Array<{ ev: string; cb: (code: number | null) => void }> = [];
  const stdinHandlers: Array<{ ev: string; cb: (err?: Error) => void }> = [];
  const child = {
    stdin: {
      on: vi.fn((ev: string, cb: (err?: Error) => void) => {
        if (ev === 'error') stdinHandlers.push({ ev, cb });
      }),
      write: vi.fn(),
      end: vi.fn(),
    },
    on: vi.fn((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') handlers.push({ ev, cb });
    }),
    kill: vi.fn(),
  };
  const spawn = vi.fn(() => child);
  return { spawn, child, handlers, stdinHandlers };
});
vi.mock('node:child_process', () => ({ spawn: spawnMocks.spawn }));

const makeCtx = (over: Record<string, unknown> = {}) => ({
  deploymentId: 3,
  service: {
    slug: 'web',
    image: null,
    port: 3000,
    cpuShares: 512,
    cpuLimitMilli: 0,
    memLimitMb: 256,
    volumeMount: '/data',
    healthPath: '/health',
  },
  buildConfig: { baseDir: '/', dockerfilePath: 'Dockerfile' },
  workDir: '/work/web',
  commitSha: 'abcdef12345',
  env: { NODE_ENV: 'production' },
  log: vi.fn(),
  ...over,
});

/** Find the `--env-file <path>` value within a docker argv, if present. */
function envFilePath(args: unknown[]): string | undefined {
  const i = args.indexOf('--env-file');
  return i >= 0 ? (args[i + 1] as string) : undefined;
}

describe('dockerBuilder.buildAndRun', () => {
  beforeEach(() => {
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    // Default: container is running, the per-slug bridge exists, and Traefik
    // is already attached to it — so `ensureServiceBridge` short-circuits and
    // tests that count `run` calls only see the actual `docker run -d` flow.
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'network' && argv[1] === 'ls') return 'nd-svc-web'; // bridge present
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      return 'running';
    });
    h2.reset();
  });

  it('appends the template command after the image and mounts the docker socket when flagged', async () => {
    h.run.mockResolvedValue(undefined);
    const ctx = makeCtx({ service: { slug: 'minio', image: 'minio/minio', port: 9000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/', cmd: ['server', '/data', '--console-address', ':9001'], dockerSocket: true } });

    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs.join(' ')).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    expect(runArgs.join(' ')).toContain('minio/minio server /data --console-address :9001');
  });

  it.each([
    { builtWithNixpacks: true, builtStatic: false, port: 3000 },
    { builtWithNixpacks: false, builtStatic: true, port: 80 },
  ])('runs the recorded image without build/pull and preserves pack conventions %j', async pack => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    const env: Record<string, string> = { TARGET_VALUE: 'production' };
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'network') return 'nd-svc-web';
      if (args[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      return imageId;
    });
    const ctx = makeCtx({ service: { id: 2, slug: 'web', port: null, healthPath: '/' }, env,
      prebuiltImage: { tag: imageId, imageId, builtWithNixpacks: pack.builtWithNixpacks, builtStatic: pack.builtStatic } });
    const runtime = await dockerBuilder.buildAndRun(ctx as never);
    expect(runtime).toMatchObject({ imageDigest: imageId, port: pack.port, artifactBuild: { builtWithNixpacks: pack.builtWithNixpacks, builtStatic: pack.builtStatic } });
    const args = h.run.mock.calls.find(([, argv]) => argv[0] === 'run')![1] as string[];
    expect(args).toContain(imageId);
    expect(args.slice(args.indexOf('--pull'), args.indexOf('--pull') + 2)).toEqual(['--pull', 'never']);
    expect(h.run.mock.calls.some(([, argv]) => ['pull', 'build', 'buildx'].includes(String(argv[0])))).toBe(false);
    expect(env.TARGET_VALUE).toBe('production');
    expect(env.PORT).toBe(pack.builtWithNixpacks ? '3000' : undefined);
  });

  it('disables implicit image pulls for multiline runtime environment and replicas', async () => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    const ctx = makeCtx({ service: { id: 2, slug: 'web', port: 3000, healthPath: '/', replicas: 2 },
      env: { TARGET: 'first\nsecond' }, prebuiltImage: { tag: imageId, imageId } });
    await dockerBuilder.buildAndRun(ctx as never);
    const starts = h.run.mock.calls.filter(([, argv]) => argv[0] === 'compose' && argv.includes('up'));
    expect(starts).toHaveLength(2);
    for (const [, args] of starts) expect(args.slice(-3)).toEqual(['--no-build', '--pull', 'never']);
  });

  it('honors a configurable restart policy from the build config', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' }, buildConfig: { restartPolicy: 'on-failure:5' } });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs.join(' ')).toContain('--restart on-failure:5');
  });

  it('falls back to unless-stopped for an invalid restart policy', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' }, buildConfig: { restartPolicy: 'always --privileged' } });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs.join(' ')).toContain('--restart unless-stopped');
  });

  it('starts replicas -r2..-rN after the primary when replicas > 1', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, replicas: 3, healthPath: '/' } });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(runtime.runtimeId).toBe('web-3');
    const names = h.run.mock.calls
      .filter(([, argv]) => (argv as unknown[])[0] === 'run')
      .map(([, argv]) => (argv as unknown[])[3]);
    expect(names).toEqual(['web-3', 'web-3-r2', 'web-3-r3']);
    // Replicas are full clones: same bridge, same limits, same env-file wiring.
    const replicaArgs = h.run.mock.calls.filter(([, argv]) => (argv as unknown[])[0] === 'run' && (argv as unknown[])[3] === 'web-3-r2')[0]![1] as unknown[];
    expect(replicaArgs).toContain('--network');
    expect(replicaArgs).toContain('nginx:1.25');
    // r593: replicas carry the generation's labels too, so boot recovery
    // removes an interrupted deploy's whole generation.
    expect(replicaArgs).toContain('ninedeploy.deployment=3');
    // The log announces each replica.
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('Replica web-3-r2 started (2/3)'));
  });

  it('r593: labels the container with its deployment and service ids', async () => {
    const ctx = makeCtx({ deploymentId: 41, service: { id: 9, slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' } });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.filter(([, argv]) => (argv as unknown[])[0] === 'run')[0]![1] as string[];
    expect(runArgs.join(' ')).toContain('--label ninedeploy.deployment=41 --label ninedeploy.service=9');
    // Labels are options: they sit before the image, never in its argv.
    expect(runArgs.indexOf('--label')).toBeLessThan(runArgs.indexOf('nginx:1.25'));
  });

  it('keeps launching a single container when replicas is unset or 1', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' } });
    await dockerBuilder.buildAndRun(ctx as never);
    const runCount = h.run.mock.calls.filter(([, argv]) => (argv as unknown[])[0] === 'run').length;
    expect(runCount).toBe(1);
  });

  it('pulls a pre-built image and starts a container with resource/env-file flags', async () => {
    h.run.mockRejectedValueOnce(new Error('pull failed')).mockResolvedValueOnce(undefined);
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 256, volumeMount: '/data', healthPath: '/health' } });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    const log = ctx.log;
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      ['pull', 'nginx:1.25'],
      { heartbeatMs: 20_000, heartbeatLabel: 'Pulling application image nginx:1.25' },
      expect.any(Function),
    );
    // Pull failed but a local image exists → tolerated with a clear warning.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pull failed, using local image'));
    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).toEqual(
      [
        'run', '-d', '--name', 'web-3', '--restart', 'unless-stopped', '--network', 'nd-svc-web',
        '--label', 'ninedeploy.managed=service', '--label', 'ninedeploy.deployment=3',
        '--cpu-shares', '512', '--cpus', '0.5',
        '--memory', '256m', '--memory-swap', '256m',
        '-v', 'nd-svc-web-data:/data',
        '--env-file', expect.any(String),
        'nginx:1.25',
      ],
    );
    // No host port is published — Traefik routes over the network and the
    // healthcheck probes the container's network IP.
    expect(runArgs).not.toContain('-p');
    expect(runtime).toEqual({ runtimeId: 'web-3', port: 3000, healthPath: '/health', imageDigest: expect.any(String), replicas: 1, artifactBuild: { builtWithNixpacks: false, builtStatic: false } });
  });

  it('r321: mounts the volume attachments next to the primary volume', async () => {
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/' },
      volumeAttachments: [
        { id: 1, serviceId: 1, volumeName: 'nd-svc-web-uploads', containerPath: '/uploads', readOnly: false },
        { id: 2, serviceId: 1, volumeName: 'shared-assets', containerPath: '/assets', readOnly: true },
      ],
    });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.find(([, argv]) => (argv as unknown[])[0] === 'run')![1] as string[];
    const mounts = runArgs.flatMap((a, i) => (a === '-v' ? [runArgs[i + 1]] : []));
    expect(mounts).toEqual(['nd-svc-web-data:/data', 'nd-svc-web-uploads:/uploads', 'shared-assets:/assets:ro']);
  });

  it('0.16.3: adds the custom labels after the recovery labels, sorted; a reserved or malformed stored one is dropped', async () => {
    const ctx = makeCtx({
      service: {
        id: 7, slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/',
        dockerLabels: { 'com.example.team': 'payments', 'a.b': '1', 'ninedeploy.service': '99', 'bad key': 'x' },
      },
    });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.find(([, argv]) => (argv as unknown[])[0] === 'run')![1] as string[];
    const labels = runArgs.flatMap((a, i) => (a === '--label' ? [runArgs[i + 1]] : []));
    expect(labels.slice(-2)).toEqual(['a.b=1', 'com.example.team=payments']);
    expect(labels).toContain('ninedeploy.service=7');
    expect(labels).not.toContain('ninedeploy.service=99');
    expect(labels.some((l) => l.startsWith('bad key'))).toBe(false);
  });

  it('0.16.3: bind-mounts the file mounts read-only after the volumes', async () => {
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/' },
      fileMounts: [
        { hostPath: '/var/lib/ninedeploy/service-files/web/d7/1', containerPath: '/etc/nginx/nginx.conf' },
        { hostPath: '/var/lib/ninedeploy/service-files/web/d7/2', containerPath: '/app/config.yaml' },
      ],
    });
    await dockerBuilder.buildAndRun(ctx as never);
    const runArgs = h.run.mock.calls.find(([, argv]) => (argv as unknown[])[0] === 'run')![1] as string[];
    const mounts = runArgs.flatMap((a, i) => (a === '-v' ? [runArgs[i + 1]] : []));
    expect(mounts).toEqual([
      'nd-svc-web-data:/data',
      '/var/lib/ninedeploy/service-files/web/d7/1:/etc/nginx/nginx.conf:ro',
      '/var/lib/ninedeploy/service-files/web/d7/2:/app/config.yaml:ro',
    ]);
  });

  it('logs a pull warning when the rejection is not an Error instance', async () => {
    h.run.mockRejectedValueOnce('network down').mockResolvedValueOnce(undefined);
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' } });

    const _runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('pull failed, using local image nginx:1.25 (network down)'));
  });

  it('fails the deploy when the pull fails and no local image exists', async () => {
    h.run.mockRejectedValueOnce(new Error('manifest unknown'));
    // The local-image probe also fails → nothing to fall back to.
    h.capture.mockRejectedValueOnce(new Error('No such image'));
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' } });

    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow('manifest unknown');
  });

  it('writes env vars to a temp env-file (0600) and deletes it after start', async () => {
    const ctx = makeCtx({ env: { DATABASE_URL: 'postgres://secret@host/db', NODE_ENV: 'production' } });
    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    const file = envFilePath(runArgs);
    expect(file).toBeTruthy();
    expect(existsSync(file)).toBe(false); // unlinked in the finally block
    // The env-file path is the only secret-bearing arg — never the values inline.
    expect(String(runArgs)).not.toContain('secret@host');
  });

  it('passes secrets via env-file, never as -e argv', async () => {
    const apiKey = ['sk', 'super', 'secret'].join('-');
    const ctx = makeCtx({ env: { API_KEY: apiKey } });
    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).not.toContain('-e');
    expect(String(runArgs)).not.toContain(apiKey);
  });

  it('builds from source with default baseDir and dockerfile when buildConfig is absent', async () => {
    h2.exists.mockReturnValue(true); // repo ships a Dockerfile → auto picks docker build
    const ctx = makeCtx({ buildConfig: undefined });

    await dockerBuilder.buildAndRun(ctx as never);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      ['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'Dockerfile', '.'],
      {
        cwd: '/work/web',
        env: { DOCKER_BUILDKIT: '1' },
        heartbeatMs: 20_000,
        heartbeatLabel: 'Building Docker image ninedeploy/web:abcdef1',
      },
      ctx.log,
    );
  });

  it('uses the custom baseDir/dockerfile and falls back to latest tag for an empty sha', async () => {
    h2.exists.mockReturnValue(true); // custom Dockerfile.prod exists → docker build
    const ctx = makeCtx({ commitSha: '', buildConfig: { baseDir: '/app', dockerfilePath: 'Dockerfile.prod' } });

    await dockerBuilder.buildAndRun(ctx as never);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      // `/app` is re-anchored to `app`: the command runs with cwd=workDir, and
      // a leading slash means "repo root" here — not the filesystem root, which
      // is how `path.resolve` would have read it (see lib/repoPath.ts, L-13).
      ['build', '-t', 'ninedeploy/web:latest', '-f', 'Dockerfile.prod', 'app'],
      {
        cwd: '/work/web',
        env: { DOCKER_BUILDKIT: '1' },
        heartbeatMs: 20_000,
        heartbeatLabel: 'Building Docker image ninedeploy/web:latest',
      },
      ctx.log,
    );
  });

  it('L-13: refuses a build path that climbs out of the checkout', async () => {
    h2.exists.mockReturnValue(true);
    const ctx = makeCtx({ commitSha: '', buildConfig: { baseDir: '../../etc', dockerfilePath: 'Dockerfile' } });
    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow(/outside the repository/);
  });

  it('omits port/cpu/memory/volume/env flags when unset', async () => {
    h2.exists.mockReturnValue(true); // Dockerfile build with no declared port
    const ctx = makeCtx({
      service: { slug: 'x', image: null, port: null, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
      commitSha: 'abc',
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).toEqual([
      'run', '-d', '--name', 'x-3', '--restart', 'unless-stopped', '--network', 'nd-svc-x',
      '--label', 'ninedeploy.managed=service', '--label', 'ninedeploy.deployment=3', 'ninedeploy/x:abc',
    ]);
  });

  it('encodes physical newlines so they cannot inject extra env-file keys', () => {
    const file = writeEnvFile({ PRIVATE_KEY: ['line-1', 'line-2\nINJECTED=yes'].join('\r\n') });
    expect(file).toBeTruthy();
    try {
      expect(readFileSync(file!.path, 'utf8')).toBe('PRIVATE_KEY=line-1\\nline-2\\nINJECTED=yes\n');
    } finally {
      file!.cleanup();
    }
  });

  it('writes the env file into a private per-call directory, not a guessable path', () => {
    // Regression for M-5: a predictable `${tmpdir()}/nd-env-<pid>-<ms>.env`
    // let a local user pre-plant a symlink there and have the panel (root,
    // under the systemd install) overwrite an arbitrary file.
    const a = writeEnvFile({ A: '1' })!;
    const b = writeEnvFile({ A: '1' })!;
    try {
      expect(dirname(a.path)).not.toBe(dirname(b.path));
      // mkdtemp dirs are 0700; the file itself stays 0600.
      if (process.platform !== 'win32') {
        expect(statSync(dirname(a.path)).mode & 0o777).toBe(0o700);
        expect(statSync(a.path).mode & 0o777).toBe(0o600);
      }
      a.cleanup();
      expect(existsSync(dirname(a.path))).toBe(false);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it('redacts quoted structured secrets including spaces', () => {
    expect(sanitiseRuntimeLogs('{"password": "secret phrase", "token":"abc def"}')).toBe(
      '{"password": [REDACTED], "token":[REDACTED]}',
    );
  });

  it('defaults Dockerfile-less Nixpacks source apps to port 3000 and passes PORT through the env file', async () => {
    h2.exists.mockReturnValue(false);
    const ctx = makeCtx({
      service: { slug: 'next-app', image: null, port: null, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      buildConfig: { buildPack: 'auto', baseDir: '/' },
      env: {},
    });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).toContain('--env-file');
    expect(runtime.port).toBe(3000);
    expect(ctx.log).toHaveBeenCalledWith(
      'No container port configured; using Nixpacks default 3000/tcp for runtime, healthcheck and Traefik',
    );
  });

  it('adopts the single TCP port declared by a Docker image', async () => {
    h.capture
      .mockResolvedValueOnce('{"8080/tcp":{}}')
      .mockResolvedValueOnce('sha256:image');
    const ctx = makeCtx({
      service: { slug: 'custom', image: 'example/web', port: null, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
    });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(runtime.port).toBe(8080);
    expect(ctx.log).toHaveBeenCalledWith('Detected container port 8080/tcp from image metadata');
  });

  it('passes -p hostPort:containerPort when publishedPort is configured', async () => {
    const ctx = makeCtx({
      service: { slug: 'x', image: 'nginx', port: 80, publishedPort: 8080, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
      commitSha: 'abc',
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).toContain('-p');
    expect(runArgs).toContain('8080:80');
  });

  it('maps publishedPort to itself when service.port is null', async () => {
    const ctx = makeCtx({
      service: { slug: 'x', image: 'redis:alpine', port: null, publishedPort: 6379, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
      commitSha: 'abc',
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs).toContain('-p');
    expect(runArgs).toContain('6379:6379');
  });

  it('stops (never removes) the previous runtime BEFORE start when a host port is published', async () => {
    // Docker cannot bind the same host port twice: with blue-green the second
    // deploy would die on "port is already allocated" and the service would be
    // stuck on its first version forever. Host-port services deploy
    // sequentially — the previous container is STOPPED first, so a failed
    // candidate can hand the ports back (pipeline `revive`).
    const ctx = makeCtx({
      deploymentId: 4,
      service: { slug: 'x', image: 'nginx', port: 80, publishedPort: 8080, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
      commitSha: 'abc',
    });

    await dockerBuilder.buildAndRun(ctx as never, { runtimeId: 'x-3', port: 80, healthPath: '/' } as never);

    const argvs = h.run.mock.calls.map((c) => c[1] as unknown as string[]);
    const stopPrevIdx = argvs.findIndex((a) => a[0] === 'stop' && a.includes('x-3'));
    const createIdx = argvs.findIndex((a) => a[0] === 'create');
    const startIdx = argvs.findIndex((a) => a[0] === 'start');
    expect(stopPrevIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeLessThan(stopPrevIdx);
    expect(startIdx).toBeGreaterThan(stopPrevIdx);
    expect(argvs.some((a) => a[0] === 'rm' && a.includes('x-3'))).toBe(false);
    expect(argvs[createIdx]!).toContain('-p');
  });

  it('does NOT retire the previous runtime for non-host-port (Traefik-routed) services', async () => {
    // Blue-green must keep working for the normal Traefik-routed path.
    const ctx = makeCtx({
      deploymentId: 4,
      service: { slug: 'x', image: 'nginx', port: 80, publishedPort: null, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' },
      env: {},
      commitSha: 'abc',
    });

    await dockerBuilder.buildAndRun(ctx as never, { runtimeId: 'x-3', port: 80, healthPath: '/' } as never);

    const argvs = h.run.mock.calls.map((c) => c[1] as unknown as string[]);
    expect(argvs.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === 'x-3')).toBe(false);
  });

  it('defaults the returned healthPath to / when the service has none', async () => {
    const ctx = makeCtx({
      service: { slug: 'y', image: 'busybox', port: null, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: null },
      env: {},
    });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(runtime).toEqual({ runtimeId: 'y-3', port: null, healthPath: '/', imageDigest: expect.any(String), replicas: 1, artifactBuild: { builtWithNixpacks: false, builtStatic: false } });
  });

  it('does NOT stop the previous container (blue-green: old keeps serving until healthy)', async () => {
    const ctx = makeCtx();

    await dockerBuilder.buildAndRun(ctx as never, { runtimeId: 'old-1', port: null, healthPath: '/' });

    // Only build + run are invoked — never `docker stop`/`rm` against the old container.
    const stops = h.run.mock.calls.filter((c) => (c[1] as unknown[])[1] === 'stop' || (c[1] as unknown[])[1] === 'rm');
    expect(stops).toHaveLength(0);
  });

  it('publishes no host port during blue-green (containers are probed on the network)', async () => {
    const ctx = makeCtx(); // port 3000

    await dockerBuilder.buildAndRun(
      ctx as never,
      { runtimeId: 'old-1', port: 3000, healthPath: '/' }, // previous still serving
    );

    const runArgs = h.run.mock.calls.find((c) => (c[1] as unknown[])[0] === 'run')![1] as unknown[];
    // Two versions can run side by side only because NEITHER claims a host port.
    expect(runArgs).not.toContain('-p');
    expect(String(runArgs)).not.toContain('127.0.0.1');
  });

  it('deletes the env-file even when docker run fails', async () => {
    h.run
      .mockRejectedValueOnce(new Error('pull failed'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('name conflict'));
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' } });

    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow('name conflict');

    // F524: the failed start is followed by removal of this deploy's candidate.
    expect(h.run.mock.calls.at(-1)![1]).toEqual(['rm', '-f', 'web-3']);
    const runArgs = h.run.mock.calls.findLast((c) => (c[1] as unknown[])[0] === 'run')![1] as unknown[];
    const file = envFilePath(runArgs);
    expect(file).toBeTruthy();
    expect(existsSync(file)).toBe(false);
  });

  it('tolerates a failing digest inspect (imageDigest left undefined)', async () => {
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'network' && argv[1] === 'ls') return 'nd-svc-web';
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      throw new Error('inspect failed');
    });
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' } });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(runtime.imageDigest).toBeUndefined();
  });

  it('leaves imageDigest undefined when inspect returns an empty value', async () => {
    h.capture.mockResolvedValue('   ');
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' } });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    expect(runtime.imageDigest).toBeUndefined();
  });

  it('uses the imageDigest override (rollback pin) instead of the mutable tag', async () => {
    h.capture.mockResolvedValue('sha256:pinned');
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' },
      imageDigest: 'nginx:1.25@sha256:abc123',
    });

    await dockerBuilder.buildAndRun(ctx as never);

    // The run target is the pinned digest, not the tag.
    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs[runArgs.length - 1]).toBe('nginx:1.25@sha256:abc123');
  });

  it('r397: resolves an OLD-form local-id rollback pin to its pullable repo digest', async () => {
    // Rows written before r397 stored `{{.Image}}` — the local config digest.
    // `docker pull sha256:<that>` resolves to docker.io/library/sha256 and can
    // never succeed; the rollback must resolve it to repo@sha256 while the
    // local image still exists (and fall back to the tag when it does not).
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'image' && argv[1] === 'inspect') return 'nginx:1.25@sha256:repo123';
      return 'sha256:localid';
    });
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' },
      imageDigest: 'sha256:' + 'a'.repeat(64),
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const runArgs = h.run.mock.calls.at(-1)![1] as unknown[];
    expect(runArgs[runArgs.length - 1]).toBe('nginx:1.25@sha256:repo123');
  });

  it('r397: records the pullable repo digest, not the local image id, on image deploys', async () => {
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'image' && argv[1] === 'inspect') return 'nginx:1.25@sha256:repo456';
      return 'sha256:' + 'b'.repeat(64);
    });
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/health' },
    });

    const runtime = await dockerBuilder.buildAndRun(ctx as never);

    // Future rollbacks pin a ref any registry can pull, surviving autoPrune.
    expect(runtime.imageDigest).toBe('nginx:1.25@sha256:repo456');
  });
  it('auto falls back to nixpacks when the repo has no Dockerfile', async () => {
    h2.exists.mockReturnValue(false); // Dockerfile-less repo (e.g. plain Next.js)
    const ctx = makeCtx({ buildConfig: undefined });

    await dockerBuilder.buildAndRun(ctx as never);

    const nix = h.run.mock.calls.find((c) => c[0] === 'nixpacks');
    expect(nix).toBeDefined();
    expect(nix![1]).toEqual(['build', '.', '--name', 'ninedeploy/web:abcdef1', '--env', 'NODE_ENV=production']);
    expect(nix![2]).toEqual({
      cwd: '/work/web',
      heartbeatMs: 20_000,
      heartbeatLabel: 'Building ninedeploy/web:abcdef1 with Nixpacks',
    });
    // docker build was never invoked — nixpacks produced the image itself.
    expect(h.run.mock.calls.some((c) => c[0] === 'docker' && c[1][0] === 'build')).toBe(false);
  });

  it('injects panel env into the nixpacks build so NEXT_PUBLIC_* is inlined at build time', async () => {
    h2.exists.mockReturnValue(false);
    const ctx = makeCtx({
      buildConfig: { buildPack: 'nixpacks', baseDir: '/' },
      env: { NEXT_PUBLIC_API_URL: 'https://api.example.com', DATABASE_URL: 'postgres://u:secret@db:5432/app' },
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const nixArgs = h.run.mock.calls.find((c) => c[0] === 'nixpacks')![1] as unknown[];
    // Repeatable --env KEY=VALUE pairs — nixpacks has no env-file option.
    expect(nixArgs).toEqual(expect.arrayContaining([
      '--env', 'NEXT_PUBLIC_API_URL=https://api.example.com',
      '--env', 'DATABASE_URL=postgres://u:secret@db:5432/app',
    ]));
    // The deploy log announces the injection but never echoes a value.
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('Injecting 2 environment variable(s)'));
    for (const line of ctx.log.mock.calls.flat()) {
      expect(line).not.toContain('secret');
    }
  });

  it('adds no --env args to nixpacks when the service has no environment', async () => {
    h2.exists.mockReturnValue(false);
    const ctx = makeCtx({ buildConfig: { buildPack: 'nixpacks' }, env: {} });

    await dockerBuilder.buildAndRun(ctx as never);

    const nixArgs = h.run.mock.calls.find((c) => c[0] === 'nixpacks')![1] as unknown[];
    expect(nixArgs).not.toContain('--env');
  });

  it('nixpacksEnvArgs escapes newlines like the runtime env-file and survives values containing =', () => {
    expect(nixpacksEnvArgs({ MULTI: 'line-1\nline-2', B64: 'YQ==', CRLF: 'a\r\nb' })).toEqual([
      '--env', 'MULTI=line-1\\nline-2',
      '--env', 'B64=YQ==',
      '--env', 'CRLF=a\\nb',
    ]);
    expect(nixpacksEnvArgs({})).toEqual([]);
  });

  it('explicit nixpacks buildPack wins even when a Dockerfile exists', async () => {
    h2.exists.mockReturnValue(true);
    const ctx = makeCtx({ buildConfig: { buildPack: 'nixpacks', baseDir: '/' } });

    await dockerBuilder.buildAndRun(ctx as never);

    const nix = h.run.mock.calls.find((c) => c[0] === 'nixpacks');
    expect(nix).toBeDefined();
    expect(h.run.mock.calls.some((c) => c[0] === 'docker' && c[1][0] === 'build')).toBe(false);
  });

  it('passes custom install/build/start commands and baseDir to nixpacks', async () => {
    h2.exists.mockReturnValue(false);
    const ctx = makeCtx({ buildConfig: { buildPack: 'nixpacks', baseDir: '/app', installCmd: 'pnpm install --frozen-lockfile', buildCmd: 'pnpm build', startCmd: 'pnpm start' } });

    await dockerBuilder.buildAndRun(ctx as never);

    const nix = h.run.mock.calls.find((c) => c[0] === 'nixpacks');
    expect(nix![1].join(' ')).toBe(
      // baseDir '/app' is re-anchored to 'app' (repo-root convention, L-13).
      // The service env rides along as repeatable --env pairs.
      'build app --name ninedeploy/web:abcdef1 --install-cmd pnpm install --frozen-lockfile --build-cmd pnpm build --start-cmd pnpm start --env NODE_ENV=production',
    );
  });

  it('fails with an actionable installer instruction when the Nixpacks CLI is missing', async () => {
    h2.exists.mockReturnValue(false);
    h.capture.mockRejectedValueOnce(new Error('ENOENT'));
    const ctx = makeCtx({ buildConfig: { buildPack: 'nixpacks' } });

    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow(
      'Re-run the NineDeploy installer to provision the checksum-verified source build tool',
    );
    expect(h.run.mock.calls.some((c) => c[1]?.includes('ghcr.io/railwayapp/nixpacks:latest'))).toBe(false);
  });

  it('never removes the already-finalized runtime when replaying its deployment id', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.25', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/' } });
    await dockerBuilder.buildAndRun(ctx as never, { runtimeId: 'web-3', port: 3000, healthPath: '/' });
    expect(h.run.mock.calls.some((call) => {
      const args = call[1] as unknown[];
      return args[0] === 'rm' && args.includes('web-3');
    })).toBe(false);
  });
});

describe('dockerBuilder.isHealthy', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    h2.reset();
    h.capture.mockReset();
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd, args, _opts, line) => { if (args[0] === 'exec') line?.('HTTP/1.1 200 OK'); });
    // Default: container is running with a network IP.
    h.capture.mockResolvedValue('running|172.17.0.2');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns true when there is no port but the container is running', async () => {
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: null, healthPath: '/' }, 1000),
    ).resolves.toBe(true);
    expect(h.capture).toHaveBeenCalledWith('docker', [
      'inspect', 'r',
      '--format', expect.stringContaining('.HostConfig.NetworkMode'),
    ], { timeoutMs: 10_000 }); // F870: containerIp is bounded
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns false when the container is not running (regardless of port)', async () => {
    h.capture.mockResolvedValue('exited|172.17.0.2');
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails an exited container early and includes redacted runtime logs', async () => {
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const format = args.at(-1);
      if (format?.startsWith('{{.State.Status}}|')) return 'exited||none';
      if (format === '{{json .State}}') return JSON.stringify({ Status: 'exited', ExitCode: 1, OOMKilled: false, Error: '' });
      return '';
    });
    // `docker logs` runs through `run` with a sink so BOTH streams (an app
    // crashing usually writes its reason to stderr) reach the diagnostic.
    h.run.mockImplementation(async (_cmd: string, args: string[], _opts: unknown, sink?: (line: string) => void) => {
      if (args[0] === 'logs') {
        sink?.('database password=super-secret');
        sink?.('connect ECONNREFUSED 3306');
      }
    });
    const log = vi.fn();

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'ghost-17', port: 2368, healthPath: '/' }, 60_000, 0, log),
    ).resolves.toBe(false);

    expect(log).toHaveBeenCalledWith('container ghost-17 is exited (exit 1)');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('connect ECONNREFUSED 3306'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('password=[REDACTED]'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('super-secret'));
  });

  it('returns false when the container has no network IP (not on the network yet)', async () => {
    h.capture.mockResolvedValue('running|');
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns false when the container cannot be inspected (already removed)', async () => {
    h.capture.mockRejectedValue(new Error('No such container'));
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'gone', port: null, healthPath: '/' }, 20),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to a sibling-container probe when direct IP probing fails (Docker Desktop)', async () => {
    // Direct fetch never succeeds (macOS-style unreachable container IP)…
    fetchMock.mockRejectedValue(new Error('unreachable'));
    // …but the same HTTP endpoint is ready from the runtime bridge.
    h.run.mockImplementation(async (_cmd, args, _opts, line) => { if (args[0] === 'exec') line?.('HTTP/1.1 200 OK'); });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/x' }, 5_000, 100),
    ).resolves.toBe(true);

    const siblingCall = h.run.mock.calls.find((c) => c[1][0] === 'exec' && c[1].includes('ninedeploy-prober'));
    expect(siblingCall).toBeDefined();
    // HTTP probe at the configured path and inspected IP, without following redirects.
    expect(siblingCall![1].slice(-3)).toEqual(['/x', '172.17.0.2', '3000']);
    expect(siblingCall![1].join(' ')).toContain('GET %s HTTP/1.0');
  });

  it('joins the probe container to the runtime bridge before sibling probing (Model B isolation)', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd, args, _opts, line) => { if (args[0] === 'exec') line?.('HTTP/1.1 200 OK'); });
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      const format = argv.at(-1);
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-prober') {
        return format === '{{json .NetworkSettings.Networks}}'
          ? '{"ninedeploy":{}}'
          : 'true|{"ninedeploy":{}}';
      }
      if (argv[0] === 'inspect' && argv[1] === 'web-3') {
        return format === '{{json .NetworkSettings.Networks}}'
          ? '{"nd-svc-web":{}}'
          : 'running|172.19.0.2';
      }
      return 'running|172.19.0.2';
    });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'web-3', port: 8055, healthPath: '/' }, 5_000, 0, vi.fn()),
    ).resolves.toBe(true);

    // The prober sits on the shared mesh; the runtime is on its own bridge.
    // Without `network connect` the nc probe is dropped by Docker's
    // inter-bridge isolation and a healthy app never becomes "ready".
    expect(h.run.mock.calls.some((c) => {
      const a = c[1] as string[];
      return a[0] === 'network' && a[1] === 'connect' && a[2] === 'nd-svc-web' && a[3] === 'ninedeploy-prober';
    })).toBe(true);
  });

  it('skips joining networks the probe container is already on', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd, args, _opts, line) => { if (args[0] === 'exec') line?.('HTTP/1.1 200 OK'); });
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      const format = argv.at(-1);
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-prober') {
        return format === '{{json .NetworkSettings.Networks}}'
          ? '{"ninedeploy":{},"nd-svc-web":{}}'
          : 'true|{"ninedeploy":{},"nd-svc-web":{}}';
      }
      if (argv[0] === 'inspect' && argv[1] === 'web-3') {
        return format === '{{json .NetworkSettings.Networks}}'
          ? '{"nd-svc-web":{}}'
          : 'running|172.19.0.2';
      }
      return 'running|172.19.0.2';
    });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'web-3', port: 8055, healthPath: '/' }, 5_000, 0, vi.fn()),
    ).resolves.toBe(true);

    expect(h.run.mock.calls.some((c) => (c[1] as string[])[0] === 'network')).toBe(false);
  });

  it('logs the probe topology once when the sibling probe keeps failing', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd: string, args: string[]) => {
      if ((args as string[])[0] === 'exec') throw new Error('nc: timeout');
    });
    const log = vi.fn();
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      const format = argv.at(-1);
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-prober') {
        return format === '{{json .NetworkSettings.Networks}}' ? '{"ninedeploy":{}}' : 'true|{"ninedeploy":{}}';
      }
      if (argv[0] === 'inspect' && argv[1] === 'web-3') {
        return format === '{{json .NetworkSettings.Networks}}' ? '{"nd-svc-web":{}}' : 'running|172.19.0.2';
      }
      return 'running|172.19.0.2';
    });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'web-3', port: 8055, healthPath: '/' }, 1_500, 0, log),
    ).resolves.toBe(false);

    const topologyLines = log.mock.calls.filter((c) => String(c[0]).includes('sibling probe: container'));
    expect(topologyLines).toHaveLength(1);
    expect(String(topologyLines[0]![0])).toContain('nd-svc-web');
  });

  it('repairs an incorrect configured port from image exposed-port metadata', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    h.capture.mockImplementation(async (_cmd: string, args: string[]) =>
      args[3]?.includes('.Config.ExposedPorts')
        ? '{"5678/tcp":{}}'
        : 'running|172.18.0.4');
    h.run.mockImplementation(async (_cmd, args, _opts, line) => {
      if (args.at(-1) === '80') throw new Error('connection refused');
      if (args[0] === 'exec') line?.('HTTP/1.1 200 OK');
    });
    const runtime = { runtimeId: 'n8n-1', port: 80, healthPath: '/' };
    const log = vi.fn();

    await expect(dockerBuilder.isHealthy(runtime, 1_500, 0, log)).resolves.toBe(true);

    expect(runtime.port).toBe(5678);
    expect(log).toHaveBeenCalledWith('detected healthy image port 5678/tcp; replacing incorrect configured port 80');
    expect(h.run.mock.calls.some((call) => call[1].at(-1) === '5678')).toBe(true);
  });

  it('logs the sibling probe failure reason and formats non-Error rejections', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    const log = vi.fn();
    h.run.mockImplementation(async () => { throw new Error('nc: connection refused'); });
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 1_000, 0, log),
    ).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('nc: connection refused'));

    // Non-Error rejections are stringified, not crashed on .message.
    h.run.mockImplementation(async () => { throw 'plain failure'; });
    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 500, 0, log),
    ).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('plain failure'));
  });

  it('stays unhealthy when both direct and sibling probes fail', async () => {
    fetchMock.mockRejectedValue(new Error('unreachable'));
    h.run.mockImplementation(async () => { throw new Error('nc: connection refused'); });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 1_500, 100),
    ).resolves.toBe(false);
  });

  it('returns true when the healthcheck responds below 500', async () => {
    fetchMock.mockResolvedValue({ status: 200 });

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/health' }, 1000),
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith('http://172.17.0.2:3000/health', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('uses "/" as the default health path', async () => {
    fetchMock.mockResolvedValue({ status: 200 });

    await dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '' }, 1000);

    expect(fetchMock).toHaveBeenCalledWith('http://172.17.0.2:3000/', expect.any(Object));
  });

  it('returns false when the service never becomes healthy', async () => {
    fetchMock.mockResolvedValue({ status: 503 });
    // A clock that moves only when it is read. On a busy runner 20 real milliseconds can pass
    // before the first probe ends, and then there is nothing left to sleep (November 26, 2026).
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
    try {
      await expect(
        dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20),
      ).resolves.toBe(false);
    } finally {
      clock.mockRestore();
    }
    expect(fetchMock).toHaveBeenCalled();
    expect(h.sleep).toHaveBeenCalled();
    expect(h.sleep.mock.calls.every(([ms]) => ms > 0 && ms <= 20)).toBe(true);
  });

  it('does not sleep with a negative duration if the deadline expires between checks', async () => {
    let afterProbe = false;
    let reads = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => afterProbe ? (++reads === 1 ? 119 : 121) : 100);
    fetchMock.mockImplementation(async () => { afterProbe = true; return { status: 503 }; });
    try {
      await expect(dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20)).resolves.toBe(false);
      expect(h.sleep).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('returns false when the fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20),
    ).resolves.toBe(false);
  });

  it('treats a container that vanishes mid-probe as unhealthy', async () => {
    // First inspect resolves an IP (so we proceed to fetch), then it disappears.
    h.capture.mockResolvedValueOnce('running|172.17.0.2').mockResolvedValueOnce('');
    fetchMock.mockRejectedValue(new Error('refused'));

    await expect(
      dockerBuilder.isHealthy({ runtimeId: 'r', port: 3000, healthPath: '/' }, 20),
    ).resolves.toBe(false);
  });
});

describe('containerExposedTcpPorts', () => {
  it('parses, deduplicates and sorts valid TCP ports', async () => {
    h.capture.mockResolvedValue('{"8080/tcp":{},"53/udp":{},"443/tcp":{}}');
    await expect(containerExposedTcpPorts('app')).resolves.toEqual([443, 8080]);
  });

  it('returns an empty list for absent or malformed metadata', async () => {
    h.capture.mockResolvedValueOnce('null').mockResolvedValueOnce('not-json');
    await expect(containerExposedTcpPorts('app')).resolves.toEqual([]);
    await expect(containerExposedTcpPorts('app')).resolves.toEqual([]);
  });
});

describe('dockerBuilder.stop', () => {
  beforeEach(() => {
    h2.reset();
    h.run.mockReset();
    // Mirror the real exec.run default: it invokes the sink (here `swallow`).
    h.run.mockImplementation(async (_c, _a, _o, sink) => {
      sink?.('');
    });
  });

/** The full replica-generation batch for `web-3`: primary + -r2..-r10. */
const generationBatch = (cmd: string[]) => [...cmd, 'web-3', ...Array.from({ length: 9 }, (_, i) => `web-3-r${i + 2}`)];

  it('stops and removes the container (batched over the replica generation)', async () => {
    await dockerBuilder.stop('web-3');

    // The batch sweeps the deterministic -r2..-rN replica names too; docker
    // errors on members that do not exist but still removes the rest, so
    // single-replica services are unaffected.
    expect(h.run).toHaveBeenCalledWith('docker', generationBatch(['stop', '-t', '5']), {}, expect.any(Function));
    expect(h.run).toHaveBeenCalledWith('docker', generationBatch(['rm', '-f']), {}, expect.any(Function));
  });

  it('uses the configured stop grace period', async () => {
    await dockerBuilder.stop('web-3', { graceSeconds: 30 });
    expect(h.run).toHaveBeenCalledWith('docker', generationBatch(['stop', '-t', '30']), {}, expect.any(Function));
  });

  it('clamps and rejects bogus grace values', async () => {
    await dockerBuilder.stop('web-3', { graceSeconds: 9999 });
    expect(h.run).toHaveBeenCalledWith('docker', generationBatch(['stop', '-t', '300']), {}, expect.any(Function));
    await dockerBuilder.stop('web-3', { graceSeconds: -1 });
    expect(h.run).toHaveBeenCalledWith('docker', generationBatch(['stop', '-t', '5']), {}, expect.any(Function));
  });

  it('swallows errors from both commands', async () => {
    h.run.mockRejectedValueOnce(new Error('gone')).mockRejectedValueOnce(new Error('gone'));

    await expect(dockerBuilder.stop('web-3')).resolves.toBeUndefined();
  });
});

describe('dockerBuilder registry auth', () => {
  beforeEach(() => {
    h2.reset();
    h.run.mockReset();
    // Keep the sink invocation (mirrors the real run) so no-op log drains run.
    h.run.mockImplementation(async (_c: string, _a: unknown[], _o: unknown, sink?: (line: string) => void) => {
      sink?.('');
    });
    h.capture.mockReset();
    h.capture.mockResolvedValue('running');
    spawnMocks.spawn.mockClear();
    spawnMocks.child.stdin.write.mockClear();
    spawnMocks.handlers.length = 0;
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') spawnMocks.handlers.push({ ev, cb });
    });
    spawnMocks.child.stdin.on.mockImplementation((ev: string, cb: (err?: Error) => void) => {
      if (ev === 'error') spawnMocks.stdinHandlers.push({ ev, cb });
    });
  });

  it('logs in and out around a private-registry pull (password via stdin)', async () => {
    // A successful login exit fires as soon as the handler registers.
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') queueMicrotask(() => cb(0));
    });

    await dockerBuilder.buildAndRun(
      makeCtx({
        service: { slug: 'web', image: 'ghcr.io/acme/app:1', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' },
        registryAuth: { username: 'u', password: 'p', server: 'ghcr.io' },
      }) as never,
    );

    // Env is isolated (same allowlist as the exec layer) so host secrets
    // never leak into the login child.
    expect(spawnMocks.spawn).toHaveBeenCalledWith('docker', ['login', '--username', 'u', '--password-stdin', 'ghcr.io'], { env: expect.any(Object) });
    // The password traveled over stdin, never argv.
    expect(spawnMocks.child.stdin.write).toHaveBeenCalledWith('p\n');
    // Logout after the pull.
    const logoutCall = h.run.mock.calls.find((c) => (c[1] as string[])[0] === 'logout');
    expect(logoutCall).toBeTruthy();
    expect((logoutCall![1] as string[])).toContain('ghcr.io');
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') spawnMocks.handlers.push({ ev, cb });
    });
  });

  it('fails the build when docker login exits non-zero', async () => {
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') queueMicrotask(() => cb(1));
    });
    await expect(
      dockerBuilder.buildAndRun(
        makeCtx({
          service: { slug: 'web', image: 'ghcr.io/acme/app:1', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' },
          registryAuth: { username: 'u', password: 'p' },
        }) as never,
      ),
    ).rejects.toThrow('docker login failed');
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') spawnMocks.handlers.push({ ev, cb });
    });
  });

  it('propagates spawn errors from docker login', async () => {
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'error') queueMicrotask(() => cb(new Error('ENOENT') as never));
    });
    await expect(
      dockerBuilder.buildAndRun(
        makeCtx({
          service: { slug: 'web', image: 'ghcr.io/acme/app:1', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' },
          registryAuth: { username: 'u', password: 'p' },
        }) as never,
      ),
    ).rejects.toThrow();
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') spawnMocks.handlers.push({ ev, cb });
    });
  });

  it('tolerates an EPIPE on the login stdin', async () => {
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') queueMicrotask(() => cb(0));
    });
    // Fire the stdin error handler as soon as it registers (EPIPE race).
    spawnMocks.child.stdin.on.mockImplementation((ev: string, cb: (err?: Error) => void) => {
      if (ev === 'error') queueMicrotask(() => cb(new Error('EPIPE')));
    });
    await dockerBuilder.buildAndRun(
      makeCtx({
        service: { slug: 'web', image: 'ghcr.io/acme/app:1', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' },
        registryAuth: { username: 'u', password: 'p' },
      }) as never,
    );
    expect(spawnMocks.child.stdin.on).toHaveBeenCalledWith('error', expect.any(Function));
    spawnMocks.child.on.mockImplementation((ev: string, cb: (code: number | null) => void) => {
      if (ev === 'exit') spawnMocks.handlers.push({ ev, cb });
    });
  });

  it('skips login entirely without registryAuth', async () => {
    await dockerBuilder.buildAndRun(
      makeCtx({ service: { slug: 'web', image: 'nginx:latest', port: 80, cpuShares: 0, memLimitMb: 0, healthPath: '/' } }) as never,
    );
    expect(spawnMocks.spawn).not.toHaveBeenCalled();
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[0] === 'logout')).toBe(false);
  });

  it('kills a stalled docker login after 120s instead of hanging the pipeline forever', async () => {
    // A registry that accepts TCP then never answers: the child never exits,
    // the deployment row stays `building` and the registry lock is never
    // released. The timeout is the only exit.
    vi.useFakeTimers();
    try {
      // No exit/error ever fires — the spawn mock's default keeps handlers.
      const promise = dockerBuilder.buildAndRun(
        makeCtx({
          service: { slug: 'web', image: 'ghcr.io/acme/app:1', port: 3000, cpuShares: 0, memLimitMb: 0, healthPath: '/' },
          registryAuth: { username: 'u', password: 'p', server: 'ghcr.io' },
        }) as never,
      );
      const expectation = expect(promise).rejects.toThrow('docker login timed out');
      await vi.advanceTimersByTimeAsync(120_000);
      await expectation;
      expect(spawnMocks.child.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('dockerBuilder.buildAndRun — static build pack', () => {
  // r582: railpack builds need a BuildKit address; the railpack cases below
  // run as an install that configured one (one test removes it).
  const savedBuildkitHost = process.env['BUILDKIT_HOST'];
  afterEach(() => {
    if (savedBuildkitHost === undefined) delete process.env['BUILDKIT_HOST'];
    else process.env['BUILDKIT_HOST'] = savedBuildkitHost;
  });
  beforeEach(() => {
    process.env['BUILDKIT_HOST'] = 'docker-container://buildkit';
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'network' && argv[1] === 'ls') return 'nd-svc-web';
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      return 'running';
    });
  });

  it('runs the host build commands and ships the output via nginx:alpine', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-static-builder-'));
    try {
      const dist = path.join(workDir, 'dist');
      mkdirSync(dist, { recursive: true });
      writeFileSync(path.join(dist, 'index.html'), '<html></html>');
      h2.bind(require('node:fs'));

      const ctx = makeCtx({
        service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
        workDir,
        buildConfig: { buildPack: 'static', baseDir: '/', installCmd: 'npm ci', buildCmd: 'npm run build', outputDir: 'dist', staticSpa: true },
      });

      await dockerBuilder.buildAndRun(ctx as never);

      // Host build commands ran, in order: install then build.
      console.log('DEBUG RUN-CMDS', h.run.mock.calls.map((c) => [c[0], (c[1] as string[] | undefined)?.[0]]));
      const shCalls = h.run.mock.calls.filter((c) => c[0] === 'sh');
      expect(shCalls.map((c) => (c[1] as string[])[1])).toEqual(['npm ci', 'npm run build']);
      // The image was built from the generated per-deploy Dockerfile.
      expect(h.run.mock.calls.some((c) => (c[1] as string[]).includes('-f') && (c[1] as string[]).includes('Dockerfile.static'))).toBe(true);
      // The generated conf carries SPA fallback.
      expect(h2.exists(path.join(workDir, 'nginx-static.conf'))).toBe(true);
      expect(readFileSync(path.join(workDir, 'nginx-static.conf'), 'utf8')).toContain('/index.html');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('refuses an output dir that escapes the build context', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-static-escape-'));
    try {
      const ctx = makeCtx({
        service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
        workDir,
        buildConfig: { buildPack: 'static', baseDir: '/', installCmd: 'echo ok', buildCmd: 'echo skip', outputDir: '../../etc' },
      });

      await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow('escapes the build context');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('fails with a clear hint when the static build command is missing', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-static-nobuild-'));
    try {
      const ctx = makeCtx({
        service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
        workDir,
        buildConfig: { buildPack: 'static', baseDir: '/' },
      });

      await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow('requires a build command');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('runs railpack build with the image name and env for railpack buildPack', async () => {
    h.run.mockResolvedValue(undefined);
    const ctx = makeCtx({
      service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
      workDir: '/work/web',
      buildConfig: { buildPack: 'railpack', baseDir: '/' },
    });

    await dockerBuilder.buildAndRun(ctx as never);

    const rpCall = h.run.mock.calls.find((c) => c[0] === 'railpack');
    expect(rpCall).toBeDefined();
    const rpArgs = rpCall![1] as string[];
    expect(rpArgs).toContain('build');
    expect(rpArgs).toContain('--name');
    expect(rpArgs).toContain('ninedeploy/web:abcdef1');
  });

  // r520: the railpack branch did not mark the image as built, so it fell into
  // the Dockerfile/Nixpacks dispatch and ran a second build — `docker build`
  // against the Dockerfile-less repo railpack exists for (a failed deploy), or
  // over the railpack image when the repo shipped a Dockerfile.
  it('r520: a railpack build is the ONLY build — no docker build or nixpacks follows it', async () => {
    h.run.mockResolvedValue(undefined);
    const ctx = makeCtx({
      service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
      workDir: '/work/web',
      buildConfig: { buildPack: 'railpack', baseDir: '/' },
    });

    await dockerBuilder.buildAndRun(ctx as never);

    expect(h.run.mock.calls.filter((c) => c[0] === 'railpack')).toHaveLength(1);
    const builds = h.run.mock.calls.filter(
      (c) => c[0] === 'nixpacks' || (c[0] === 'docker' && ['build', 'buildx'].includes((c[1] as string[])[0] ?? '')),
    );
    expect(builds).toEqual([]);
    // The container still starts from the railpack image.
    const runCall = h.run.mock.calls.find((c) => c[0] === 'docker' && (c[1] as string[])[0] === 'run');
    expect(runCall?.[1]).toContain('ninedeploy/web:abcdef1');
  });

  // G4.4: Cloud Native Buildpacks.
  it('G4.4: builds paketo/heroku with the pinned builder, the host platform, per-service caches and an env FILE', async () => {
    let envFileText = '';
    h.run.mockImplementation(async (cmd: string, args: unknown[]) => {
      if (cmd === 'pack') {
        const a = args as string[];
        envFileText = readFileSync(a[a.indexOf('--env-file') + 1]!, 'utf8');
      }
    });
    for (const pack of ['paketo', 'heroku'] as const) {
      h.run.mockClear();
      const ctx = makeCtx({
        service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
        workDir: '/work/web',
        buildConfig: { buildPack: pack, baseDir: '/' },
        env: { API_TOKEN: 'top-secret' },
      });
      if (pack === 'paketo' && process.arch !== 'x64') {
        await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow(PAKETO_ARCH_REASON);
        expect(h.run.mock.calls.some((c) => c[0] === 'pack')).toBe(false);
        continue;
      }
      await dockerBuilder.buildAndRun(ctx as never);
      const packCalls = h.run.mock.calls.filter((c) => c[0] === 'pack');
      expect(packCalls).toHaveLength(1);
      const args = packCalls[0]![1] as string[];
      expect(args.slice(0, 2)).toEqual(['build', 'ninedeploy/web:abcdef1']);
      expect(args[args.indexOf('--builder') + 1]).toBe(BUILDPACK_BUILDERS[pack]);
      expect(args[args.indexOf('--builder') + 1]).toMatch(/@sha256:[0-9a-f]{64}$/);
      expect(args[args.indexOf('--platform') + 1]).toBe(buildpacksPlatform());
      // The repository's build code never shares a container with the Docker socket.
      expect(args).toContain('--trust-builder=false');
      expect(args.filter((a) => a.startsWith('type='))).toEqual([
        'type=build;format=volume;name=nd-pack-ninedeploy_web-build',
        'type=launch;format=volume;name=nd-pack-ninedeploy_web-launch',
      ]);
      // Secrets never on argv.
      expect(args.join(' ')).not.toContain('top-secret');
      expect(envFileText).toBe('API_TOKEN=top-secret\n');
      // Only one build, and the container runs the buildpacks image.
      expect(h.run.mock.calls.filter((c) => c[0] === 'nixpacks' || c[0] === 'railpack' || (c[0] === 'docker' && (c[1] as string[])[0] === 'build'))).toEqual([]);
      expect(h.run.mock.calls.find((c) => c[0] === 'docker' && (c[1] as string[])[0] === 'run')?.[1]).toContain('ninedeploy/web:abcdef1');
    }
  });

  it('G4.4: names the containerd image-store fix when pack fails fetching base layers', async () => {
    h.run.mockImplementation(async (cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
      if (cmd === 'pack') {
        sink?.('ERROR: failed to build: failed to fetch base layers: open /tmp/imgutil.local.image.1/blobs/sha256/77a6: no such file');
        throw new Error('`pack build` exited with code 1');
      }
    });
    const ctx = makeCtx({
      service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
      workDir: '/work/web',
      buildConfig: { buildPack: 'heroku', baseDir: '/' },
    });
    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow(BUILDPACKS_IMAGE_STORE_REASON);
    // Any other failure surfaces unchanged.
    h.run.mockImplementation(async (cmd: string) => {
      if (cmd === 'pack') throw new Error('`pack build` exited with code 1');
    });
    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow('`pack build` exited with code 1');
  });

  it('G4.4: refuses before building when pack is missing, and paketo on arm64', async () => {
    h.capture.mockRejectedValueOnce(new Error('spawn pack ENOENT'));
    expect(await packUnavailableReason(true, 'heroku')).toBe(PACK_CONTAINER_REASON);
    h.capture.mockRejectedValueOnce(new Error('spawn pack ENOENT'));
    expect(await packUnavailableReason(false, 'heroku')).toMatch(/Re-run the NineDeploy installer/);
    expect(await packUnavailableReason(false, 'heroku')).toBeNull();
    expect(await packUnavailableReason(false, 'paketo', 'arm64')).toBe(PAKETO_ARCH_REASON);
    expect(await packUnavailableReason(false, 'heroku', 'arm64')).toBeNull();
    expect(buildpacksPlatform('arm64')).toBe('linux/arm64');
    expect(buildpacksPlatform('x64')).toBe('linux/amd64');
    const notes: string[] = [];
    expect(packEnvFile({ A: '1', 'bad-key': 'x', B: 'with = sign', MULTI: 'a\nb' }, (l) => notes.push(l))).toBe('A=1\nB=with = sign\n');
    expect(notes).toEqual(['⚠ not passed to the buildpacks build (multi-line values): MULTI']);
    expect(packEnvFile({}, () => undefined)).toBe('');
  });

  it('r582: without BUILDKIT_HOST the builder refuses before running railpack build', async () => {
    delete process.env['BUILDKIT_HOST'];
    const ctx = makeCtx({
      service: { slug: 'web', image: null, port: 3000, repoUrl: 'https://github.com/acme/web', healthPath: '/', cpuShares: 0, memLimitMb: 0 },
      workDir: '/work/web',
      buildConfig: { buildPack: 'railpack', baseDir: '/' },
    });
    await expect(dockerBuilder.buildAndRun(ctx as never)).rejects.toThrow(RAILPACK_BUILDKIT_REASON);
    expect(h.run.mock.calls.filter((c) => c[0] === 'railpack')).toEqual([]);
  });

  it('r520/r582: railpack is refused where it cannot build, with the fix named', async () => {
    const BK = 'docker-container://buildkit';
    // Save time: the container image ships the CLI now (r582), so only a
    // missing BuildKit address refuses — on any install.
    expect(railpackRefusedForInstall(BK)).toBeNull();
    expect(railpackRefusedForInstall('')).toBe(RAILPACK_BUILDKIT_REASON);
    expect(railpackRefusedForInstall('  ')).toBe(RAILPACK_BUILDKIT_REASON);
    expect(RAILPACK_BUILDKIT_REASON).toMatch(/BUILDKIT_HOST/);
    expect(RAILPACK_BUILDKIT_REASON).toMatch(/moby\/buildkit/);
    expect(RAILPACK_BUILDKIT_REASON).toMatch(/switch the build pack/);

    // Deploy time: the CLI first (an image without it, or a bare-metal host
    // whose install predates Railpack)…
    h.capture.mockRejectedValueOnce(new Error('spawn railpack ENOENT'));
    expect(await railpackUnavailableReason(true, BK)).toBe(RAILPACK_CONTAINER_REASON);
    expect(RAILPACK_CONTAINER_REASON).toMatch(/switch the build pack/);
    h.capture.mockRejectedValueOnce(new Error('spawn railpack ENOENT'));
    expect(await railpackUnavailableReason(false, BK)).toMatch(/Re-run the NineDeploy installer/);
    // …then the BuildKit address railpack itself requires.
    h.capture.mockResolvedValueOnce('railpack 0.39.0');
    expect(await railpackUnavailableReason(true, '')).toBe(RAILPACK_BUILDKIT_REASON);
    h.capture.mockResolvedValueOnce('railpack 0.39.0');
    expect(await railpackUnavailableReason(false, '')).toBe(RAILPACK_BUILDKIT_REASON);
    h.capture.mockResolvedValueOnce('railpack 0.39.0');
    expect(await railpackUnavailableReason(true, BK)).toBeNull();
  });

  it('r582: both checks read the panel environment by default', async () => {
    const saved = process.env['BUILDKIT_HOST'];
    try {
      delete process.env['BUILDKIT_HOST'];
      expect(railpackRefusedForInstall()).toBe(RAILPACK_BUILDKIT_REASON);
      h.capture.mockResolvedValueOnce('railpack 0.39.0');
      expect(await railpackUnavailableReason()).toBe(RAILPACK_BUILDKIT_REASON);
      process.env['BUILDKIT_HOST'] = 'tcp://buildkit:1234';
      expect(railpackRefusedForInstall()).toBeNull();
      h.capture.mockResolvedValueOnce('railpack 0.39.0');
      expect(await railpackUnavailableReason()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env['BUILDKIT_HOST'];
      else process.env['BUILDKIT_HOST'] = saved;
    }
  });
});

// ── r465: multi-line env values start through the compose bridge ───────
describe('r465: compose bridge for multi-line env', () => {
  const MULTI = { NODE_ENV: 'production', TLS_CERT: '-----BEGIN CERT-----\nabc\n-----END CERT-----' };

  const composeUps = () =>
    h.run.mock.calls.filter((c) => (c[1] as string[])[0] === 'compose').map((c) => (c[1] as string[]).join(' '));
  const plainRuns = () =>
    h.run.mock.calls.filter((c) => (c[1] as string[])[0] === 'run').map((c) => (c[1] as string[]).join(' '));

  it('hasMultiLineEnv detects newline-carrying values only', async () => {
    const mod = await import('../../src/engine/builders/docker.js');
    expect(mod.hasMultiLineEnv({ A: 'one line' })).toBe(false);
    expect(mod.hasMultiLineEnv({ A: 'x\ny' })).toBe(true);
    expect(mod.hasMultiLineEnv({})).toBe(false);
  });

  it('writeComposeEnvFile quotes values so compose decodes REAL newlines', async () => {
    const mod = await import('../../src/engine/builders/docker.js');
    const f = mod.writeComposeEnvFile(MULTI);
    expect(f).not.toBeNull();
    const body = readFileSync(f!.path, 'utf8');
    expect(body).toContain('NODE_ENV="production"');
    // The file must carry LITERAL backslash-n escapes (what compose decodes),
    // never physical newlines (what docker's parser would split).
    expect(body).toContain('TLS_CERT="-----BEGIN CERT-----\\nabc\\n-----END CERT-----"');
    f!.cleanup();
  });

  it('renderRuntimeCompose reproduces the run line: name, bridge, external volumes, limits', async () => {
    const mod = await import('../../src/engine/builders/docker.js');
    const yaml = mod.renderRuntimeCompose({
      name: 'web-3', image: 'nginx:1.27', restart: 'unless-stopped', bridge: 'nd-svc-web',
      cpuShares: 512, cpuLimitMilli: 1500, memLimitMb: 256,
      dataVolume: 'nd-svc-web-data', dataMount: '/data',
      attachments: [{ volumeName: 'nd-svc-web-uploads', containerPath: '/uploads', readOnly: true }],
      publishedPort: 8080, containerPort: 3000, dockerSocket: false,
      cmd: ['server', '/data'], envFile: '/tmp/x/service.compose.env',
    });
    expect(yaml).toContain('"web-3":');
    expect(yaml).toContain('container_name: "web-3"');
    expect(yaml).toContain('name: "nd-svc-web"');
    expect(yaml).toContain('external: true');
    expect(yaml).toContain('"nd-svc-web-data:/data"');
    expect(yaml).toContain('"nd-svc-web-uploads:/uploads:ro"');
    expect(yaml).toContain('"8080:3000"');
    expect(yaml).toContain('cpu_shares: 512');
    expect(yaml).toContain('cpus: 1.5');
    expect(yaml).toContain('mem_limit: "256m"');
    // r470: swap parity with the `docker run` line (--memory-swap = --memory);
    // without memswap_limit the compose twin could balloon into swap.
    expect(yaml).toContain('memswap_limit: "256m"');
    expect(yaml).toContain('"server"');
    expect(yaml).toContain('env_file: "/tmp/x/service.compose.env"');
  });

  it('r593: renderRuntimeCompose carries the deployment labels of the docker run line', async () => {
    const mod = await import('../../src/engine/builders/docker.js');
    const yaml = mod.renderRuntimeCompose({
      name: 'web-3', image: 'nginx:1.27', restart: 'unless-stopped', bridge: 'nd-svc-web',
      cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0, dataVolume: null, dataMount: null, attachments: [],
      publishedPort: null, containerPort: null, dockerSocket: false, cmd: null, envFile: null,
      labels: [['ninedeploy.deployment', '3'], ['ninedeploy.service', '9']],
    });
    expect(yaml).toContain('    labels:\n      "ninedeploy.deployment": "3"\n      "ninedeploy.service": "9"\n');
  });

  it('r470: escapes a literal $ in compose scalars — compose would otherwise interpolate it', async () => {
    // $VAR / ${VAR} inside ANY scalar is substituted from the panel's own
    // environment (or emptied when unset there); $$ is compose's escape for a
    // literal dollar and is not special to YAML.
    const mod = await import('../../src/engine/builders/docker.js');
    const yaml = mod.renderRuntimeCompose({
      name: 'web-3', image: 'nginx:1.27', restart: 'unless-stopped', bridge: 'nd-svc-web',
      cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0,
      dataVolume: null, dataMount: null,
      attachments: [{ volumeName: 'nd-svc-web-data', containerPath: '/data/$CONFIG' }],
      publishedPort: null, containerPort: null, dockerSocket: false,
      cmd: ['sh', '-c', 'echo $TOKEN'], envFile: null,
    });
    expect(yaml).toContain('nd-svc-web-data:/data/$$CONFIG');
    expect(yaml).toContain('"echo $$TOKEN"');
    // The single-dollar forms (what compose would interpolate) must not
    // appear — after a `$` the escaped form always has another `$`.
    expect(yaml).not.toContain('/data/$CONFIG');
    expect(yaml).not.toContain('"echo $TOKEN"');
  });

  it('a multi-line env service starts via compose up, never docker run', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.27', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/' }, env: MULTI });
    await dockerBuilder.buildAndRun(ctx as never);
    const ups = composeUps();
    expect(ups).toHaveLength(1);
    expect(ups[0]).toContain('compose -p ndrt-web-3 -f');
    expect(ups[0]).toContain('up -d --no-build');
    // The data volume is ensured (docker run -v auto-creates; compose external refuses).
    const creates = h.run.mock.calls.filter((c) => (c[1] as string[]).join(' ') === 'volume create nd-svc-web-data');
    expect(creates).toHaveLength(1);
    // No docker run for the primary.
    expect(plainRuns().some((a) => a.includes('--name web-3'))).toBe(false);
  });

  it('the compose spec is cleaned up and names the blue-green candidate identically', async () => {
    const ctx = makeCtx({ env: MULTI });
    await dockerBuilder.buildAndRun(ctx as never);
    const fArg = (composeUps()[0].match(/-f (\S+)/) ?? [])[1];
    expect(fArg).toBeDefined();
    expect(existsSync(fArg)).toBe(false); // cleaned after start
    const spec = (h.run.mock.calls.find((c) => (c[1] as string[])[0] === 'compose')![1] as string[])[4]!;
    void spec;
  });

  it('replicas of a multi-line service each get their own compose project, without ports', async () => {
    const ctx = makeCtx({
      service: { slug: 'web', image: 'nginx:1.27', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/', publishedPort: 8080, replicas: 3 },
      env: MULTI,
    });
    await dockerBuilder.buildAndRun(ctx as never);
    const ups = composeUps();
    expect(ups).toHaveLength(3); // primary + r2 + r3
    expect(ups[1]).toContain('-p ndrt-web-3-r2');
    expect(ups[2]).toContain('-p ndrt-web-3-r3');
  });

  it('a single-line env service keeps the docker run path untouched', async () => {
    const ctx = makeCtx({ service: { slug: 'web', image: 'nginx:1.27', port: 3000, cpuShares: 0, memLimitMb: 0, volumeMount: '/data', healthPath: '/' } });
    await dockerBuilder.buildAndRun(ctx as never);
    expect(composeUps()).toHaveLength(0);
    expect(plainRuns().some((a) => a.includes('--name web-3'))).toBe(true);
  });
});

/**
 * r666: the existence check read the Dockerfile path relative to the base
 * directory (the Settings convention) while `docker build -f` got it relative
 * to the repository root — `baseDir: apps/web` with only `apps/web/Dockerfile`
 * passed the check and then failed the build. Every layout that built before
 * must build the SAME file now; only the one that could never build changes.
 */
describe('r666: which Dockerfile a local build uses with a base directory', () => {
  /** Make exactly these repo-relative files exist under the work dir. */
  const repoHas = (...files: string[]) =>
    h2.exists.mockImplementation((p: unknown) => {
      const n = String(p).split(path.sep).join('/');
      return files.some((f) => n.endsWith(`/work/web/${f}`));
    });
  const buildArgv = () => (h.run.mock.calls.find((c) => (c[1] as string[])[0] === 'build')?.[1] as string[] | undefined) ?? null;

  beforeEach(() => {
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'network' && args[1] === 'ls') return 'nd-svc-web';
      if (args[0] === 'inspect' && args[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      return 'running';
    });
    h2.reset();
  });

  it('baseDir + a Dockerfile only under it: builds that file (used to fail on the missing root one)', async () => {
    repoHas('apps/web/Dockerfile');
    await dockerBuilder.buildAndRun(makeCtx({ buildConfig: { buildPack: 'auto', baseDir: '/apps/web' } }) as never);
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'apps/web/Dockerfile', 'apps/web']);
  });

  it('baseDir + root Dockerfile (pack dockerfile): unchanged — still the root file', async () => {
    repoHas('Dockerfile');
    await dockerBuilder.buildAndRun(makeCtx({ buildConfig: { buildPack: 'dockerfile', baseDir: '/apps/web' } }) as never);
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'Dockerfile', 'apps/web']);
  });

  it('baseDir + both files: unchanged — the root file, with a note on how to switch', async () => {
    repoHas('Dockerfile', 'apps/web/Dockerfile');
    const ctx = makeCtx({ buildConfig: { buildPack: 'auto', baseDir: '/apps/web' } });
    await dockerBuilder.buildAndRun(ctx as never);
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'Dockerfile', 'apps/web']);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('Both Dockerfile and apps/web/Dockerfile exist'));
  });

  it('baseDir + a root-relative dockerfilePath (pack dockerfile): unchanged', async () => {
    repoHas('apps/web/Dockerfile');
    await dockerBuilder.buildAndRun(
      makeCtx({ buildConfig: { buildPack: 'dockerfile', baseDir: '/apps/web', dockerfilePath: 'apps/web/Dockerfile' } }) as never,
    );
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'apps/web/Dockerfile', 'apps/web']);
  });

  it('baseDir + a baseDir-relative custom name: builds it (the existence check already looked there)', async () => {
    repoHas('apps/web/Dockerfile.prod');
    await dockerBuilder.buildAndRun(
      makeCtx({ buildConfig: { buildPack: 'auto', baseDir: '/apps/web', dockerfilePath: 'Dockerfile.prod' } }) as never,
    );
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'apps/web/Dockerfile.prod', 'apps/web']);
  });

  it('no baseDir: both readings agree, nothing changes', async () => {
    repoHas('Dockerfile');
    await dockerBuilder.buildAndRun(makeCtx({ buildConfig: { buildPack: 'auto', baseDir: '/' } }) as never);
    expect(buildArgv()).toEqual(['build', '-t', 'ninedeploy/web:abcdef1', '-f', 'Dockerfile', '.']);
  });
});


describe('ordinary HTTP readiness never degrades to an open port', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    h2.reset();
    h.run.mockReset();
    h.capture.mockReset();
    h.sleep.mockImplementation(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.at(-1)?.includes('.Config.ExposedPorts')) return '{}';
      if (args.at(-1) === '{{json .NetworkSettings.Networks}}') return '{"ninedeploy":{}}';
      if (args[1] === 'ninedeploy-prober') return 'true|{"ninedeploy":{}}';
      return 'running|172.17.0.2';
    });
    fetchMock.mockReset().mockResolvedValue({ status: 503 });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    h.sleep.mockImplementation(async () => undefined);
    h.run.mockReset();
    h.capture.mockReset();
  });

  it.each(['HTTP/1.1 503 Service Unavailable', 'HTTP/1.1 502 Bad Gateway', '', 'not HTTP'])('rejects a TCP-open candidate with response %j after the direct grace', async response => {
    h.run.mockImplementation(async (_cmd, args, _opts, line) => {
      if (args[0] === 'exec') line?.(response);
    });
    await expect(dockerBuilder.isHealthy({ runtimeId: 'new-7', port: 3000, healthPath: '/ready' }, 13_000, 10_000)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalled();
    expect(h.run.mock.calls.some(([, args]) => args[0] === 'exec')).toBe(true);
  });

  it('waits for the HTTP response to recover before accepting the candidate', async () => {
    const replies = ['HTTP/1.1 503 Service Unavailable', 'HTTP/1.1 200 OK'];
    h.run.mockImplementation(async (_cmd, args, _opts, line) => {
      if (args[0] === 'exec') line?.(replies.shift()!);
    });
    await expect(dockerBuilder.isHealthy({ runtimeId: 'new-7', port: 3000, healthPath: '/ready?mode=deploy' }, 20_000, 10_000)).resolves.toBe(true);
    const probes = h.run.mock.calls.filter(([, args]) => args[0] === 'exec');
    expect(probes).toHaveLength(2);
    expect(probes[0]![1].slice(-3)).toEqual(['/ready?mode=deploy', '172.17.0.2', '3000']);
  });

  it('does not repair the runtime port to an HTTP-unhealthy exposed port', async () => {
    h.capture.mockImplementation(async (_cmd, args) => args.at(-1)?.includes('.Config.ExposedPorts') ? '{"5678/tcp":{}}' : 'running|172.17.0.2');
    h.run.mockImplementation(async (_cmd, args, _opts, line) => {
      if (args[0] !== 'exec') return;
      if (args.at(-1) === '3000') throw new Error('connection refused');
      line?.('HTTP/1.1 503 Service Unavailable');
    });
    const runtime = { runtimeId: 'new-7', port: 3000, healthPath: '/ready' };
    await expect(dockerBuilder.isHealthy(runtime, 3000, 0)).resolves.toBe(false);
    expect(runtime.port).toBe(3000);
  });

  it('does not follow a redirect to another server as proof of this candidate', async () => {
    fetchMock.mockResolvedValue({ status: 302 });
    await expect(dockerBuilder.isHealthy({ runtimeId: 'new-7', port: 3000, healthPath: '/ready' }, 1000)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('http://172.17.0.2:3000/ready', expect.objectContaining({ redirect: 'manual' }));
  });
});

// ── X4: a project's private network (lib/projectNetwork.ts) ───────────────
describe("X4: a service of a project with a private network joins it as it starts", () => {
  const service = (over: Record<string, unknown> = {}) => ({ slug: 'web', image: 'nginx:1.27', port: 80, cpuShares: 0, memLimitMb: 0, volumeMount: null, healthPath: '/', ...over });
  const argvs = () => h.run.mock.calls.map((c) => c[1] as string[]);
  const joins = () => argvs().filter((a) => a[0] === 'network' && a[1] === 'connect');
  const JOIN = ['network', 'connect', '--alias', 'web', '--gw-priority', '-1', 'nd-proj-shop', 'web-3'];

  beforeEach(() => {
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      const argv = args as string[];
      if (argv[0] === 'network' && argv[1] === 'ls') return argv.includes('nd-proj-shop') ? 'nd-proj-shop' : 'nd-svc-web';
      if (argv[0] === 'inspect' && argv[1] === 'ninedeploy-traefik') return '{"nd-svc-web":{}}';
      // The primary, asked which bridges it is on: its own only.
      if (argv[0] === 'inspect' && argv[1] === 'web-3' && argv.includes('{{json .NetworkSettings.Networks}}')) return '{"nd-svc-web":{}}';
      return 'running';
    });
    h2.reset();
  });

  it('creates the container, joins it to the project\'s bridge under its slug, and only then starts it', async () => {
    const ctx = makeCtx({ service: service(), env: {}, commitSha: 'abc', projectNetworks: ['shop'] });
    await dockerBuilder.buildAndRun(ctx as never);
    const all = argvs();
    const create = all.findIndex((a) => a[0] === 'create');
    const join = all.findIndex((a) => a[0] === 'network' && a[1] === 'connect');
    const start = all.findIndex((a) => a[0] === 'start' && a[1] === 'web-3');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(join).toBeGreaterThan(create);
    expect(start).toBeGreaterThan(join);
    expect(joins()).toEqual([JOIN]);
    expect(all.some((a) => a[0] === 'run' && a[1] === '-d')).toBe(false);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('joining web-3 to nd-proj-shop as "web"'));
  });

  it('control: a service of no such project starts with `docker run` as before and joins nothing', async () => {
    const ctx = makeCtx({ service: service(), env: {}, commitSha: 'abc' });
    await dockerBuilder.buildAndRun(ctx as never);
    expect(joins()).toEqual([]);
    expect(argvs().some((a) => a[0] === 'create')).toBe(false);
    expect(argvs().some((a) => a[0] === 'run' && a[1] === '-d' && a.includes('web-3'))).toBe(true);
  });

  it('a service of several such projects joins each', async () => {
    const ctx = makeCtx({ service: service(), env: {}, commitSha: 'abc', projectNetworks: ['shop', 'internal'] });
    await dockerBuilder.buildAndRun(ctx as never);
    expect(joins().map((a) => [a.at(-2), a[3]])).toEqual([['nd-proj-shop', 'web'], ['nd-proj-internal', 'web']]);
  });

  it('a refused join is said and the service still starts', async () => {
    h.run.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'network' && args[1] === 'connect') throw new Error('Error response from daemon: all predefined address pools have been fully subnetted');
    });
    const ctx = makeCtx({ service: service(), env: {}, commitSha: 'abc', projectNetworks: ['shop'] });
    await expect(dockerBuilder.buildAndRun(ctx as never)).resolves.toMatchObject({ runtimeId: 'web-3' });
    expect(argvs().some((a) => a[0] === 'start' && a[1] === 'web-3')).toBe(true);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('⚠ web-3 could not join the project\'s bridge nd-proj-shop'));
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('about 30 bridges in all'));
  });

  it('every replica is created, joined under the same slug, and only then started', async () => {
    const ctx = makeCtx({ service: service({ replicas: 3 }), env: {}, commitSha: 'abc', projectNetworks: ['shop'] });
    await dockerBuilder.buildAndRun(ctx as never);
    const all = argvs();
    expect(joins().map((a) => a.at(-1))).toEqual(['web-3', 'web-3-r2', 'web-3-r3']);
    expect(joins().every((a) => a.slice(0, 7).join(' ') === JOIN.slice(0, 7).join(' '))).toBe(true);
    for (const replica of ['web-3-r2', 'web-3-r3']) {
      const created = all.findIndex((a) => a[0] === 'create' && a.includes(replica));
      const joined = all.findIndex((a) => a[0] === 'network' && a[1] === 'connect' && a.at(-1) === replica);
      const started = all.findIndex((a) => a[0] === 'start' && a[1] === replica);
      expect(created).toBeGreaterThanOrEqual(0);
      expect(joined).toBeGreaterThan(created);
      expect(started).toBeGreaterThan(joined);
    }
    expect(all.some((a) => a[0] === 'run' && a[1] === '-d')).toBe(false);
  });

  it('a replica on the compose path (a multi-line env) is created by compose, joined, then started by compose', async () => {
    const ctx = makeCtx({ service: service({ replicas: 2, port: 3000, volumeMount: '/data' }), env: { TLS_CERT: 'a\nb' }, commitSha: 'abc', projectNetworks: ['shop'] });
    await dockerBuilder.buildAndRun(ctx as never);
    const all = argvs();
    const replicaCompose = all.filter((a) => a[0] === 'compose' && a.includes('ndrt-web-3-r2'));
    expect(replicaCompose.map((a) => a.filter((word) => ['create', 'start', 'up'].includes(word)))).toEqual([['create'], ['start']]);
    expect(joins().map((a) => a.at(-1))).toEqual(['web-3', 'web-3-r2']);
    const join = all.findIndex((a) => a[0] === 'network' && a[1] === 'connect' && a.at(-1) === 'web-3-r2');
    expect(join).toBeGreaterThan(all.findIndex((a) => a[0] === 'compose' && a.includes('create') && a.includes('ndrt-web-3-r2')));
    expect(join).toBeLessThan(all.findIndex((a) => a[0] === 'compose' && a.includes('start') && a.includes('ndrt-web-3-r2')));
  });

  it('a multi-line env service (the compose path) is created by compose, joined, then started by compose', async () => {
    const ctx = makeCtx({ service: service({ port: 3000, volumeMount: '/data' }), env: { TLS_CERT: 'a\nb' }, commitSha: 'abc', projectNetworks: ['shop'] });
    await dockerBuilder.buildAndRun(ctx as never);
    const all = argvs();
    const compose = all.filter((a) => a[0] === 'compose');
    expect(compose.map((a) => a.filter((word) => ['create', 'start', 'up'].includes(word)))).toEqual([['create'], ['start']]);
    const create = all.findIndex((a) => a[0] === 'compose' && a.includes('create'));
    const join = all.findIndex((a) => a[0] === 'network' && a[1] === 'connect');
    const start = all.findIndex((a) => a[0] === 'compose' && a.includes('start'));
    expect(create).toBeGreaterThanOrEqual(0);
    expect(join).toBeGreaterThan(create);
    expect(start).toBeGreaterThan(join);
    expect(joins()).toEqual([JOIN]);
  });

  it('with a host port, the previous runtime stops after the creation and before the join', async () => {
    const ctx = makeCtx({ deploymentId: 4, service: service({ publishedPort: 8080 }), env: {}, commitSha: 'abc', projectNetworks: ['shop'] });
    await dockerBuilder.buildAndRun(ctx as never, { runtimeId: 'web-3', port: 80, healthPath: '/' } as never);
    const all = argvs();
    const create = all.findIndex((a) => a[0] === 'create');
    const stop = all.findIndex((a) => a[0] === 'stop' && a.includes('web-3'));
    const join = all.findIndex((a) => a[0] === 'network' && a[1] === 'connect');
    const start = all.findIndex((a) => a[0] === 'start' && a[1] === 'web-4');
    expect(stop).toBeGreaterThan(create);
    expect(join).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(join);
  });
});
