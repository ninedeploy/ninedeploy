import { resolveTxt } from 'node:dns/promises';
import { createHmac, randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { eq } from 'drizzle-orm';
import { services, type DB, type Domain, type Service } from '@ninedeploy/db';
import { config } from '../config.js';
import { DEFAULT_PREVIEW_DOMAIN_PATTERN, previewBaseDomain } from './previewDomain.js';
import { autoUrlRelativeLabel, autoUrlZones, getAutoUrlConfig } from './autoUrl.js';

/**
 * H-2, second layer: prove control of the DNS zone before a hostname routes.
 *
 * The create-time check (`assertHostnameClaimable`) stops one tenant taking a
 * hostname another tenant has already registered here. It cannot stop the
 * first claim: whoever asks first gets `app.victim.com`, and because Traefik
 * picks routers by rule specificity, that row starts serving the moment the
 * victim's DNS points at this host — or immediately, for anyone able to send
 * the Host header themselves. Requests, cookies and Authorization headers for
 * a domain the claimant does not own end up in their container.
 *
 * So a hostname from outside this instance's own zone now lands `pending` and
 * is NOT written into the Traefik config until a TXT record proves the
 * claimant can edit that zone:
 *
 *     _ninedeploy-challenge.app.example.com.  IN  TXT  "nd-verify-…"
 *
 * Two deliberate exemptions:
 *
 *   • Hostnames inside the instance's own wildcard/panel zone. The operator
 *     already controls that zone by definition, and auto-generated service
 *     URLs and PR-preview domains live there — asking them to prove ownership
 *     of the operator's own domain would be theatre.
 *   • Admins. "Admin" here is the operator of the whole instance; they can
 *     change the panel domain, the DNS provider credentials and the Traefik
 *     config directly. Making them dance through a challenge protects nobody.
 */

export const CHALLENGE_PREFIX = '_ninedeploy-challenge';

/** The TXT record name a claimant must publish for `hostname`. */
export function challengeRecordName(hostname: string): string {
  // A wildcard claim is proved on its base zone: *.example.com → example.com.
  const base = hostname.startsWith('*.') ? hostname.slice(2) : hostname;
  return `${CHALLENGE_PREFIX}.${base}`;
}

/** A fresh challenge value. Opaque and unguessable so it cannot be pre-published. */
export function newChallengeToken(): string {
  return `nd-verify-${randomBytes(16).toString('hex')}`;
}

/** The instance's own zone(s) — hostnames here need no proof. */
function ownZones(): string[] {
  // 0.16.1: plus the Settings → Automatic URLs zone (lib/autoUrl.ts).
  return [config.wildcardDomain, (config.publicUrl ? safeHost(config.publicUrl) : ''), ...autoUrlZones()]
    .map((z) => (z ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, ''))
    .filter(Boolean);
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** True when `hostname` sits inside a zone this instance already controls. */
export function isOwnZone(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  return ownZones().some((zone) => host === zone || host.endsWith(`.${zone}`));
}

/**
 * r223: why a claim inside the instance's OWN zone is refused for a
 * non-operator, or null when it may proceed. Own-zone names skip the DNS
 * proof, so first-come used to win:
 *  - `<slug>.<wildcardDomain>` is the automatic domain the pipeline gives the
 *    service with that slug. Claimed early by another tenant, the pipeline's
 *    later auto-insert hit the unique index and was skipped with a warning —
 *    and the claimant received that service's traffic.
 *  - `*.<zone>` shadows every service in the zone (a wildcard router outranks
 *    the automatic ones on rule length).
 */
export async function ownZoneClaimRefusal(db: DB, serviceId: number, hostname: string): Promise<string | null> {
  // Re-read the Automatic URLs setting so this check — and the synchronous
  // `isOwnZone` calls later in the same claim — never act on a stale zone.
  await getAutoUrlConfig(db);
  if (!isOwnZone(hostname)) return null;
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('*.')) return 'is a wildcard on the instance zone (operator-only)';
  // The env wildcard, the Settings domain or an sslip.io address (lib/autoUrl.ts).
  const label = autoUrlRelativeLabel(host);
  if (label === null) return null;
  if (!label.includes('.')) {
    const owner = await db.query.services.findFirst({ where: eq(services.slug, label) });
    if (owner) return owner.id !== serviceId ? `is reserved as the automatic domain of service "${owner.name}"` : null;
  }
  return previewNameRefusal(db, serviceId, host, label);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * F232: the names the webhook and pipeline will generate for another
 * service's future PR previews are as predictable as its automatic domain —
 * `renderPreviewHost(pattern, <pr>, slug)` and the preview service's own
 * automatic domain `<slug>-pr-<pr>.<zone>` — and were claimable first, so the
 * preview's later insert hit the unique index and the claimant served it.
 * A service, its parent and that parent's other previews share the names.
 */
async function previewNameRefusal(db: DB, serviceId: number, host: string, label: string): Promise<string | null> {
  const all = await db
    .select({
      id: services.id,
      name: services.name,
      slug: services.slug,
      previewDomainPattern: services.previewDomainPattern,
      previewParentServiceId: services.previewParentServiceId,
    })
    .from(services);
  const claimant = all.find((s) => s.id === serviceId);
  const root = claimant?.previewParentServiceId ?? serviceId;
  const base = previewBaseDomain().toLowerCase();
  for (const s of all) {
    if (s.id === root || s.previewParentServiceId === root || !s.slug) continue;
    const slug = escapeRe(s.slug.toLowerCase());
    const pattern = (s.previewDomainPattern || DEFAULT_PREVIEW_DOMAIN_PATTERN).trim();
    const rendered = pattern
      .split(/(\{\{pr\}\}|\{\{slug\}\}|\{\{domain\}\})/)
      .map((p) => (p === '{{pr}}' ? '[0-9]+' : p === '{{slug}}' ? slug : p === '{{domain}}' ? escapeRe(base) : escapeRe(p.toLowerCase())))
      .join('');
    if (new RegExp(`^${rendered}$`).test(host) || new RegExp(`^${slug}-pr-[0-9]+$`).test(label)) {
      return `is reserved for the PR previews of service "${s.name}"`;
    }
  }
  return null;
}

/** Whether this claim has to be proved before it may route. */
export function requiresOwnershipProof(hostname: string, isAdminUser: boolean): boolean {
  if (isAdminUser) return false;
  return !isOwnZone(hostname);
}

export interface OwnershipResult {
  ok: boolean;
  /** What was found at the challenge record, for a useful error message. */
  found: string[];
  error?: string;
}

/**
 * Look up the challenge record and compare it with the expected token.
 * A DNS failure is reported as "not yet", never as success.
 */
export async function checkOwnershipRecord(hostname: string, expected: string): Promise<OwnershipResult> {
  const name = challengeRecordName(hostname);
  let records: string[][];
  try {
    records = await resolveTxt(name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    return {
      ok: false,
      found: [],
      error: code === 'ENOTFOUND' || code === 'ENODATA'
        ? `No TXT record found at ${name} yet. DNS changes can take a few minutes to propagate.`
        : `Could not look up ${name}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Each answer arrives as an array of strings (TXT records are chunked at
  // 255 bytes), so join the chunks before comparing.
  const found = records.map((chunks) => chunks.join(''));
  const ok = found.includes(expected);
  return ok
    ? { ok: true, found }
    : { ok: false, found, error: `The TXT record at ${name} does not contain this domain's verification token.` };
}

/** Normalise pasted input to a bare hostname. Users routinely paste a full
 *  URL (`https://app.example.com/`) instead of the host, so scheme,
 *  credentials, port and anything after the host are discarded first; what
 *  remains is then lowercased — DNS is case-insensitive — and stripped of
 *  the insignificant trailing root dot. Empty output means unusable input. */
export function normalizeHost(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    try {
      // `URL.hostname` drops credentials, port and path in one step.
      value = new URL(value).hostname;
    } catch {
      return '';
    }
  }
  // Scheme-less pastes can still carry a path (`app.example.com/`, `app.example.com/about`).
  value = value.split(/[/?#]/)[0] ?? '';
  // Traefik's Host matcher never sees a port.
  value = value.replace(/:\d+$/, '');
  value = value.replace(/\.$/, '');
  // r630: an internationalised name is routed (and certified) in its ASCII
  // punycode form — Traefik matches the Host header, which browsers send
  // punycoded. Only non-ASCII input is converted; anything else is left
  // exactly as typed for `isRoutableHostname` to judge.
  if ([...value].some((c) => c.charCodeAt(0) > 0x7f)) {
    const wildcard = value.startsWith('*.');
    const ascii = domainToASCII(wildcard ? value.slice(2) : value);
    if (!ascii) return '';
    value = wildcard ? `*.${ascii}` : ascii;
  }
  return value;
}

/** One DNS label: letters/digits, inner hyphens, at most 63 chars (IDN punycode `xn--…` included). */
const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const ROUTABLE_HOST_RE = new RegExp(`^(?:\\*\\.)?${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);

/**
 * r630: the ONE hostname shape a domain row may be stored with: dot-separated
 * DNS labels, lowercase (feed it `normalizeHost` output), with an optional
 * leading `*.` for a wildcard. Nothing else.
 *
 * The claim checks (`hostsCollide`, `ownZoneClaimRefusal`, the panel
 * reservation) compare the STORED string, while the proxy strips every
 * character outside `[A-Za-z0-9.*-]` before it writes a rule. Any byte the two
 * disagree on was a bypass: `*_.apps.example.com` is not a wildcard to the
 * checks (so it went active as an ordinary own-zone name) and rendered as
 * `*.apps.example.com` — a catch-all outranking every tenant's automatic
 * domain. Holding the boundary to the shape the proxy renders verbatim closes
 * the whole class; the proxy separately refuses rows stored before this.
 */
export function isRoutableHostname(host: string): boolean {
  return host.length > 0 && host.length <= 253 && ROUTABLE_HOST_RE.test(host);
}

/** The message a refused hostname gets — what was wrong and what would pass. */
export function unroutableHostnameMessage(host: string): string {
  return `"${host}" is not a valid hostname: use letters, digits and hyphens in dot-separated labels (each at most 63 characters, not starting or ending with a hyphen), optionally with a leading "*." for a wildcard`;
}

/**
 * True when two host patterns can match the same HTTP request — either an
 * exact match, or a `*.suffix` wildcard covering a single-label host under it
 * (which is exactly what `writeDynamicConfig` turns into a HostRegexp router).
 */
export function hostsCollide(a: string, b: string): boolean {
  const x = normalizeHost(a);
  const y = normalizeHost(b);
  if (x === y) return true;
  const covers = (pattern: string, host: string): boolean =>
    pattern.startsWith('*.') && !host.startsWith('*.')
      ? new RegExp(`^[a-z0-9-]+\\.${pattern.slice(2).replace(/[.+?^${}()|[\]\\]/g, '\\$&')}$`).test(host)
      : false;
  return covers(x, y) || covers(y, x);
}

/**
 * The other half of an apex/www pair for a `redirectWww` domain: the `www.`
 * form for an apex host, the bare apex for a `www.` host. Null for wildcards
 * (the www redirect never applies to them) and for hosts whose stripped form
 * has no dot left — `www.com` is treated as its own apex, not a www form of
 * the `com` TLD.
 */
export function wwwCompanionHost(hostname: string): string | null {
  const host = normalizeHost(hostname);
  if (!host || host.startsWith('*.')) return null;
  const stripped = host.replace(/^www\./, '');
  const apex = stripped.includes('.') ? stripped : host;
  return host === apex ? `www.${apex}` : apex;
}

/**
 * Whether another domain keeps `d`'s router off its `companion` (the other half
 * of the www pair): any row of another service, whatever its state, and an
 * active one of the same service that is routed itself.
 */
export function companionTaken(
  d: Pick<Domain, 'id' | 'serviceId'>,
  companion: string,
  all: ReadonlyArray<Pick<Domain, 'id' | 'serviceId' | 'hostname' | 'status'>>,
  serviceOf: (id: number) => Pick<Service, 'port' | 'runtimeId'> | undefined,
): boolean {
  return all.some((o) => {
    if (o.id === d.id || !hostsCollide(String(o.hostname ?? ''), companion)) return false;
    if (o.serviceId !== d.serviceId) return true;
    if (o.status !== 'active') return false;
    const own = serviceOf(o.serviceId);
    return !!own?.port && !!own.runtimeId;
  });
}

/**
 * r633: the companion a `redirectWww` domain would route that its own DNS
 * proof does NOT cover, or null. Proving `_ninedeploy-challenge.example.com`
 * shows control of the example.com zone, which `www.example.com` lives in;
 * proving `_ninedeploy-challenge.www.example.com` says nothing about the apex
 * (a delegated `www` sub-zone is enough to publish it). So only a www-stored
 * host's companion — the apex — needs a record of its own.
 */
export function companionOutsideProof(hostname: string): string | null {
  const companion = wwwCompanionHost(hostname);
  if (!companion) return null;
  // F233: covered only when the companion sits one label BELOW the stored
  // host. `www.www.example.com` pairs with the shallower `www.example.com`.
  return companion === `www.${normalizeHost(hostname)}` ? null : companion;
}

/**
 * r635: the challenge value that lets a claimant take over a hostname another
 * service holds only as an UNVERIFIED (`pending`) row. A pending row proves
 * nothing, yet it used to block the real owner forever. The value is bound to
 * the claiming service and hostname — derived, not stored, so the takeover
 * needs no schema — and publishing it requires control of the zone, which is
 * exactly what the squatter lacks.
 */
export function pendingTakeoverToken(serviceId: number, hostname: string): string {
  const digest = createHmac('sha256', config.jwt?.secret || 'ninedeploy-domain-takeover')
    .update(`pending-takeover:${serviceId}:${hostname}`)
    .digest('hex');
  return `nd-verify-${digest.slice(0, 32)}`;
}
