import { z } from '@oxog/vld';

// ── Credential inventory (N16) ─────────────────────────────────────────
// One list of every secret the panel issued: who made it, how old it is,
// when it was last used and whether it still works. Each kind had its own
// page, and an operator could not even list another member's API tokens.
// A view is metadata only: no value and no hash is ever part of one.

/** The kinds of credential the inventory lists. */
export const credentialKinds = z.enum([
  /** An API token: the CLI, CI, scripts and MCP clients act as their owner. */
  'api_token',
  /** An identity provider's SCIM bearer. */
  'scim_token',
  /** A CI runner's token. */
  'ci_runner',
  /** The shared secret the panel and a node's agent speak with. */
  'node_agent',
  /** A registry push webhook's URL (Docker Hub, GHCR, Harbor, a CI step). */
  'registry_hook',
  /** A service's error-ingest key. */
  'error_ingest',
  /** A service's redeploy URL. */
  'deploy_hook',
  /** A service's status badge URL. */
  'status_badge',
  /** The secret an operator hands to a node before it may announce itself. */
  'agent_enrolment',
]);
export type CredentialKind = z.infer<typeof credentialKinds>;

/** Whether a credential can be used now. */
export const credentialStates = z.enum([
  /** It works. */
  'active',
  /** Its expiry has passed. */
  'expired',
  /** It was withdrawn; the row stays for its history. */
  'revoked',
  /** A node that waits for approval; its secret is not used until then. */
  'pending',
]);
export type CredentialState = z.infer<typeof credentialStates>;

/**
 * Who replaces a credential. The service routes make the caller the
 * identity a hook deploys as, so replacing a member's credential stays with
 * the member or with a member of its service; the inventory says where that
 * starts. Withdrawing one is an operator's (`revocable`).
 */
export const credentialRotation = z.enum([
  /** Only the member it acts as, from their own API tokens page. */
  'owner',
  /** Any member of its service, from the service's page. */
  'member',
  /** An operator, from the panel's settings. */
  'operator',
]);
export type CredentialRotation = z.infer<typeof credentialRotation>;

const count = z.number().int().nonnegative();
const iso = z.string().datetime();

export const credentialOwner = z.object({ id: z.number().int().positive(), email: z.string() });
export const credentialSubject = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  kind: z.enum(['workspace', 'service']),
});

export const credentialView = z.object({
  kind: credentialKinds,
  /** Its id in its own table; the service's id for a service's secret; 0 for the one enrolment secret. */
  id: z.number().int().nonnegative(),
  /** The token's, runner's or node's name; the service's name for its secrets. */
  name: z.string().min(1),
  /** The member it acts as or who made it, when the panel records one. */
  owner: credentialOwner.nullable(),
  /** What it was made for, when it belongs to something else. */
  subject: credentialSubject.nullable(),
  /** An API token's scopes; absent for every other kind. */
  scopes: z.array(z.string()).optional(),
  /** When the secret in use now was made; null where the panel does not record it. */
  createdAt: iso.nullable(),
  lastUsedAt: iso.nullable(),
  expiresAt: iso.nullable(),
  revokedAt: iso.nullable(),
  /** Whole days since the secret was made; null when that is not recorded. */
  ageDays: z.number().int().nonnegative().nullable(),
  state: credentialStates,
  rotation: credentialRotation,
  /**
   * An operator can withdraw it from the inventory. False for a node's
   * secret, which leaves with its node, and for a credential already
   * withdrawn or not in use yet.
   */
  revocable: z.boolean(),
});
export type CredentialView = z.infer<typeof credentialView>;

/** A credential named in a path: its kind, and its id as the inventory lists it. */
export const credentialRefParams = z.object({
  kind: credentialKinds,
  id: z
    .string()
    .regex(/^\d{1,9}$/, 'Invalid id parameter')
    .transform(Number),
});
export type CredentialRefParams = z.infer<typeof credentialRefParams>;

/** What withdrawing a credential answers: the fact and when, never a value. */
export const credentialRevoked = z.object({
  kind: credentialKinds,
  id: z.number().int().nonnegative(),
  name: z.string(),
  state: z.literal('revoked'),
  revokedAt: iso,
});
export type CredentialRevoked = z.infer<typeof credentialRevoked>;

/** Counted over the whole inventory, whatever the filter asked for. */
export const credentialSummary = z.object({
  total: count,
  active: count,
  expired: count,
  revoked: count,
  pending: count,
  byKind: z.object({
    api_token: count,
    scim_token: count,
    ci_runner: count,
    node_agent: count,
    registry_hook: count,
    error_ingest: count,
    deploy_hook: count,
    status_badge: count,
    agent_enrolment: count,
  }),
});
export type CredentialSummary = z.infer<typeof credentialSummary>;

export const credentialListQuery = z.object({
  /** One kind; every kind when absent. */
  kind: credentialKinds.optional(),
  /** One state; every state when absent. */
  state: credentialStates.optional(),
});
export type CredentialListQuery = z.infer<typeof credentialListQuery>;

/** One entry of the outside-the-panel guidance (N16). */
export const credentialExternal = z.object({
  id: z.string().min(1),
  title: z.string(),
  /** Where the credential lives and what the panel uses it for. */
  lives: z.string(),
  /** How its rotation starts. */
  rotation: z.string(),
  /** What breaks, or stays readable, until every place is rotated. */
  caveat: z.string(),
});
export type CredentialExternal = z.infer<typeof credentialExternal>;

export const credentialInventory = z.object({
  /** The credentials that pass the filter: by kind, then newest first. */
  credentials: z.array(credentialView),
  summary: credentialSummary,
  /**
   * N16: credentials the panel did not issue and cannot see or revoke, with
   * where each lives and how its rotation starts. The panel's operation
   * depends on them (image pulls, checkouts, node maintenance, off-site
   * backups), so an operator rotating keys finds them beside the inventory.
   */
  external: z.array(credentialExternal),
});
export type CredentialInventory = z.infer<typeof credentialInventory>;
