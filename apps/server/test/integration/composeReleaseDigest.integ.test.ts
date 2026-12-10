/**
 * Integration test (real Docker daemons): a recorded Compose release is
 * restored on a daemon that has never seen its image (N14).
 *
 *   1. a stack deploys through the real builder on this daemon, and its record
 *      carries the repository digest of the image it pulled;
 *   2. a clean daemon — a disposable one in Docker, with the other image store
 *      than this daemon's — says the image will be pulled, pulls it by that
 *      digest and gives it another local ID (measured on December 10, 2026: an
 *      ID is not the same on every image store), which the restore's own copy
 *      of the record then names, so cleanup keeps it;
 *   3. the real builder brings the recorded stack up on the clean daemon with
 *      the ID the pull gave there, and the container runs that image.
 *
 * The clean daemon is reached over DOCKER_HOST, with the image's own switch
 * keeping it plain TCP. Gated on RUN_INTEGRATION=1 + `docker compose` being
 * available. Not part of coverage runs.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { createDb, deployments, services, users, type DB } from '@ninedeploy/db';
import { composeBuilder } from '../../src/engine/builders/compose.js';
import { parseComposeRelease, renderComposeRelease, type ComposeRelease } from '../../src/lib/composeRelease.js';
import { pullRecordedImages } from '../../src/lib/composeReleaseImages.js';
import { checkReleaseImages, readReleaseRecord, settleRestoreImages, storeReleaseRecord } from '../../src/lib/releaseRecords.js';
import { retainedReleaseImageIds } from '../../src/lib/releaseImageRetention.js';
import { capture, run, sleep } from '../../src/lib/exec.js';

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

type Store = 'containerd' | 'classic';
/** The image store a daemon keeps, as `docker info` says of it. */
const storeOf = async (host?: string): Promise<Store> =>
  /containerd\.snapshotter/.test(await capture('docker', [...(host ? ['-H', `tcp://${host}`] : []), 'info', '--format', '{{range .DriverStatus}}{{index . 0}}={{index . 1}} {{end}}'])) ? 'containerd' : 'classic';

describe.skipIf(!ENABLED || !COMPOSE_OK)('a recorded Compose release is restored on a daemon that has never seen its image (real Docker daemons)', () => {
  const stamp = Date.now().toString(36);
  const slug = `itest-digest-${stamp}`;
  const project = `ndcmp-${slug}`;
  const daemon = `nd-itest-dind-${stamp}`;
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'nd-itest-digest-'));
  const composeFile = path.join(workDir, 'docker-compose.yml');
  const body = 'services:\n  web:\n    image: alpine:3.20\n    command: ["sleep", "600"]\n';
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  const swallow = (): void => undefined;
  let host = '';
  let ownStore: Store = 'classic';
  const hadDockerHost = process.env.DOCKER_HOST;
  const mkCtx = (over: Record<string, unknown> = {}) => ({
    deploymentId: 1,
    service: { id: 11, slug, composeService: 'web', composeContent: body, port: null, healthPath: '/' },
    buildConfig: { dockerfilePath: 'docker-compose.yml' },
    workDir,
    commitSha: 'abcdef1',
    env: {},
    volumeAttachments: [],
    log,
    ...over,
  });
  const imageOf = (record: ComposeRelease): string => (record.model.services as Record<string, { image: string }>).web!.image;
  const digestPart = (reference: string): string => reference.slice(reference.indexOf('@'));

  beforeAll(async () => {
    writeFileSync(composeFile, body);
    // A clean daemon with the other image store than this one's: an image's local ID is not the same on both,
    // which is what a restore by digest has to bridge. With a `--host` of its own the image turns TLS on, so it
    // is given none and its switch is left empty.
    ownStore = await storeOf();
    await run(
      'docker',
      ['run', '-d', '--privileged', '-e', 'DOCKER_TLS_CERTDIR=', '-p', '127.0.0.1::2375', '--name', daemon, 'docker:27-dind', ...(ownStore === 'containerd' ? [] : ['--feature', 'containerd-snapshotter'])],
      { timeoutMs: 300_000 },
      swallow,
    );
    for (let i = 0; i < 60; i++) {
      if ((await capture('docker', ['exec', daemon, 'docker', 'version', '--format', '{{.Server.Version}}']).catch(() => '')) !== '') break;
      await sleep(1500);
      if (i === 59) throw new Error('the clean daemon did not answer');
    }
    host = (await capture('docker', ['port', daemon, '2375/tcp'])).trim().split('\n')[0]!;
  });

  afterAll(async () => {
    if (hadDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = hadDockerHost;
    writeFileSync(composeFile, body);
    await run('docker', ['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], {}, swallow).catch(swallow);
    await run('docker', ['rm', '-f', '-v', daemon], {}, swallow).catch(swallow);
    rmSync(workDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('records the digest, and restores on the clean daemon by pulling the image and running the ID the pull gives there', { timeout: 600_000 }, async () => {
    // ── 1. The deploy records the stack and the digest of its image ──────────
    const first = await composeBuilder.buildAndRun(mkCtx() as never);
    const record = first.composeRelease!;
    const recorded = imageOf(record);
    expect(Object.keys(record.images ?? {})).toEqual([recorded]);
    const digests = record.images![recorded]!;
    expect(digests.length).toBeGreaterThan(0);
    expect(digests.length).toBeLessThanOrEqual(8);
    expect(digests[0]).toMatch(/^(?:[a-z0-9.-]+(?::[0-9]+)?\/)?alpine@sha256:[a-f0-9]{64}$/);
    expect(lines).toContain('Recorded the resolved Compose release, container image IDs and the registry digests of 1 image(s)');
    // They are the ones the daemon gives the image that ran.
    const here: unknown = JSON.parse(await capture('docker', ['image', 'inspect', recorded, '--format', '{{json .RepoDigests}}']));
    expect(Array.isArray(here) && digests.every((digest) => (here as string[]).includes(digest))).toBe(true);
    // The stack on this daemon is not needed any more.
    writeFileSync(composeFile, body);
    await run('docker', ['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans'], {}, swallow);

    // ── 2. On a daemon that has never seen the image ─────────────────────────
    expect(await storeOf(host)).not.toBe(ownStore);
    process.env.DOCKER_HOST = `tcp://${host}`;
    expect((await capture('docker', ['image', 'ls', '-q'])).trim()).toBe('');
    const readiness = await checkReleaseImages(record);
    expect(readiness).toMatchObject({ available: true, imageAvailability: 'pull', missingImageCount: 1 });
    expect(readiness.reason).toBe(
      'Restores the recorded Compose configuration, environment and images: 1 recorded image(s) are not on this host and will be pulled by their registry digest before the stack is touched. Volume data is not restored.',
    );
    // A record made before digests were carried is refused there, before anything is pulled.
    const { images: _images, ...older } = record;
    const bare = parseComposeRelease(JSON.stringify(older));
    expect(await checkReleaseImages(bare)).toMatchObject({ available: false, imageAvailability: 'missing', missingImageCount: 1 });
    await expect(pullRecordedImages(bare, log)).rejects.toThrow(
      'A recorded Compose image (service web) is not on this host and the record has no digest to pull: the stack built it here or kept it without a pull. The running stack was not changed.',
    );
    expect((await capture('docker', ['image', 'ls', '-q'])).trim()).toBe('');

    // The pull, the ID it gives there, and the restore's own copy of the record naming it.
    vi.stubEnv('NINEDEPLOY_MASTER_KEY', 'c'.repeat(64));
    vi.stubEnv('NINEDEPLOY_MASTER_KEYS', '');
    const created = createDb({ url: 'file::memory:' });
    const db = created.db as unknown as DB;
    await created.ready;
    await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)) });
    const [owner] = (await db.insert(users).values({ email: 'digest@example.test', name: 'Operator', passwordHash: 'unused', isInstanceOperator: true }).returning({ id: users.id })).map((row) => row.id);
    const [serviceId] = (await db.insert(services).values({ name: 'Stack', slug, type: 'compose', ownerUserId: owner, composeContent: body, composeService: 'web' }).returning({ id: services.id })).map((row) => row.id);
    const [deploymentId] = (await db.insert(deployments).values({ serviceId, status: 'building' }).returning({ id: deployments.id })).map((row) => row.id);
    await storeReleaseRecord(db, deploymentId, record);
    const settled = await settleRestoreImages(db, deploymentId, record, log);
    const local = imageOf(settled);
    expect(local).not.toBe(recorded);
    expect(local).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(settled.images).toEqual({ [local]: digests });
    expect(await readReleaseRecord(db, deploymentId)).toEqual(settled);
    expect((await retainedReleaseImageIds(db)).has(local)).toBe(true);
    expect(lines).toContain(`Pulling the recorded Compose image ${digests[0]} of service web (can take minutes on slow links)`);
    // The image there carries the recorded digest, and the record that names it is at rest on that daemon.
    const there = JSON.parse(await capture('docker', ['image', 'inspect', local, '--format', '{{json .RepoDigests}}'])) as string[];
    expect(there.some((digest) => digestPart(digest) === digestPart(digests[0]!))).toBe(true);
    expect(await checkReleaseImages(record)).toMatchObject({ imageAvailability: 'pull', missingImageCount: 1 });
    expect(await checkReleaseImages(settled)).toMatchObject({ imageAvailability: 'present', missingImageCount: 0 });
    created.client?.close();

    // ── 3. The real builder restores with the ID the pull gave there ──────────
    writeFileSync(composeFile, renderComposeRelease(settled));
    const back = await composeBuilder.buildAndRun(mkCtx({ restoreComposeRelease: settled }) as never);
    expect((await capture('docker', ['inspect', back.runtimeId, '--format', '{{.Image}} {{.State.Running}}'])).trim()).toBe(`${local} true`);
    expect(lines).toContain('Restoring the recorded Compose model and the local image IDs it names here; no rebuild');
  });
});
