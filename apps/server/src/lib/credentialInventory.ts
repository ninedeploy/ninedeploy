import { eq, inArray, isNotNull, like, or } from 'drizzle-orm';
import { apiTokens, ciRunners, scimTokens, servers, services, settings, users, workspaces, type DB } from '@ninedeploy/db';
import {
  credentialKinds,
  type CredentialExternal,
  type CredentialInventory,
  type CredentialListQuery,
  type CredentialState,
  type CredentialSummary,
  type CredentialView,
} from '@ninedeploy/schemas';
import { ENROLMENT_SETTING_KEY, getEnrolmentToken } from './enrolment.js';
import { ERROR_INGEST_PREFIX } from './errorIngest.js';
import { OWNED_SETTING_SCHEMAS, ownedSettingPrefixOf } from './ownedSettingSchemas.js';
import { REGISTRY_HOOK_PREFIX } from './registryHooks.js';

/**
 * N16: the inventory of every secret the panel issued. Each kind lives in
 * its own table or settings row and had its own page, and nothing listed
 * them together, so a token nobody remembered outlived the member who made
 * it. This reads metadata only: no value and no hash leaves here.
 *
 * A row is listed when the route that checks its secret would take it. A
 * settings row that does not match its declared shape reads as unset there,
 * and a secret whose service is gone answers 404, so neither is listed.
 */

const DAY_MS = 86_400_000;

/** A view before `revocable` is decided, which is the same rule for every kind. */
type Stored = Omit<CredentialView, 'revocable'>;

/** An ISO string, or null for a missing or unreadable time. */
const iso = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'string' || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Whole days since `createdAt`, never negative (a clock that moved back). */
const ageDays = (createdAt: string | null, now: number): number | null =>
  createdAt === null ? null : Math.max(0, Math.floor((now - Date.parse(createdAt)) / DAY_MS));

const emptySummary = (): CredentialSummary => ({
  total: 0,
  active: 0,
  expired: 0,
  revoked: 0,
  pending: 0,
  byKind: {
    api_token: 0,
    scim_token: 0,
    ci_runner: 0,
    node_agent: 0,
    registry_hook: 0,
    error_ingest: 0,
    deploy_hook: 0,
    status_badge: 0,
    agent_enrolment: 0,
  },
});

async function apiTokenViews(db: DB, now: number): Promise<Stored[]> {
  const rows = await db
    .select({
      id: apiTokens.id,
      name: apiTokens.name,
      scopes: apiTokens.scopes,
      userId: apiTokens.userId,
      createdAt: apiTokens.createdAt,
      lastUsedAt: apiTokens.lastUsedAt,
      expiresAt: apiTokens.expiresAt,
      email: users.email,
    })
    .from(apiTokens)
    .leftJoin(users, eq(apiTokens.userId, users.id));
  return rows.map((r) => {
    const createdAt = iso(r.createdAt);
    const expiresAt = iso(r.expiresAt);
    const state: CredentialState = expiresAt !== null && Date.parse(expiresAt) <= now ? 'expired' : 'active';
    return {
      kind: 'api_token',
      id: r.id,
      name: r.name,
      owner: r.email === null ? null : { id: r.userId, email: r.email },
      subject: null,
      scopes: Array.isArray(r.scopes) ? r.scopes : [],
      createdAt,
      lastUsedAt: iso(r.lastUsedAt),
      expiresAt,
      revokedAt: null,
      ageDays: ageDays(createdAt, now),
      state,
      rotation: 'owner',
    };
  });
}

async function scimTokenViews(db: DB, now: number): Promise<Stored[]> {
  const rows = await db
    .select({
      id: scimTokens.id,
      name: scimTokens.name,
      workspaceId: scimTokens.workspaceId,
      createdAt: scimTokens.createdAt,
      lastUsedAt: scimTokens.lastUsedAt,
      revokedAt: scimTokens.revokedAt,
      workspaceName: workspaces.name,
    })
    .from(scimTokens)
    .leftJoin(workspaces, eq(scimTokens.workspaceId, workspaces.id));
  return rows.map((r) => {
    const createdAt = iso(r.createdAt);
    const revokedAt = iso(r.revokedAt);
    return {
      kind: 'scim_token',
      id: r.id,
      name: r.name,
      // Who made a SCIM token is not recorded: any operator may.
      owner: null,
      subject: r.workspaceName === null ? null : { id: r.workspaceId, name: r.workspaceName, kind: 'workspace' as const },
      createdAt,
      lastUsedAt: iso(r.lastUsedAt),
      expiresAt: null,
      revokedAt,
      ageDays: ageDays(createdAt, now),
      state: revokedAt === null ? 'active' : 'revoked',
      rotation: 'operator',
    };
  });
}

async function runnerViews(db: DB, now: number): Promise<Stored[]> {
  const rows = await db
    .select({
      id: ciRunners.id,
      name: ciRunners.name,
      createdAt: ciRunners.createdAt,
      lastSeenAt: ciRunners.lastSeenAt,
      revokedAt: ciRunners.revokedAt,
      createdBy: ciRunners.createdBy,
      email: users.email,
    })
    .from(ciRunners)
    .leftJoin(users, eq(ciRunners.createdBy, users.id));
  return rows.map((r) => {
    const createdAt = iso(r.createdAt);
    const revokedAt = iso(r.revokedAt);
    return {
      kind: 'ci_runner',
      id: r.id,
      name: r.name,
      owner: r.createdBy === null || r.email === null ? null : { id: r.createdBy, email: r.email },
      subject: null,
      createdAt,
      lastUsedAt: iso(r.lastSeenAt),
      expiresAt: null,
      revokedAt,
      ageDays: ageDays(createdAt, now),
      state: revokedAt === null ? 'active' : 'revoked',
      rotation: 'operator',
    };
  });
}

async function nodeViews(db: DB, now: number): Promise<Stored[]> {
  // A node that waits for approval is never contacted, so its secret is not
  // in use until an operator approves it.
  const rows = await db.select({ id: servers.id, name: servers.name, status: servers.status, createdAt: servers.createdAt, lastSeenAt: servers.lastSeenAt }).from(servers);
  return rows.map((r) => {
    const createdAt = iso(r.createdAt);
    return {
      kind: 'node_agent',
      id: r.id,
      name: r.name,
      owner: null,
      subject: null,
      createdAt,
      lastUsedAt: iso(r.lastSeenAt),
      expiresAt: null,
      revokedAt: null,
      ageDays: ageDays(createdAt, now),
      state: r.status === 'pending' ? 'pending' : 'active',
      rotation: 'operator',
    };
  });
}

/** The two secrets that are columns of a service: neither records when it was made. */
async function serviceColumnViews(db: DB): Promise<Stored[]> {
  const rows = await db
    .select({
      id: services.id,
      name: services.name,
      deployHookToken: services.deployHookToken,
      deployHookUserId: services.deployHookUserId,
      badgeToken: services.badgeToken,
      email: users.email,
    })
    .from(services)
    .leftJoin(users, eq(services.deployHookUserId, users.id))
    .where(or(isNotNull(services.deployHookToken), isNotNull(services.badgeToken)));
  return rows.flatMap((r) => {
    const out: Stored[] = [];
    const base = {
      id: r.id,
      name: r.name,
      subject: { id: r.id, name: r.name, kind: 'service' as const },
      createdAt: null,
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      ageDays: null,
      state: 'active' as const,
      rotation: 'member' as const,
    };
    if (r.deployHookToken !== null) {
      out.push({
        ...base,
        kind: 'deploy_hook',
        owner: r.deployHookUserId === null || r.email === null ? null : { id: r.deployHookUserId, email: r.email },
      });
    }
    if (r.badgeToken !== null) out.push({ ...base, kind: 'status_badge', owner: null });
    return out;
  });
}

/** The JSON a settings row holds, read as the route that checks the secret reads it. */
const asJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/**
 * A stored secret through its declared shape, or null when it does not
 * match: such a row reads as unset everywhere its secret is checked.
 */
function storedSecret(key: string, value: unknown): Record<string, unknown> | null {
  const prefix = ownedSettingPrefixOf(key);
  const schema = prefix ? OWNED_SETTING_SCHEMAS[prefix] : undefined;
  if (!schema) return null;
  const parsed = schema.safeParse(asJson(value));
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

/** The id a `<prefix><id>` settings row is keyed by; 0 when it is not one. */
function idAfter(prefix: string, key: string): number {
  const rest = key.slice(prefix.length);
  return /^\d{1,9}$/.test(rest) ? Number(rest) : 0;
}

/** Registry webhooks and error-ingest keys (settings rows), and the one enrolment secret. */
async function settingViews(db: DB, now: number): Promise<Stored[]> {
  const rows = await db
    .select({ key: settings.key, value: settings.value, updatedAt: settings.updatedAt })
    .from(settings)
    .where(
      or(
        like(settings.key, `${REGISTRY_HOOK_PREFIX}%`),
        like(settings.key, `${ERROR_INGEST_PREFIX}%`),
        eq(settings.key, ENROLMENT_SETTING_KEY),
      ),
    );
  const out: Stored[] = [];
  const hooks: Array<{ serviceId: number; stored: Record<string, unknown> }> = [];
  const ingests: Array<{ serviceId: number; stored: Record<string, unknown> }> = [];
  for (const row of rows) {
    if (row.key === ENROLMENT_SETTING_KEY) {
      // Listed when the announce route would take it. getEnrolmentToken reads
      // an empty row, and one it can no longer decrypt, as not configured.
      // Only its answer is used: the value it decrypts is not kept anywhere.
      if ((await getEnrolmentToken(db)) !== null) {
        const createdAt = iso(row.updatedAt);
        out.push({
          kind: 'agent_enrolment',
          id: 0,
          name: 'Node enrolment',
          owner: null,
          subject: null,
          createdAt,
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
          ageDays: ageDays(createdAt, now),
          state: 'active',
          rotation: 'operator',
        });
      }
      continue;
    }
    const stored = storedSecret(row.key, row.value);
    if (!stored) continue;
    const isHook = row.key.startsWith(REGISTRY_HOOK_PREFIX);
    if (!isHook && !row.key.startsWith(ERROR_INGEST_PREFIX)) continue;
    const serviceId = idAfter(isHook ? REGISTRY_HOOK_PREFIX : ERROR_INGEST_PREFIX, row.key);
    if (serviceId === 0) continue;
    (isHook ? hooks : ingests).push({ serviceId, stored });
  }

  const serviceIds = [...new Set([...hooks, ...ingests].map((h) => h.serviceId))];
  const userIds = [...new Set(hooks.map((h) => h.stored.userId).filter((id): id is number => typeof id === 'number'))];
  const names = serviceIds.length ? db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds)) : [];
  const emailsOf = userIds.length ? db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, userIds)) : [];
  const [serviceRows, userRows] = await Promise.all([names, emailsOf]);
  const serviceNames = new Map(serviceRows.map((s) => [s.id, s.name]));
  const emails = new Map(userRows.map((u) => [u.id, u.email]));

  // A secret whose service is gone answers 404: it is not a working credential.
  const serviceSecret = (serviceId: number, createdAt: unknown) => {
    const name = serviceNames.get(serviceId);
    if (name === undefined) return null;
    const made = iso(createdAt);
    return { name, made, age: ageDays(made, now) };
  };
  for (const { serviceId, stored } of hooks) {
    const found = serviceSecret(serviceId, stored.createdAt);
    if (!found) continue;
    const ownerId = typeof stored.userId === 'number' ? stored.userId : null;
    let owner: CredentialView['owner'] = null;
    if (ownerId !== null) {
      const email = emails.get(ownerId);
      if (email !== undefined) owner = { id: ownerId, email };
    }
    out.push({
      kind: 'registry_hook',
      id: serviceId,
      name: found.name,
      owner,
      subject: { id: serviceId, name: found.name, kind: 'service' },
      createdAt: found.made,
      lastUsedAt: iso(stored.lastPushAt),
      expiresAt: null,
      revokedAt: null,
      ageDays: found.age,
      state: 'active',
      rotation: 'member',
    });
  }
  for (const { serviceId, stored } of ingests) {
    const found = serviceSecret(serviceId, stored.createdAt);
    if (!found) continue;
    // Who made an ingest key is not recorded: any member of the service may.
    out.push({
      kind: 'error_ingest',
      id: serviceId,
      name: found.name,
      owner: null,
      subject: { id: serviceId, name: found.name, kind: 'service' },
      createdAt: found.made,
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      ageDays: found.age,
      state: 'active',
      rotation: 'member',
    });
  }
  return out;
}

/**
 * N16: credentials that live outside the panel — the panel did not issue
 * them, cannot see them and cannot revoke them, but its operation depends on
 * them. Static entries: they exist per deployment (the host's Docker login,
 * the checkout's stored git credentials, the operator's node SSH keys, the
 * backup provider's keys), so nothing in the database answers for them; the
 * inventory carries the guidance so an operator rotating keys finds them
 * beside the secrets the panel does list.
 */
/** The four outside-the-panel entries, exported so tests compare against exactly what the inventory answers. */
export const EXTERNAL_GUIDANCE: CredentialExternal[] = [
  {
    id: 'docker_registry_login',
    title: "The hosts' Docker registry login",
    lives: "In the Docker daemon's credential store on the panel host and on every node — whatever `docker login` saved there. Image pulls of private images use it; the panel never sees the credential.",
    rotation: '`docker login` again on each host, as the puller user.',
    caveat: 'Until every host is logged in again, pulls of private images fail there; public images are unaffected.',
  },
  {
    id: 'git_host_credentials',
    title: 'Git credentials stored on build hosts',
    lives: "In the git credential store of the user a checkout runs as, on the host that builds — entries a checkout may have left (or that you added for private repositories). The panel's own source tokens are in the inventory; the host's stored copies are not.",
    rotation: "Rotate the source's token in the panel, and remove the host's stored entry (`git credential reject`), or replace it with your own.",
    caveat: 'A stale stored entry keeps working for private checkouts even after the panel-side token was rotated.',
  },
  {
    id: 'node_ssh_keys',
    title: 'Your SSH keys for the nodes',
    lives: "Wherever you keep them — the agent does not use SSH; this is your own path onto a node for maintenance. The panel cannot list or revoke these.",
    rotation: "On each node's `authorized_keys`, or in your own key management; then use the new key.",
    caveat: 'A removed key that is still loaded in an open session keeps working until that session ends.',
  },
  {
    id: 'backup_provider_keys',
    title: 'Off-site backup destination keys',
    lives: 'At your S3 provider; the panel stores the endpoint and key id/secret encrypted in its own database. The provider issued the key — the inventory does not track it.',
    rotation: "At the provider's console, then update the destination under Settings → Backups.",
    caveat: 'Off-site copies already uploaded stay readable with the old key until they are re-uploaded or the provider disables it.',
  },
];

/** Every credential on the instance, by kind, then newest first. */
export async function listCredentials(db: DB, query: CredentialListQuery = {}, now = new Date()): Promise<CredentialInventory> {
  const at = now.getTime();
  const groups = await Promise.all([
    apiTokenViews(db, at),
    scimTokenViews(db, at),
    runnerViews(db, at),
    nodeViews(db, at),
    serviceColumnViews(db),
    settingViews(db, at),
  ]);
  // A node's secret leaves with its node, and a credential already withdrawn
  // or not in use yet has nothing left to withdraw.
  const all: CredentialView[] = groups.flat().map((c) => ({ ...c, revocable: c.kind !== 'node_agent' && c.state !== 'revoked' && c.state !== 'pending' }));
  const summary = emptySummary();
  for (const c of all) {
    summary.total++;
    summary[c.state]++;
    summary.byKind[c.kind]++;
  }
  const order = credentialKinds.options;
  const credentials = all
    .filter((c) => (query.kind === undefined || c.kind === query.kind) && (query.state === undefined || c.state === query.state))
    .sort(
      (a, b) =>
        order.indexOf(a.kind) - order.indexOf(b.kind) ||
        (b.createdAt ?? '').localeCompare(a.createdAt ?? '') ||
        b.id - a.id,
    );
  return { credentials, summary, external: EXTERNAL_GUIDANCE };
}
