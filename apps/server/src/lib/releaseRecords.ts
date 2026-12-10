import { eq } from 'drizzle-orm';
import { deploymentReleaseRecords, type DB } from '@ninedeploy/db';
import { decrypt, encrypt } from './crypto.js';
import { parseComposeRelease, type ComposeRelease } from './composeRelease.js';
import { digestlessRecordedImages, localImageIds, missingRecordedImages, pullRecordedImages } from './composeReleaseImages.js';
import { withReleaseImageLock } from './releaseImageRetention.js';

/** Point-in-time check only. The worker settles the images, and the builder checks again, before changing the stack. */
export async function checkReleaseImages(record: ComposeRelease) {
  const present = await localImageIds();
  if (!present) {
    // A daemon/CLI failure is not evidence that an image was deleted. Never
    // return subprocess errors, which can include host connection details.
    return { available: false, imageAvailability: 'unknown' as const, missingImageCount: null, reason: 'Local image availability could not be checked. Retry when Docker is reachable. The running stack was not changed.' };
  }
  const digestless = digestlessRecordedImages(record).length;
  const { missing, unpullable } = missingRecordedImages(record, present);
  if (unpullable.length > 0) {
    return {
      available: false,
      imageAvailability: 'missing' as const,
      missingImageCount: missing.length,
      reason: `${unpullable.length} recorded image(s) are missing from this host with no registry digest to pull: their stack built them here or kept them without a pull. The running stack was not changed.`,
    };
  }
  if (missing.length > 0) {
    return {
      available: true,
      imageAvailability: 'pull' as const,
      missingImageCount: missing.length,
      reason: `Restores the recorded Compose configuration, environment and images: ${missing.length} recorded image(s) are not on this host and will be pulled by their registry digest before the stack is touched.${digestless > 0 ? ` ${digestless} recorded image(s) have no registry digest and restore on this host only.` : ''} Volume data is not restored.`,
    };
  }
  return {
    available: true,
    imageAvailability: 'present' as const,
    missingImageCount: 0,
    reason: `Restores the recorded Compose configuration, environment and local image IDs.${digestless > 0 ? ` ${digestless} recorded image(s) have no registry digest: this release restores on this host only.` : ''} Volume data is not restored.`,
  };
}

export async function readReleaseRecord(db: DB, deploymentId: number): Promise<ComposeRelease | null> {
  const row = await db.query.deploymentReleaseRecords.findFirst({ where: eq(deploymentReleaseRecords.deploymentId, deploymentId) });
  return row ? parseComposeRelease(decrypt(row.payloadEncrypted)) : null;
}

export async function storeReleaseRecord(db: DB, deploymentId: number, record: ComposeRelease): Promise<void> {
  const json = JSON.stringify(record);
  parseComposeRelease(json);
  await withReleaseImageLock(async () => {
    await db.insert(deploymentReleaseRecords).values({ deploymentId, payloadEncrypted: encrypt(json) }).onConflictDoNothing();
  });
}

/**
 * What a restore runs on this daemon, settled before anything is stopped: an image the record names and this
 * daemon lacks is pulled by its digest (`pullRecordedImages`), and the restore's own copy of the record then names
 * the image the pull gave here, so cleanup keeps it from then on as it keeps every recorded image. The original
 * record is not touched. A pulled image is untagged, and is not protected until the copy names it: a cleanup that
 * scanned in between removes it, and the builder then refuses before anything is stopped — the restore is simply
 * started again. A copy that cannot be updated does not stop the restore: the images are here, and the log says
 * they are unprotected.
 */
export async function settleRestoreImages(db: DB, deploymentId: number, record: ComposeRelease, log: (line: string) => void): Promise<ComposeRelease> {
  const settled = await pullRecordedImages(record, log);
  if (settled === record) return record;
  try {
    const json = JSON.stringify(settled);
    parseComposeRelease(json);
    await withReleaseImageLock(async () => {
      await db.update(deploymentReleaseRecords).set({ payloadEncrypted: encrypt(json) }).where(eq(deploymentReleaseRecords.deploymentId, deploymentId));
    });
  } catch {
    log('warning: the record of this restore could not name the images it pulled; cleanup does not protect them while nothing uses them');
  }
  return settled;
}

export function assertReleaseTarget(record: ComposeRelease, service: { id: number; slug: string; type: string; serverId?: number | null; runtimeId?: string | null }): void {
  if (record.serviceId !== service.id || record.slug !== service.slug || service.type !== 'compose' || service.serverId != null || (service.runtimeId != null && service.runtimeId !== record.runtimeId)) {
    throw new Error('This recorded release belongs to a different service, name, runtime or host. Restore on the original panel host.');
  }
}
