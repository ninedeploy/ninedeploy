import {
  getNamecheapConfig,
  readNamecheapHostList,
  listNamecheapDomains,
  setNamecheapHosts,
  type NamecheapCredentials,
  type NamecheapHost,
} from '../../lib/namecheap.js';
import type {
  DomainRecordResult,
  DomainRecordSpec,
  DomainZone,
  IDomainProvider,
} from '../types.js';

/**
 * Async supplier for the credentials the Namecheap driver needs.
 * Returning `null` means "credentials are not configured right now" —
 * every method on the driver then fails with a descriptive `Error`
 * instead of crashing the kernel. This matches the convention the
 * Cloudflare and DNSimple drivers use.
 */
export type NamecheapCredentialsProvider = () => Promise<NamecheapCredentials | null>;

/**
 * `IDomainProvider` driver for Namecheap's DNS API.
 *
 * Sprint 5, Gap G-07 (PR-A). The hard part is that Namecheap has no
 * per-record endpoint — `setHosts` is a wholesale PUT. The driver
 * composes a `getHosts` → merge → `setHosts` → re-`getHosts` dance so
 * the `IDomainProvider` contract stays clean (one `createRecord`
 * call, one returned `recordId`, one `deleteRecord` call by id).
 *
 * The two extra round-trips per mutation are accepted because:
 *   1. Namecheap is a low-frequency control-plane API, not the
 *      data-plane hot path. The first domain add is what operators
 *      feel, not a per-request loop.
 *   2. The same flow is the documented way to mutate the API. Even
 *      Namecheap's own UI does it server-side.
 *   3. Keeping the contract clean means future drivers (Route53,
 *      Google Cloud DNS) do not have to invent a Namecheap-specific
 *      "merge" mode.
 */
export class NamecheapProvider implements IDomainProvider {
  readonly name = 'namecheap';

  constructor(private readonly credentials: NamecheapCredentialsProvider) {}

  /**
   * Resolve the current credentials or throw. Centralised so every
   * public method surfaces the same error wording — important because
   * the audit bus and CLI both rely on the message to render a useful
   * next-step hint.
   */
  private async requireCredentials(): Promise<NamecheapCredentials> {
    const creds = await this.credentials();
    if (!creds) {
      throw new Error(
        'Namecheap credentials are not configured. Set namecheap_api_user, namecheap_api_key_encrypted, and namecheap_client_ip in settings.',
      );
    }
    return creds;
  }

  async listZones(): Promise<DomainZone[]> {
    const creds = await this.requireCredentials();
    return listNamecheapDomains(creds);
  }

  async findZoneForHost(hostname: string): Promise<DomainZone | null> {
    const zones = await this.listZones();
    // Exact match wins outright; otherwise pick the longest suffix so
    // `dev.example.com` always outranks `example.com` for
    // `app.dev.example.com`. This is the same longest-match the
    // sibling drivers (Cloudflare, DNSimple) use.
    const exact = zones.find((z) => hostname === z.name);
    if (exact) return exact;
    const candidates = zones
      .filter((z) => hostname.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length);
    return candidates[0] ?? null;
  }

  async createRecord(zoneId: string, spec: DomainRecordSpec): Promise<DomainRecordResult> {
    const creds = await this.requireCredentials();
    // F364: `setHosts` replaces the whole zone — the read-modify-write below
    // must not interleave with another mutation of the same zone.
    return withZoneLock(zoneId, () => this.createRecordLocked(creds, zoneId, spec));
  }

  private async createRecordLocked(
    creds: NamecheapCredentials,
    zoneId: string,
    spec: DomainRecordSpec,
  ): Promise<DomainRecordResult> {
    // r244: Namecheap host names are RELATIVE to the domain (`www`, `@`).
    // Callers such as the domain-presets plugin pass the full hostname, which
    // was written verbatim and produced `app.example.com.example.com`.
    const name = relativeHostName(spec.hostname, zoneId);
    // 1. Read the current host list (and email type) so we can append to it.
    const { hosts: existing, emailType } = await readNamecheapHostList(creds, zoneId);
    const wantedTtl = namecheapTtl(spec.ttl);
    const sameRecord = (h: (typeof existing)[number]) =>
      h.name === name && h.type === spec.type && h.address === spec.content && h.ttl === wantedTtl;
    // The same record, whatever its TTL: the owner made it. Taken over, it would be deleted with the domain; added again, it would be there twice.
    if (existing.some((h) => h.name === name && h.type === spec.type && h.address === spec.content)) {
      throw new Error(`Namecheap already has this ${spec.type} record for ${spec.hostname}; it was left unchanged`);
    }
    // 2. Append the new row without dropping the zone's other records —
    //    several A or TXT rows may share one name, and `setHosts` replaces
    //    every row it is not sent.
    const filtered = [...existing];
    filtered.push({
      name,
      type: spec.type,
      address: spec.content,
      ttl: wantedTtl,
    });
    // 3. Push the merged list. Namecheap's `setHosts` is the only
    //    mutation endpoint; the new entry's `HostId` is assigned by
    //    their backend. The email type rides along so MX rows survive.
    await setNamecheapHosts(creds, zoneId, filtered, { emailType });
    // 4. Re-read so we can hand back the new id. The contract needs
    //    a `recordId`; without a second `getHosts` the caller has no
    //    way to address the record later for `deleteRecord`.
    const { hosts: reread } = await readNamecheapHostList(creds, zoneId);
    const beforeIds = new Set(existing.map((h) => h.hostId).filter((id): id is string => typeof id === 'string'));
    const created = reread.find((h) => sameRecord(h) && (!h.hostId || !beforeIds.has(h.hostId)));
    if (!created || !created.hostId) {
      throw new Error(`Namecheap setHosts did not return a HostId for ${spec.hostname}`);
    }
    return { recordId: encodeRecordRef(created), hostname: spec.hostname, type: spec.type };
  }

  async deleteRecord(zoneId: string, recordId: string): Promise<void> {
    const creds = await this.requireCredentials();
    // F364: same whole-zone read-modify-write as createRecord.
    return withZoneLock(zoneId, () => this.deleteRecordLocked(creds, zoneId, recordId));
  }

  private async deleteRecordLocked(creds: NamecheapCredentials, zoneId: string, recordId: string): Promise<void> {
    const { hosts: existing, emailType } = await readNamecheapHostList(creds, zoneId);
    const ref = decodeRecordRef(recordId);
    const byId = existing.findIndex((h) => h.hostId === (ref?.id ?? recordId));
    const target = byId >= 0
      ? byId
      : ref
        ? existing.findIndex((h) => h.name === ref.name && h.type === ref.type && h.address === ref.address && h.ttl === ref.ttl)
        : -1;
    // If nothing matched, the desired terminal state is already
    // reached; do not push a redundant `setHosts` round-trip.
    if (target < 0) return;
    const filtered = existing.filter((_, i) => i !== target);
    await setNamecheapHosts(creds, zoneId, filtered, { emailType });
  }
}

interface NamecheapRecordRef {
  id: string;
  name: string;
  type: string;
  address: string;
  ttl: string;
}

const RECORD_REF_PREFIX = 'nc1.';

/** Namecheap can assign a row a new HostId when another writer replaces the
 *  zone without ids. The id the driver returns therefore carries the row's
 *  public DNS identity beside its current HostId; delete uses the HostId
 *  first and this identity only when the id no longer exists. */
function encodeRecordRef(host: NamecheapHost): string {
  const ref: NamecheapRecordRef = {
    id: host.hostId ?? '',
    name: host.name,
    type: host.type,
    address: host.address,
    ttl: host.ttl,
  };
  return RECORD_REF_PREFIX + Buffer.from(JSON.stringify(ref), 'utf8').toString('base64url');
}

function decodeRecordRef(recordId: string): NamecheapRecordRef | null {
  if (!recordId.startsWith(RECORD_REF_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(recordId.slice(RECORD_REF_PREFIX.length), 'base64url').toString('utf8')) as Partial<NamecheapRecordRef>;
    if (
      typeof parsed.id === 'string' && parsed.id.length > 0 &&
      typeof parsed.name === 'string' &&
      typeof parsed.type === 'string' &&
      typeof parsed.address === 'string' &&
      typeof parsed.ttl === 'string'
    ) {
      return { id: parsed.id, name: parsed.name, type: parsed.type, address: parsed.address, ttl: parsed.ttl };
    }
  } catch {
    // Not one of this driver's references: treat it as a raw HostId below.
  }
  return null;
}

/**
 * F364: tail of each zone's mutation chain. Module-level, not per instance:
 * the zone is one shared upstream resource, whoever holds the driver. Only
 * in-process writers are serialised — an edit in Namecheap's own panel can
 * still interleave (the API has no compare-and-set).
 */
const zoneChains = new Map<string, Promise<unknown>>();

function withZoneLock<T>(zoneId: string, op: () => Promise<T>): Promise<T> {
  const key = zoneId.toLowerCase();
  const run = (zoneChains.get(key) ?? Promise.resolve()).then(op, op);
  zoneChains.set(key, run);
  const settle = (): void => {
    if (zoneChains.get(key) === run) zoneChains.delete(key);
  };
  run.then(settle, settle);
  return run;
}

/** F365: the contract's TTL `1` means "automatic"; Namecheap has no such
 *  sentinel and documents 60..60000 (default 1800). */
function namecheapTtl(ttl: number | undefined): string {
  if (!ttl || ttl === 1) return '1800';
  return String(Math.min(60000, Math.max(60, Math.round(ttl))));
}

/** `app.example.com` in zone `example.com` → `app`; the apex → `@`. A name
 *  that is already relative is returned unchanged. */
export function relativeHostName(hostname: string, zone: string): string {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  const z = zone.toLowerCase();
  if (host === z) return '@';
  if (host.endsWith(`.${z}`)) return host.slice(0, -(z.length + 1));
  return hostname;
}

/** Helper used by the kernel plugin wiring: a credentials provider
 *  that reads the operator-saved settings out of the DB. Mirrors the
 *  shape the Cloudflare and DNSimple drivers expose so the kernel
 *  plugin stays symmetric. */
export function dbNamecheapCredentials(db: import('@ninedeploy/db').DB): NamecheapCredentialsProvider {
  return async () => getNamecheapConfig(db);
}
