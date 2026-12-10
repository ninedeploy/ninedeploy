import { capture } from './exec.js';
import { IMAGE_ID, composeReleaseWithImages, type ComposeRelease } from './composeRelease.js';

/**
 * The images of a recorded Compose release on the daemon that restores it.
 *
 * Measured on December 10, 2026 — Docker 29.10.1 with the containerd image store, and 27.5.1 in a clean daemon
 * with the classic store and with the containerd one: a local image ID is not the same on every image store. A
 * release recorded on the first names `sha256:65645c7b…` for nginx:1.27-alpine; the same digest pulled on the
 * second gives `sha256:6769dc3a…`, and `up` with the recorded ID is refused there ("No such image"). The
 * `RepoDigests` are the same on all three. So a restore pulls by digest, reads the ID the pull gave on this
 * daemon, and runs that.
 */

/** A cold pull of a 20 MB image took 4 to 5 seconds on a clean daemon; a registry that does not answer gives up by itself within 42. */
const PULL_TIMEOUT_MS = 15 * 60 * 1000;

/** Every local image ID the model's services name, once each. */
export function recordedImageIds(record: ComposeRelease): string[] {
  return [...new Set(Object.values(record.model.services as Record<string, { image: string }>).map((service) => service.image))];
}

/**
 * Every image ID on this daemon, untagged ones included: a recorded release runs images a tag may have left.
 * Null when the daemon could not be asked — which is not evidence that an image is missing.
 */
export async function localImageIds(): Promise<Set<string> | null> {
  try {
    const output = await capture('docker', ['image', 'ls', '--all', '--quiet', '--no-trunc'], { timeoutMs: 10_000, maxOutputBytes: 8 * 1024 * 1024 });
    return new Set(output.trim().split(/\s+/));
  } catch {
    return null;
  }
}

/** The recorded images no digest of the record can bring back: they restore on their own host only. */
export function digestlessRecordedImages(record: ComposeRelease): string[] {
  return recordedImageIds(record).filter((id) => !record.images?.[id]?.length);
}

/** The recorded images this daemon does not have, and those of them that no digest of the record can bring back. */
export function missingRecordedImages(record: ComposeRelease, present: ReadonlySet<string>): { missing: string[]; unpullable: string[] } {
  const missing = recordedImageIds(record).filter((id) => !present.has(id));
  const digestless = new Set(digestlessRecordedImages(record));
  return { missing, unpullable: missing.filter((id) => digestless.has(id)) };
}

const serviceNames = (record: ComposeRelease, ids: string[]): string =>
  [...new Set(Object.entries(record.model.services as Record<string, { image: string }>).filter(([, service]) => ids.includes(service.image)).map(([name]) => name))].sort().join(', ');

/**
 * The image a pull gave on this daemon — its local ID when the image carries the digest that was asked for, null
 * when it does not or cannot be read.
 */
async function pulledImageId(ref: string): Promise<string | null> {
  const digest = ref.slice(ref.lastIndexOf('@'));
  try {
    const output = (await capture('docker', ['image', 'inspect', ref, '--format', '{{.Id}} {{json .RepoDigests}}'], { timeoutMs: 30_000 })).trim();
    const at = output.indexOf(' ');
    const id = output.slice(0, at);
    const reported: unknown = JSON.parse(output.slice(at + 1));
    return IMAGE_ID.test(id) && Array.isArray(reported) && reported.some((entry) => typeof entry === 'string' && entry.slice(entry.lastIndexOf('@')) === digest) ? id : null;
  } catch {
    return null;
  }
}

/**
 * What a restore runs on this daemon: every image the record names, one this daemon lacks pulled by its recorded
 * digest, and the record naming the image the pull gave here. Throws, before anything is stopped, when the daemon
 * cannot be asked, when an image has no digest to pull, or when none of an image's digests pulls. A reason names
 * the services, never what a registry, a login or a command said.
 */
export async function pullRecordedImages(record: ComposeRelease, log: (line: string) => void): Promise<ComposeRelease> {
  const present = await localImageIds();
  if (!present) throw new Error('Recorded Compose images could not be listed on this host. The running stack was not changed.');
  const { missing, unpullable } = missingRecordedImages(record, present);
  if (unpullable.length > 0) {
    throw new Error(
      `A recorded Compose image (service ${serviceNames(record, unpullable)}) is not on this host and the record has no digest to pull: the stack built it here or kept it without a pull. The running stack was not changed.`,
    );
  }
  const local = new Map<string, string>();
  for (const id of missing) {
    const services = serviceNames(record, [id]);
    let here: string | null = null;
    for (const ref of record.images![id]!) {
      log(`Pulling the recorded Compose image ${ref} of service ${services} (can take minutes on slow links)`);
      try {
        await capture('docker', ['pull', '--quiet', ref], { timeoutMs: PULL_TIMEOUT_MS, heartbeatMs: 20_000, heartbeatLabel: `Pulling the recorded Compose image of service ${services} by its digest`, onProgress: log });
      } catch {
        continue; // the next digest of the same image
      }
      here = await pulledImageId(ref);
      if (here) break;
    }
    if (!here) {
      throw new Error(
        `A recorded Compose image (service ${services}) could not be pulled by its digest: its registry may be unreachable, it may need a login this host does not have, or it may no longer be there. The running stack was not changed.`,
      );
    }
    local.set(id, here);
  }
  return composeReleaseWithImages(record, local);
}
