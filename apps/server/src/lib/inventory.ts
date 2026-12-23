import type { databases, services, serviceVolumeAttachments } from '@ninedeploy/db';
import { pitrArchiveOf } from '../engine/pitrArchive.js';
import { capture } from './exec.js';

/**
 * Pinned helper image for throwaway privileged sidecars (`du -sb`, volume
 * file ops, config repair). A floating `:latest` let a registry-tag
 * compromise silently swap the image every privileged volume operation runs
 * through — pin a minor line and bump it deliberately.
 */
export const HELPER_IMAGE = 'alpine:3.21';

type ServiceRow = typeof services.$inferSelect;
type DatabaseRow = typeof databases.$inferSelect;
type VolumeAttachmentRow = typeof serviceVolumeAttachments.$inferSelect;

/** Owner reference for a managed volume, as consumed by topology/inventory views. */
export interface VolumeOwnerRef {
  kind: 'service' | 'database';
  refId: number;
  name: string;
  engine?: string;
  /** Owner's container name (service runtimeId / database container), for liveness probes. */
  containerName: string | null;
}

/** Resolve the owner (service/database) of a managed volume name — pure, no
 * docker calls, so callers that already loaded both tables can reuse it.
 *
 * Two ownership paths are consulted, in order:
 *  1. The `service_volume_attachments` table — explicit (service, volume)
 *     links. Wins over the legacy heuristic, and is the only path that can
 *     resolve user-created volumes that do NOT match the
 *     `nd-svc-<slug>-data` naming convention.
 *  2. The legacy `nd-svc-<slug>-data` / `nd-db-<slug>-data` naming — kept so
 *     pre-attachment services (which only set `service.volumeMount`) still
 *     resolve to the right owner. */
export function resolveVolumeOwner(
  svcs: ServiceRow[],
  dbs: DatabaseRow[],
  name: string,
  attachments: VolumeAttachmentRow[] = [],
): VolumeOwnerRef | null {
  // F820: a database names its volume in `volumeName` — for an adopted
  // retained volume (`existingVolume`) that is NOT `nd-db-<slug>-data`. This
  // explicit claim wins; without it the Doctor offered to delete the stopped
  // database's data and the restore guard skipped the running database.
  const claimant = dbs.find((d) => d.volumeName === name);
  if (claimant) {
    return { kind: 'database', refId: claimant.id, name: claimant.name, engine: claimant.engine, containerName: claimant.containerName };
  }
  // R3: a PostgreSQL database's WAL archive (`<volumeName>-wal`, engine/pitrArchive.ts)
  // belongs to it like its data volume: never an orphan while the row exists. N12: a promoted
  // standby's database keeps the archive its primary wrote, wherever its data volume is now.
  const archiveOf = dbs.find((d) => name === pitrArchiveOf(d));
  if (archiveOf) {
    return { kind: 'database', refId: archiveOf.id, name: archiveOf.name, engine: archiveOf.engine, containerName: archiveOf.containerName };
  }
  // O2: a major upgrade's volume `nd-db-<slug>-data-u<id>` (lib/databaseUpgrade.ts):
  // the one being restored, or the one a rollback or a second upgrade keeps.
  // Never an orphan while the database exists; finalize deletes it.
  const upgradeVolume = /^nd-db-(.+)-data-u\d+$/.exec(name);
  if (upgradeVolume) {
    const owner = dbs.find((x) => x.slug === upgradeVolume[1]);
    if (owner) return { kind: 'database', refId: owner.id, name: owner.name, engine: owner.engine, containerName: owner.containerName };
  }
  // N12: a standby's volume `nd-db-<slug>-data-sb<id>` (lib/databaseStandby.ts): the standby's
  // copy while it replays, and the database's own volume once the standby was promoted.
  const standbyVolume = /^nd-db-(.+)-data-sb\d+$/.exec(name);
  if (standbyVolume) {
    const owner = dbs.find((x) => x.slug === standbyVolume[1]);
    if (owner) return { kind: 'database', refId: owner.id, name: owner.name, engine: owner.engine, containerName: owner.containerName };
  }
  // 1) explicit attachment link (any service may own the volume).
  for (const att of attachments) {
    if (att.volumeName !== name) continue;
    const s = svcs.find((x) => x.id === att.serviceId);
    if (s) return { kind: 'service', refId: s.id, name: s.name, containerName: s.runtimeId };
    // The service may be absent from this inventory; try other links first.
  }
  if (name.startsWith('nd-svc-')) {
    const slug = name.replace('nd-svc-', '').replace(/-data$/, '');
    const s = svcs.find((x) => x.slug === slug);
    return s ? { kind: 'service', refId: s.id, name: s.name, containerName: s.runtimeId } : null;
  }
  if (name.startsWith('nd-db-')) {
    const slug = name.replace('nd-db-', '').replace(/-data$/, '');
    const d = dbs.find((x) => x.slug === slug);
    return d ? { kind: 'database', refId: d.id, name: d.name, engine: d.engine, containerName: d.containerName } : null;
  }
  return null;
}

/** Like {@link resolveVolumeOwner} but also reports the number of OTHER
 *  services that share the volume. Used by the inventory / topology views
 *  to surface a "shared with N" badge. */
export function resolveVolumeOwnerWithSharing(
  svcs: ServiceRow[],
  dbs: DatabaseRow[],
  name: string,
  attachments: VolumeAttachmentRow[],
): { owner: VolumeOwnerRef; sharedWith: number } | null {
  const owner = resolveVolumeOwner(svcs, dbs, name, attachments);
  if (!owner) return null;
  const sharedWith = attachments.filter((a) => a.volumeName === name).length - 1;
  return { owner, sharedWith: sharedWith > 0 ? sharedWith : 0 };
}

/** Names of NineDeploy-managed docker volumes (nd-svc- and nd-db- prefixed). */
export async function listManagedVolumeNames(): Promise<string[]> {
  const raw = await capture('docker', ['volume', 'ls', '--format', '{{.Name}}']);
  return raw
    .split('\n')
    .map((n) => n.trim())
    .filter((n) => n.startsWith('nd-svc-') || n.startsWith('nd-db-'));
}

/** User-defined docker networks (builtins like bridge/host/none excluded). */
export async function listUserNetworks(): Promise<Array<{ name: string; driver: string }>> {
  const raw = await capture('docker', ['network', 'ls', '--format', '{{.Name}}\t{{.Driver}}']);
  return raw
    .split('\n')
    .map((l) => l.trim().split('\t'))
    .filter((p) => p.length === 2 && p[0])
    .filter(([name]) => !['bridge', 'host', 'none'].includes(name!))
    .map(([name, driver]) => ({ name: name!, driver: driver! }));
}

/** Containers currently attached to a docker network. */
export async function networkMembers(network: string): Promise<string[]> {
  const raw = await capture('docker', ['network', 'inspect', network, '--format', '{{range .Containers}}{{.Name}} {{end}}']);
  return raw.split(/\s+/).filter(Boolean);
}

/**
 * Every container that names a docker network, stopped ones included. `docker
 * network inspect` ({@link networkMembers}) lists running endpoints alone, and
 * `docker network rm` goes through while a stopped container still needs the
 * network — which then never starts again ("network … not found"). Ask this
 * before removing one. A network that does not exist has none; throws when
 * Docker does not answer.
 */
export async function networkContainers(network: string): Promise<string[]> {
  const raw = await capture('docker', ['ps', '-a', '--filter', `network=${network}`, '--format', '{{.Names}}']);
  return raw.split(/\s+/).filter(Boolean);
}

/** Whether a container with this exact name is running right now. Never throws —
 * a docker hiccup simply reads as "not running". */
export async function containerRunning(containerName: string | null | undefined): Promise<boolean> {
  if (!containerName) return false;
  try {
    const out = await capture('docker', ['ps', '--filter', `name=^${containerName}$`, '-q']);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}
