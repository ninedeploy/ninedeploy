import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createComposeRelease, parseComposeRelease, type ComposeRelease } from '../../src/lib/composeRelease.js';
import { digestlessRecordedImages, localImageIds, missingRecordedImages, pullRecordedImages, recordedImageIds } from '../../src/lib/composeReleaseImages.js';

const docker = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('../../src/lib/exec.js', async (original) => ({ ...await original<typeof import('../../src/lib/exec.js')>(), capture: docker.capture }));

const image = `sha256:${'a'.repeat(64)}`;
const other = `sha256:${'b'.repeat(64)}`;
const own = `sha256:${'c'.repeat(64)}`;
const here = `sha256:${'d'.repeat(64)}`;
const elsewhere = `sha256:${'e'.repeat(64)}`;
const first = 'registry.example.com/team/app@sha256:1111111111111111111111111111111111111111111111111111111111111111';
const second = 'mirror.example/team/app@sha256:2222222222222222222222222222222222222222222222222222222222222222';
const database = 'example@sha256:3333333333333333333333333333333333333333333333333333333333333333';
const identity = { serviceId: 1, slug: 'stack', composeService: 'web', runtimeId: 'ndcmp-stack-web-1', port: 80, healthPath: '/' };
const noFiles = async () => null;

/** A record as a capture makes it: two services on one image that came from a registry, a database on another, and a job on an image built here. */
const record = async (): Promise<ComposeRelease> => {
  const made = await createComposeRelease(
    identity,
    JSON.stringify({ services: { web: { image: 'team/app:1' }, api: { image: 'team/app:1' }, db: { image: 'example:db' }, job: { image: 'example:job', build: { context: '/repo' } } } }),
    { web: image, api: image, db: other, job: own },
    noFiles,
    async () => ({ [image]: [first, second], [other]: [database] }),
  );
  return parseComposeRelease(JSON.stringify(made));
};
const imageOf = (of: ComposeRelease, service: string): string => (of.model.services as Record<string, { image: string }>)[service]!.image;
/** What the daemon answers: the images it has, which pulls fail, and the ID and digests a pull gives. */
const daemon = (has: string[], pulled: Record<string, string> = {}, failing: string[] = []) =>
  async (_cmd: string, raw: unknown): Promise<string> => {
    const args = raw as string[];
    if (args[0] === 'image' && args[1] === 'ls') return `${has.join('\n')}\n`;
    if (args[0] === 'pull') {
      if (failing.includes(args[2]!)) throw new Error('`docker pull` exited 1: Get "https://private-registry.example:5000/v2/": dial tcp 10.0.0.9:5000: connection refused');
      return `docker.io/library/${args[2]}\n`;
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const ref = args[2]!;
      const id = pulled[ref];
      return id ? `${id} ${JSON.stringify([ref])}\n` : '';
    }
    throw new Error(`the daemon was asked what nothing declared: ${args.join(' ')}`);
  };

describe('the images of a recorded Compose release on the daemon that restores it (N14)', () => {
  // In braces: a hook that returned the mock would hand Vitest a cleanup function, and it would call the mock after every test.
  beforeEach(() => { docker.capture.mockReset(); });

  it('names each image once, and the ones no digest can bring back', async () => {
    const saved = await record();
    expect(recordedImageIds(saved)).toEqual([image, other, own]);
    expect(digestlessRecordedImages(saved)).toEqual([own]);
    expect(missingRecordedImages(saved, new Set([image]))).toEqual({ missing: [other, own], unpullable: [own] });
    expect(missingRecordedImages(saved, new Set([image, other, own]))).toEqual({ missing: [], unpullable: [] });
  });

  it('lists what the daemon has, untagged images among them, and nothing when it cannot be asked', async () => {
    docker.capture.mockResolvedValueOnce(`\n${here}\n${image}\n`);
    expect(await localImageIds()).toEqual(new Set([here, image]));
    expect(docker.capture).toHaveBeenCalledWith('docker', ['image', 'ls', '--all', '--quiet', '--no-trunc'], { timeoutMs: 10_000, maxOutputBytes: 8 * 1024 * 1024 });
    docker.capture.mockRejectedValueOnce(new Error('daemon unavailable tcp://private-host:2375'));
    expect(await localImageIds()).toBeNull();
  });

  it('asks for nothing when every image is here', async () => {
    const saved = await record();
    docker.capture.mockImplementation(daemon([image, other, own]));
    const log = vi.fn();
    expect(await pullRecordedImages(saved, log)).toBe(saved);
    expect(docker.capture).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it('pulls a missing image by its digest, reads the ID the pull gave on this daemon, and names that in the record', async () => {
    const saved = await record();
    // The database's image is not here; the pull gives it another local ID than the record's.
    docker.capture.mockImplementation(daemon([image, own], { [database]: elsewhere }));
    const log = vi.fn();
    const settled = await pullRecordedImages(saved, log);
    expect(settled).not.toBe(saved);
    expect(imageOf(settled, 'db')).toBe(elsewhere);
    expect(imageOf(settled, 'web')).toBe(image);
    expect(imageOf(settled, 'job')).toBe(own);
    expect(settled.images).toEqual({ [image]: [first, second], [elsewhere]: [database] });
    expect(parseComposeRelease(JSON.stringify(settled))).toEqual(settled);
    // The record it came from is not touched.
    expect(imageOf(saved, 'db')).toBe(other);
    // One pull, by the digest the record carries; the ID read back through the same digest.
    const commands = docker.capture.mock.calls.map((call) => (call[1] as string[]).slice(0, 3));
    expect(commands).toEqual([['image', 'ls', '--all'], ['pull', '--quiet', database], ['image', 'inspect', database]]);
    expect(docker.capture.mock.calls[1]![2]).toMatchObject({ timeoutMs: 15 * 60 * 1000, heartbeatMs: 20_000, heartbeatLabel: 'Pulling the recorded Compose image of service db by its digest', onProgress: log });
    expect(log).toHaveBeenCalledWith(`Pulling the recorded Compose image ${database} of service db (can take minutes on slow links)`);
  });

  it('tries the next digest of an image when the first does not pull, and says what it was asked by neither', async () => {
    const saved = await record();
    docker.capture.mockImplementation(daemon([other, own], { [second]: here }, [first]));
    const log = vi.fn();
    const settled = await pullRecordedImages(saved, log);
    expect([imageOf(settled, 'web'), imageOf(settled, 'api')]).toEqual([here, here]);
    expect(settled.images).toEqual({ [here]: [first, second], [other]: [database] });
    const pulls = docker.capture.mock.calls.filter((call) => (call[1] as string[])[0] === 'pull').map((call) => (call[1] as string[])[2]);
    expect(pulls).toEqual([first, second]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-registry');
  });

  it('refuses, before anything is stopped, when an image has no digest to pull, when none of its digests pulls, when the pull does not give the digest asked for, or when the daemon cannot be asked', async () => {
    const saved = await record();
    const log = vi.fn();
    const refusal = async (answers: ReturnType<typeof daemon>): Promise<Error> => {
      docker.capture.mockImplementation(answers);
      try {
        await pullRecordedImages(saved, log);
      } catch (err) {
        return err as Error;
      }
      throw new Error('the restore went on');
    };
    const pulls = () => docker.capture.mock.calls.filter((call) => (call[1] as string[])[0] === 'pull').length;

    // An image built here: nothing is pulled at all, though another missing image has a digest.
    const built = await refusal(daemon([image], {}, []));
    expect(built.message).toBe('A recorded Compose image (service job) is not on this host and the record has no digest to pull: the stack built it here or kept it without a pull. The running stack was not changed.');
    expect(pulls()).toBe(0);

    // Neither digest of an image pulls: the services are named, and the registry's words are kept from the log.
    log.mockClear();
    const none = await refusal(daemon([other, own], {}, [first, second]));
    expect(none.message).toBe('A recorded Compose image (service api, web) could not be pulled by its digest: its registry may be unreachable, it may need a login this host does not have, or it may no longer be there. The running stack was not changed.');
    expect(pulls()).toBe(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('connection refused');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-registry');

    // A pull that does not give the digest asked for is not a pull of the recorded image.
    const otherDigest = 'mirror.example/team/app@sha256:4444444444444444444444444444444444444444444444444444444444444444';
    const notIt = await refusal(daemon([other, own], { [first]: `${here} ${JSON.stringify([otherDigest])}`, [second]: `${here} []` }));
    expect(notIt.message).toBe(none.message);

    // The daemon cannot be asked.
    docker.capture.mockRejectedValue(new Error('daemon unavailable tcp://private-host:2375'));
    await expect(pullRecordedImages(saved, log)).rejects.toThrow('Recorded Compose images could not be listed on this host. The running stack was not changed.');
  });

  // The pull itself succeeds every time here; what the daemon then says of the image is read strictly, and it is
  // no image of the record unless it is an image ID that carries the digest that was asked for.
  it.each([
    ['an ID that is not an image ID', `team/app@sha256:1111 ${JSON.stringify([first])}`],
    ['digests that are not a list', `${here} "sha256:1111"`],
    ['a list without the digest asked for', `${here} ${JSON.stringify(['mirror.example/team/app@sha256:4444444444444444444444444444444444444444444444444444444444444444'])}`],
    ['an empty list', `${here} []`],
  ])('reads a pull as no image of the record when the daemon says %s', async (_name, answer) => {
    const saved = await record();
    docker.capture.mockImplementation(async (_cmd: string, raw: unknown): Promise<string> => {
      const args = raw as string[];
      if (args[0] === 'image' && args[1] === 'ls') return `${other}\n${own}\n`;
      if (args[0] === 'pull') return '';
      if (args[0] === 'image' && args[1] === 'inspect') return `${answer}\n`;
      throw new Error(`the daemon was asked what nothing declared: ${args.join(' ')}`);
    });
    await expect(pullRecordedImages(saved, vi.fn())).rejects.toThrow('A recorded Compose image (service api, web) could not be pulled by its digest: its registry may be unreachable, it may need a login this host does not have, or it may no longer be there. The running stack was not changed.');
    // Both digests were pulled, and each pull's image read, before the restore was refused.
    expect(docker.capture.mock.calls.filter((call) => (call[1] as string[])[0] === 'pull').map((call) => (call[1] as string[])[2])).toEqual([first, second]);
    expect(docker.capture.mock.calls.filter((call) => (call[1] as string[])[1] === 'inspect').map((call) => (call[1] as string[])[2])).toEqual([first, second]);
  });

  it('passes over a digest whose pull gives another image, to the next digest of the same image', async () => {
    const saved = await record();
    // The first digest pulls an image that carries something else; the second gives the recorded one, under another local ID.
    docker.capture.mockImplementation(async (_cmd: string, raw: unknown): Promise<string> => {
      const args = raw as string[];
      if (args[0] === 'image' && args[1] === 'ls') return `${other}\n${own}\n`;
      if (args[0] === 'pull') return '';
      if (args[0] === 'image' && args[1] === 'inspect') return args[2] === first ? `${here} ${JSON.stringify(['mirror.example/team/app@sha256:4444444444444444444444444444444444444444444444444444444444444444'])}\n` : `${elsewhere} ${JSON.stringify([second])}\n`;
      throw new Error(`the daemon was asked what nothing declared: ${args.join(' ')}`);
    });
    const settled = await pullRecordedImages(saved, vi.fn());
    expect([imageOf(settled, 'web'), imageOf(settled, 'api')]).toEqual([elsewhere, elsewhere]);
    expect(settled.images).toEqual({ [elsewhere]: [first, second], [other]: [database] });
    expect(parseComposeRelease(JSON.stringify(settled))).toEqual(settled);
  });

  it('leaves the record as it is when the pull gives the ID the record already names', async () => {
    const saved = await record();
    docker.capture.mockImplementation(daemon([image, own], { [database]: other }));
    expect(await pullRecordedImages(saved, vi.fn())).toBe(saved);
  });
});
