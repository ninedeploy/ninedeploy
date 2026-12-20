import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeBuilder } from '../../src/engine/builders/compose.js';
import { NOW } from '../helpers.js';
import { createComposeRelease, renderComposeRelease } from '../../src/lib/composeRelease.js';
import { HostFileTooLarge } from '../../src/lib/hostFile.js';

const h = vi.hoisted(() => {
  const run = vi.fn(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
    sink?.('');
  });
  const capture = vi.fn(async (_cmd: string, _args: unknown[], _opts?: unknown) => 'running');
  return { run, capture };
});
vi.mock('../../src/lib/exec.js', () => ({ run: h.run, sleep: vi.fn(async () => undefined), capture: h.capture }));
// The files a stack reads are looked at through the daemon (lib/hostFile): here by three answers.
const host = vi.hoisted(() => ({
  ensure: vi.fn(async () => undefined),
  probe: vi.fn(async (_file: string): Promise<'file' | 'folder' | 'missing'> => 'file'),
  read: vi.fn(async (_file: string, _maxBytes: number): Promise<Buffer | null> => null),
}));
vi.mock('../../src/lib/hostFile.js', () => ({
  ensureHostFileHelper: host.ensure,
  probeHostFile: host.probe,
  readHostFile: host.read,
  HOST_FILE_TIMEOUT_MS: 60_000,
  HostFileTooLarge: class HostFileTooLarge extends Error {
    constructor(readonly bytes: number) {
      super('too large');
    }
  },
}));

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-compose-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const makeCtx = (over: Record<string, unknown> = {}) => ({
  deploymentId: 3,
  service: { slug: 'stack', composeService: 'api', port: 3000, healthPath: '/' },
  buildConfig: { dockerfilePath: 'compose.yaml' },
  workDir: tmp,
  commitSha: 'abcdef1',
  env: { TOKEN: 'secret-value' },
  log: vi.fn(),
  ...over,
});

describe('recorded Compose runtime', () => {
  const image = `sha256:${'a'.repeat(64)}`;
  const identity = { serviceId: 3, slug: 'stack', composeService: 'api', runtimeId: 'ndcmp-stack-api-1', port: 3000, healthPath: '/' };
  const input = () => createComposeRelease(identity, JSON.stringify({ services: { api: { image: 'example:latest', environment: { TOKEN: 'snapshot-secret' } } } }), { api: image }, async () => null);
  const inline = () => ({ id: 3, slug: 'stack', composeService: 'api', composeContent: 'services: {}', port: 3000, healthPath: '/' });
  /** The capture's answers, with a model of one service that may read a file. */
  const captureOf = (model: unknown) => async (_cmd: string, raw: unknown) => {
    const args = raw as string[];
    if (args[0] === 'image') return image;
    if (args[0] === 'inspect') return `api|${image}`;
    if (args.includes('config')) return JSON.stringify(model);
    if (args.includes('-aq')) return 'a'.repeat(64);
    return JSON.stringify({ Name: 'ndcmp-stack-api-1', State: 'running' });
  };
  const modelWith = (file: string) => ({ services: { api: { image: 'example:latest', secrets: [{ source: 'cert', target: '/run/secrets/cert' }] } }, secrets: { cert: { name: 'stack_cert', file } } });
  const linesOf = (ctx: { log: { mock: { calls: unknown[][] } } }) => ctx.log.mock.calls.map((c: unknown[]) => String(c[0]));
  const ran = () => h.run.mock.calls.map((c) => c[1] as string[]);
  beforeEach(() => {
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    h.capture.mockImplementation(captureOf({ services: { api: { image: 'example:latest', environment: { TOKEN: 'snapshot-secret' } } } }));
    host.ensure.mockReset();
    host.ensure.mockResolvedValue(undefined);
    host.probe.mockReset();
    host.probe.mockResolvedValue('file');
    host.read.mockReset();
    host.read.mockResolvedValue(null);
  });
  afterAll(() => { h.capture.mockReset(); h.capture.mockResolvedValue('running'); });

  it('records the actual running image and resolved environment without logging secrets', async () => {
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime.composeRelease).toEqual(await input());
    expect(JSON.stringify(ctx.log.mock.calls)).not.toContain('snapshot-secret');
    // A model that names no file has none to look at: neither the helper nor a reader is asked.
    expect(host.ensure).not.toHaveBeenCalled();
    expect(host.probe).not.toHaveBeenCalled();
    expect(host.read).not.toHaveBeenCalled();
  });

  it('N14: records, beside an image that came from a registry, the digests the daemon gives it, read where the images are', async () => {
    const digest = `example@sha256:${'1'.repeat(64)}`;
    const capture = captureOf({ services: { api: { image: 'example:latest' } } });
    h.capture.mockImplementation(async (cmd, raw) => {
      if ((raw as string[])[0] === 'image') return `${image} ${JSON.stringify([digest, 'not a digest'])}\n`;
      return capture(cmd, raw);
    });
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime.composeRelease!.images).toEqual({ [image]: [digest] });
    expect(h.capture).toHaveBeenCalledWith('docker', ['image', 'inspect', image, '--format', '{{.Id}} {{json .RepoDigests}}'], expect.objectContaining({ timeoutMs: 30_000 }));
    expect(linesOf(ctx)).toContain('Recorded the resolved Compose release, container image IDs and the registry digests of 1 image(s)');
  });

  it('N14: asks for no digest of an image a service built, and says of it that it restores on this host only', async () => {
    const other = `sha256:${'b'.repeat(64)}`;
    const digest = `example@sha256:${'2'.repeat(64)}`;
    const capture = captureOf({ services: { api: { image: 'example:latest' }, job: { image: 'example:job', build: { context: '/repo' } } } });
    h.capture.mockImplementation(async (cmd, raw) => {
      const args = raw as string[];
      if (args[0] === 'image') return `${image} ${JSON.stringify([digest])}\n`;
      if (args[0] === 'inspect') return `api|${image}\njob|${other}`;
      return capture(cmd, raw);
    });
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime.composeRelease!.images).toEqual({ [image]: [digest] });
    // The daemon is asked for the pulled image alone.
    expect(h.capture.mock.calls.filter((call) => (call[1] as string[])[0] === 'image').map((call) => (call[1] as string[]).slice(2, 3))).toEqual([[image]]);
    expect(linesOf(ctx)).toContain('Recorded the resolved Compose release, container image IDs and the registry digests of 1 image(s); 1 have no registry digest and restore on this host only');
  });

  it('N14: makes the record without digests, and says so, when the daemon cannot give them', async () => {
    const capture = captureOf({ services: { api: { image: 'example:latest' } } });
    h.capture.mockImplementation(async (cmd, raw) => {
      if ((raw as string[])[0] === 'image') throw new Error('could not read the digests: private detail');
      return capture(cmd, raw);
    });
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime.composeRelease).not.toHaveProperty('images');
    const lines = linesOf(ctx);
    expect(lines).toContain("warning: the registry digests of this stack's images could not be read; its release record restores on this host only");
    expect(lines).toContain('Recorded the resolved Compose release and container image IDs');
    expect(lines.join('\n')).not.toContain('private detail');
  });

  it('N14: says in the log what keeps the model from being a release, naming services and fields and nothing else of the model', async () => {
    h.capture.mockImplementation(captureOf({ services: { api: { image: 'example:latest', volumes: [{ type: 'bind', source: '/etc/private-path', target: '/etc' }], environment: { TOKEN: 'snapshot-secret' } } } }));
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime).not.toHaveProperty('composeRelease');
    const lines = linesOf(ctx);
    expect(lines).toContain('Release record unavailable: Service api mounts a bind or anonymous volume: a recorded release keeps named volumes only');
    expect(lines.join('\n')).not.toContain('/etc/private-path');
    expect(lines.join('\n')).not.toContain('snapshot-secret');
  });

  it('N14: lists at most eight reasons of a model in the log, and keeps one sentence for a failure that is not the model\'s', async () => {
    const bound = { image: 'example:latest', secrets: ['cert'], volumes: [{ type: 'bind', source: '/etc', target: '/etc' }] };
    h.capture.mockImplementation(async (_cmd, raw) => {
      const args = raw as string[];
      if (args.includes('config')) return JSON.stringify({ services: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) => [n, bound])) });
      if (args[0] === 'image') return image;
      if (args[0] === 'inspect') return `a|${image}`;
      if (args.includes('-aq')) return 'a'.repeat(64);
      return JSON.stringify({ Name: 'ndcmp-stack-a-1', State: 'running' });
    });
    let ctx = makeCtx({ service: { ...inline(), composeService: 'a' } });
    await composeBuilder.buildAndRun(ctx as never);
    const line = linesOf(ctx).find((l) => l.startsWith('Release record unavailable'))!;
    expect(line).toMatch(/^Release record unavailable: Service a reads the secret cert, which the model does not define; Service a mounts a bind.*Service d reads the secret cert.*Service d mounts a bind.*; and 2 more$/);

    // The capture's own command failing says nothing of what it might have carried.
    h.capture.mockImplementation(async (_cmd, raw) => {
      const args = raw as string[];
      if (args.includes('config') && args.includes('--format')) throw new Error('could not read the model: private detail');
      if (args[0] === 'image') return image;
      if (args[0] === 'inspect') return `api|${image}`;
      if (args.includes('-aq')) return 'a'.repeat(64);
      return JSON.stringify({ Name: 'ndcmp-stack-api-1', State: 'running' });
    });
    ctx = makeCtx({ service: inline() });
    await composeBuilder.buildAndRun(ctx as never);
    const lines = linesOf(ctx);
    expect(lines).toContain('Release record unavailable: this stack could not be captured as a self-contained model with all container images');
    expect(lines.join('\n')).not.toContain('private detail');
  });

  it('restores only local pinned images, skipping pulls and builds', async () => {
    await composeBuilder.buildAndRun(makeCtx({ restoreComposeRelease: await input(), env: {}, volumeAttachments: [] }) as never);
    const commands = ran();
    expect(commands.some(a => a.includes('pull') || a.includes('build'))).toBe(false);
    expect(commands.find(a => a.includes('up'))).toEqual(expect.arrayContaining(['--pull', 'never', '--no-build']));
    expect(commands.some(a => a.includes('down'))).toBe(true);
    expect(h.capture).toHaveBeenCalledWith('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], expect.objectContaining({ timeoutMs: 30_000 }));
  });

  it('refuses a pruned image before stopping or replacing the running project', async () => {
    const record = await input();
    const answer = captureOf(JSON.parse(renderComposeRelease(record)));
    h.capture.mockImplementation(async (cmd, raw) => {
      if ((raw as string[])[0] === 'image') throw new Error('No such image');
      return answer(cmd, raw);
    });
    await expect(composeBuilder.buildAndRun(makeCtx({ restoreComposeRelease: record, env: {} }) as never)).rejects.toThrow('No such image');
    const commands = ran();
    expect(commands.some(a => a.includes('down') || a.includes('up') || a.includes('pull') || a.includes('build'))).toBe(false);
  });

  it('N14: refuses the record when a file the stack reads is too large to carry, naming the secret and the service, and the deploy itself goes on', async () => {
    h.capture.mockImplementation(captureOf(modelWith('/wherever/too-big.pem')));
    host.read.mockRejectedValue(new HostFileTooLarge(65 * 1024));
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime).not.toHaveProperty('composeRelease');
    const lines = linesOf(ctx);
    expect(lines).toContain('Release record unavailable: The secret cert, read by api, is 65.0 KiB: a recorded release carries files of at most 64 KiB');
    expect(lines.join('\n')).not.toContain('too-big.pem');
    expect(ran().map((a) => a[5])).toContain('up');
    // Both looks go where the daemon looks, by the model's own path, and never through this process's filesystem.
    expect(host.ensure).toHaveBeenCalledTimes(1);
    expect(host.probe).toHaveBeenCalledWith('/wherever/too-big.pem');
    expect(host.read).toHaveBeenCalledWith('/wherever/too-big.pem', 64 * 1024);
  });

  it('N14: carries a file the stack reads, with its owner and mode, reading it through the daemon', async () => {
    h.capture.mockImplementation(captureOf(modelWith('/wherever/cert.pem')));
    host.read.mockResolvedValue({ bytes: Buffer.from([0, 1, 2, 255]), mode: 0o400, uid: 1000, gid: 1010 });
    const ctx = makeCtx({ service: inline() });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(Object.keys(runtime.composeRelease!.files ?? {})).toEqual(['secrets/cert']);
    expect(Buffer.from(runtime.composeRelease!.files!['secrets/cert']!.content, 'base64')).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(runtime.composeRelease!.files!['secrets/cert']).toMatchObject({ mode: 0o400, uid: 1000, gid: 1010, path: '/wherever/cert.pem' });
    expect(linesOf(ctx)).toContain('Recorded the resolved Compose release and container image IDs');
  });

  it('N14: refuses the deploy, before anything is stopped, when a file secret is not a file where the daemon looks', async () => {
    for (const verdict of ['folder', 'missing'] as const) {
      h.capture.mockImplementation(captureOf(modelWith('/wherever/made-by-docker')));
      host.probe.mockResolvedValue(verdict);
      const ctx = makeCtx();
      await expect(composeBuilder.buildAndRun(ctx as never)).rejects.toThrow(
        'Deploy refused before the running stack was touched: service api reads the secret cert. Each is read from a path that is not a file',
      );
      expect(ran().some((a) => ['pull', 'build', 'down', 'up'].includes(String(a[5])))).toBe(false);
      expect(host.probe).toHaveBeenCalledWith('/wherever/made-by-docker');
      // The path is in no log: the refusal names the service and the secret.
      expect(JSON.stringify(ctx.log.mock.calls)).not.toContain('/wherever');
    }
    // A restore of a record made before files were carried reads the host as before: it meets the same gate.
    const older = await createComposeRelease(identity, JSON.stringify(modelWith('/wherever/cert.pem')), { api: image }, async () => ({ bytes: Buffer.from('x'), mode: 0o400, uid: 0, gid: 0 }));
    delete older.files;
    expect(older).not.toHaveProperty('files');
    h.capture.mockImplementation(captureOf(modelWith('/wherever/cert.pem')));
    host.probe.mockResolvedValue('missing');
    await expect(composeBuilder.buildAndRun(makeCtx({ restoreComposeRelease: older, env: {} }) as never)).rejects.toThrow('Deploy refused before the running stack was touched');
  });

  it('N14: lets the deploy go with a warning when a file could not be looked at, when the helper is not there, or when the model cannot be read back', async () => {
    const file = modelWith('/wherever/cert.pem');
    // One file could not be looked at: it is not judged, and the other is.
    h.capture.mockImplementation(captureOf({ services: { api: { image: 'example:latest', secrets: ['cert', 'other'] } }, secrets: { cert: { file: '/wherever/cert.pem' }, other: { file: '/wherever/other.pem' } } }));
    host.probe.mockResolvedValueOnce('file').mockRejectedValueOnce(new Error('it timed out'));
    let ctx = makeCtx({ service: inline() });
    await composeBuilder.buildAndRun(ctx as never);
    expect(linesOf(ctx)).toContain('warning: a file the stack reads could not be looked at (it timed out); it was not judged');
    expect(ran().map((a) => a[5])).toContain('up');

    // The helper that looks at the files is not there: nothing is looked at.
    host.ensure.mockRejectedValue(new Error('pull failed: private detail'));
    h.capture.mockImplementation(captureOf(file));
    host.probe.mockClear();
    ctx = makeCtx({ service: inline() });
    await composeBuilder.buildAndRun(ctx as never);
    expect(linesOf(ctx)).toContain('warning: the helper that looks at the files a stack reads is not there (pull failed: private detail); they were not checked');
    expect(host.probe).not.toHaveBeenCalled();
    expect(ran().map((a) => a[5])).toContain('up');

    // The model cannot be read back: the same, and the log keeps the reason to itself.
    host.ensure.mockResolvedValue(undefined);
    h.capture.mockImplementation(async (_cmd, raw) => {
      const args = raw as string[];
      if (args.includes('config') && args.includes('--format')) throw new Error('could not read the model: private detail');
      if (args[0] === 'inspect') return `api|${image}`;
      if (args.includes('-aq')) return 'a'.repeat(64);
      return JSON.stringify({ Name: 'ndcmp-stack-api-1', State: 'running' });
    });
    ctx = makeCtx({ service: inline() });
    await composeBuilder.buildAndRun(ctx as never);
    expect(linesOf(ctx)).toContain('warning: the resolved Compose model could not be read back; its file secrets and configs were not checked');
    expect(linesOf(ctx).join('\n')).not.toContain('private detail');
    expect(ran().map((a) => a[5])).toContain('up');
  });

  it('N14: names a config as it names a secret, and counts the files past eight', async () => {
    // A config that is not a file is refused the same way, and named as a config.
    h.capture.mockImplementation(captureOf({ services: { api: { image: 'example:latest', configs: ['nginxconf'] } }, configs: { nginxconf: { name: 'stack_nginxconf', file: '/wherever/nginx.conf' } } }));
    host.probe.mockResolvedValue('folder');
    const ctx = makeCtx();
    await expect(composeBuilder.buildAndRun(ctx as never)).rejects.toThrow('Deploy refused before the running stack was touched: service api reads the config nginxconf');
    expect(host.probe).toHaveBeenCalledWith('/wherever/nginx.conf');
    expect(JSON.stringify(ctx.log.mock.calls)).not.toContain('/wherever');
    expect(ran().some((a) => ['pull', 'build', 'down', 'up'].includes(String(a[5])))).toBe(false);
    // Ten that are not files: each is looked at, eight are named and the rest are counted.
    const ten: Record<string, { file: string }> = {};
    for (let i = 0; i < 10; i++) ten[`s${i}`] = { file: `/wherever/s${i}` };
    h.capture.mockImplementation(captureOf({ services: { api: { image: 'example:latest', secrets: Object.keys(ten) } }, secrets: ten }));
    host.probe.mockClear();
    host.probe.mockResolvedValue('missing');
    await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow(
      'service api reads the secret s7; and 2 more. Each is read from a path that is not a file',
    );
    expect(host.probe).toHaveBeenCalledTimes(10);
  });

  it('N14: a restore that carries files makes the containers, puts each file where its service reads it, and only then starts them', async () => {
    const bytes = Buffer.from('CARRIED-CONTENT\n');
    const record = await createComposeRelease(identity, JSON.stringify(modelWith('/wherever/cert.pem')), { api: image }, async () => ({ bytes, mode: 0o400, uid: 1000, gid: 1010 }));
    // What `config` answers for the file a restore runs: the recorded model without the host's files.
    const capture = captureOf(JSON.parse(renderComposeRelease(record)));
    h.capture.mockImplementation(async (cmd, raw) => {
      const args = raw as string[];
      if (args.includes('ps') && args.includes('-a')) return JSON.stringify({ Name: 'ndcmp-stack-pinned', Service: 'api', State: 'created' });
      return capture(cmd, raw);
    });
    const ctx = makeCtx({ restoreComposeRelease: record, env: {}, volumeAttachments: [] });
    await composeBuilder.buildAndRun(ctx as never);

    // Make, put, start: the same model both times, and no file of the host in it.
    const commands = ran();
    const ups = commands.filter((a) => a.includes('up'));
    expect(ups).toHaveLength(2);
    expect(ups[0]).toEqual(expect.arrayContaining(['--no-start', '--pull', 'never', '--no-build']));
    expect(ups[1]).toEqual(expect.arrayContaining(['-d', '--pull', 'never', '--no-build']));
    expect(ups[1]).not.toContain('--no-start');
    const cpAt = commands.findIndex((a) => a.includes('cp'));
    expect(commands[cpAt]).toEqual(['cp', '-', 'ndcmp-stack-pinned:/']);
    expect(commands.findIndex((a) => a.includes('--no-start'))).toBeLessThan(cpAt);
    expect(cpAt).toBeLessThan(commands.length - 1);
    // The archive: the file at the place the service reads it, with the owner and mode the deploy found.
    const tar = h.run.mock.calls[cpAt]![4] as Buffer;
    expect(tar.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')).toBe('run/secrets/cert');
    expect(Number.parseInt(tar.subarray(100, 107).toString('latin1'), 8)).toBe(0o400);
    expect(Number.parseInt(tar.subarray(108, 115).toString('latin1'), 8)).toBe(1000);
    expect(Number.parseInt(tar.subarray(116, 123).toString('latin1'), 8)).toBe(1010);
    expect(tar.subarray(512, 512 + bytes.length).equals(bytes)).toBe(true);
    // Nothing of the file is in a command, a log or the workspace.
    expect(commands.some((a) => a.join(' ').includes('CARRIED'))).toBe(false);
    expect(linesOf(ctx).join('\n')).not.toContain('CARRIED-CONTENT');
    expect(linesOf(ctx)).toContain('Put 1 carried file(s) of the recorded release into their containers');
    expect(readdirSync(tmp).some((name) => name.startsWith('.ninedeploy'))).toBe(false);
    // The restored model names no file: there was nothing to look at.
    expect(host.probe).not.toHaveBeenCalled();
    // A Compose that answers its container list as one array is read the same way.
    h.run.mockClear();
    h.capture.mockImplementation(async (cmd, raw) => {
      const args = raw as string[];
      if (args.includes('ps') && args.includes('-a')) return JSON.stringify([{ Name: 'ndcmp-stack-other', Service: 'db', State: 'created' }, { Name: 'ndcmp-stack-listed', Service: 'api', State: 'created' }]);
      return capture(cmd, raw);
    });
    await composeBuilder.buildAndRun(makeCtx({ restoreComposeRelease: record, env: {}, volumeAttachments: [] }) as never);
    const again = ran();
    expect(again.find((a) => a.includes('cp'))).toEqual(['cp', '-', 'ndcmp-stack-listed:/']);
    expect(again.findIndex((a) => a.includes('--no-start'))).toBeLessThan(again.findIndex((a) => a.includes('cp')));
  });

  it('N14: a restore stops before anything starts when the container a file goes into was not made', async () => {
    const record = await createComposeRelease(identity, JSON.stringify(modelWith('/wherever/cert.pem')), { api: image }, async () => ({ bytes: Buffer.from('x'), mode: 0o400, uid: 0, gid: 0 }));
    h.capture.mockImplementation(async (cmd, raw) => {
      const args = raw as string[];
      if (args.includes('ps') && args.includes('-a')) return JSON.stringify({ Name: 'ndcmp-other', Service: 'db', State: 'created' });
      return captureOf(modelWith('/wherever/cert.pem'))(cmd, raw);
    });
    await expect(composeBuilder.buildAndRun(makeCtx({ restoreComposeRelease: record, env: {} }) as never)).rejects.toThrow('Restore stopped: the container of service api was not made');
    expect(ran().filter((a) => a.includes('up'))).toHaveLength(1);
    expect(ran().some((a) => a.includes('cp'))).toBe(false);
  });
});

describe('composeBuilder.buildAndRun', () => {
  beforeEach(() => {
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
      sink?.('');
    });
    h.capture.mockClear();
    h.capture.mockResolvedValue('running');
  });

  it('brings the project up with env vars in a temporary .env', async () => {
    const runtime = await composeBuilder.buildAndRun(makeCtx() as never);

    // Previous revision torn down first — with -f so a non-default compose
    // file is honored — then up --build.
    const downCall = h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'down');
    expect(downCall).toBeTruthy();
    expect((downCall![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', '-f', 'compose.yaml', 'down', '--remove-orphans']);
    const upCall = h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'up');
    // r590: no `--build` on up — images were built before `down`.
    expect((upCall![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', '-f', 'compose.yaml', 'up', '-d', '--remove-orphans']);
    const buildCall = h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'build');
    expect((buildCall![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', '-f', 'compose.yaml', 'build']);
    expect(buildCall![2]).toMatchObject({ cwd: tmp, env: { TOKEN: 'secret-value' } });
    expect(upCall![2]).toMatchObject({ cwd: tmp });

    // The .env was written and cleaned up afterwards.
    expect(existsSync(path.join(tmp, '.env'))).toBe(false);

    // The main container follows docker compose's naming convention.
    expect(runtime.runtimeId).toBe('ndcmp-stack-api-1');
    expect(runtime.port).toBe(3000);
    expect(runtime.healthPath).toBe('/');
    expect(runtime.imageDigest).toBeUndefined();
  });

  it('N15: the running revision keeps its last lines in the moment before `down` — after the pull and the build — and a history that fails fails no deploy', async () => {
    let callsWhenKept = -1;
    const keepReplacedLogs = vi.fn(async () => {
      callsWhenKept = h.run.mock.calls.length;
    });
    await composeBuilder.buildAndRun(makeCtx({ keepReplacedLogs }) as never);
    const firstCallWith = (word: string) => h.run.mock.calls.findIndex((c) => (c[1] as string[]).includes(word));
    expect(keepReplacedLogs).toHaveBeenCalledTimes(1);
    // The revision printed through the pull and the build above: `down` is the very next docker call.
    expect(firstCallWith('build')).toBeLessThan(callsWhenKept);
    expect(callsWhenKept).toBe(firstCallWith('down'));
    // A deploy refused before `down` touches nothing, so it keeps nothing.
    keepReplacedLogs.mockClear();
    h.run.mockRejectedValueOnce(new Error('services.api.build Additional property foo is not allowed'));
    await expect(composeBuilder.buildAndRun(makeCtx({ keepReplacedLogs }) as never)).rejects.toThrow(/foo is not allowed/);
    expect(keepReplacedLogs).not.toHaveBeenCalled();
    // A keeper that throws is a bug in the history, not in the deploy: the stack still goes up.
    h.run.mockClear();
    const broken = vi.fn(async () => {
      throw new Error('EACCES: permission denied');
    });
    const runtime = await composeBuilder.buildAndRun(makeCtx({ keepReplacedLogs: broken }) as never);
    expect(runtime.runtimeId).toBe('ndcmp-stack-api-1');
    expect(firstCallWith('down')).toBeGreaterThan(-1);
  });

  it('G2.4: skips the build when the commit and the resolved model are unchanged, and builds again when either changes', async () => {
    const { config } = await import('../../src/config.js');
    const dataBefore = config.paths.dataDir;
    (config.paths as { dataDir: string }).dataDir = mkdtempSync(path.join(os.tmpdir(), 'nd-compose-fp-'));
    try {
      let model = 'services:\n  api:\n    build: .\n';
      h.capture.mockImplementation(async (_cmd: string, args: unknown[]) => ((args as string[]).includes('config') ? model : 'running'));
      const sha = 'a'.repeat(40);
      const builds = () => h.run.mock.calls.filter((c) => (c[1] as string[])[5] === 'build').length;

      await composeBuilder.buildAndRun(makeCtx({ commitSha: sha }) as never);
      expect(builds()).toBe(1);
      const ctx = makeCtx({ commitSha: sha });
      await composeBuilder.buildAndRun(ctx as never);
      expect(builds()).toBe(1); // reused
      expect(JSON.stringify(ctx.log.mock.calls)).toContain('Build inputs are unchanged');
      // `up` still runs, without --no-build: an image that is gone gets built there.
      expect(h.run.mock.calls.filter((c) => (c[1] as string[])[5] === 'up').at(-1)![1]).not.toContain('--no-build');

      model = 'services:\n  api:\n    build: .\n    args: { V: 2 }\n';
      await composeBuilder.buildAndRun(makeCtx({ commitSha: sha }) as never);
      expect(builds()).toBe(2);
      await composeBuilder.buildAndRun(makeCtx({ commitSha: 'b'.repeat(40) }) as never);
      expect(builds()).toBe(3);
      // No exact commit, or the switch off: always build.
      await composeBuilder.buildAndRun(makeCtx({ commitSha: 'abcdef1' }) as never);
      await composeBuilder.buildAndRun(makeCtx({ commitSha: 'abcdef1' }) as never);
      expect(builds()).toBe(5);
      process.env['NINEDEPLOY_COMPOSE_BUILD_SKIP'] = 'off';
      await composeBuilder.buildAndRun(makeCtx({ commitSha: 'b'.repeat(40) }) as never);
      expect(builds()).toBe(6);
    } finally {
      delete process.env['NINEDEPLOY_COMPOSE_BUILD_SKIP'];
      (config.paths as { dataDir: string }).dataDir = dataBefore;
    }
  });

  it('writes secrets into the temporary .env and removes it even on failure', async () => {
    const dotEnvPath = path.join(tmp, '.env');
    // Capture content mid-flight: inspect after the up call starts.
    let seen: string | null = null;
    h.run.mockImplementation(async (_c, a, _o, sink) => {
      sink?.('');
      if ((a as string[])[5] === 'up') {
        seen = readFileSync(dotEnvPath, 'utf8');
        throw new Error('build failed');
      }
    });
    await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow('build failed');
    expect(seen).toContain('TOKEN="secret-value"');
    expect(existsSync(dotEnvPath)).toBe(false);
  });

  it('escapes .env values so compose cannot truncate or expand them', async () => {
    // Verified against docker compose v5 (compose-go dotenv): unquoted values
    // are truncated at the first ` #`, and double-quoted values undergo
    // `$VAR` expansion from the panel's own environment. The escape recipe
    // here round-trips byte-exact through `docker compose config`.
    const dotEnvPath = path.join(tmp, '.env');
    let seen: string | null = null;
    h.run.mockImplementation(async (_c, a, _o, sink) => {
      sink?.('');
      if ((a as string[])[5] === 'up') {
        seen = readFileSync(dotEnvPath, 'utf8');
        throw new Error('stop');
      }
    });
    await expect(
      composeBuilder.buildAndRun(
        makeCtx({
          env: {
            TOKEN: 'abc #def',
            FORMULA: 'pa$$word',
            JSONISH: '{"a": 1}',
            MULTI: 'line1\nline2',
          },
        }) as never,
      ),
    ).rejects.toThrow('stop');
    expect(seen).toBe(
      'TOKEN="abc #def"\n' +
      'FORMULA="pa\\$\\$word"\n' +
      'JSONISH="{\\"a\\": 1}"\n' +
      'MULTI="line1\\nline2"\n',
    );
  });

  it('defaults the compose file and main service from the slug', async () => {
    const runtime = await composeBuilder.buildAndRun(
      makeCtx({ service: { slug: 'solo', port: null, healthPath: '' }, buildConfig: undefined }) as never,
    );
    const upCall = h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'up');
    expect((upCall![1] as string[])).toContain('docker-compose.yml');
    expect(runtime.runtimeId).toBe('ndcmp-solo-solo-1');
  });

  it('skips the .env when there are no env vars', async () => {
    const dotEnvPath = path.join(tmp, '.env');
    await composeBuilder.buildAndRun(makeCtx({ env: {} }) as never);
    expect(existsSync(dotEnvPath)).toBe(false);
  });

  // r352: a repo-committed .env carries compose interpolation defaults. It
  // used to be overwritten with panel-only values (defaults resolved blank)
  // and then deleted from the checkout even when nothing was written.
  describe('r352: a repo-committed .env', () => {
    const repoEnv = '# committed defaults\r\nPG_VERSION=16\nTOKEN=from-repo';

    it('is merged with panel values (panel wins) during the deploy and restored byte-for-byte after', async () => {
      const dotEnvPath = path.join(tmp, '.env');
      writeFileSync(dotEnvPath, repoEnv);
      let seen: string | null = null;
      h.run.mockImplementation(async (_c, a, _o, sink) => {
        sink?.('');
        if ((a as string[])[5] === 'config') seen = readFileSync(dotEnvPath, 'utf8');
      });
      try {
        await composeBuilder.buildAndRun(makeCtx() as never);
        expect(seen).toContain('PG_VERSION=16');
        // Repo line first, panel value after it — compose-go's dotenv is
        // last-wins, so the panel's TOKEN is the one interpolated.
        expect(seen!.indexOf('TOKEN=from-repo')).toBeLessThan(seen!.indexOf('TOKEN="secret-value"'));
        expect(readFileSync(dotEnvPath, 'utf8')).toBe(repoEnv);
      } finally {
        rmSync(dotEnvPath, { force: true });
      }
    });

    it('is restored even when the deploy fails', async () => {
      const dotEnvPath = path.join(tmp, '.env');
      writeFileSync(dotEnvPath, repoEnv);
      h.run.mockImplementation(async (_c, a, _o, sink) => {
        sink?.('');
        if ((a as string[])[5] === 'up') throw new Error('build failed');
      });
      try {
        await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow('build failed');
        expect(readFileSync(dotEnvPath, 'utf8')).toBe(repoEnv);
      } finally {
        rmSync(dotEnvPath, { force: true });
      }
    });

    it('is left untouched when the panel has no env vars', async () => {
      const dotEnvPath = path.join(tmp, '.env');
      writeFileSync(dotEnvPath, repoEnv);
      try {
        await composeBuilder.buildAndRun(makeCtx({ env: {} }) as never);
        expect(readFileSync(dotEnvPath, 'utf8')).toBe(repoEnv);
      } finally {
        rmSync(dotEnvPath, { force: true });
      }
    });
  });

  it('tolerates a failing previous-revision teardown', async () => {
    h.run.mockImplementation(async (_c, a, _o, sink) => {
      sink?.('');
      if ((a as string[])[5] === 'down') throw new Error('no such project');
    });
    const runtime = await composeBuilder.buildAndRun(makeCtx() as never);
    expect(runtime.runtimeId).toBe('ndcmp-stack-api-1');
  });

  it('writes an override compose file with -v mounts when attachments are present, and removes it afterwards', async () => {
    const overridePath = path.join(tmp, '.ninedeploy.compose.override.yml');
    const ctx = makeCtx({
      service: { slug: 'stack', composeService: 'api', port: 3000, healthPath: '/' },
      volumeAttachments: [
        { id: 1, serviceId: 1, volumeName: 'nd-svc-stack-uploads', containerPath: '/uploads', readOnly: false, createdAt: NOW, updatedAt: NOW },
        { id: 2, serviceId: 1, volumeName: 'nd-svc-stack-config', containerPath: '/etc/app', readOnly: true, createdAt: NOW, updatedAt: NOW },
        // r471: `$` is schema-legal in a container path, and compose
        // interpolates $VAR inside every scalar — locally from the panel's
        // own environment.
        { id: 3, serviceId: 1, volumeName: 'nd-svc-stack-secrets', containerPath: '/run/secrets/$DIR', readOnly: true, createdAt: NOW, updatedAt: NOW },
      ],
    });

    let seenOverride: string | null = null;
    h.run.mockImplementation(async (_c, a, _o, sink) => {
      sink?.('');
      const args = a as string[];
      if (args.includes('up')) {
        seenOverride = readFileSync(overridePath, 'utf8');
      }
    });

    await composeBuilder.buildAndRun(ctx as never);

    // The override file was written and then cleaned up.
    expect(seenOverride).not.toBeNull();
    expect(seenOverride).toContain('services:');
    expect(seenOverride).toContain('  api:');
    expect(seenOverride).toContain('      - "nd-svc-stack-uploads:/uploads"');
    expect(seenOverride).toContain('      - "nd-svc-stack-config:/etc/app:ro"');
    // A literal $ is escaped as $$ (compose's own escape); the single-$ form
    // would have compose substitute $DIR from the panel's environment.
    expect(seenOverride).toContain('      - "nd-svc-stack-secrets:/run/secrets/$$DIR:ro"');
    expect(seenOverride).not.toContain('/run/secrets/$DIR');
    expect(seenOverride).toContain('volumes:');
    expect(seenOverride).toContain('  nd-svc-stack-uploads:');
    expect(seenOverride).toContain('  nd-svc-stack-config:');
    // Each top-level volume is external (the user owns the named volume).
    expect(seenOverride).toContain('    external: true');
    expect(existsSync(overridePath)).toBe(false);

    // Both `down` and `up` invocations pass the override via -f.
    const downCall = h.run.mock.calls.find((c) => (c[1] as string[]).includes('down'));
    const upCall = h.run.mock.calls.find((c) => (c[1] as string[]).includes('up'));
    const downArgs = downCall![1] as string[];
    const upArgs = upCall![1] as string[];
    // Compose builder uses the absolute path of the override file in the
    // -f flag (it's written into the workdir).
    expect(downArgs).toEqual(expect.arrayContaining([overridePath]));
    expect(upArgs).toEqual(expect.arrayContaining([overridePath]));
  });

  it('omits the override file entirely when there are no attachments', async () => {
    const overridePath = path.join(tmp, '.ninedeploy.compose.override.yml');
    const ctx = makeCtx({ volumeAttachments: [] });
    await composeBuilder.buildAndRun(ctx as never);
    expect(existsSync(overridePath)).toBe(false);
    const upCall = h.run.mock.calls.find((c) => (c[1] as string[]).includes('up'));
    expect((upCall![1] as string[])).not.toContain(overridePath);
  });
});

describe('composeBuilder.isHealthy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.capture.mockResolvedValue('running|none|0|0');
  });

  it('returns true when the main container is running without a healthcheck', async () => {
    const ok = await composeBuilder.isHealthy({ runtimeId: 'ndcmp-stack-api-1', port: 3000, healthPath: '/' }, 5000);
    expect(ok).toBe(true);
    expect(h.capture).toHaveBeenCalledWith('docker', ['inspect', 'ndcmp-stack-api-1', '--format', '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}|{{.State.Health.FailingStreak}}{{else}}none|0{{end}}|{{.RestartCount}}']);
  });

  it('returns true when the container is running AND its healthcheck passes', async () => {
    h.capture.mockResolvedValue('running|healthy|0|0');
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 5000);
    expect(ok).toBe(true);
  });

  it('does NOT deploy green while a healthcheck is failing (running but unhealthy)', async () => {
    // The old contract returned true on the first `running` poll even with a
    // healthcheck failing forever — the app below boots but never passes its
    // own check, so health must stay false.
    h.capture.mockResolvedValue('running|unhealthy|15|0');
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 60_000);
    expect(ok).toBe(false);
  });

  it('returns false when the container never comes up', async () => {
    h.capture.mockRejectedValue(new Error('no such container'));
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 10, 0);
    expect(ok).toBe(false);
  });

  it('retries until a non-running status becomes running', async () => {
    h.capture
      .mockResolvedValueOnce('created|none|0|0')
      .mockResolvedValueOnce('running|none|0|0');
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 5000);
    expect(ok).toBe(true);
    expect(h.capture.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('composeBuilder redeploy safety gates', () => {
  beforeEach(() => {
    h.run.mockReset();
    h.run.mockImplementation(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
      sink?.('');
    });
    h.capture.mockClear();
    h.capture.mockResolvedValue('running');
  });

  it('validates config and pre-pulls images BEFORE tearing the old stack down', async () => {
    await composeBuilder.buildAndRun(makeCtx() as never);
    const calls = h.run.mock.calls.map((c) => (c[1] as string[])[5]);
    expect(calls.indexOf('config')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('pull')).toBeGreaterThan(calls.indexOf('config'));
    expect(calls.indexOf('down')).toBeGreaterThan(calls.indexOf('pull'));
    expect(calls.indexOf('up')).toBeGreaterThan(calls.indexOf('down'));
  });

  it('r590: builds images while the old stack still serves — config, pull, build, THEN down, up', async () => {
    await composeBuilder.buildAndRun(makeCtx() as never);
    const calls = h.run.mock.calls.map((c) => (c[1] as string[])[5]);
    expect(calls.filter((c) => ['config', 'pull', 'build', 'down', 'up'].includes(c!))).toEqual([
      'config',
      'pull',
      'build',
      'down',
      'up',
    ]);
    const upArgs = h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'up')![1] as string[];
    expect(upArgs).not.toContain('--build');
  });

  describe('G5.1: the image scan gate', () => {
    const A = `sha256:${'a'.repeat(64)}`;
    const B = `sha256:${'b'.repeat(64)}`;
    const captureFor = (present: Record<string, string>) => async (_cmd: string, raw: unknown[]) => {
      const args = raw as string[];
      if (args.includes('--format') && args.includes('json') && args.includes('config')) {
        return JSON.stringify({ services: { api: {}, db: { image: 'postgres:17' }, cache: { image: 'redis:7' }, extra: { image: 'gone:1' } } });
      }
      if (args[0] === 'image' && args[1] === 'inspect') {
        const id = present[args[args.length - 1]!];
        if (!id) throw new Error('No such image');
        return `${id}\n`;
      }
      return 'running';
    };

    const upCall = () => h.run.mock.calls.find((c) => (c[1] as string[])[5] === 'up')![1] as string[];

    it('scans the images `up` will run after build and before `down`, then runs exactly those (no pull, no build)', async () => {
      const present: Record<string, string> = { 'ndcmp-stack-api': A, 'postgres:17': B, 'redis:7': B };
      h.capture.mockImplementation(captureFor(present) as never);
      const order: string[] = [];
      h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
        order.push((args as string[])[5]!);
        // The second build (for the image that is not local) produces it.
        if ((args as string[])[5] === 'build' && order.filter((c) => c === 'build').length === 2) present['gone:1'] = A;
      });
      const scanComposeImages = vi.fn(async () => (order.push('scan'), true));
      const ctx = makeCtx({ scanComposeImages });
      await composeBuilder.buildAndRun(ctx as never);
      expect(scanComposeImages).toHaveBeenCalledWith({ images: [{ imageId: A, services: ['api', 'extra'] }, { imageId: B, services: ['cache', 'db'] }], missing: [] });
      expect(order.filter((c) => ['build', 'scan', 'down', 'up'].includes(c))).toEqual(['build', 'build', 'scan', 'down', 'up']);
      expect((ctx.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n')).toContain('Building the images that are not local yet (extra)');
      expect(upCall()).toEqual(expect.arrayContaining(['--pull', 'never', '--no-build']));
    });

    it('report only: `up` is not restricted', async () => {
      h.capture.mockImplementation(captureFor({ 'ndcmp-stack-api': A, 'postgres:17': B, 'redis:7': B, 'gone:1': B }) as never);
      await composeBuilder.buildAndRun(makeCtx({ scanComposeImages: vi.fn(async () => false) }) as never);
      expect(upCall()).not.toContain('--no-build');
    });

    it('a blocking scan fails the deploy and leaves the running stack alone (no down, no up)', async () => {
      h.capture.mockImplementation(captureFor({ 'ndcmp-stack-api': A }) as never);
      const scanComposeImages = vi.fn(async () => {
        throw new Error('Image scan gate: 1 critical vulnerability in the new Compose images.');
      });
      await expect(composeBuilder.buildAndRun(makeCtx({ scanComposeImages }) as never)).rejects.toThrow('Image scan gate');
      expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'down')).toBe(false);
      expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'up')).toBe(false);
    });

    it('an image list that cannot be read is handed to the gate as null, which decides', async () => {
      const scanComposeImages = vi.fn(async () => {
        throw new Error('Image scan gate: the Compose images could not be listed');
      });
      const ctx = makeCtx({ scanComposeImages });
      await expect(composeBuilder.buildAndRun(ctx as never)).rejects.toThrow('could not be listed');
      expect(scanComposeImages).toHaveBeenCalledWith(null);
      expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'down')).toBe(false);
    });
  });

  it('r590: a failed build fails the deploy and leaves the previous stack running (no down, no up)', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[5] === 'build') throw new Error('failed to solve: Dockerfile:3 RUN npm ci');
      return Promise.resolve();
    });
    await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow('failed to solve');
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'down')).toBe(false);
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'up')).toBe(false);
    // The secrets file is still cleaned up on the failure path.
    expect(existsSync(path.join(tmp, '.env'))).toBe(false);
  });

  it('fails the deploy on a broken compose file without ever running down', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[5] === 'config') throw new Error('invalid interpolation');
      return Promise.resolve();
    });
    await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow('invalid interpolation');
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'down')).toBe(false);
  });

  it('fails the deploy on a dead registry without ever running down', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[5] === 'pull') throw new Error('registry unreachable');
      return Promise.resolve();
    });
    await expect(composeBuilder.buildAndRun(makeCtx() as never)).rejects.toThrow('registry unreachable');
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[5] === 'down')).toBe(false);
  });

  it('routes to the REAL container name when the stack pins container_name', async () => {
    h.capture.mockResolvedValue(JSON.stringify([{ Name: '/pinned-name', State: 'running' }]));
    const runtime = await composeBuilder.buildAndRun(makeCtx() as never);
    expect(runtime.runtimeId).toBe('pinned-name');
  });

  it('falls back to the deterministic name on unparseable ps output', async () => {
    h.capture.mockResolvedValue('not json at all');
    const runtime = await composeBuilder.buildAndRun(makeCtx() as never);
    expect(runtime.runtimeId).toBe('ndcmp-stack-api-1');
  });

  it('F560: post-up ps runs while the override file and .env still exist, with the resolved env', async () => {
    // Compose re-loads the project for `ps`: a deleted -f override or a
    // `${VAR:?}` that only the panel env satisfies makes it exit non-zero —
    // the pinned container_name was lost and the restart policy never applied.
    const overridePath = path.join(tmp, '.ninedeploy.compose.override.yml');
    const dotEnvPath = path.join(tmp, '.env');
    const seen: { args: string[]; override: boolean; dotEnv: boolean; env: unknown }[] = [];
    h.capture.mockImplementation((async (_cmd: string, args: string[], opts?: { env?: unknown }) => {
      if (args.includes('ps')) seen.push({ args, override: existsSync(overridePath), dotEnv: existsSync(dotEnvPath), env: opts?.env });
      return args.includes('--format') ? JSON.stringify([{ Name: 'pinned-name', State: 'running' }]) : 'c1';
    }) as never);
    const ctx = makeCtx({
      volumeAttachments: [{ id: 1, serviceId: 1, volumeName: 'nd-svc-stack-data', containerPath: '/data', readOnly: false, createdAt: NOW, updatedAt: NOW }],
    });
    const runtime = await composeBuilder.buildAndRun(ctx as never);
    expect(runtime.runtimeId).toBe('pinned-name');
    expect(seen.length).toBe(2); // restart-policy `ps -aq` + main-container `ps --format json`
    for (const s of seen) {
      expect(s.args).toContain(overridePath);
      expect(s).toMatchObject({ override: true, dotEnv: true, env: { TOKEN: 'secret-value' } });
    }
    expect(h.run.mock.calls.some((c) => (c[1] as string[])[0] === 'update')).toBe(true);
    expect(existsSync(overridePath)).toBe(false);
    expect(existsSync(dotEnvPath)).toBe(false);
  });

  it('F561: services with their own restart policy keep it (no unless-stopped override)', async () => {
    h.capture.mockImplementation((async (_cmd: string, args: string[]) => {
      if (args.includes('config')) return JSON.stringify({ services: { api: {}, migrate: { restart: 'no' }, worker: { deploy: { restart_policy: { condition: 'on-failure' } } } } });
      if (args.includes('-aq')) return args.slice(args.indexOf('-aq') + 1).map((s) => `id-${s}`).join('\n');
      return 'running';
    }) as never);
    await composeBuilder.buildAndRun(makeCtx() as never);
    const ps = h.capture.mock.calls.find((c) => (c[1] as string[]).includes('-aq'))![1] as string[];
    expect(ps.slice(ps.indexOf('-aq') + 1)).toEqual(['api']);
    const update = h.run.mock.calls.find((c) => (c[1] as string[])[0] === 'update')![1] as string[];
    expect(update).toEqual(['update', '--restart', 'unless-stopped', 'id-api']);
  });

  it('F562: a pinned main container that is `restarting` is still resolved by its real name', async () => {
    // Falling back to <project>-<service>-1 pointed health checks at a
    // container that does not exist — the deploy waited out its window.
    h.capture.mockResolvedValue(JSON.stringify([{ Name: 'pinned-name', State: 'restarting' }]));
    expect((await composeBuilder.buildAndRun(makeCtx() as never)).runtimeId).toBe('pinned-name');
    h.capture.mockResolvedValue(JSON.stringify([{ Name: 'pinned-name', State: 'exited' }]));
    expect((await composeBuilder.buildAndRun(makeCtx() as never)).runtimeId).toBe('ndcmp-stack-api-1');
  });

  it('fails fast when the main container is crash-looping', async () => {
    let poll = 0;
    // First poll sets the restart baseline, the next one jumps past the
    // crash-loop threshold (delta >= 3) so the test exits after one sleep.
    h.capture.mockImplementation(async () => (poll++ === 0 ? 'restarting|none|0|0' : 'restarting|none|0|9'));
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 60_000);
    expect(ok).toBe(false);
  });

  it('fails fast when healthcheck failing streak keeps growing', async () => {
    h.capture.mockResolvedValue('running|unhealthy|15|0');
    const ok = await composeBuilder.isHealthy({ runtimeId: 'x', port: null, healthPath: '/' }, 60_000);
    expect(ok).toBe(false);
  });
});

describe('composeBuilder.stop', () => {
  it('tears the project down using the container\'s own compose labels', async () => {
    h.run.mockClear();
    const live = path.join(tmp, 'compose.yaml');
    if (!existsSync(live)) writeFileSync(live, 'services: {}\n');
    // The label inspect yields project + config file(s), tab-separated.
    h.capture.mockResolvedValueOnce(`ndcmp-stack\t${live}`);
    await composeBuilder.stop('ndcmp-stack-api-1');
    const downCall = h.run.mock.calls[0];
    expect(h.capture).toHaveBeenCalledWith(
      'docker',
      ['inspect', 'ndcmp-stack-api-1', '--format', expect.stringContaining('com.docker.compose.project')],
    );
    expect((downCall![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', '-f', live, 'down', '--remove-orphans']);
  });

  it('works for hyphenated project/service names (no string surgery)', async () => {
    h.run.mockClear();
    const live = path.join(tmp, 'docker-compose.yml');
    if (!existsSync(live)) writeFileSync(live, 'services: {}\n');
    h.capture.mockResolvedValueOnce(`ndcmp-my-app\t${live}`);
    await composeBuilder.stop('ndcmp-my-app-web-api-1');
    expect((h.run.mock.calls[0]![1] as string[])).toEqual(['compose', '-p', 'ndcmp-my-app', '-f', live, 'down', '--remove-orphans']);
  });

  it('does nothing when the container (and its labels) are already gone', async () => {
    h.run.mockClear();
    h.capture.mockRejectedValueOnce(new Error('No such object'));
    await expect(composeBuilder.stop('gone-1')).resolves.toBeUndefined();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('does nothing when the container has no compose project label', async () => {
    h.run.mockClear();
    h.capture.mockResolvedValueOnce('\t');
    await expect(composeBuilder.stop('some-container-1')).resolves.toBeUndefined();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('stops without -f when the container reports no config files', async () => {
    h.run.mockClear();
    h.capture.mockResolvedValueOnce('ndcmp-stack');
    await composeBuilder.stop('ndcmp-stack-api-1');
    expect((h.run.mock.calls[0]![1] as string[])).toEqual(['compose', '-p', 'ndcmp-stack', 'down', '--remove-orphans']);
  });

  it('passes every comma-separated config file', async () => {
    h.run.mockClear();
    const base = path.join(tmp, 'base.yml');
    const override = path.join(tmp, 'override.yml');
    for (const f of [base, override]) {
      if (!existsSync(f)) writeFileSync(f, 'services: {}\n');
    }
    h.capture.mockResolvedValueOnce(`p\t${base}, ${override}`);
    await composeBuilder.stop('p-api-1');
    expect((h.run.mock.calls[0]![1] as string[])).toEqual([
      'compose', '-p', 'p', '-f', base, '-f', override, 'down', '--remove-orphans',
    ]);
  });

  it('skips a recorded config file that no longer exists (deleted per-deploy override)', async () => {
    // The deploy path deletes its override file in `finally`; a `down` that
    // still references the dead path exits nonzero WITHOUT stopping the
    // stack — stop() would report success while every container keeps
    // running. Only surviving files may be handed to compose.
    h.run.mockClear();
    const live = path.join(tmp, 'live-compose.yml');
    if (!existsSync(live)) writeFileSync(live, 'services: {}\n');
    const dead = path.join(tmp, 'deleted-override.yml');
    rmSync(dead, { force: true });
    h.capture.mockResolvedValueOnce(`p\t${live}, ${dead}`);
    await composeBuilder.stop('p-api-1');
    expect((h.run.mock.calls[0]![1] as string[])).toEqual([
      'compose', '-p', 'p', '-f', live, 'down', '--remove-orphans',
    ]);
  });

  it('swallows failures', async () => {
    h.run.mockClear();
    h.capture.mockResolvedValueOnce('p\t/c.yml');
    h.run.mockRejectedValueOnce(new Error('compose not installed'));
    await expect(composeBuilder.stop('ndcmp-stack-api-1')).resolves.toBeUndefined();
  });
});

// ── the deploy image pull: transient-registry retries (the 0.22.1 record left it the one fetch without) ──
describe("the deploy's image pull", () => {
  const inline = () => ({ id: 9, slug: 'stack', composeService: 'api', composeContent: 'services: {}', port: 3000, healthPath: '/' });
  const ctxOf = () => ({ deploymentId: 9, service: { slug: 'stack', composeService: 'api', port: 3000, healthPath: '/' }, buildConfig: { dockerfilePath: 'compose.yaml' }, workDir: tmp, commitSha: 'abcdef1', env: { TOKEN: 'secret-value' }, log: vi.fn() });
  const captureOf = async (_cmd: string, raw: unknown) => {
    const args = raw as string[];
    if (args[0] === 'image') return `sha256:${'c'.repeat(64)}`;
    if (args[0] === 'inspect') return `api|sha256:${'c'.repeat(64)}`;
    if (args.includes('config')) return JSON.stringify({ services: { api: { image: 'example:latest' } } });
    if (args.includes('-aq')) return 'c'.repeat(64);
    return JSON.stringify({ Name: 'ndcmp-stack-api-1', State: 'running' });
  };
  const pulls = () => h.run.mock.calls.map((c) => c[1] as string[]).filter((a) => a.includes('pull'));
  beforeEach(() => {
    h.run.mockReset();
    h.run.mockResolvedValue(undefined);
    h.capture.mockReset();
    h.capture.mockImplementation(captureOf);
    host.ensure.mockReset();
    host.ensure.mockResolvedValue(undefined);
    host.probe.mockReset();
    host.probe.mockResolvedValue('file');
    host.read.mockReset();
    host.read.mockResolvedValue(null);
  });

  it('retries the pull when the registry refuses for a moment, keeping --ignore-buildable', async () => {
    let failed = false;
    h.run.mockImplementation(async (_cmd: string, args: unknown, _opts: unknown, sink?: (line: string) => void) => {
      if ((args as string[]).includes('pull') && !failed) {
        failed = true;
        sink?.('429 Too Many Requests');
        throw new Error('toomanyrequests');
      }
      return undefined;
    });
    const ctx = ctxOf();
    await composeBuilder.buildAndRun(ctx as never);
    const pullCalls = pulls();
    expect(pullCalls.length).toBe(2);
    expect(pullCalls[0]).toContain('--ignore-buildable');
    expect(pullCalls[1]).toContain('--ignore-buildable');
    expect((ctx.log.mock.calls as unknown[][]).map((c) => String(c[0])).some((l) => l.includes('was refused for now'))).toBe(true);
  });

  it('falls back to a plain pull when the compose CLI lacks --ignore-buildable', async () => {
    let flagged = false;
    h.run.mockImplementation(async (_cmd: string, args: unknown) => {
      const a = args as string[];
      if (a.includes('pull') && a.includes('--ignore-buildable') && !flagged) {
        flagged = true;
        throw new Error('unknown flag: --ignore-buildable');
      }
      return undefined;
    });
    await composeBuilder.buildAndRun(ctxOf() as never);
    const pullCalls = pulls();
    expect(pullCalls.length).toBe(2);
    expect(pullCalls[0]).toContain('--ignore-buildable');
    expect(pullCalls[1]).not.toContain('--ignore-buildable');
  });
});
