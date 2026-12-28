import { isIP } from 'node:net';
import type { DB } from '@ninedeploy/db';
import type { DomainZone } from '../kernel/types.js';
import { decrypt, encrypt } from './crypto.js';
import { setSettingString } from './settings.js';
import { readSingletonSetting } from './singletonSettings.js';
import { answerObject } from './upstreamAnswer.js';

/**
 * Cloudflare DNS-record management (zero-dependency: plain fetch + Bearer).
 * When enabled, adding a domain creates the matching DNS record pointing at
 * this server automatically; deleting the domain removes it again.
 */

const API = 'https://api.cloudflare.com/client/v4';

interface CfResponse<T> {
  success: boolean;
  errors: Array<{ message: string }>;
  result: T;
  result_info?: { total_pages?: number };
}

async function cfEnvelope<T>(path: string, token: string, init?: RequestInit): Promise<CfResponse<T>> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await answerObject<CfResponse<T>>(res, 'Cloudflare');
  if (!res.ok || !body.success) {
    throw new Error(`Cloudflare API error: ${body.errors?.map((e) => e.message).join('; ') || res.status}`);
  }
  return body;
}

async function cf<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  return (await cfEnvelope<T>(path, token, init)).result;
}

/**
 * Exposed for `IDomainProvider` drivers that already know which zone they are
 * talking to. Same shape as the internal `cf` helper, so the `CloudflareZoneProvider`
 * driver and the legacy `createDnsRecord` / `deleteDnsRecord` helpers share one
 * place that builds the request, parses the envelope, and translates errors.
 */
export const cfRequest = cf;

export interface DnsRecordsConfig {
  enabled: boolean;
  token: string | null;
  /** Record content: an IPv4 address for A records, or a hostname for CNAME. */
  content: string | null;
}

export async function getDnsRecordsConfig(db: DB): Promise<DnsRecordsConfig> {
  // N20: the three rows read through their declared shapes.
  const [provider, tokenEnc, content] = await Promise.all([
    readSingletonSetting(db, 'dns_records_provider'),
    readSingletonSetting(db, 'dns_records_token_encrypted'),
    readSingletonSetting(db, 'dns_records_content'),
  ]);
  return {
    enabled: provider === 'cloudflare' && !!tokenEnc,
    token: tokenEnc ? decrypt(tokenEnc) : null,
    content,
  };
}

export async function setDnsRecordsConfig(
  db: DB,
  cfg: { enabled: boolean; token?: string; content: string | null },
): Promise<void> {
  // G3.5: saving the Cloudflare card switched off never deactivates another
  // provider (Route 53, Hetzner, …) that is the active one.
  const active = await readSingletonSetting(db, 'dns_records_provider');
  if (cfg.enabled || !active || active === 'cloudflare') {
    await setSettingString(db, 'dns_records_provider', cfg.enabled ? 'cloudflare' : '');
  }
  if (cfg.token !== undefined) {
    await setSettingString(db, 'dns_records_token_encrypted', cfg.token ? encrypt(cfg.token) : '');
  }
  await setSettingString(db, 'dns_records_content', cfg.content ?? '');
}

/** Verify the API token (connectivity test). */
export async function testCloudflareToken(token: string): Promise<string> {
  const result = await cf<{ status: string }>('/user/tokens/verify', token);
  return result.status;
}

/**
 * List every zone the token can see. Backed by the same `/zones?per_page=50`
 * endpoint used by `findZoneId`, but exposed as a top-level helper so the
 * `IDomainProvider` driver and any future UI selector can ask for the full
 * set without re-implementing the request shape.
 */
export async function listCloudflareZones(token: string): Promise<DomainZone[]> {
  const first = await cfEnvelope<DomainZone[]>('/zones?per_page=50', token);
  const zones = [...first.result];
  for (let page = 2; page <= (first.result_info?.total_pages ?? 1); page++) {
    const next = await cfEnvelope<DomainZone[]>(`/zones?per_page=50&page=${page}`, token);
    zones.push(...next.result);
  }
  return zones;
}

/** Resolve a hostname's zone: prefer exact match, then the longest suffix match
 *  (with nested zones like example.com + dev.example.com, the most specific
 *  zone must win or records land in the wrong one). */
export async function findZoneId(token: string, hostname: string): Promise<string | null> {
  const zones = await listCloudflareZones(token);
  const exact = zones.find((z) => hostname === z.name);
  if (exact) return exact.id;
  const matches = zones
    .filter((z) => hostname.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length);
  return matches[0]?.id ?? null;
}

/** Detect this host's public IPv4 (used when no explicit record content is set). */
export async function detectPublicIp(): Promise<string> {
  const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json()) as { ip?: string };
  if (!body.ip) throw new Error('Could not detect public IP');
  return body.ip;
}

/**
 * Create the DNS record for a service hostname. Type is A when the content
 * looks like an IPv4 address, AAAA for an IPv6 address (F964), CNAME
 * otherwise. Returns the record id.
 */
export async function createDnsRecord(
  token: string,
  hostname: string,
  content: string,
): Promise<string> {
  const zoneId = await findZoneId(token, hostname);
  if (!zoneId) throw new Error(`No Cloudflare zone matches ${hostname}`);
  // F964: an IPv6 address is an AAAA record, never a CNAME target.
  const type = /^\d{1,3}(\.\d{1,3}){3}$/.test(content) ? 'A' : isIP(content) === 6 ? 'AAAA' : 'CNAME';
  const record = await cf<{ id: string }>(`/zones/${zoneId}/dns_records`, token, {
    method: 'POST',
    body: JSON.stringify({ type, name: hostname, content, ttl: 1, proxied: false }),
  });
  return record.id;
}

/** Delete a previously created record (best-effort — its zone is re-derived). */
export async function deleteDnsRecord(token: string, hostname: string, recordId: string): Promise<void> {
  const zoneId = await findZoneId(token, hostname);
  if (!zoneId) return;
  await cf(`/zones/${zoneId}/dns_records/${recordId}`, token, { method: 'DELETE' }).catch(() => undefined);
}

/**
 * List a hostname's records in its zone. Companion www records are created
 * without storing their id, so callers use this to keep them idempotent
 * (create only when the zone has none yet) instead of piling duplicates.
 */
export async function listDnsRecordsByName(
  token: string,
  hostname: string,
): Promise<Array<{ id: string; type: string; name: string; content: string }>> {
  const zoneId = await findZoneId(token, hostname);
  if (!zoneId) return [];
  return cf(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}&per_page=100`, token);
}
