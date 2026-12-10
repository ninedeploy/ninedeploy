/**
 * Integration test (real Docker daemon): a recorded Compose release carries
 * the file its stack reads (N14).
 *
 *   1. a stack whose secret is read from a file on the host deploys through
 *      the real builder, and its record carries the bytes;
 *   2. once the file is gone, an ordinary deploy is refused before the running
 *      stack is touched — measured on Docker 29.10.1: `up` would succeed and
 *      mount a folder in the file's place;
 *   3. a restore of the record puts the carried bytes where the service reads
 *      them, and the new container reads them;
 *   4. the same for a file made on the daemon's side, with an owner and a mode
 *      of its own, which this process has no path of its own to;
 *   5. the same for a config, to the place a container reads it by default.
 *
 * The file is looked at and read through the daemon (`lib/hostFile`), never
 * from this process's filesystem, and a restore writes nothing on the host: so
 * the test says the same wherever the panel runs.
 *
 * Gated on RUN_INTEGRATION=1 + `docker compose` being available. Not part of
 * coverage runs.
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeBuilder } from '../../src/engine/builders/compose.js';
import { capture, run } from '../../src/lib/exec.js';
import { parseComposeRelease, renderComposeRelease } from '../../src/lib/composeRelease.js';
import { HELPER_IMAGE } from '../../src/lib/inventory.js';

const ENABLED = process.env.RUN_INTEGRATION === '1';
let COMPOSE_OK = false;
if (ENABLED) {
  try {
    await capture('docker', ['compose', 'version']);
    COMPOSE_OK = true;
  } catch (_err) {
    COMPOSE_OK = false;
  }
}

const swallow = (): void => undefined;

describe.skipIf(!ENABLED || !COMPOSE_OK)('a recorded Compose release carries the file its stack reads (real Docker daemon)', () => {
  const slug = `itest-files-${Date.now().toString(36)}`;
  const project = `ndcmp-${slug}`;
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-itest-files-'));
  const composeFile = path.join(workDir, 'docker-compose.yml');
  const cert = path.join(workDir, 'cert.pem');
  const content = `carried at ${new Date().toISOString()}\n`;
  writeFileSync(cert, content);
  const body = `services:\n  web:\n    image: alpine:3.20\n    command: ["sleep", "600"]\n    secrets:\n      - cert\nsecrets:\n  cert:\n    file: ${JSON.stringify(cert)}\n`;
  const lines: string[] = [];

  const mkCtx = (over: Record<string, unknown> = {}) => ({
    deploymentId: 1,
    service: { id: 7, slug, composeService: 'web', composeContent: body, port: null, healthPath: '/' },
    buildConfig: { dockerfilePath: 'docker-compose.yml' },
    workDir,
    commitSha: 'abcdef1',
    env: {},
    volumeAttachments: [],
    log: (line: string): void => lines.push(line),
    ...over,
  });
  /** The secret as the container reads it; a failure says which step read it. */
  const read = (container: string, step: string): Promise<string> =>
    capture('docker', ['exec', container, 'cat', '/run/secrets/cert']).then(
      (v) => v,
      (err: unknown) => {
        throw new Error(`step ${step}: ${(err as Error).message}`);
      },
    );
  /** What tells a container that was left alone from one that was replaced or restarted: its id and start time. */
  const identity = (container: string): Promise<string> => capture('docker', ['inspect', container, '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}']);

  beforeAll(() => {
    writeFileSync(composeFile, body);
  });

  afterAll(async () => {
    writeFileSync(composeFile, body);
    await run('docker', ['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], {}, swallow).catch(swallow);
    rmSync(workDir, { recursive: true, force: true });
  });

  it('carries the file, refuses the deploy once it is gone, and restores what was carried', { timeout: 600_000 }, async () => {
    // ── 1. The deploy records the stack, the file among it ─────────────────
    const first = await composeBuilder.buildAndRun(mkCtx() as never);
    const before = await identity(first.runtimeId);
    expect(await read(first.runtimeId, 1)).toBe(content);
    const record = first.composeRelease!;
    expect(Object.keys(record.files ?? {}).sort()).toEqual(['secrets/cert']);
    const carried = record.files!['secrets/cert']!;
    expect(Buffer.from(carried.content, 'base64').toString()).toBe(content);
    expect(carried).toMatchObject({ path: cert, mode: expect.any(Number), uid: expect.any(Number), gid: expect.any(Number) });
    // The deploy read the file through the daemon: the helper ran and went away. Its one image came from a registry,
    // so the record carries that image's digest beside its ID.
    expect(lines).toContain('Recorded the resolved Compose release, container image IDs and the registry digests of 1 image(s)');
    expect((await capture('docker', ['ps', '-aq', '--filter', 'ancestor=alpine:3.21'])).trim()).toBe('');

    // ── 2. The file gone: an ordinary deploy is refused, the stack is not ──
    // Touched is said by the container's identity (its id, its start time),
    // not by what it reads: on Docker Desktop for Windows (29.10.1) the mounted
    // file is gone from the running container the moment the host file is
    // deleted — before any deploy. The record is what survives that.
    unlinkSync(cert);
    await expect(composeBuilder.buildAndRun(mkCtx() as never)).rejects.toThrow('Deploy refused before the running stack was touched: service web reads the secret cert');
    expect(await identity(first.runtimeId)).toBe(before);
    // A folder in the file's place — what Docker makes of a missing one — is refused too.
    rmSync(cert, { recursive: true, force: true });
    mkdirSync(cert);
    await expect(composeBuilder.buildAndRun(mkCtx() as never)).rejects.toThrow('Deploy refused before the running stack was touched');
    expect(await identity(first.runtimeId)).toBe(before);
    rmSync(cert, { recursive: true, force: true });
    expect(lines.join('\n')).not.toContain(workDir);

    // ── 3. The restore puts the carried bytes where the service reads them ──
    // The model a restore runs names no file of the host.
    const restored = parseComposeRelease(JSON.stringify(record));
    expect(JSON.parse(renderComposeRelease(restored))).not.toHaveProperty('secrets');
    writeFileSync(composeFile, renderComposeRelease(restored));
    const back = await composeBuilder.buildAndRun(mkCtx({ restoreComposeRelease: restored }) as never);
    expect(await read(back.runtimeId, 3)).toBe(content);
    // The file has the owner and mode the deploy found, and nothing was written on the host.
    const owner = (await capture('docker', ['exec', back.runtimeId, 'stat', '-c', '%a %u %g', '/run/secrets/cert'])).trim();
    expect(owner).toBe(`${carried.mode.toString(8)} ${carried.uid} ${carried.gid}`);
    expect(readdirSync(workDir).some((name) => name.startsWith('.ninedeploy'))).toBe(false);
    expect(lines).toContain('Put 1 carried file(s) of the recorded release into their containers');
    expect(lines.join('\n')).not.toContain(content.trim());
    expect((await capture('docker', ['ps', '-aq', '--filter', 'ancestor=alpine:3.21'])).trim()).toBe('');
  });

  it('finds, carries and puts back a file this process has no path of its own to: one made on the daemon\'s side', { timeout: 600_000 }, async () => {
    // The panel may run in a container with no path to the host (its /data is a named volume there): a file made
    // on the daemon's side, with an owner and a mode of its own, is found, carried and put back all the same.
    const stamp = `${Date.now().toString(36)}`;
    const slug = `itest-away-${stamp}`;
    const project = `ndcmp-${slug}`;
    const name = `nd-itest-${stamp}`;
    const file = `/var/tmp/${name}/cert.pem`;
    const secret = `made on the daemon's side at ${new Date().toISOString()}\n`;
    /** A word on the daemon's side of things, with the secret on the helper's stdin: never in a command. */
    const onDaemon = (script: string) =>
      run(
        'docker',
        ['run', '--rm', '-i', '--pull', 'never', '--network', 'none', '--mount', '"source=/var/tmp",type=bind,target=/w', '--entrypoint', 'sh', HELPER_IMAGE, '-c', script],
        { timeoutMs: 120_000 },
        swallow,
        Buffer.from(secret),
      );
    await onDaemon(`mkdir /w/${name} && cat > /w/${name}/cert.pem && chown 1000:1010 /w/${name}/cert.pem && chmod 600 /w/${name}/cert.pem`);

    const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-itest-away-'));
    const composeFile = path.join(workDir, 'docker-compose.yml');
    const body = `services:\n  web:\n    image: alpine:3.20\n    command: ["sleep", "600"]\n    secrets: [cert]\nsecrets:\n  cert:\n    file: ${JSON.stringify(file)}\n`;
    writeFileSync(composeFile, body);
    const lines: string[] = [];
    const mkCtx = (over: Record<string, unknown> = {}) => ({
      deploymentId: 1,
      service: { id: 8, slug, composeService: 'web', composeContent: body, port: null, healthPath: '/' },
      buildConfig: { dockerfilePath: 'docker-compose.yml' },
      workDir,
      commitSha: 'abcdef1',
      env: {},
      volumeAttachments: [],
      log: (line: string): void => lines.push(line),
      ...over,
    });
    const read = (container: string, at: string): Promise<string> =>
      capture('docker', ['exec', container, 'cat', '/run/secrets/cert']).then(
        (v) => v,
        (err: unknown) => {
          throw new Error(`${at}: ${(err as Error).message}`);
        },
      );
    const identity = (container: string): Promise<string> => capture('docker', ['inspect', container, '--format', '{{.Id}} {{.State.StartedAt}}']);
    try {
      const first = await composeBuilder.buildAndRun(mkCtx() as never);
      expect(await read(first.runtimeId, 'the first deploy')).toBe(secret);
      const record = first.composeRelease!;
      expect(record.files!['secrets/cert']).toMatchObject({ path: file, mode: 0o600, uid: 1000, gid: 1010 });
      expect(Buffer.from(record.files!['secrets/cert']!.content, 'base64').toString()).toBe(secret);

      // Gone on the daemon's side: refused, and the running container is the same one.
      const before = await identity(first.runtimeId);
      await onDaemon(`rm /w/${name}/cert.pem`);
      await expect(composeBuilder.buildAndRun(mkCtx() as never)).rejects.toThrow('Deploy refused before the running stack was touched: service web reads the secret cert');
      expect(await identity(first.runtimeId)).toBe(before);

      // The restore: the bytes where the service reads them, with the owner and the mode the deploy found.
      writeFileSync(composeFile, renderComposeRelease(parseComposeRelease(JSON.stringify(record))));
      const back = await composeBuilder.buildAndRun(mkCtx({ restoreComposeRelease: parseComposeRelease(JSON.stringify(record)) }) as never);
      expect(await read(back.runtimeId, 'the restore')).toBe(secret);
      expect((await capture('docker', ['exec', back.runtimeId, 'stat', '-c', '%a %u %g', '/run/secrets/cert'])).trim()).toBe('600 1000 1010');
      expect(lines.join('\n')).not.toContain(secret.trim());
    } finally {
      writeFileSync(composeFile, body);
      await run('docker', ['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], {}, swallow).catch(swallow);
      await onDaemon(`rm -rf /w/${name}`).catch(swallow);
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('carries a config the same way, to the place a container reads it by default', { timeout: 600_000 }, async () => {
    // A `configs` entry with a file is carried like a secret; where no target is written, a config goes to
    // `/<name>` (measured on Compose 5.8.1). The gate names it as a config.
    const slug = `itest-config-${Date.now().toString(36)}`;
    const project = `ndcmp-${slug}`;
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-itest-config-'));
    const composeFile = path.join(workDir, 'docker-compose.yml');
    const conf = path.join(workDir, 'nginx.conf');
    const content = `server { listen 80; } # carried at ${new Date().toISOString()}\n`;
    writeFileSync(conf, content);
    const body = `services:\n  web:\n    image: alpine:3.20\n    command: ["sleep", "600"]\n    configs: [nginxconf]\nconfigs:\n  nginxconf:\n    file: ${JSON.stringify(conf)}\n`;
    writeFileSync(composeFile, body);
    const lines: string[] = [];
    const mkCtx = (over: Record<string, unknown> = {}) => ({
      deploymentId: 1,
      service: { id: 9, slug, composeService: 'web', composeContent: body, port: null, healthPath: '/' },
      buildConfig: { dockerfilePath: 'docker-compose.yml' },
      workDir,
      commitSha: 'abcdef1',
      env: {},
      volumeAttachments: [],
      log: (line: string): void => lines.push(line),
      ...over,
    });
    const read = (container: string, step: number): Promise<string> =>
      capture('docker', ['exec', container, 'cat', '/nginxconf']).then(
        (v) => v,
        (err: unknown) => {
          throw new Error(`step ${step}: ${(err as Error).message}`);
        },
      );
    const identity = (container: string): Promise<string> => capture('docker', ['inspect', container, '--format', '{{.Id}} {{.State.StartedAt}}']);
    try {
      // ── 1. The deploy records the stack, the config among it ──────────────
      const first = await composeBuilder.buildAndRun(mkCtx() as never);
      const before = await identity(first.runtimeId);
      expect(await read(first.runtimeId, 1)).toBe(content);
      const record = first.composeRelease!;
      expect(Object.keys(record.files ?? {})).toEqual(['configs/nginxconf']);
      expect(Buffer.from(record.files!['configs/nginxconf']!.content, 'base64').toString()).toBe(content);

      // ── 2. The file gone: refused before the running stack is touched ─────
      unlinkSync(conf);
      await expect(composeBuilder.buildAndRun(mkCtx() as never)).rejects.toThrow('Deploy refused before the running stack was touched: service web reads the config nginxconf');
      expect(await identity(first.runtimeId)).toBe(before);
      // What the path is now. The look itself makes nothing on Linux; on Docker Desktop for Windows a bind of a
      // source that is not there makes an empty folder first (measured on 29.10.1), and the refusal left that.
      // The restore must leave the path as it is.
      const state = () => {
        const stat = lstatSync(conf, { throwIfNoEntry: false });
        return stat && { folder: stat.isDirectory(), file: stat.isFile(), mtime: stat.mtimeMs };
      };
      const gone = state();

      // ── 3. The restore puts the carried bytes where the service reads them ─
      const restored = parseComposeRelease(JSON.stringify(record));
      writeFileSync(composeFile, renderComposeRelease(restored));
      const back = await composeBuilder.buildAndRun(mkCtx({ restoreComposeRelease: restored }) as never);
      expect(await read(back.runtimeId, 3)).toBe(content);
      expect(lines).toContain('Put 1 carried file(s) of the recorded release into their containers');
      // Nothing was written on the host: the path is as the deletion left it.
      expect(state()).toEqual(gone);
    } finally {
      writeFileSync(composeFile, body);
      await run('docker', ['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], {}, swallow).catch(swallow);
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
