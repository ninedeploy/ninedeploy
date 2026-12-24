import { eq, isNotNull, sql } from 'drizzle-orm';
import { serviceGithubLinks, services, settings, sources, type DB, type Source } from '@ninedeploy/db';
import { audit } from './audit.js';
import { badRequest } from './errors.js';
import { getSettingJson, setSettingJson } from './settings.js';

/**
 * A Git source's token is sent only to the hosts the source belongs to.
 *
 * The clone used to send it to whatever host the repository address named, so
 * an edited or stale service handed e.g. a GitHub token to another server.
 *
 * A source belongs to
 *  - its declared host: the base URL's, else its provider's public host;
 *  - the hosts stored for it here (`tokenHosts` in the sources API). Those
 *    cover what a source cannot declare: a GitHub Enterprise token under type
 *    `github`, or a self-hosted GitLab saved without a base URL.
 * A `custom` source, or a Gitea one without a base URL, declares nothing: it
 * is bound to the host of the first repository an OPERATOR saves with it.
 *
 * Hosts are compared by name, without port or scheme, like the node check
 * (`staticClonePlan`): a self-hosted server's webhooks may name the same
 * repository on another port, and a PR preview clones that address. Plain
 * http is refused for the public providers only.
 *
 * Stored in the settings table (no schema change), like the registry bindings
 * (lib/registryBinding.ts): source id → hosts. A source with no entry is
 * unclaimed. Deploy keys are not bound: SSH never sends the private key.
 */

export const GIT_TOKEN_HOSTS_KEY = 'git_source_token_hosts';

type TokenHosts = Record<string, string[]>;
type HostSource = Pick<Source, 'id' | 'name' | 'type' | 'baseUrl'>;

const PROVIDER_HOSTS: Readonly<Record<string, string>> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };

/** Whether a source type holds a Git token of its own (not image-pull auth, not an App that mints one per clone). */
export const hasTokenHosts = (type: string): boolean => type !== 'registry' && type !== 'github_app';

const canonicalHost = (host: string): string => host.trim().toLowerCase().replace(/\.$/, '');

/**
 * The host git connects to for an http(s) address: `null` when git sends no
 * token there (SSH), `''` when the host cannot be read with certainty. Read
 * from the same `[^/]+` authority lib/git.ts puts the token in front of; one
 * that URL parsers disagree about (`\`, `?`, `#`) is never trusted.
 */
export function tokenHostOf(repoUrl: string): string | null {
  const authority = /^https?:\/\/([^/]*)/i.exec(repoUrl.trim())?.[1];
  if (authority === undefined) return null;
  if (/[\\?#\s]/.test(authority)) return '';
  try {
    return canonicalHost(new URL(`https://${authority.slice(authority.lastIndexOf('@') + 1)}`).hostname);
  } catch {
    return '';
  }
}

/** The host the source itself names, or null (custom, Gitea without a base URL). */
export function declaredTokenHost(src: Pick<Source, 'type' | 'baseUrl'>): string | null {
  return (src.baseUrl ? tokenHostOf(src.baseUrl) : null) || (PROVIDER_HOSTS[src.type] ?? null);
}

function normalise(raw: unknown): TokenHosts {
  const out: TokenHosts = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, hosts] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+$/.test(key) || !Array.isArray(hosts)) continue;
    out[key] = [...new Set(hosts.filter((h): h is string => typeof h === 'string').map(canonicalHost))].filter(Boolean).sort();
  }
  return out;
}

const seeding = new WeakMap<DB, Promise<TokenHosts>>();

/**
 * The stored hosts, seeded on the first boot of a release that enforces them
 * (and lazily here): every source is bound to the hosts it is used with NOW,
 * so self-hosted setups keep cloning with nothing to do. A service that was
 * already pointed elsewhere looks the same and is kept too, so each host that
 * is not the source's own is audited and logged for the operator to review.
 */
export async function ensureTokenHostsInitialised(
  db: DB,
  log?: (msg: string, detail: Record<string, unknown>) => void,
): Promise<TokenHosts> {
  const stored = await getSettingJson<unknown>(db, GIT_TOKEN_HOSTS_KEY, null);
  if (stored != null) return normalise(stored);
  let run = seeding.get(db);
  if (!run) {
    run = seed(db, log).finally(() => seeding.delete(db));
    seeding.set(db, run);
  }
  return run;
}

async function seed(db: DB, log?: (msg: string, detail: Record<string, unknown>) => void): Promise<TokenHosts> {
  const all = (await db.query.sources.findMany()).filter((s) => hasTokenHosts(s.type));
  const used = new Map<number, Set<string>>();
  const note = (sourceId: number | null | undefined, repoUrl: string | null | undefined) => {
    const host = repoUrl ? tokenHostOf(repoUrl) : null;
    if (sourceId == null || !host) return;
    used.set(sourceId, (used.get(sourceId) ?? new Set()).add(host));
  };
  if (all.length > 0) {
    const rows = await db.select({ sourceId: services.sourceId, repoUrl: services.repoUrl }).from(services).where(isNotNull(services.sourceId));
    for (const row of rows) note(row.sourceId, row.repoUrl);
    // A service moved to a GitHub App gets its previous source back when it is unlinked.
    const links = await db
      .select({ sourceId: serviceGithubLinks.previousSourceId, repoUrl: services.repoUrl })
      .from(serviceGithubLinks)
      .innerJoin(services, eq(services.id, serviceGithubLinks.serviceId))
      .where(isNotNull(serviceGithubLinks.previousSourceId));
    for (const row of links) note(row.sourceId, row.repoUrl);
    const gitops = await getSettingJson<{ sourceId?: number | null; repoUrl?: string }>(db, 'instance_gitops', null);
    note(gitops?.sourceId, gitops?.repoUrl);
  }
  const hosts: TokenHosts = {};
  const review: Array<{ sourceId: number; name: string; hosts: string[] }> = [];
  for (const src of all) {
    const uses = used.get(src.id);
    // In use nowhere: unclaimed, unless its base URL says where it belongs.
    if (!uses && !src.baseUrl) continue;
    const declared = declaredTokenHost(src);
    const extra = [...(uses ?? [])].filter((h) => h !== declared).sort();
    hosts[String(src.id)] = extra;
    if (extra.length > 0) review.push({ sourceId: src.id, name: src.name, hosts: extra });
  }
  await setSettingJson(db, GIT_TOKEN_HOSTS_KEY, hosts);
  if (review.length > 0) {
    await audit(db, null, 'source.token_hosts_seeded', review.map((r) => `${r.name} → ${r.hosts.join(', ')}`).join('; '), { sources: review });
    log?.('Git source tokens stay allowed on these hosts because services use them there today — review them under System → Sources', { sources: review });
  }
  return hosts;
}

/** Every write touches one source's entry only, so concurrent edits of two sources never undo one another. */
async function writeEntry(db: DB, sourceId: number, hosts: string[] | null): Promise<void> {
  await ensureTokenHostsInitialised(db);
  const base = sql`CASE WHEN json_type(${settings.value}) = 'object' THEN ${settings.value} ELSE '{}' END`;
  const path = `$."${sourceId}"`;
  await db
    .update(settings)
    .set({
      value: hosts === null ? sql`json_remove(${base}, ${path})` : sql`json_set(${base}, ${path}, json(${JSON.stringify(hosts)}))`,
      updatedAt: new Date(),
    })
    .where(eq(settings.key, GIT_TOKEN_HOSTS_KEY));
}

/** Replace the stored hosts of a source (sources API); null forgets them (deleted, or created without a host of its own). */
export async function setTokenHosts(db: DB, sourceId: number, hosts: string[] | null): Promise<void> {
  await writeEntry(db, sourceId, hosts && (normalise({ [sourceId]: hosts })[String(sourceId)] ?? []));
}

/** No host is known for the source yet: the first one an operator saves may bind it. */
function unclaimed(src: HostSource, stored: string[] | undefined): boolean {
  return !src.baseUrl && (stored === undefined || (stored.length === 0 && declaredTokenHost(src) === null));
}

/**
 * Bind an unclaimed source to the host of a repository. Callers MUST only
 * invoke this for an operator's own action (attaching the source, saving the
 * address): a member must never choose where an operator's token goes. A
 * source that already has a host is left as it is, so editing a service never
 * widens it.
 */
export async function claimTokenHost(db: DB, sourceId: number | null | undefined, repoUrl: string | null | undefined): Promise<void> {
  const host = repoUrl ? tokenHostOf(repoUrl) : null;
  if (sourceId == null || !host) return;
  const src = await db.query.sources.findFirst({ where: eq(sources.id, sourceId) });
  if (!src || !hasTokenHosts(src.type)) return;
  if (!unclaimed(src, (await ensureTokenHostsInitialised(db))[String(src.id)])) return;
  await writeEntry(db, src.id, host === declaredTokenHost(src) ? [] : [host]);
  await audit(db, null, 'source.token_host_bound', `${src.name} → ${host}`, { sourceId: src.id, host });
}

/**
 * Throws (400 `source_host_mismatch`) when `repoUrl` is an http(s) address on
 * a host this source's token does not belong to. `allowUnclaimed` is for an
 * operator's one-off read (the analysis of a pasted address): it lets a
 * source with no host yet through, and binds nothing.
 */
export async function assertTokenHost(db: DB, src: HostSource, repoUrl: string, opts: { allowUnclaimed?: boolean } = {}): Promise<void> {
  const host = tokenHostOf(repoUrl);
  if (host === null) return;
  // The public providers serve https only; over http the token would travel in clear text.
  if (/^http:/i.test(repoUrl.trim()) && Object.values(PROVIDER_HOSTS).includes(host)) {
    throw badRequest(
      `Refusing to send the token of source "${src.name}" to ${host} over http, where it can be read on the way. Use https://${host} in the repository URL.`,
      'source_host_mismatch',
    );
  }
  const declared = declaredTokenHost(src);
  if (host !== '' && host === declared) return;
  const stored = (await ensureTokenHostsInitialised(db))[String(src.id)];
  if (host !== '' && (stored?.includes(host) || (opts.allowUnclaimed && unclaimed(src, stored)))) return;
  const to = host || 'the host in this repository URL';
  const known = [...(declared ? [declared] : []), ...(stored ?? [])];
  throw badRequest(
    `Refusing to send the token of source "${src.name}" to ${to}: ` +
      (known.length > 0 ? `it belongs to ${known.join(', ')}. ` : 'no host is set for this source yet. ') +
      (host
        ? `Select a source for ${host}, or add ${host} to this source's token hosts (System → Sources).`
        : 'Correct the repository URL.'),
    'source_host_mismatch',
  );
}
