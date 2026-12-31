import { relations, sql } from 'drizzle-orm';
import { type AnySQLiteColumn, check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * NineDeploy — database schema (single source of truth).
 *
 * All tables live in one SQLite file. Timestamps are unix-epoch seconds.
 * Secrets are stored encrypted (AES-256-GCM) in their `*_encrypted` columns.
 */

// ─── helpers ──────────────────────────────────────────────────────────────
const id = () => integer('id').primaryKey({ autoIncrement: true });
const ts = (name: string) =>
  integer(name, { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`);
const tsUpdatable = (name: string) =>
  integer(name, { mode: 'timestamp' })
    .notNull()
    .default(sql`(unixepoch())`)
    .$onUpdate(() => new Date());

// ─── enums (stored as TEXT) ───────────────────────────────────────────────
// Global `userRole` was removed when the team model was made workspace-only.
// Authorization now flows from `workspace_members.role` for every action; the
// only operator-level shortcut is "is `owner`/`admin` in any workspace", which
// is computed at request time.
export const workspaceRole = ['owner', 'admin', 'member', 'viewer'] as const;
export const serviceType = ['pm2', 'docker', 'compose'] as const;
export const serviceStatus = [
  'idle',
  'deploying',
  'running',
  'stopped',
  'error',
  'deleting',
] as const;
// G4.4 added paketo and heroku (Cloud Native Buildpacks); the column is plain text, so no migration.
export const buildPack = ['auto', 'nixpacks', 'dockerfile', 'railpack', 'static', 'paketo', 'heroku'] as const;
export const deploymentStatus = [
  'queued',
  'building',
  'deploying',
  'running',
  // Was live once, replaced by a newer successful deploy of the same service.
  // History keeps these so the Deploys tab shows which build SERVED when —
  // without it every past deploy would read "running" forever.
  'superseded',
  'failed',
  'cancelled',
  // 0.16.13: a deploy into a lane with `require_approval` set waits here
  // until a workspace admin approves (→ queued) or rejects (→ cancelled).
  // The worker claims only `queued`, so a waiting row never builds.
  'awaiting_approval',
  'awaiting_ci',
] as const;
export const deploymentTrigger = ['user', 'webhook', 'cli', 'schedule'] as const;
export const domainStatus = ['pending', 'active', 'error'] as const;
// `github_app` (0.13) is created only by installation sync — never by the
// public create-source route. TypeScript-only: `sources.type` has no SQL CHECK.
export const sourceType = [
  'github',
  'gitlab',
  'gitea',
  'bitbucket',
  'custom',
  'registry',
  'github_app',
] as const;
export const backupScope = ['db', 'scheduled', 'volumes', 'full'] as const;
export const backupStatus = ['pending', 'running', 'completed', 'failed'] as const;
export const jobKind = ['deploy', 'exec', 'backup'] as const;
export const jobRunStatus = ['running', 'completed', 'failed'] as const;
export const serverStatus = ['offline', 'online', 'error', 'pending'] as const;
// 0.16 multi-node. Plain TEXT with no CHECK (a CHECK would rebuild the table).
export const serviceBuildOn = ['target', 'panel', 'server'] as const;
export const serviceOrchestrator = ['container', 'swarm'] as const;
export const imageTransferMethod = ['stream', 'registry', 'preload'] as const;
export const imageTransferStatus = ['running', 'completed', 'failed'] as const;

// ─── users & auth ─────────────────────────────────────────────────────────
export const users = sqliteTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name'),
  // Monotonic counter baked into issued JWTs (`ver` claim). Bumping it
  // (logout / role change / password change) invalidates all outstanding tokens
  // for the user without needing a server-side blocklist.
  tokenVersion: integer('token_version').notNull().default(0),
  // TOTP (2FA): secret encrypted at rest; null = never set up.
  totpSecretEncrypted: text('totp_secret_encrypted'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  // A new authenticator app that is not confirmed yet, while 2FA stays on with
  // the one above. Encrypted at rest; null = no replacement under way.
  totpPendingSecretEncrypted: text('totp_pending_secret_encrypted'),
  // Highest TOTP step already accepted for this user. A code is single-use:
  // replaying one inside the +/-1-step (90 s) drift window is refused because
  // its step is no longer strictly greater than this. Null = none used yet.
  totpLastStep: integer('totp_last_step'),
  // SCIM 2.0 provisioning: the IdP's immutable external id for this account
  // (join key for PUT/PATCH/DELETE from Okta/Entra et al). Null = local user.
  scimExternalId: text('scim_external_id'),
  // Non-null = the account was deactivated via SCIM (deprovisioned): login is
  // denied, sessions and API tokens were revoked at deactivation time.
  deactivatedAt: integer('deactivated_at', { mode: 'timestamp' }),
  // The workspace whose SCIM token performed the deactivation. Only that
  // workspace's IdP may lift it — another tenant's push must not undo it.
  // Plain integer (no FK): the workspace may be deleted later.
  deactivatedByWorkspaceId: integer('deactivated_by_workspace_id'),
  // Instance-level operator flag.
  //
  // This is DELIBERATELY not derived from workspace membership. It used to be:
  // "operator" meant "owner/admin in at least one workspace", and because any
  // authenticated user can create a workspace they own (POST /v1/workspaces),
  // every member could promote themselves to full instance operator — which
  // gates host-privileged features (PM2/compose deploys, lifecycle hooks,
  // docker-socket templates) and therefore meant host code execution.
  //
  // The flag is set at bootstrap (first user) and can only be granted or
  // revoked by an existing instance operator. Workspace roles stay purely
  // workspace-scoped. See `lib/resourceAccess.ts`.
  isInstanceOperator: integer('is_instance_operator', { mode: 'boolean' }).notNull().default(false),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

export const apiTokens = sqliteTable(
  'api_tokens',
  {
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // The token presented by clients is hashed (sha256) before comparison.
    hash: text('hash').notNull().unique(),
    scopes: text('scopes', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
  },
  // Plain index (NOT unique): a user may hold many API tokens. The previous
  // uniqueIndex here silently capped every user to a single token.
  (t) => ({ userIdx: index('api_tokens_user_idx').on(t.userId) }),
);

// WebAuthn (passkey) credentials: one row per registered authenticator.
// publicKey is the COSE public key bytes (base64url); counter tracks the
// signature counter for clone detection.
export const webauthnCredentials = sqliteTable(
  'webauthn_credentials',
  {
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull().unique(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    name: text('name').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({ userIdx: index('webauthn_credentials_user_idx').on(t.userId) }),
);

// Per-session rows backing refresh tokens. `jti` matches the JWT claim; a
// revoked/expired row makes the corresponding refresh token unusable even
// before password/tokenVersion changes.
export const sessions = sqliteTable(
  'sessions',
  {
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    jti: text('jti').notNull().unique(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: ts('created_at'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
  },
  (t) => ({
    userIdx: index('sessions_user_idx').on(t.userId),
    // r545: the hourly dead-session sweep deletes
    // `WHERE expires_at < ? OR revoked_at < ?`; one index per OR term lets
    // SQLite answer it from both indexes instead of scanning every login row.
    expiresIdx: index('sessions_expires_idx').on(t.expiresAt),
    revokedIdx: index('sessions_revoked_idx').on(t.revokedAt),
  }),
);

// ─── workspaces & teams ───────────────────────────────────────────────────
export const workspaces = sqliteTable('workspaces', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  description: text('description'),
  ownerId: integer('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  // ── N17: the workspace's limits, set by an instance operator (0 = no
  // limit, the default, so an upgrade changes nothing). Enforced by
  // lib/workspaceLimits.ts at the one place a service joins a workspace and
  // at every database insert; the deploy worker holds a queued deploy while
  // the workspace runs its limit of deploys.
  maxServices: integer('max_services').notNull().default(0),
  maxDatabases: integer('max_databases').notNull().default(0),
  maxConcurrentDeploys: integer('max_concurrent_deploys').notNull().default(0),
  // ── N17: the workspace's CPU and memory budgets in milli-CPU and MB (0 = no
  // budget). What a Docker service holds against them is its declared limit
  // times the most containers it can run at once; lib/workspaceLimits.ts
  // refuses a join or a change that needs more than the budget has.
  maxCpuMilli: integer('max_cpu_milli').notNull().default(0),
  maxMemoryMb: integer('max_memory_mb').notNull().default(0),
  // ── N17: the workspace's backup storage budget in MB (0 = none). What its
  // backups occupy is the completed size of every backup of its databases —
  // their dumps, and the backups of their volumes (a WAL archive, an
  // upgrade's or a standby's copy); lib/workspaceLimits.ts refuses a backup
  // before it is taken and never deletes one already taken.
  maxBackupStorageMb: integer('max_backup_storage_mb').notNull().default(0),
  // ── N17: the workspace's volume storage budget in MB (0 = none). What its
  // volumes occupy is known only from the hourly disk samples
  // (lib/diskUsage.ts), so nothing is refused: the Doctor says when a
  // workspace is over, and the limits card shows the meter.
  maxVolumeStorageMb: integer('max_volume_storage_mb').notNull().default(0),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

export const workspaceMembers = sqliteTable(
  'workspace_members',
  {
    id: id(),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: workspaceRole }).notNull().default('member'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    workspaceUserIdx: uniqueIndex('workspace_members_workspace_user_idx').on(t.workspaceId, t.userId),
    userIdx: index('workspace_members_user_idx').on(t.userId),
  }),
);

// ─── email template overrides (G-30) ───────────────────────────────────────
// One row per (workspace, name) overrides the subject + text
// of a built-in transactional email. The (workspace_id, name)
// pair is the unique key; the renderer falls back to the
// built-in default when no override exists.
export const emailTemplateOverrides = sqliteTable(
  'email_template_overrides',
  {
    id: id(),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    // Same string set as `lib/emailTemplates.ts` DEFAULTS keys.
    // Validated at the route layer; the column is plain text
    // to keep the migration add-only.
    name: text('name').notNull(),
    subject: text('subject').notNull(),
    text: text('text').notNull(),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    workspaceNameIdx: uniqueIndex('email_template_overrides_workspace_name_idx').on(t.workspaceId, t.name),
  }),
);

export const oidcProviders = sqliteTable('oidc_providers', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  issuerUrl: text('issuer_url'),
  clientId: text('client_id').notNull(),
  clientSecretEncrypted: text('client_secret_encrypted').notNull(),
  scopes: text('scopes').notNull().default('openid profile email'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  autoEnroll: integer('auto_enroll', { mode: 'boolean' }).notNull().default(true),
  defaultRole: text('default_role', { enum: workspaceRole }).notNull().default('member'),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

/** Explicit external identities: email coincidence never establishes an account link. */
export const oauthIdentities = sqliteTable('oauth_identities', {
  id: id(),
  providerId: integer('provider_id').notNull().references(() => oidcProviders.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  providerFingerprint: text('provider_fingerprint').notNull(),
  createdAt: ts('created_at'),
}, (t) => ({
  identityIdx: uniqueIndex('oauth_identities_provider_subject_unique').on(t.providerId, t.subject),
  userIdx: index('oauth_identities_user_idx').on(t.userId),
}));

// Pending workspace invitations. One row per (workspace, email) — the row is
// created when an owner/admin invites an address that does not yet have a
// `users` row (or that we want to onboard into a specific role). A non-null
// `token` is the shareable accept URL handle; a non-null `acceptedAt` means
// the invite was consumed (and a `users` row exists at the address by then).
export const workspaceInvitations = sqliteTable(
  'workspace_invitations',
  {
    id: id(),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role', { enum: workspaceRole }).notNull().default('member'),
    // Opaque random token used in the public accept URL. Unguessable from
    // outside (32 bytes hex) so it can be sent over email without further
    // obfuscation; only the hash is needed server-side to look the row up.
    token: text('token').notNull().unique(),
    invitedByUserId: integer('invited_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    acceptedAt: integer('accepted_at', { mode: 'timestamp' }),
    acceptedByUserId: integer('accepted_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    // One outstanding (non-revoked, unaccepted) invite per (workspace, email).
    // Once consumed, a fresh invite to the same address is allowed (separate
    // row) so a re-add after a member was removed can be tracked independently.
    // r301: the index is PARTIAL so that promise holds. It was a full unique
    // on (workspace_id, email) until 0064, which made revoke → re-invite the
    // same address (and re-invite after an accepted member was deleted) a
    // 500 on the constraint — the create path only refreshes a PENDING row.
    workspaceEmailIdx: uniqueIndex('workspace_invitations_workspace_email_idx')
      .on(t.workspaceId, t.email)
      .where(sql`accepted_at IS NULL AND revoked_at IS NULL`),
    workspaceIdx: index('workspace_invitations_workspace_idx').on(t.workspaceId),
    emailIdx: index('workspace_invitations_email_idx').on(t.email),
  }),
);

// ─── projects & services ──────────────────────────────────────────────────
export const projects = sqliteTable('projects', {
  id: id(),
  workspaceId: integer('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  description: text('description'),
  /** X4: on, the project's services reach each other by service name over the project's own bridge (`lib/projectNetwork.ts`). */
  privateNetwork: integer('private_network', { mode: 'boolean' }).notNull().default(false),
  /**
   * F2504: the bridge carries the project's id (`nd-proj-<id>_<slug>`), so a
   * later project of the same slug never gets it. False only for a project
   * made before migration 0145: its containers are on `nd-proj-<slug>` already.
   * The column's own SQL default is false for that reason; Drizzle writes this one into every insert.
   */
  networkById: integer('network_by_id', { mode: 'boolean' }).notNull().default(true),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

// Labels are workspace-scoped free-form tags (color + name). A service can
// carry many labels; labels themselves live inside a workspace and a label
// row deleted by the workspace cascade removes all service_labels rows too.
export const labels = sqliteTable(
  'labels',
  {
    id: id(),
    workspaceId: integer('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull().default('indigo'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    workspaceNameIdx: uniqueIndex('labels_workspace_name_idx').on(t.workspaceId, t.name),
    workspaceIdx: index('labels_workspace_idx').on(t.workspaceId),
  }),
);

/**
 * Environment = a named deployment lane (production / staging / development)
 * inside a workspace. Services opt in via `services.environment_id`
 * (nullable — ungrouped services are not part of any lane). The promote
 * flow (copying a build from one lane to the next) builds on this.
 */
export const environments = sqliteTable(
  'environments',
  {
    id: id(),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    // 0.16.13 (0091), both off by default. `protected`: the lane's variable
    // values, logs and shells are for workspace admins only. `requireApproval`:
    // every deploy into the lane waits for an admin (`awaiting_approval`).
    protected: integer('protected', { mode: 'boolean' }).notNull().default(false),
    requireApproval: integer('require_approval', { mode: 'boolean' }).notNull().default(false),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    workspaceNameIdx: uniqueIndex('environments_workspace_name_idx').on(t.workspaceId, t.name),
    workspaceIdx: index('environments_workspace_idx').on(t.workspaceId),
  }),
);

// N-N: services ↔ projects. Replaces the legacy single `services.project_id`
// FK. A service can be linked to multiple projects (and live in multiple
// workspaces via `service_workspaces`) so the top-bar filter can compose
// across dimensions.
export const serviceProjects = sqliteTable(
  'service_projects',
  {
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serviceId, t.projectId] }),
    projectIdx: index('service_projects_project_idx').on(t.projectId),
  }),
);

// N-N: services ↔ workspaces. A service can belong to many workspaces; the
// effective list is the union of explicit `service_workspaces` rows.
export const serviceWorkspaces = sqliteTable(
  'service_workspaces',
  {
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serviceId, t.workspaceId] }),
    workspaceIdx: index('service_workspaces_workspace_idx').on(t.workspaceId),
  }),
);

// N-N: services ↔ labels. A label grants cross-cutting tagging that isn't
// tied to the project hierarchy (e.g. "production", "staging", "team-x").
export const serviceLabels = sqliteTable(
  'service_labels',
  {
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    labelId: integer('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serviceId, t.labelId] }),
    labelIdx: index('service_labels_label_idx').on(t.labelId),
  }),
);

export const services = sqliteTable(
  'services',
  {
    id: id(),
    // `projectId` is GONE — see `serviceProjects`. The column used to gate
    // access on a single project; with N-N tag scopes the row is decided
    // per-request from `service_projects` + `service_workspaces`.
    ownerUserId: integer('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    type: text('type', { enum: serviceType }).notNull().default('docker'),
    status: text('status', { enum: serviceStatus }).notNull().default('idle'),
    repoUrl: text('repo_url'),
    branch: text('branch').notNull().default('main'),
    commitSha: text('commit_sha'),
    sourceId: integer('source_id').references(() => sources.id, { onDelete: 'set null' }),
    // Image-based deploy (no repo): skip git+build and run this image directly.
    image: text('image'),
    // Watchtower-style digest watch: the auto-update sweep probes the registry
    // for this image's tag and enqueues a re-deploy when the digest moved.
    // Image-based services only (the resulting deployment routes to the
    // node's agent for remote services — see lib/autoUpdate.ts).
    autoUpdate: integer('auto_update', { mode: 'boolean' }).notNull().default(false),
    // Last registry manifest digest the sweep observed for this service's
    // tag. The FIRST observation is a baseline only — an update deploys from
    // the second change onward, so enabling the toggle never redeploys.
    autoUpdateDigest: text('auto_update_digest'),
    // Optional container path to mount a persistent named volume (nd-svc-<slug>-data).
    volumeMount: text('volume_mount'),
    port: integer('port'),
    // Direct host port mapping (e.g. 8080) for domain-less external access.
    publishedPort: integer('published_port'),
    healthPath: text('health_path').notNull().default('/'),
    // 0.16.1: how long a deploy waits for the new container to answer its
    // healthcheck, in seconds. Null = the 300 s every deploy used before.
    healthTimeoutSeconds: integer('health_timeout_seconds'),
    // 0.16.1: 'running' = the deploy's healthcheck only waits for the
    // container to stay up (UDP game servers, workers with no HTTP or TCP
    // port). Null = the HTTP/TCP probe every deploy used before.
    // 0.16.3: 'command' = `health_command` must exit 0 inside the container.
    healthCheck: text('health_check').$type<'http' | 'running' | 'command' | 'http-strict' | 'tcp'>(),
    // 0.16.3: the shell command of the 'command' healthcheck (`sh -c`); null otherwise.
    healthCommand: text('health_command'),
    // 0.16.3: user Docker labels on the container (JSON object); null = none.
    dockerLabels: text('docker_labels', { mode: 'json' }).$type<Record<string, string>>(),
    // 0.16.3: replace Git LFS pointer files with their content after checkout
    // (lib/gitLfs.ts). Off = the pointers are built as they are, as before.
    gitLfs: integer('git_lfs', { mode: 'boolean' }).notNull().default(false),
    // 0.16.1: operator-set container options for docker services (GPUs,
    // /dev/shm size, init, open-file limit, added capabilities). Null = none,
    // the `docker run` line every deploy used before.
    runtimeOptions: text('runtime_options', { mode: 'json' }).$type<ServiceRuntimeOptions>(),
    // 0.16.9: canary releases (engine/canary.ts). Null = a deploy switches
    // all traffic at once, as every deploy did before.
    canary: text('canary', { mode: 'json' }).$type<ServiceCanaryConfig>(),
    // 0.16.10: autoscaling (lib/autoscaler.ts). Null = `replicas`
    // containers, as every service had before.
    autoscale: text('autoscale', { mode: 'json' }).$type<ServiceAutoscaleConfig>(),
    // 0.16.11 scale to zero (lib/sleep.ts): minutes without a request before
    // the service sleeps, and when it went to sleep. Null = never sleeps /
    // awake, which every service was before.
    sleepAfterMinutes: integer('sleep_after_minutes'),
    asleepAt: integer('asleep_at', { mode: 'timestamp' }),
    // 0.16.1: the secret in the public status-badge URL
    // (`/v1/badges/<token>.svg`). Null = no badge, the default.
    badgeToken: text('badge_token'),
    // 0.16.1+ deploy hook: the secret in `POST /v1/deploy-hooks/<token>` (a CI
    // redeploy without a Git webhook). Null = no hook, the default. The hook
    // runs as the member who created it, re-checked on every call, and never
    // with more operator authority than that request had.
    deployHookToken: text('deploy_hook_token'),
    deployHookUserId: integer('deploy_hook_user_id').references((): AnySQLiteColumn => users.id, { onDelete: 'set null' }),
    deployHookOperator: integer('deploy_hook_operator', { mode: 'boolean' }).notNull().default(false),
    // 0.16.1: extra host ports of a docker service, TCP or UDP, single or
    // ranges, optionally on one host IP (`-p 203.0.113.7:27015-27030:27015-27030/udp`).
    // Null = none, the default.
    portMappings: text('port_mappings', { mode: 'json' }).$type<ServicePortMapping[]>(),
    // Runtime identifier: pm2 process name or docker container name.
    runtimeId: text('runtime_id'),
    // Resource limits (0 = unlimited). cpuShares maps to docker --cpu-shares
    // (relative weight under contention), memLimitMb maps to docker --memory
    // (MiB), cpuLimitMilli maps to docker --cpus (hard cap, 500 = 0.5 cores).
    cpuShares: integer('cpu_shares').notNull().default(0),
    cpuLimitMilli: integer('cpu_limit_milli').notNull().default(0),
    memLimitMb: integer('mem_limit_mb').notNull().default(0),
    // Horizontal replicas for docker services: N identical containers on the
    // service bridge (`<runtimeId>`, `<runtimeId>-r2`, …), which Traefik
    // load-balances across (see renderDynamicConfig). Applies on the next
    // deploy; honored by the local builder only, not remote nodes.
    replicas: integer('replicas').notNull().default(1),
    // The replica count the LAST deploy actually achieved (a replica that
    // failed to start must not remain a dead backend in the proxy config).
    // The proxy renders THIS value, never the desired one above.
    runtimeReplicas: integer('runtime_replicas').notNull().default(1),
    // Template-defined container command (argv after the image). Only the
    // admin-controlled template registry sets it — not the create-service API.
    cmd: text('cmd', { mode: 'json' }).$type<string[]>(),
    // Bind-mount the host Docker socket (template flag only — docker control).
    dockerSocket: integer('docker_socket', { mode: 'boolean' }).notNull().default(false),
    // Durable Hub identity. The worker uses this to resume idempotent template
    // dependency provisioning after a process/host restart.
    templateId: text('template_id'),
    // Trusted Hub template mapping from application env names to managed DB
    // connection fields. Generic service requests cannot set this directly.
    templateDatabaseEnv: text('template_database_env', { mode: 'json' }).$type<Record<string, 'url' | 'host' | 'hostPort' | 'port' | 'username' | 'password' | 'database'>>(),
    // Remote server this service deploys to (null = this host). Agent-based.
    serverId: integer('server_id').references(() => servers.id, { onDelete: 'set null' }),
    // Compose deploys: the "main" service in the compose file (routing target).
    composeService: text('compose_service'),
    // Inline compose stacks: the YAML the user pasted (or a Hub template
    // shipped). This column — not the workspace file — is the source of
    // truth; the pipeline re-materialises it into
    // `<reposDir>/<serviceId>/docker-compose.yml` before every deploy, so a
    // wiped workspace, a rollback or a host migration cannot orphan a stack.
    composeContent: text('compose_content'),
    // Ephemeral PR / MR Preview Deployments settings
    previewDeploymentsEnabled: integer('preview_deployments_enabled', { mode: 'boolean' }).notNull().default(false),
    previewAutoDestroyOnClose: integer('preview_auto_destroy_on_close', { mode: 'boolean' }).notNull().default(true),
    // 0.16.12: each PR preview gets its own copy of this service's attached
    // databases (lib/previewDatabases.ts). Off = previews get none, as before.
    previewDatabaseCopy: integer('preview_database_copy', { mode: 'boolean' }).notNull().default(false),
    // 0.16.14 (0092): build previews of pull requests from forks too. Off =
    // fork PRs are refused, as before. A fork preview clones with no
    // credential and every one of its deploys waits for approval.
    previewForks: integer('preview_forks', { mode: 'boolean' }).notNull().default(false),
    // On a preview: its PR comes from a fork (set once, at creation).
    previewFromFork: integer('preview_from_fork', { mode: 'boolean' }).notNull().default(false),
    previewDomainPattern: text('preview_domain_pattern'),
    previewMaxActive: integer('preview_max_active').notNull().default(5),
    isEphemeralPreview: integer('is_ephemeral_preview', { mode: 'boolean' }).notNull().default(false),
    previewParentServiceId: integer('preview_parent_service_id').references((): AnySQLiteColumn => services.id, { onDelete: 'cascade' }),
    prNumber: integer('pr_number'),
    /** Deployment lane (production / staging / …). Null = ungrouped. */
    environmentId: integer('environment_id').references((): AnySQLiteColumn => environments.id, { onDelete: 'set null' }),
    // ── 0.16 multi-node (migration 0072). Every column is NULL on pre-0072
    // rows, and NULL reproduces 0.15 exactly: build where the service runs,
    // no image push, plain containers (design §6.2, §7).
    /** `target` | `panel` | `server`. NULL = `target` (build where it runs). */
    buildOn: text('build_on', { enum: serviceBuildOn }),
    /** The build server for `build_on = 'server'`. NULL after its server is deleted (the deploy then fails, never falls back). */
    buildServerId: integer('build_server_id').references((): AnySQLiteColumn => servers.id, { onDelete: 'set null' }),
    /** Opt-in registry transfer: a `type='registry'` source. NULL = stream relay. */
    pushRegistrySourceId: integer('push_registry_source_id').references((): AnySQLiteColumn => sources.id, { onDelete: 'set null' }),
    pushRepository: text('push_repository'),
    /** `container` | `swarm`. NULL = `container` (today). */
    orchestrator: text('orchestrator', { enum: serviceOrchestrator }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  // Global slug uniqueness IS the invariant — the slug mints live container,
  // volume and Traefik router names (`nd-svc-<slug>`). Migration 0034 dropped
  // the narrower (projectId, slug) unique when projects went N-N; 0049
  // restores it at the global level (after de-duplicating legacy rows). The
  // application layer still checks first so users get a clean slug_taken 409
  // instead of a bare constraint error.
  (t) => ({
    slugUnique: uniqueIndex('services_slug_unique').on(t.slug),
    // The public badge route looks a service up by its token.
    badgeTokenUnique: uniqueIndex('services_badge_token_unique').on(t.badgeToken),
    deployHookTokenUnique: uniqueIndex('services_deploy_hook_token_unique').on(t.deployHookToken),
    // SQLite does not auto-index FK columns; multi-server installs filter the
    // services list by the remote server on every panel page.
    serverIdx: index('services_server_idx').on(t.serverId),
    buildServerIdx: index('services_build_server_idx').on(t.buildServerId),
  }),
);

export const buildConfigs = sqliteTable('build_configs', {
  id: id(),
  serviceId: integer('service_id')
    .notNull()
    .references(() => services.id, { onDelete: 'cascade' }),
  buildPack: text('build_pack', { enum: buildPack }).notNull().default('auto'),
  baseDir: text('base_dir').notNull().default('/'),
  installCmd: text('install_cmd'),
  buildCmd: text('build_cmd'),
  startCmd: text('start_cmd'),
  dockerfilePath: text('dockerfile_path'),
  // Static build pack: where the build output lands (relative to baseDir) and
  // whether the nginx conf gets SPA history fallback (try_files -> index.html).
  outputDir: text('output_dir'),
  staticSpa: integer('static_spa', { mode: 'boolean' }).notNull().default(true),
  // 0.16.1: names of the service's env vars a Dockerfile build receives as
  // `--build-arg` (JSON string[]). Null/empty = none, the behaviour before.
  buildArgs: text('build_args', { mode: 'json' }).$type<string[]>(),
  // 0.16.2: the stage of a multi-stage Dockerfile to build (`--target`).
  // Null = the last stage, the behaviour before.
  buildTarget: text('build_target'),
  // CI/CD Lifecycle Hooks
  preDeployCmd: text('pre_deploy_cmd'),
  postDeployCmd: text('post_deploy_cmd'),
  preStopCmd: text('pre_stop_cmd'),
  // Container restart policy (docker --restart). 'on-failure:N' caps the
  // restart loop; 'always'/'unless-stopped'/'no' pass through verbatim.
  restartPolicy: text('restart_policy').notNull().default('unless-stopped'),
  // Seconds to wait for graceful stop before SIGKILL (docker stop -t).
  stopGraceSeconds: integer('stop_grace_seconds').notNull().default(5),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

// ─── repository insights ───────────────────────────────────────────────────
// One row per repo-backed service: the latest framework analysis produced at
// deploy time (pipeline PREPARE) or by an on-demand refresh. Powers the
// "what's in this repo" card and the Framework tab. `data` stores the full
// RepoInsights JSON (packages/schemas/src/insights.ts); `frameworkId` is
// denormalized for cheap filtering.
export const repoInsights = sqliteTable(
  'repo_insights',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    frameworkId: text('framework_id').notNull(),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    commitSha: text('commit_sha'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ serviceIdIdx: uniqueIndex('repo_insights_service_idx').on(t.serviceId) }),
);

// ─── deployments ──────────────────────────────────────────────────────────
/** Immutable CI policy/source snapshot, with durable polling and run receipts. */
export interface DeploymentCiGate {
  version: 1;
  linkId: number;
  installationRowId: number;
  repoId: number;
  repoFullName: string;
  repoUrl: string;
  branch: string;
  ownerServiceId: number;
  ownerRepoUrl: string;
  preview: boolean;
  workflows: string[];
  headSha: string | null;
  state: 'waiting' | 'passed' | 'failed';
  reason: string;
  checks: Array<{ path: string; state: 'missing' | 'pending' | 'success' | 'failure'; runId: number | null; attempt: number | null }>;
  deadlineAt: number;
  checkedAt: number | null;
  nextCheckAt: number;
}

/** Local, immutable Docker build output. Contains no runtime environment. */
export interface DeploymentArtifact {
  version: 1;
  imageId: string;
  repoUrl: string;
  commitSha: string;
  originDeploymentId: number;
  /** Historical build node; absent for panel-origin records. Not a live FK. */
  originServerId?: number;
  builtWithNixpacks: boolean;
  builtStatic: boolean;
  /** Optional immutable registry archive. Credentials are resolved at use time. */
  registry?: { sourceId: number; repository: string; digest: string };
}

export const deployments = sqliteTable(
  'deployments',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    status: text('status', { enum: deploymentStatus }).notNull().default('queued'),
    commitSha: text('commit_sha'),
    ciGate: text('ci_gate', { mode: 'json' }).$type<DeploymentCiGate>(),
    artifact: text('artifact', { mode: 'json' }).$type<DeploymentArtifact>(),
    // No FK: the queued promotion owns its artifact even if source history expires.
    promotionSourceDeploymentId: integer('promotion_source_deployment_id'),
    // Resolved image digest (sha256:...) the runtime actually ran. Lets rollback
    // pin the exact image instead of re-pulling a mutable tag like `:latest`.
    imageDigest: text('image_digest'),
    message: text('message'),
    author: text('author'),
    trigger: text('trigger', { enum: deploymentTrigger }).notNull().default('user'),
    logPath: text('log_path'),
    // JSON snapshot of the effective build config + env key fingerprint at
    // deploy start — powers the config diff against the previous deployment.
    configSnapshot: text('config_snapshot'),
    // A restore owns a COPY of its encrypted release record. No FK: pruning
    // the source deployment must not change an already queued restore.
    restoredFromDeploymentId: integer('restored_from_deployment_id'),
    // 0.16 (0072): where the image was built (`panel` | `node:<id>`) and its
    // local image id. NULL on every pre-0072 row.
    buildHost: text('build_host'),
    imageId: text('image_id'),
    // 0.16.13 (0091): who decided an `awaiting_approval` deploy, and when.
    // The outcome is the status (queued onwards = approved, cancelled =
    // rejected). NULL on every deploy that never waited.
    reviewedBy: integer('reviewed_by').references((): AnySQLiteColumn => users.id, { onDelete: 'set null' }),
    reviewedAt: integer('reviewed_at', { mode: 'timestamp' }),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    // Non-unique on purpose: `created_at` is second-precision (unixepoch), so a
    // second deploy of the same service within the same second would collide
    // with a UNIQUE constraint and 500 on trigger. History lists order by id
    // (monotonic) instead, so the index only needs to accelerate the filter.
    serviceCreatedIdx: index('deployments_service_created_idx').on(t.serviceId, t.createdAt),
    // The deploy worker polls WHERE status='queued' every 2s — index status.
    statusIdx: index('deployments_status_idx').on(t.status),
    // r545: the hourly retention sweep filters `created_at < ?` (and a
    // status NOT IN, which no index serves) — without a created_at-leading
    // index it scanned the whole history every hour.
    createdIdx: index('deployments_created_idx').on(t.createdAt),
  }),
);

// Separate from deployments: list/detail/diff APIs must never serialize the
// resolved Compose environment. Records are insert-only (except key rotation,
// and a restore's own copy once its images are settled on its host:
// `settleRestoreImages` names there the image the pull gave).
export const deploymentReleaseRecords = sqliteTable(
  'deployment_release_records',
  {
    id: id(),
    deploymentId: integer('deployment_id').notNull().references(() => deployments.id, { onDelete: 'cascade' }),
    payloadEncrypted: text('payload_encrypted').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({ deploymentIdx: uniqueIndex('deployment_release_records_deployment_idx').on(t.deploymentId) }),
);

/** One `domains.redirects` rule (0.16.1); validated by `redirectRule` in @ninedeploy/schemas. */
export interface DomainRedirectRule {
  regex: string;
  replacement: string;
  permanent: boolean;
}

/**
 * `domains.forward_auth` (S5, 0135): the least role a visitor needs, validated by
 * `forwardAuthConfig` in @ninedeploy/schemas. Null = the domain is not behind
 * panel sign-in. Migration 0136 deleted the `forward_auth:<domainId>` settings
 * rows it replaced, so this column is the only store.
 */
export interface DomainForwardAuth {
  minRole?: 'viewer' | 'member' | 'admin' | 'owner';
}

/** `services.autoscale` (0.16.10); validated by `autoscaleConfig` in @ninedeploy/schemas. */
export interface ServiceAutoscaleConfig {
  minReplicas: number;
  maxReplicas: number;
  metric: 'cpu' | 'memory' | 'rps';
  target: number;
  scaleUpSeconds: number;
  scaleDownSeconds: number;
}

/** `services.canary` (0.16.9); validated by `canaryConfig` in @ninedeploy/schemas. */
export interface ServiceCanaryConfig {
  steps: number[];
  stepSeconds: number;
  maxErrorRate: number;
  maxP95Ms: number | null;
  minRequests: number;
}

/** `services.runtime_options` (0.16.1); validated by `runtimeOptions` in @ninedeploy/schemas. */
/** One `services.port_mappings` entry (0.16.1); validated by `portMapping` in @ninedeploy/schemas. */
export interface ServicePortMapping {
  /** Host address to bind; null = every address of the host. */
  hostIp?: string | null;
  hostPort: number;
  /** Last host port of a range; null = the single `hostPort`. */
  hostPortEnd?: number | null;
  /** First container port; the container range is as long as the host range. */
  containerPort: number;
  protocol: 'tcp' | 'udp';
  /** TCP, one port: the only sources allowed in (normalised CIDRs); the port proxy publishes it. */
  allowFrom?: string[] | null;
}

export interface ServiceRuntimeOptions {
  /** `--gpus`: every GPU, or how many. */
  gpus?: 'all' | number | null;
  /** `--shm-size` in MiB (Docker's default is 64). */
  shmSizeMb?: number | null;
  /** `--init`: a tiny init as PID 1 that reaps zombies and forwards signals. */
  init?: boolean;
  /** `--ulimit nofile=N:N`. */
  ulimitNofile?: number | null;
  /** `--cap-add`, from an allowlist. */
  capAdd?: string[];
}

// ─── env vars & secrets ───────────────────────────────────────────────────
// scope='service' (default): per-service, serviceId set.
// scope='project': shared across every service in a project, serviceId null,
// scopeKey = projectId. Service-scope values win over project-scope at merge.
export const envScope = ['service', 'project'] as const;

export const envVars = sqliteTable(
  'env_vars',
  {
    id: id(),
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: envScope }).notNull().default('service'),
    // Disambiguator for the unique index: serviceId for scope='service',
    // projectId for scope='project'. Both notNull so (scope, scopeKey, key)
    // stays truly unique across rows.
    scopeKey: integer('scope_key').notNull().default(0),
    key: text('key').notNull(),
    valueEncrypted: text('value_encrypted').notNull(),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(true),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    serviceKeyIdx: uniqueIndex('env_vars_service_key_idx').on(t.serviceId, t.key),
    scopeKeyIdx: uniqueIndex('env_vars_scope_key_idx').on(t.scope, t.scopeKey, t.key),
  }),
);

// 0.12 preview-only env: values a service hands ONLY to its PR previews
// (engine/pipeline.ts overlays them at preview deploy time). A separate table
// rather than a third `env_vars.scope`: `env_vars` is unique on
// (service_id, key), so a preview row keyed to the parent would collide with
// the production key it exists to replace (DATABASE_URL, STRIPE_KEY…), and a
// NULL service_id would lose the ON DELETE CASCADE below. Every existing
// `env_vars` read — production env assembly, export, clone, migration,
// search — therefore cannot see these rows by construction.
export const previewEnvVars = sqliteTable(
  'preview_env_vars',
  {
    id: id(),
    /** The PARENT (production) service whose previews receive the value. */
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    valueEncrypted: text('value_encrypted').notNull(),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    serviceKeyIdx: uniqueIndex('preview_env_vars_service_key_idx').on(t.serviceId, t.key),
  }),
);

// ─── git sources ──────────────────────────────────────────────────────────
export const sources = sqliteTable('sources', {
  id: id(),
  type: text('type', { enum: sourceType }).notNull(),
  name: text('name').notNull(),
  // OAuth/token or deploy key material — always encrypted at rest.
  tokenEncrypted: text('token_encrypted'),
  deployKeyEncrypted: text('deploy_key_encrypted'),
  // Registry-type sources: username for `docker login` (token = password).
  registryUsername: text('registry_username'),
  defaultBranch: text('default_branch').default('main'),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
  // 0.13: self-hosted provider base (Gitea today), e.g. https://git.example.com.
  // NULL = unknown — every pre-0.13 row, whose behaviour does not change.
  // Nullable with no default so 0069 is a plain ADD COLUMN (no table rebuild).
  baseUrl: text('base_url'),
  // 0.16 (0072): a static credential (PAT, deploy key) may be sent to a node
  // for one clone. Off for every existing row, which keeps the r268 refusal.
  allowOnNodes: integer('allow_on_nodes', { mode: 'boolean' }).notNull().default(false),
  // 0.15.8 (0073): an SSH deploy-key source can pin the git host's SSH keys.
  // Off for every existing row, which keeps today's per-job accept-new policy.
  // `hostKeys` holds known_hosts lines (`host type base64`), learnt on the
  // first clone after pinning is switched on and compared on every later one.
  pinHostKeys: integer('pin_host_keys', { mode: 'boolean' }).notNull().default(false),
  hostKeys: text('host_keys'),
});

export const domains = sqliteTable(
  'domains',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    hostname: text('hostname').notNull(),
    path: text('path').notNull().default('/'),
    ssl: integer('ssl', { mode: 'boolean' }).notNull().default(true),
    redirectWww: integer('redirect_www', { mode: 'boolean' }).notNull().default(false),
    // Custom response headers as a JSON array [{name, value}] → Traefik headers middleware.
    headers: text('headers'),
    // Basic Auth credentials (JSON array of "user:htpasswd_hash" or "user:pass")
    basicAuth: text('basic_auth'),
    // IP Allowlist (comma-separated CIDRs e.g. "1.2.3.4/32, 10.0.0.0/8")
    ipAllowlist: text('ip_allowlist'),
    // Rate limit: average requests/second (0 or null = disabled)
    rateLimitAverage: integer('rate_limit_average'),
    // Rate limit: burst peak requests allowed (0 or null = disabled)
    rateLimitBurst: integer('rate_limit_burst'),
    // 0.16.1: redirect rules (JSON [{regex, replacement, permanent}]) rendered
    // as Traefik redirectRegex middlewares on this domain's router. Null = none.
    redirects: text('redirects', { mode: 'json' }).$type<DomainRedirectRule[]>(),
    // S5 (0135): panel sign-in settings for this domain. A real column, so the
    // proxy render reads it from the rows it already selects and deleting the
    // domain removes it. Migration 0136 deleted the `forward_auth:<domainId>`
    // rows it replaced, so nothing reads a fallback (lib/forwardAuth.ts).
    forwardAuth: text('forward_auth', { mode: 'json' }).$type<DomainForwardAuth>(),
    status: text('status', { enum: domainStatus }).notNull().default('pending'),
    // H-2 layer 2: proof that the claimant controls the DNS zone. A hostname
    // outside this instance's own zone stays `pending` — and unrouted — until
    // a TXT record at _ninedeploy-challenge.<hostname> matches this token.
    verificationToken: text('verification_token'),
    verifiedAt: integer('verified_at', { mode: 'timestamp' }),
    // External DNS record id (e.g. Cloudflare) when the provider integration
    // created the record — null for provider-less/manual DNS.
    dnsRecordId: text('dns_record_id'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    hostPathIdx: uniqueIndex('domains_host_path_idx').on(t.hostname, t.path),
    serviceIdx: index('domains_service_idx').on(t.serviceId),
  }),
);

// ─── domain transfers (G-29) ───────────────────────────────────────────────
// One row per in-flight (or terminal) domain transfer. The
// flow is: source user (admin on the source service) inserts
// a `pending` row with a one-time URL token; target user
// (admin on the target service) calls accept with the
// token, which moves the `domains.service_id` and marks the
// transfer row `accepted`. `token_sha256` is the SHA-256 of
// the URL token — a leaked DB dump cannot be used to forge
// a transfer. The state machine (`pending` -> `accepted` /
// `cancelled` / `expired`) is enforced at the route layer.
export const domainTransferStatus = ['pending', 'accepted', 'cancelled', 'expired'] as const;

export const domainTransfers = sqliteTable(
  'domain_transfers',
  {
    id: id(),
    domainId: integer('domain_id')
      .notNull()
      .references(() => domains.id, { onDelete: 'cascade' }),
    sourceUserId: integer('source_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetEmail: text('target_email').notNull(),
    // Resolved on accept (when the user shows up); NULL
    // while the row is still `pending`.
    targetUserId: integer('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    targetServiceId: integer('target_service_id').references(() => services.id, {
      onDelete: 'set null',
    }),
    tokenSha256: text('token_sha256').notNull(),
    status: text('status', { enum: domainTransferStatus }).notNull().default('pending'),
    // Unix epoch seconds; a `pending` row whose expires_at
    // is in the past is treated as `expired` by the routes
    // (lazy GC, no cron required).
    expiresAt: integer('expires_at').notNull(),
    acceptedAt: integer('accepted_at'),
    cancelledAt: integer('cancelled_at'),
    createdAt: ts('created_at'),
  },
  (t) => ({
    tokenIdx: uniqueIndex('domain_transfers_token_idx').on(t.tokenSha256),
    // Sweep: list pending rows that are about to expire so
    // the housekeeping job can flip them.
    statusIdx: index('domain_transfers_status_idx').on(t.status, t.expiresAt),
    // Target-side "show me transfers addressed to me" lookup.
    targetEmailIdx: index('domain_transfers_target_email_idx').on(t.targetEmail),
  }),
);

export const webhooks = sqliteTable('webhooks', {
  id: id(),
  sourceId: integer('source_id').references(() => sources.id, { onDelete: 'set null' }),
  serviceId: integer('service_id')
    .notNull()
    .references(() => services.id, { onDelete: 'cascade' }),
  branch: text('branch').notNull(),
  // DEAD (r474 audit): defaulted '["push"]', never written with anything else
  // and never branched on anywhere — only copied verbatim by service export/
  // import. Kept physically (dropping needs a table-rebuild migration for
  // zero value) but marked: do not build on it; a future webhook-events
  // feature should redesign it rather than resurrect this column.
  events: text('events', { mode: 'json' }).$type<string[]>().notNull().default(sql`'["push"]'`),
  // Optional newline/comma-separated globs — deploy only when a changed file matches (monorepos).
  watchPaths: text('watch_paths'),
  secretEncrypted: text('secret_encrypted').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: ts('created_at'),
}, (t) => ({
  // SQLite does not auto-index FK columns; every webhook delivery joins on
  // the service.
  serviceIdx: index('webhooks_service_idx').on(t.serviceId),
}));

// ─── GitHub App (0.13) ────────────────────────────────────────────────────
// Four new tables (migration 0069, additive only). Nothing here changes how an
// existing source, service or webhook behaves: every new path needs a
// `github_apps` row and a `service_github_links` row, and only an operator can
// create either. Installation rows are never hard-deleted (`removed_at`).
export const githubTokenScope = ['repository', 'installation'] as const;
export const githubRepositorySelection = ['all', 'selected'] as const;

export const githubApps = sqliteTable(
  'github_apps',
  {
    id: id(),
    name: text('name').notNull(),
    /** GitHub's numeric App id (the JWT `iss`). */
    appId: integer('app_id').notNull(),
    slug: text('slug'),
    clientId: text('client_id'),
    // Secrets — always encrypted at rest, registered in ENCRYPTED_COLUMNS and
    // never returned by a route.
    clientSecretEncrypted: text('client_secret_encrypted'),
    privateKeyEncrypted: text('private_key_encrypted').notNull(),
    webhookSecretEncrypted: text('webhook_secret_encrypted').notNull(),
    /** Random 32-hex path segment of the App's webhook URL. */
    hookKey: text('hook_key').notNull(),
    ownerLogin: text('owner_login'),
    ownerType: text('owner_type'),
    webBaseUrl: text('web_base_url').notNull().default('https://github.com'),
    apiBaseUrl: text('api_base_url').notNull().default('https://api.github.com'),
    htmlUrl: text('html_url'),
    permissions: text('permissions', { mode: 'json' }).$type<Record<string, string>>(),
    events: text('events', { mode: 'json' }).$type<string[]>(),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    hookKeyIdx: uniqueIndex('github_apps_hook_key_idx').on(t.hookKey),
    apiAppIdx: uniqueIndex('github_apps_api_app_idx').on(t.apiBaseUrl, t.appId),
  }),
);

export const githubAppInstallations = sqliteTable(
  'github_app_installations',
  {
    id: id(),
    githubAppId: integer('github_app_id')
      .notNull()
      .references(() => githubApps.id, { onDelete: 'cascade' }),
    /** GitHub's numeric installation id. */
    installationId: integer('installation_id').notNull(),
    accountLogin: text('account_login'),
    accountType: text('account_type'),
    accountId: integer('account_id'),
    repositorySelection: text('repository_selection', { enum: githubRepositorySelection })
      .notNull()
      .default('selected'),
    // Permissions the installation granted, refreshed on sync and on
    // `installation.new_permissions_accepted`.
    permissions: text('permissions', { mode: 'json' }).$type<Record<string, string>>(),
    /** The generated `type:'github_app'` source for this installation. */
    sourceId: integer('source_id').references(() => sources.id, { onDelete: 'set null' }),
    suspendedAt: integer('suspended_at', { mode: 'timestamp' }),
    removedAt: integer('removed_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    appInstallationIdx: uniqueIndex('github_app_installations_app_inst_idx').on(
      t.githubAppId,
      t.installationId,
    ),
    // SQLite UNIQUE admits many NULLs, so rows whose source was deleted do not collide.
    sourceIdx: uniqueIndex('github_app_installations_source_idx').on(t.sourceId),
  }),
);

export const serviceGithubLinks = sqliteTable(
  'service_github_links',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    installationRowId: integer('installation_row_id')
      .notNull()
      .references(() => githubAppInstallations.id, { onDelete: 'cascade' }),
    /** GitHub's numeric repository id — webhooks route on this, not the URL. */
    repoId: integer('repo_id').notNull(),
    repoFullName: text('repo_full_name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    // 'repository' = clone tokens scoped to this repo only (default);
    // 'installation' = opt-in, for sibling-repo submodules.
    tokenScope: text('token_scope', { enum: githubTokenScope }).notNull().default('repository'),
    watchPaths: text('watch_paths'),
    reportStatus: integer('report_status', { mode: 'boolean' }).notNull().default(false),
    prComment: integer('pr_comment', { mode: 'boolean' }).notNull().default(false),
    requiredWorkflows: text('required_workflows', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
    /** `services.source_id` at migrate time, so a revert can restore it. */
    previousSourceId: integer('previous_source_id').references(() => sources.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    serviceIdx: uniqueIndex('service_github_links_service_idx').on(t.serviceId),
    installationRepoIdx: index('service_github_links_inst_repo_idx').on(t.installationRowId, t.repoId),
  }),
);

export const githubPrComments = sqliteTable(
  'github_pr_comments',
  {
    id: id(),
    /** The PARENT (production) service whose preview the comment describes. */
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    prNumber: integer('pr_number').notNull(),
    commentId: integer('comment_id').notNull(),
    headSha: text('head_sha'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    servicePrIdx: uniqueIndex('github_pr_comments_service_pr_idx').on(t.serviceId, t.prNumber),
  }),
);

// ─── backups & monitoring ─────────────────────────────────────────────────
export const backups = sqliteTable(
  'backups',
  {
    id: id(),
    // databaseId is nullable so volume-scope backups (scope='volumes') can
    // target a Docker volume without a corresponding DB row. Invariant
    // (enforced in the insert paths, NOT by a DB constraint — SQLite ALTER
    // cannot add a CHECK to an existing table, see migration 0035): a
    // scope='db'/'scheduled' row carries databaseId and volumeName=NULL; a
    // scope='volumes' row carries volumeName and databaseId=NULL.
    databaseId: integer('database_id').references(() => databases.id, { onDelete: 'cascade' }),
    // Docker volume name (managed: nd-svc-* / nd-db-*). Required for
    // scope='volumes' rows; NULL for scope='db'.
    volumeName: text('volume_name'),
    // Human-friendly snapshot name ('manual', 'schedule-2026-08-27', or an
    // operator-chosen tag at trigger time). NULL for legacy rows / db scope.
    label: text('label'),
    scope: text('scope', { enum: backupScope }).notNull(),
    status: text('status', { enum: backupStatus }).notNull().default('pending'),
    path: text('path').notNull(),
    // S3 object key when the encrypted envelope was uploaded to a destination.
    remoteKey: text('remote_key'),
    // Destination that received the remote object, so fetch/delete resolve
    // against the bucket that actually holds it after the active destination
    // changes. NULL for local-only rows and for rows whose destination was
    // deleted (those fall back to the active destination).
    destinationId: integer('destination_id').references(() => backupDestinations.id, { onDelete: 'set null' }),
    sizeBytes: integer('size_bytes').notNull().default(0),
    // 0.16 (0072): the node the volume or node database lived on when the
    // backup was taken. NULL = the panel host (every pre-0072 row).
    serverId: integer('server_id').references((): AnySQLiteColumn => servers.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    dbStatusIdx: index('backups_db_status_idx').on(t.databaseId, t.status),
    // Volume backups are listed by (volume, createdAt DESC) for the per-volume
    // route and retention sweep. The index is harmless for DB rows.
    volumeCreatedIdx: index('backups_volume_created_idx').on(t.volumeName, t.createdAt),
  }),
);

// ─── backup drills (G-17) ──────────────────────────────────────────────────
// One row per drill attempt. The drill reads a backup file and runs an
// engine-specific smoke check (pg_dump trailer, redis-check-rdb in the
// engine image, ...) to confirm the dump is at least parseable, without
// restoring it. `details_json` carries the engine-specific result
// (object counts, file size) so a future operator can see *what* the
// drill actually verified, not just that it passed.
// r356: `unverifiable` — the check could not run (docker, the engine image or
// its tool unavailable; a timeout). No verdict on the backup, so not `failed`.
// The column is plain TEXT with no CHECK constraint (0044), so the new value
// needs no migration.
export const backupDrillStatus = ['pending', 'running', 'passed', 'failed', 'unverifiable'] as const;

export const backupDrills = sqliteTable(
  'backup_drills',
  {
    id: id(),
    databaseId: integer('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    backupId: integer('backup_id')
      .notNull()
      .references(() => backups.id, { onDelete: 'cascade' }),
    status: text('status', { enum: backupDrillStatus }).notNull().default('pending'),
    engine: text('engine').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    error: text('error'),
    // Engine-specific details: pg_restore object counts, redis-check-rdb
    // stdout tail, mysql/mariadb header summary, etc. Nullable on early
    // rows that aborted before any output.
    detailsJson: text('details_json'),
    startedAt: ts('started_at'),
    completedAt: integer('completed_at'),
  },
  (t) => ({
    // Per-database drill history list (GET /v1/databases/:id/drills).
    dbStartedIdx: index('backup_drills_db_started_idx').on(t.databaseId, t.startedAt),
  }),
);

// ─── S3-compatible backup destinations ────────────────────────────────────
export const backupDestinations = sqliteTable('backup_destinations', {
  id: id(),
  name: text('name').notNull(),
  // S3-compatible endpoint, e.g. https://s3.eu-central-1.amazonaws.com or a MinIO URL.
  endpoint: text('endpoint').notNull(),
  region: text('region').notNull().default('us-east-1'),
  bucket: text('bucket').notNull(),
  prefix: text('prefix').notNull().default('ninedeploy'),
  accessKeyId: text('access_key_id').notNull(),
  secretKeyEncrypted: text('secret_key_encrypted').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

// ─── per-database backup policy (0.12) ────────────────────────────────────
// Opt-in, one row per database. A database WITHOUT a row keeps the built-in
// schedule exactly (daily, 7 scheduled dumps kept, active destination), so an
// upgrade changes nothing until an operator saves a policy. A new table (not
// columns on `databases`) so the migration touches no existing row.
export const databaseBackupPolicies = sqliteTable('database_backup_policies', {
  databaseId: integer('database_id')
    .primaryKey()
    .references(() => databases.id, { onDelete: 'cascade' }),
  // false = no scheduled backups for this database (manual ones still work).
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  // 5-field cron (minute hour day month weekday), validated with croner's
  // '5-part' mode at the route — same rule as scheduled jobs.
  cron: text('cron').notNull().default('0 3 * * *'),
  // Completed scheduled dumps kept on local disk (1–365).
  retainCount: integer('retain_count').notNull().default(7),
  // NULL = keep the remote copies of the newest `retainCount` dumps (the
  // built-in rule). Otherwise the number of remote copies kept (1–365),
  // counted over the dumps that actually have one.
  retainRemoteCount: integer('retain_remote_count'),
  // NULL = the active destination (built-in behaviour). Deleting the
  // destination drops the policy back to the active one.
  destinationId: integer('destination_id').references(() => backupDestinations.id, { onDelete: 'set null' }),
  // true = never upload this database's scheduled dumps anywhere.
  localOnly: integer('local_only', { mode: 'boolean' }).notNull().default(false),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});

// ─── network and data access (0.14) ───────────────────────────────────────
// Four new tables (migration 0070, additive only). Every one starts empty and
// every new behaviour is opt-in: no sidecar, custom certificate, import or
// secret provider exists until an operator (or db admin, for imports) creates
// a row. Nothing here changes how an existing database, domain or env var
// behaves. Design: .temp_files/run_0.14/DESIGN.md §5.
export const databasePublicTlsMode = ['none', 'terminate'] as const;
export const databaseImportSource = ['upload', 's3'] as const;
export const databaseImportStatus = [
  'uploading',
  'pending',
  'running',
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
  'expired',
] as const;
export const databaseImportFormat = ['pg_custom', 'pg_plain', 'mysql_sql', 'mongo_archive', 'rdb'] as const;
export const volumeImportStatus = ['uploading', 'pending', 'running', 'completed', 'failed', 'cancelled', 'expired'] as const;
/** O2: a major-version upgrade of a managed database. `completed` keeps the
 *  previous volume for rollback until `finalized` deletes it. */
export const databaseUpgradeStatus = ['running', 'completed', 'failed', 'rolled_back', 'finalized'] as const;
// G3.2 added gcp, azure, onepassword and exec; the column is plain text (no CHECK), so no migration.
export const secretProviderKind = ['vault', 'aws', 'gcp', 'azure', 'onepassword', 'exec'] as const;

// One row per database that has ever had public access configured. Disabling
// keeps the row (enabled=false) so the configuration survives; the FK cascade
// removes it with the database. The sidecar is `nd-dbpub-<slug>`.
export const databasePublicAccess = sqliteTable(
  'database_public_access',
  {
    databaseId: integer('database_id')
      .primaryKey()
      .references(() => databases.id, { onDelete: 'cascade' }),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    /** Host port the sidecar publishes (1024–65535, unique across rows). */
    publicPort: integer('public_port').notNull(),
    tlsMode: text('tls_mode', { enum: databasePublicTlsMode }).notNull().default('none'),
    tlsHostname: text('tls_hostname'),
    /** Normalised CIDR / address entries (1–100), validated with node:net. */
    ipAllowlist: text('ip_allowlist', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    containerName: text('container_name'),
    appliedAt: integer('applied_at', { mode: 'timestamp' }),
    lastError: text('last_error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    publicPortIdx: uniqueIndex('database_public_access_port_idx').on(t.publicPort),
  }),
);

// Operator-uploaded TLS certificates for the panel's Traefik (and the hosts a
// node routes). The chain is public and stored as-is; the private key is
// always encrypted (ENCRYPTED_COLUMNS) and never returned by a route.
export const tlsCertificates = sqliteTable(
  'tls_certificates',
  {
    id: id(),
    name: text('name').notNull(),
    /** PEM chain, leaf first. */
    certPem: text('cert_pem').notNull(),
    keyEncrypted: text('key_encrypted').notNull(),
    /** SAN DNS names (CN only when there are no SANs). */
    hostnames: text('hostnames', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    fingerprintSha256: text('fingerprint_sha256').notNull(),
    subject: text('subject'),
    issuer: text('issuer'),
    notBefore: integer('not_before', { mode: 'timestamp' }).notNull(),
    notAfter: integer('not_after', { mode: 'timestamp' }).notNull(),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    fingerprintIdx: uniqueIndex('tls_certificates_fingerprint_idx').on(t.fingerprintSha256),
  }),
);

// One row per dump import (chunked upload or S3 object). Boot recovery fails
// `running` rows and expires stale `uploading` / `pending` ones.
export const databaseImports = sqliteTable(
  'database_imports',
  {
    id: id(),
    databaseId: integer('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    source: text('source', { enum: databaseImportSource }).notNull(),
    status: text('status', { enum: databaseImportStatus }).notNull().default('uploading'),
    format: text('format', { enum: databaseImportFormat }),
    sizeBytes: integer('size_bytes').notNull().default(0),
    receivedBytes: integer('received_bytes').notNull().default(0),
    chunkSize: integer('chunk_size').notNull().default(0),
    sha256: text('sha256'),
    filename: text('filename'),
    /** Server-chosen `<backupsDir>/imports/<id>.part`; never client-named. */
    stagingPath: text('staging_path'),
    destinationId: integer('destination_id').references(() => backupDestinations.id, { onDelete: 'set null' }),
    objectKey: text('object_key'),
    options: text('options', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'`),
    safetyBackupId: integer('safety_backup_id').references(() => backups.id, { onDelete: 'set null' }),
    error: text('error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
  },
  (t) => ({
    dbCreatedIdx: index('database_imports_db_created_idx').on(t.databaseId, t.createdAt),
    statusIdx: index('database_imports_status_idx').on(t.status),
  }),
);

// A1 step 3: one row per volume import — a gzipped tar uploaded in chunks and
// restored into a service's data volume. Boot recovery fails `running` rows
// and expires stale `uploading` / `pending` ones, as for database imports.
export const volumeImports = sqliteTable(
  'volume_imports',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    /** The volume resolved at create (`nd-svc-<slug>-data`); never client-named. */
    volumeName: text('volume_name').notNull(),
    status: text('status', { enum: volumeImportStatus }).notNull().default('uploading'),
    sizeBytes: integer('size_bytes').notNull().default(0),
    receivedBytes: integer('received_bytes').notNull().default(0),
    chunkSize: integer('chunk_size').notNull().default(0),
    sha256: text('sha256').notNull(),
    filename: text('filename'),
    /** Server-chosen `<backupsDir>/volume-imports/<id>.part`. */
    stagingPath: text('staging_path'),
    safetyBackupId: integer('safety_backup_id').references(() => backups.id, { onDelete: 'set null' }),
    error: text('error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
  },
  (t) => ({
    serviceCreatedIdx: index('volume_imports_service_created_idx').on(t.serviceId, t.createdAt),
    statusIdx: index('volume_imports_status_idx').on(t.status),
  }),
);

/**
 * O2 (competitive roadmap): a major-version upgrade of a managed database into
 * a new volume: PostgreSQL by dump and restore, MySQL and MariaDB by copying
 * the cleanly stopped data directory and upgrading the copy in place. The container name (the hostname every
 * attached service uses) never changes; the row's `version` and `volume_name`
 * switch only after the restored copy matched the old cluster. The previous
 * volume stays until the upgrade is finalized, so a rollback can point the row
 * back at it.
 */
export const databaseUpgrades = sqliteTable(
  'database_upgrades',
  {
    id: id(),
    databaseId: integer('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    engine: text('engine').notNull(),
    /** The major the old cluster reported (`server_version_num`), not the row's tag. */
    fromMajor: integer('from_major').notNull(),
    toMajor: integer('to_major').notNull(),
    /**
     * The release series the cluster ran and moves to: the PostgreSQL major
     * (`16`), or the MySQL/MariaDB series (`8.0`, `11.4`), where the integer
     * major alone is ambiguous (8.0 and 8.4). NULL on rows from before 0126:
     * read `from_major`/`to_major` then.
     */
    fromSeries: text('from_series'),
    toSeries: text('to_series'),
    /** The row's `version` before the switch (NULL = the engine default), restored on rollback. */
    previousVersion: text('previous_version'),
    /** The row's `version` after the switch. */
    targetVersion: text('target_version').notNull(),
    /** The image (ID) the old container ran: the fence dumps through it. */
    fromImage: text('from_image').notNull(),
    toImage: text('to_image').notNull(),
    previousVolume: text('previous_volume').notNull(),
    targetVolume: text('target_volume').notNull(),
    status: text('status', { enum: databaseUpgradeStatus }).notNull().default('running'),
    /** Where a running upgrade is: pull, stop, dump, copy, restore (or upgrade), verify, switch, start. */
    phase: text('phase'),
    /** Whether the row already points at the target volume (boot recovery decides by it). */
    switched: integer('switched', { mode: 'boolean' }).notNull().default(false),
    safetyBackupId: integer('safety_backup_id').references(() => backups.id, { onDelete: 'set null' }),
    /** JSON: what was compared between the old cluster and the restored copy. */
    verification: text('verification'),
    error: text('error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
    rolledBackAt: integer('rolled_back_at', { mode: 'timestamp' }),
    finalizedAt: integer('finalized_at', { mode: 'timestamp' }),
  },
  (t) => ({
    databaseCreatedIdx: index('database_upgrades_database_created_idx').on(t.databaseId, t.createdAt),
    statusIdx: index('database_upgrades_status_idx').on(t.status),
  }),
);

// External secret managers (HashiCorp Vault / OpenBao KV v2, AWS Secrets
// Manager), one row per kind. They run alongside the settings-based
// Infisical / Doppler provider, which is untouched. `config_json` holds the
// non-secret settings; `credential_encrypted` is one envelope over a JSON
// object of secrets (ENCRYPTED_COLUMNS). An undecryptable envelope reads as
// "not configured".
export const secretProviders = sqliteTable(
  'secret_providers',
  {
    id: id(),
    kind: text('kind', { enum: secretProviderKind }).notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    configJson: text('config_json', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'`),
    credentialEncrypted: text('credential_encrypted').notNull(),
    lastTestedAt: integer('last_tested_at', { mode: 'timestamp' }),
    lastTestError: text('last_test_error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    kindIdx: uniqueIndex('secret_providers_kind_idx').on(t.kind),
  }),
);

// ─── operations and API (0.15) ────────────────────────────────────────────
// Three new tables (migration 0071, additive only: CREATE TABLE / CREATE
// INDEX, no column on an existing table). Every one starts empty and every new
// behaviour is opt-in: a terminal session exists only once an operator opens
// one, rollups only once traffic analytics is enabled, and a grant only once a
// workspace admin creates one. With `access_grants` empty every permission is
// exactly 0.14's (grants only ever raise a role). Design:
// .temp_files/run_0.15/DESIGN.md §5.
export const terminalTargetKind = ['service', 'database', 'container', 'host'] as const;
export const terminalSessionStatus = ['pending', 'active', 'ended', 'failed', 'expired'] as const;
export const terminalAuthKind = ['session', 'api_token'] as const;
/** `owner` is never grantable; a grant only ever raises a seat role. */
export const accessGrantRole = ['viewer', 'member', 'admin'] as const;

// One row per interactive shell (container, database, service replica or
// host). Metadata only — no transcript is ever stored (owner decision O2).
// `ticket_hash` is the sha256 of the single-use attach ticket and is cleared
// on attach; the plaintext ticket and the creating bearer never touch a table.
// `server_id` NULL means the panel host.
export const terminalSessions = sqliteTable(
  'terminal_sessions',
  {
    id: id(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    targetKind: text('target_kind', { enum: terminalTargetKind }).notNull(),
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'set null' }),
    databaseId: integer('database_id').references(() => databases.id, { onDelete: 'set null' }),
    serverId: integer('server_id').references(() => servers.id, { onDelete: 'set null' }),
    containerName: text('container_name'),
    /** Human label kept for history after the target is deleted. */
    targetLabel: text('target_label').notNull(),
    status: text('status', { enum: terminalSessionStatus }).notNull().default('pending'),
    ticketHash: text('ticket_hash'),
    ticketExpiresAt: integer('ticket_expires_at', { mode: 'timestamp' }),
    authKind: text('auth_kind', { enum: terminalAuthKind }),
    clientIp: text('client_ip'),
    userAgent: text('user_agent'),
    cols: integer('cols'),
    rows: integer('rows'),
    createdAt: ts('created_at'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    endedAt: integer('ended_at', { mode: 'timestamp' }),
    durationMs: integer('duration_ms'),
    bytesIn: integer('bytes_in').notNull().default(0),
    bytesOut: integer('bytes_out').notNull().default(0),
    endReason: text('end_reason'),
    exitCode: integer('exit_code'),
    error: text('error'),
    terminatedByUserId: integer('terminated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => ({
    ticketHashIdx: uniqueIndex('terminal_sessions_ticket_hash_idx').on(t.ticketHash),
    createdIdx: index('terminal_sessions_created_idx').on(t.createdAt),
    statusIdx: index('terminal_sessions_status_idx').on(t.status),
    userCreatedIdx: index('terminal_sessions_user_created_idx').on(t.userId, t.createdAt),
  }),
);

// Traffic analytics rollups (opt-in). One row per (granularity, bucket,
// scope): minute rows (60) and hour rows (3600) are both written at ingest.
// `bucket_start` is plain unix seconds (not a Date) so the ingest upsert can
// add counters in SQL. `domain_id` / `service_id` carry no FK on purpose: a
// row outlives its domain until retention, and `host` keeps the label. No
// client IP, path, query string or header is ever stored.
export const trafficRollups = sqliteTable(
  'traffic_rollups',
  {
    id: id(),
    granularity: integer('granularity').notNull(),
    bucketStart: integer('bucket_start').notNull(),
    /** `d:<domainId>` | `panel` | `custom` | `other`. */
    scopeKey: text('scope_key').notNull(),
    domainId: integer('domain_id'),
    serviceId: integer('service_id'),
    host: text('host'),
    requests: integer('requests').notNull().default(0),
    status1xx: integer('status_1xx').notNull().default(0),
    status2xx: integer('status_2xx').notNull().default(0),
    status3xx: integer('status_3xx').notNull().default(0),
    status4xx: integer('status_4xx').notNull().default(0),
    status5xx: integer('status_5xx').notNull().default(0),
    statusOther: integer('status_other').notNull().default(0),
    bytesOut: integer('bytes_out').notNull().default(0),
    durationSumMs: integer('duration_sum_ms').notNull().default(0),
    durationMaxMs: integer('duration_max_ms').notNull().default(0),
    /** 12 latency buckets (edges 5…10000 ms plus overflow). */
    latencyHist: text('latency_hist', { mode: 'json' })
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'`),
  },
  (t) => ({
    bucketScopeIdx: uniqueIndex('traffic_rollups_bucket_scope_idx').on(t.granularity, t.bucketStart, t.scopeKey),
    serviceIdx: index('traffic_rollups_service_idx').on(t.serviceId, t.granularity, t.bucketStart),
    bucketIdx: index('traffic_rollups_bucket_idx').on(t.granularity, t.bucketStart),
  }),
);

// Project- and environment-level access grants (raise-only, owner decision
// O5). Effective role = max(seat role, matching non-suspended grants); a grant
// never lowers a role and `owner` is never granted. At least one of
// project / environment is set — enforced by the API and the zod contract, not
// a CHECK (a CHECK would make drizzle rebuild the table). `target_key`
// (`p:<id>` | `e:<id>` | `pe:<p>:<e>`) carries the uniqueness, because SQLite
// unique indexes treat NULLs as distinct. Grants cascade with their user,
// workspace, project and environment.
export const accessGrants = sqliteTable(
  'access_grants',
  {
    id: id(),
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    projectId: integer('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    environmentId: integer('environment_id').references(() => environments.id, { onDelete: 'cascade' }),
    targetKey: text('target_key').notNull(),
    role: text('role', { enum: accessGrantRole }).notNull(),
    suspendedAt: integer('suspended_at', { mode: 'timestamp' }),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    userTargetIdx: uniqueIndex('access_grants_user_target_idx').on(t.userId, t.targetKey),
    workspaceIdx: index('access_grants_workspace_idx').on(t.workspaceId),
    projectIdx: index('access_grants_project_idx').on(t.projectId),
    environmentIdx: index('access_grants_environment_idx').on(t.environmentId),
  }),
);

// 0.16 multi-node: one row per image shipped to a host (design §6.3). An event
// table, swept by the `image-transfers` housekeeping step after
// `image_transfer_retention_days` (default 30). Source and target servers are
// snapshots with no FK: a row outlives its servers until retention. NULL means
// the panel host.
export const imageTransfers = sqliteTable(
  'image_transfers',
  {
    id: id(),
    deploymentId: integer('deployment_id').references(() => deployments.id, { onDelete: 'set null' }),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    sourceServerId: integer('source_server_id'),
    targetServerId: integer('target_server_id'),
    method: text('method', { enum: imageTransferMethod }).notNull(),
    imageRef: text('image_ref').notNull(),
    imageId: text('image_id'),
    bytes: integer('bytes').notNull().default(0),
    sha256: text('sha256'),
    status: text('status', { enum: imageTransferStatus }).notNull().default('running'),
    error: text('error'),
    startedAt: ts('started_at'),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    durationMs: integer('duration_ms'),
  },
  (t) => ({
    serviceStartedIdx: index('image_transfers_service_started_idx').on(t.serviceId, t.startedAt),
    deploymentIdx: index('image_transfers_deployment_idx').on(t.deploymentId),
    startedIdx: index('image_transfers_started_idx').on(t.startedAt),
  }),
);

// N15: one row per finished pipeline stage of a deployment — the deploy log's
// `##[stage:<NAME>:<state>]` markers, timed when the log bus publishes them.
// Read by the OTLP trace exporter (a child span per stage) and swept with the
// deployment itself (FK cascade); nothing reads partial stages, so only
// terminal markers make a row.
export const deploymentStages = sqliteTable(
  'deployment_stages',
  {
    id: id(),
    deploymentId: integer('deployment_id')
      .notNull()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    stage: text('stage').notNull(),
    outcome: text('outcome').notNull(),
    startedAt: ts('started_at'),
    finishedAt: integer('finished_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => ({
    deploymentIdx: index('deployment_stages_deployment_idx').on(t.deploymentId),
  }),
);

export const metrics = sqliteTable(
  'metrics',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // cpu | memory | status | response_ms
    value: integer('value').notNull(),
    ts: ts('ts'),
  },
  // High-volume time-series table: every read filters serviceId + kind + ts>=,
  // and retention deletes by ts alone. The composite index serves the reads;
  // the ts-leading index serves the hourly retention sweep, which otherwise
  // full-scanned the whole table every 30 s on a busy instance.
  (t) => ({
    serviceKindTsIdx: index('metrics_service_kind_ts_idx').on(t.serviceId, t.kind, t.ts),
    tsIdx: index('metrics_ts_idx').on(t.ts),
  }),
);

export const metricRollups = sqliteTable(
  'metric_rollups',
  {
    serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    bucketSeconds: integer('bucket_seconds').notNull(),
    ts: ts('ts'),
    sum: real('sum').notNull(),
    samples: integer('samples').notNull(),
    min: real('min').notNull(),
    max: real('max').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serviceId, t.kind, t.bucketSeconds, t.ts] }),
    timeIdx: index('metric_rollups_ts_idx').on(t.ts),
  }),
);

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: id(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entity: text('entity'),
    meta: text('meta', { mode: 'json' }).$type<Record<string, unknown>>(),
    ts: ts('ts'),
  },
  (t) => ({
    entityTsIdx: index('audit_log_entity_ts_idx').on(t.entity, t.ts),
    // r545: retention deletes `WHERE ts < ?` hourly; the (entity, ts) index
    // cannot serve a ts-only range, so the sweep full-scanned the table.
    tsIdx: index('audit_log_ts_idx').on(t.ts),
  }),
);

// ─── Build cache registry (G-01 PR-C) ─────────────────────────────────────
// One row per (key, backend, repo) triple. Bytes live in the registry
// itself; the row tracks the digest, the size, and the last-hit
// timestamp so the panel can render hit-rate / drop cold rows.
export const cacheRegistryBlobs = sqliteTable(
  'cache_registry_blobs',
  {
    id: id(),
    key: text('key').notNull(),
    backend: text('backend').notNull(),
    repo: text('repo').notNull(),
    digest: text('digest').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    storedAt: tsUpdatable('stored_at'),
    lastHitAt: tsUpdatable('last_hit_at'),
    hits: integer('hits').notNull().default(0),
  },
  (t) => ({
    keyIdx: uniqueIndex('cache_registry_blobs_key_idx').on(t.key, t.backend, t.repo),
    lastHitIdx: index('cache_registry_blobs_last_hit_idx').on(t.lastHitAt),
  }),
);

export type CacheRegistryBlob = typeof cacheRegistryBlobs.$inferSelect;

// ─── Swarm stacks (G-10 PR #21) ──────────────────────────────────────────
// One row per stack the `SwarmOrchestrator` has applied. The driver
// also writes a working file under `/var/lib/ninedeploy/stacks/<name>/`
// for fast lookup; this row is the source of truth across a process
// restart because the swarm daemon is a separate process we do not
// own.
export const swarmStacks = sqliteTable(
  'swarm_stacks',
  {
    id: id(),
    name: text('name').notNull(),
    stateJson: text('state_json').notNull(),
    lastAppliedAt: tsUpdatable('last_applied_at'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    nameIdx: uniqueIndex('swarm_stacks_name_idx').on(t.name),
    lastAppliedIdx: index('swarm_stacks_last_applied_idx').on(t.lastAppliedAt),
  }),
);

export type SwarmStack = typeof swarmStacks.$inferSelect;

// ─── SSO providers (G-22) ────────────────────────────────────────────────
// One row per configured OIDC or SAML provider. The `config_json`
// blob carries the issuer URL, client id / secret, SAML metadata
// URL, attribute mapping, and any provider-specific knobs. The
// driver never logs the secret fields.
export const ssoProviders = sqliteTable(
  'sso_providers',
  {
    id: id(),
    type: text('type', { enum: ['oidc', 'saml'] }).notNull(),
    name: text('name').notNull(),
    configJson: text('config_json').notNull(),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    nameIdx: uniqueIndex('sso_providers_name_idx').on(t.name),
  }),
);

export type SsoProvider = typeof ssoProviders.$inferSelect;

// ─── SCIM provisioning ─────────────────────────────────────────────────────
export const scimTokens = sqliteTable(
  'scim_tokens',
  {
    id: id(),
    name: text('name').notNull(),
    // The bearer token presented by the IdP is hashed (sha256) before
    // comparison — same envelope as api_tokens.
    tokenHash: text('token_hash').notNull(),
    // Every user the IdP provisions lands in this workspace as a member.
    workspaceId: integer('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
  },
  (t) => ({
    hashIdx: uniqueIndex('scim_tokens_token_hash_idx').on(t.tokenHash),
  }),
);

export type ScimToken = typeof scimTokens.$inferSelect;

// ─── multi-server fan-out targets ──────────────────────────────────────────
// A service's PRIMARY placement stays `services.server_id` (null = panel
// host). Rows here name the ADDITIONAL nodes the same release is pushed to —
// image-based docker services only: a source build's image exists only on the
// node (or panel) that built it, so fanning out source builds needs the
// separate build-server/registry story first.
export const serviceTargets = sqliteTable(
  'service_targets',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    serverId: integer('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    // The container name of THIS node's generation (`<slug>-t<serverId>-<depId>`).
    runtimeId: text('runtime_id'),
    status: text('status', { enum: ['idle', 'running', 'error'] }).notNull().default('idle'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    uniqueTarget: uniqueIndex('service_targets_service_server_idx').on(t.serviceId, t.serverId),
  }),
);

export type ServiceTarget = typeof serviceTargets.$inferSelect;

/** Durable fan-out work; target deletion does not erase an unresolved generation. */
export const fanoutTransitions = sqliteTable('fanout_transitions', {
  id: id(),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  targetId: integer('target_id').notNull(),
  deploymentId: integer('deployment_id').notNull(),
  primaryRuntimeId: text('primary_runtime_id').notNull(),
  previousRuntimeId: text('previous_runtime_id'),
  candidateRuntimeId: text('candidate_runtime_id').notNull(),
  previousContainerId: text('previous_container_id'),
  candidateContainerId: text('candidate_container_id'),
  desiredRuntimeId: text('desired_runtime_id'),
  port: integer('port').notNull(),
  healthPath: text('health_path').notNull().default('/'),
  healthCheck: text('health_check'),
  phase: text('phase', { enum: ['preparing', 'routing', 'retiring', 'retained', 'blocked'] }).notNull().default('preparing'),
  reason: text('reason'),
  ownerToken: text('owner_token'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  nextAttemptAt: ts('next_attempt_at'),
  attempts: integer('attempts').notNull().default(0),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
}, t => ({
  targetIdx: uniqueIndex('fanout_transition_target_idx').on(t.serviceId, t.serverId),
  retryIdx: index('fanout_transition_retry_idx').on(t.nextAttemptAt, t.leaseUntil),
}));
export type FanoutTransition = typeof fanoutTransitions.$inferSelect;

export interface PrimaryContainerIdentity {
  name: string;
  id: string | null;
  observed: boolean;
}
export interface PrimaryRuntimeSnapshot {
  runtimeId: string;
  port: number | null;
  healthPath: string;
  healthCheck: string | null;
  replicas: number;
  commitSha: string | null;
  containers: PrimaryContainerIdentity[];
  /** Stopped autoscale capacity: retained with the selected generation, never readiness backends. */
  spares?: PrimaryContainerIdentity[];
  /** Encrypted native service provenance and spec fingerprints; contains no secret-bearing Engine spec. */
  native?: string;
}
export const primaryTransitions = sqliteTable('primary_transitions', {
  id: id(),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').references(() => servers.id, { onDelete: 'cascade' }),
  deploymentId: integer('deployment_id').notNull(),
  previous: text('previous', { mode: 'json' }).$type<PrimaryRuntimeSnapshot>(),
  candidate: text('candidate', { mode: 'json' }).$type<PrimaryRuntimeSnapshot>().notNull(),
  phase: text('phase', { enum: ['ready', 'routing', 'retiring', 'retained'] }).notNull().default('ready'),
  desiredRuntimeId: text('desired_runtime_id'),
  routingTouched: integer('routing_touched', { mode: 'boolean' }).notNull().default(false),
  interrupted: integer('interrupted', { mode: 'boolean' }).notNull().default(false),
  finalizeSnapshot: text('finalize_snapshot'),
  orderedOwner: text('ordered_owner', { mode: 'json' }).$type<{ deploymentId: number; serviceId: number; serverId: number; epoch: number; requestId: string }>(),
  orderedRetirement: text('ordered_retirement', { mode: 'json' }).$type<{ runtimeId: string; graceSeconds: number }>(),
  imageDigest: text('image_digest'),
  reason: text('reason'),
  ownerToken: text('owner_token'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  nextAttemptAt: ts('next_attempt_at'),
  attempts: integer('attempts').notNull().default(0),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
}, t => ({
  serviceIdx: uniqueIndex('primary_transition_service_idx').on(t.serviceId),
  retryIdx: index('primary_transition_retry_idx').on(t.nextAttemptAt, t.leaseUntil),
}));
export type PrimaryTransition = typeof primaryTransitions.$inferSelect;

/** Monotonic authority shared by service mutations. Never age-evicted with command history. */
export const runtimeMutationKinds = ['start', 'stop', 'restart', 'deploy', 'scale', 'sleep', 'wake', 'remove', 'limits'] as const;
export const serviceRuntimeOwners = sqliteTable('service_runtime_owners', {
  serviceId: integer('service_id').primaryKey().references(() => services.id, { onDelete: 'cascade' }),
  epoch: integer('epoch').notNull(),
  requestId: text('request_id'),
  kind: text('kind', { enum: ['legacy', ...runtimeMutationKinds] as const }).notNull(),
  updatedAt: tsUpdatable('updated_at'),
});
export type ServiceRuntimeOwner = typeof serviceRuntimeOwners.$inferSelect;

/** Node-wide proxy revisions survive server removal to avoid reusing an agent fence. */
export const nodeProxyWriteHeads = sqliteTable('node_proxy_write_heads', {
  serverId: integer('server_id').primaryKey(),
  revision: integer('revision').notNull(),
  requestId: text('request_id').notNull(),
  contentHash: text('content_hash'),
  updatedAt: tsUpdatable('updated_at'),
});
export type NodeProxyWriteHead = typeof nodeProxyWriteHeads.$inferSelect;

/** A node scale decision survives panel restarts until a controller reconciles it. */
export interface NodeAutoscalePlacement {
  serverId: number;
  runtimeId: string;
}
export const nodeAutoscaleTransitions = sqliteTable('node_autoscale_transitions', {
  serviceId: integer('service_id').primaryKey().references(() => services.id, { onDelete: 'cascade' }),
  ownerEpoch: integer('owner_epoch').notNull(),
  requestId: text('request_id').notNull(),
  serverId: integer('server_id').notNull(),
  runtimeId: text('runtime_id').notNull(),
  fromReplicas: integer('from_replicas').notNull(),
  toReplicas: integer('to_replicas').notNull(),
  watermark: integer('watermark').notNull(),
  targets: text('targets', { mode: 'json' }).$type<NodeAutoscalePlacement[]>().notNull(),
  configuration: text('configuration').notNull().default(''),
  workerToken: text('worker_token'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  replicaInventory: text('replica_inventory', { mode: 'json' }).$type<Array<{ id: string; name: string; deploymentId: number; running: boolean }>>(),
  measurement: text('measurement', { mode: 'json' }).$type<{ serverId: number; serviceId: number; deploymentId: number; sampledAt: number; requestId: string; targets: Array<{ name: string; id: string }> }>(),
  phase: text('phase', { enum: ['accepted', 'fencing', 'prepared', 'started', 'ready', 'routing', 'draining', 'stopping', 'handoff', 'abort_fencing', 'abort_handoff', 'abort_stopping', 'abort_started_handoff', 'held'] }).notNull().default('accepted'),
  reason: text('reason'),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
});
export type NodeAutoscaleTransition = typeof nodeAutoscaleTransitions.$inferSelect;

/** Durable node sleep/wake authority. The token and replica IDs survive panel restarts. */
export const nodeSleepTransitions = sqliteTable('node_sleep_transitions', {
  serviceId: integer('service_id').primaryKey().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').notNull(), deploymentId: integer('deployment_id').notNull(), runtimeId: text('runtime_id').notNull(),
  ownerEpoch: integer('owner_epoch').notNull(), requestId: text('request_id').notNull(),
  action: text('action', { enum: ['sleep', 'wake'] }).notNull(),
  phase: text('phase', { enum: ['accepted', 'fencing', 'prepared', 'routing', 'routed', 'stopping', 'asleep', 'restoring', 'starting', 'readiness', 'publishing', 'completed', 'superseded'] }).notNull(),
  configuration: text('configuration').notNull(), binding: text('binding').notNull(), watermark: integer('watermark').notNull(),
  wakeToken: text('wake_token').notNull(),
  fallbackRouting: integer('fallback_routing', { mode: 'boolean' }).notNull().default(false),
  targets: text('targets', { mode: 'json' }).$type<Array<{ id: string; name: string; deploymentId: number; port: number }>>().notNull(),
  idleEvidence: text('idle_evidence', { mode: 'json' }).$type<{ idleMs: number; sampledAt: number; windowId: string; sourceId: string; proxyId: string; epoch: string; routingGeneration: string; targetHash: string }>().notNull(),
  catcherId: text('catcher_id'), catcherImage: text('catcher_image'), catcherName: text('catcher_name').notNull().default('ninedeploy-wake'),
  workerToken: text('worker_token'), leaseUntil: integer('lease_until', { mode: 'timestamp_ms' }),
  reason: text('reason'), createdAt: ts('created_at'), updatedAt: tsUpdatable('updated_at'),
}, t => ({ request: uniqueIndex('node_sleep_request_idx').on(t.requestId), wake: uniqueIndex('node_sleep_wake_token_idx').on(t.wakeToken) }));
export type NodeSleepTransition = typeof nodeSleepTransitions.$inferSelect;

/** One unresolved catcher maintenance barrier per historical node, retained across worker expiry. */
export type NodeWakeMaintenanceMember = { serviceId: number; ownerEpoch: number; requestId: string; binding: string; catcherId: string; catcherName?: string; retirementOnly?: true }
  | { catcherId: string; catcherName: string; retirementOnly: true; serviceId?: never; ownerEpoch?: never; requestId?: never; binding?: never };
export const nodeWakeMaintenance = sqliteTable('node_wake_maintenance', {
  serverId: integer('server_id').primaryKey(),
  generation: integer('generation').notNull(), requestId: text('request_id').notNull().unique(), binding: text('binding').notNull(),
  phase: text('phase', { enum: ['preparing', 'routing', 'rebinding', 'retiring', 'rerouting', 'retirement_rebinding', 'collecting', 'completed'] }).notNull(),
  snapshot: text('snapshot', { mode: 'json' }).$type<NodeWakeMaintenanceMember[]>().notNull(),
  catcherId: text('catcher_id'), catcherImage: text('catcher_image'), catcherName: text('catcher_name').notNull().default('ninedeploy-wake'),
  workerToken: text('worker_token'), leaseUntil: integer('lease_until', { mode: 'timestamp_ms' }), reason: text('reason'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});
export type NodeWakeMaintenance = typeof nodeWakeMaintenance.$inferSelect;

/** Private immutable deployment authority, independent of mutable configuration snapshots. */
export const deploymentRuntimeOwners = sqliteTable('deployment_runtime_owners', {
  deploymentId: integer('deployment_id').primaryKey().references(() => deployments.id, { onDelete: 'cascade' }),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  // Retain the original placement even if that node is removed.
  serverId: integer('server_id').notNull(),
  epoch: integer('epoch').notNull(),
  requestId: text('request_id').notNull(),
}, t => ({ serviceEpoch: uniqueIndex('deployment_runtime_owner_epoch_idx').on(t.serviceId, t.epoch) }));
export type DeploymentRuntimeOwner = typeof deploymentRuntimeOwners.$inferSelect;

/** Non-secret recovery evidence recorded before ordered node capacity creation. */
export const nodeDeploymentPreparations = sqliteTable('node_deployment_preparations', {
  deploymentId: integer('deployment_id').primaryKey().references(() => deployments.id, { onDelete: 'cascade' }),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').notNull(), epoch: integer('epoch').notNull(), requestId: text('request_id').notNull(),
  runtimeId: text('runtime_id').notNull(), imageId: text('image_id').notNull(),
  serving: integer('serving').notNull(), capacity: integer('capacity').notNull(),
  databaseNetworks: text('database_networks', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
  phase: text('phase', { enum: ['preparing', 'prepared', 'fencing', 'retiring'] }).notNull().default('preparing'),
  recoveryWatermark: integer('recovery_watermark'),
  targets: text('targets', { mode: 'json' }).$type<Array<{ id: string; name: string }>>(),
  createdAt: ts('created_at'), updatedAt: tsUpdatable('updated_at'),
});

/** Immutable capacity creation receipt retained after primary recovery handoff. */
export const nodeAutoscaleCapacity = sqliteTable('node_autoscale_capacity', {
  deploymentId: integer('deployment_id').primaryKey().references(() => deployments.id, { onDelete: 'cascade' }),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').notNull(), runtimeId: text('runtime_id').notNull(), imageId: text('image_id').notNull(),
  targets: text('targets', { mode: 'json' }).$type<Array<{ id: string; name: string }>>().notNull(),
  databaseNetworks: text('database_networks', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
  createdAt: ts('created_at'),
});

/** Consumed serving windows survive panel restarts; deployment deletion retires their receipts. */
export const nodeServingTrafficReceipts = sqliteTable('node_serving_traffic_receipts', {
  nodeId: integer('node_id').notNull(),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  deploymentId: integer('deployment_id').notNull().references(() => deployments.id, { onDelete: 'cascade' }),
  requestId: text('request_id').notNull(), windowId: text('window_id').notNull(),
  sourceId: text('source_id').notNull(), proxyId: text('proxy_id').notNull(), epoch: text('epoch').notNull(),
  targetHash: text('target_hash').notNull(), routingGeneration: text('routing_generation').notNull(),
  startCounter: text('start_counter').notNull(), endCounter: text('end_counter').notNull(),
  requests: integer('requests').notNull(), elapsedMs: integer('elapsed_ms').notNull(), replicas: integer('replicas').notNull(),
  observedAtMs: integer('observed_at_ms').notNull(), consumedAtMs: integer('consumed_at_ms').notNull(),
}, t => ({
  window: primaryKey({ columns: [t.nodeId, t.windowId] }),
  request: uniqueIndex('node_serving_traffic_request_idx').on(t.nodeId, t.requestId),
  source: index('node_serving_traffic_source_idx').on(t.serviceId, t.nodeId, t.sourceId, t.endCounter),
}));

export interface NodeLifecycleSnapshot {
  status: string;
  port: number | null;
  healthCheck: string | null;
  healthPath: string | null;
  healthCommand: string | null;
  healthTimeoutS: number | null;
  serving: number;
  capacity: number;
  configuration: string;
  /** Accepted authority; old journals retain their original ID-derived wire revision. */
  mutationEpoch?: number;
  revisionEpoch?: number;
  /** Placement accepted with the command; absent only on older primary-only journals. */
  fanout?: Array<{ targetId: number; serverId: number; runtimeId: string | null }>;
  /** Initial Stop discovers all physical generations after fencing each accepted node. */
  unselected?: { participants: Array<{ serverId: number; expectedNames: string[] }> };
  /** Initial Stop must retire its candidates before handing creation to the legacy protocol. */
  retireUnselected?: boolean;
  /** Deployments that might have created unselected generations before Stop took authority. */
  interruptedDeployments?: Array<{ id: number }>;
  /** Highest pre-Stop deployment ID, including cancelled work that had not started. */
  creationFenceDeploymentId?: number;
  /** Frozen candidate names for each accepted node, before active work is cancelled. */
  candidateParticipants?: Array<{ serverId: number; targets: Array<{ name: string; deploymentId: number }> }>;
  candidateSlug?: string;
}

/** Accepted panel intent. ID-derived agent revisions survive retries and panel restarts. */
export const nodeLifecycleIntents = sqliteTable('node_lifecycle_intents', {
  id: id(),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  runtimeId: text('runtime_id'),
  deploymentId: integer('deployment_id'),
  action: text('action', { enum: ['start', 'stop', 'restart'] }).notNull(),
  requestId: text('request_id').notNull(),
  phase: text('phase', { enum: ['fencing', 'preparing', 'routing', 'applying', 'readiness', 'starting', 'warming', 'publishing', 'completed', 'superseded'] }).notNull(),
  snapshot: text('snapshot', { mode: 'json' }).$type<NodeLifecycleSnapshot>().notNull(),
  targets: text('targets', { mode: 'json' }).$type<Array<{ id: string; name: string; serverId?: number; deploymentId?: number }>>(),
  ownerToken: text('owner_token'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  attempts: integer('attempts').notNull().default(0),
  reason: text('reason'),
  nextAttemptAt: ts('next_attempt_at'),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
  completedAt: integer('completed_at', { mode: 'timestamp' }),
}, t => ({
  anchorCheck: check('node_lifecycle_anchor_check', sql`(${t.runtimeId} IS NOT NULL AND ${t.deploymentId} IS NOT NULL) OR (${t.action} = 'stop' AND ${t.runtimeId} IS NULL AND ${t.deploymentId} IS NULL)`),
  requestIdx: uniqueIndex('node_lifecycle_request_idx').on(t.requestId),
  pendingIdx: uniqueIndex('node_lifecycle_service_pending_idx').on(t.serviceId).where(sql`${t.phase} NOT IN ('completed', 'superseded')`),
  retryIdx: index('node_lifecycle_retry_idx').on(t.nextAttemptAt, t.leaseUntil),
}));
export type NodeLifecycleIntent = typeof nodeLifecycleIntents.$inferSelect;

/** Single managed Swarm service update. Fingerprints and recovery metadata are encrypted together. */
export const swarmTransitions = sqliteTable('swarm_transitions', {
  id: id(),
  serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
  deploymentId: integer('deployment_id').notNull(),
  managerNodeId: text('manager_node_id').notNull(),
  runtimeId: text('runtime_id').notNull(),
  payloadEncrypted: text('payload_encrypted').notNull(),
  phase: text('phase', { enum: ['prepared', 'submitted', 'ready', 'routing', 'retained'] }).notNull().default('prepared'),
  interrupted: integer('interrupted', { mode: 'boolean' }).notNull().default(false),
  finalizeSnapshot: text('finalize_snapshot'),
  reason: text('reason'),
  ownerToken: text('owner_token'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  nextAttemptAt: ts('next_attempt_at'),
  attempts: integer('attempts').notNull().default(0),
  createdAt: ts('created_at'),
  updatedAt: tsUpdatable('updated_at'),
}, t => ({
  serviceIdx: uniqueIndex('swarm_transition_service_idx').on(t.serviceId),
  retryIdx: index('swarm_transition_retry_idx').on(t.nextAttemptAt, t.leaseUntil),
}));
export type SwarmTransition = typeof swarmTransitions.$inferSelect;

export const settings = sqliteTable(
  'settings',
  {
    key: text('key').notNull(),
    value: text('value', { mode: 'json' }).notNull(),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ pk: primaryKey({ columns: [t.key] }) }),
);

// ─── managed databases ────────────────────────────────────────────────────
export const dbEngine = ['postgres', 'mysql', 'mariadb', 'redis', 'mongo', 'valkey', 'clickhouse', 'meilisearch', 'rabbitmq', 'keydb', 'dragonfly'] as const;
export const dbStatus = ['creating', 'running', 'stopped', 'error', 'deleting'] as const;

export const databases = sqliteTable(
  'databases',
  {
    id: id(),
    projectId: integer('project_id').references(() => projects.id, { onDelete: 'set null' }),
    // Stamped at creation so a member keeps access to a database they made even
    // when it belongs to no project. NULL on rows predating this column: those
    // fall back to the owning project's workspace, or admin-only.
    ownerUserId: integer('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    engine: text('engine', { enum: dbEngine }).notNull(),
    version: text('version'),
    // ── N12: set when an operator NAMES the release of a row that has none
    // (lib/databaseVersion.ts), cleared once the server has run on it. Until
    // then the name is provisional: a Start the server does not survive is
    // undone, and the name may be changed.
    versionNamedAt: integer('version_named_at', { mode: 'timestamp' }),
    status: text('status', { enum: dbStatus }).notNull().default('creating'),
    containerName: text('container_name'),
    internalHost: text('internal_host'),
    internalPort: integer('internal_port'),
    username: text('username'),
    passwordEncrypted: text('password_encrypted').notNull(),
    dbName: text('db_name'),
    volumeName: text('volume_name'),
    // Resource limits (0 = unlimited). cpuLimitMilli maps to docker --cpus.
    cpuShares: integer('cpu_shares').notNull().default(0),
    cpuLimitMilli: integer('cpu_limit_milli').notNull().default(0),
    memLimitMb: integer('mem_limit_mb').notNull().default(0),
    // Web Studio (GUI): Adminer / Redis Commander / pgweb container port & status
    webGuiEnabled: integer('web_gui_enabled', { mode: 'boolean' }).notNull().default(false),
    webGuiPort: integer('web_gui_port'),
    // Node-only lifecycle receipt and immutable identities, validated on use.
    // No credentials; node Studios never reuse the panel-host port field.
    nodeStudioIdentity: text('node_studio_identity'),
    // Installed extensions (e.g. ['pgvector', 'postgis'] for PostgreSQL)
    extensions: text('extensions', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    // G-32: PgBouncer sidecar. Only meaningful for engine
    // 'postgres'; the route refuses to enable a sidecar for
    // MySQL / Redis / etc. The container is named by
    // convention `nd-pgb-<slug>` so `docker ps` can
    // discover it without a separate registry.
    pgbouncerEnabled: integer('pgbouncer_enabled', { mode: 'boolean' }).notNull().default(false),
    pgbouncerContainerName: text('pgbouncer_container_name'),
    pgbouncerPort: integer('pgbouncer_port').notNull().default(6432),
    // Set once this row's start has been made consistent with the volume's
    // contents (fresh init, or a retained volume adopted/re-keyed by THIS
    // row). NULL on rows predating the marker and on rows whose adoption has
    // not run yet: the retained-volume adoption gate keys off it, so a failed
    // first attempt retries the adoption on the next deploy instead of
    // booting the deleted installation's credentials.
    initializedAt: integer('initialized_at', { mode: 'timestamp' }),
    // 0.16.12: a PR preview's copy of another database (lib/previewDatabases.ts):
    // the database it was copied from, and the preview it belongs to. A copy
    // whose preview is gone (NULL here, copyOf set) is swept by housekeeping.
    // NULL on every other database.
    previewCopyOf: integer('preview_copy_of').references((): AnySQLiteColumn => databases.id, { onDelete: 'set null' }),
    previewServiceId: integer('preview_service_id').references((): AnySQLiteColumn => services.id, { onDelete: 'set null' }),
    // ── 0.16 multi-node (migration 0072). NULL = the panel host (every
    // pre-0072 row). No ON DELETE action on purpose: with foreign_keys=ON a
    // server that hosts a database cannot be deleted.
    //
    // ROLLBACK MARKER (design §5.8, owner decision O6): a node row stores
    // `container_name` and `volume_name` as NULL and its real names in the two
    // columns below. 0.15 does not know these columns, sees NULL local names,
    // and refuses every local action ("no container/volume name", "not
    // runnable") instead of running anything on the panel host.
    serverId: integer('server_id').references((): AnySQLiteColumn => servers.id),
    nodeContainerName: text('node_container_name'),
    nodeVolumeName: text('node_volume_name'),
    // ── 0.18.21 R3: PostgreSQL continuous archiving / point-in-time recovery
    // (engine/postgresPitr.ts). Off on every existing row: an upgrade changes
    // nothing until an admin enables it. When on, the container runs with
    // archive_mode and a second volume `<volume>-wal` holds the WAL archive
    // and the base backups. Panel-host databases only.
    pitrEnabled: integer('pitr_enabled', { mode: 'boolean' }).notNull().default(false),
    // Base backups older than this many days are pruned, with the WAL only
    // they need; the newest base backup is always kept.
    pitrRetentionDays: integer('pitr_retention_days').notNull().default(7),
    // The last base backup that completed, and the last scheduler failure
    // (a fixed message; cleared by the next success).
    pitrBaseBackupAt: integer('pitr_base_backup_at', { mode: 'timestamp' }),
    pitrLastError: text('pitr_last_error'),
    // N12: when point-in-time recovery was last turned off (null when it never
    // was, or it is on). Turning it off deletes the archive, so from that
    // moment the database has only its dumps to recover from; the card, the
    // Doctor and `pitr status` say so until it is turned on again.
    pitrDisabledAt: integer('pitr_disabled_at', { mode: 'timestamp' }),
    // N12: the name of the WAL archive volume when it is not `<volume_name>-wal`.
    // A standby that was promoted brings its own data volume, and the archive
    // stays where the primary wrote it; NULL on every other row.
    pitrArchiveVolume: text('pitr_archive_volume'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    slugIdx: uniqueIndex('databases_slug_idx').on(t.slug),
    // SQLite does not auto-index FK columns; project listings join on it.
    projectIdx: index('databases_project_idx').on(t.projectId),
    serverIdx: index('databases_server_idx').on(t.serverId),
  }),
);

// ─── N12: standby replicas of a PostgreSQL database (lib/databaseStandby.ts) ──
// One row per standby built for a database on the panel host from its WAL
// archive, which is also the record of its promotion: what it was built from,
// how far it had replayed, and which volume the promotion left behind. At most
// one standby of a database is live (the partial unique index); rows of
// finished standbys stay as history until the hourly retention prunes them.
export const databaseStandbyStatus = ['building', 'ready', 'promoting', 'promoted', 'finalized', 'failed', 'removed'] as const;
export const databaseStandbys = sqliteTable(
  'database_standbys',
  {
    id: id(),
    databaseId: integer('database_id')
      .notNull()
      .references((): AnySQLiteColumn => databases.id, { onDelete: 'cascade' }),
    containerName: text('container_name').notNull(),
    volumeName: text('volume_name').notNull(),
    /** The base backup of the archive the standby was built from. Retention keeps it, and the WAL after it, while the standby lives. */
    baseBackup: text('base_backup').notNull(),
    status: text('status', { enum: databaseStandbyStatus }).notNull().default('building'),
    /** Where a building or a promoting standby is (backup, prepare, start; catchup, stop-primary, promote, switch, start). */
    phase: text('phase'),
    /** After the switch: the volume the database ran on before it. Kept until finalized; it must never be started again as this database. */
    previousVolume: text('previous_volume'),
    /** The standby's replayed LSN and its distance to the primary, as last measured. */
    replayLsn: text('replay_lsn'),
    lagBytes: integer('lag_bytes'),
    measuredAt: integer('measured_at', { mode: 'timestamp' }),
    /** Whether the standby streamed from the primary at the last measure (a few tenths of a second behind); false while it replays the archive alone (a node's agent too old to stream, or a connection that fell back to the archive). */
    streaming: integer('streaming', { mode: 'boolean' }).notNull().default(false),
    /** How the primary was left: `planned` (it answered and was stopped once the standby had caught up) or `unplanned` (it did not answer; what it had not archived is missing). */
    handover: text('handover'),
    /** The panel promotes the standby by itself when the primary does not come back (lib/databaseStandby.ts). Off until an admin arms it. */
    autoFailover: integer('auto_failover', { mode: 'boolean' }).notNull().default(false),
    /** The database's writes wait for this standby (synchronous replication): a commit, for PostgreSQL; a refusal while the standby is away, for a Redis or Valkey database. Off until an admin turns it on. */
    synchronous: integer('synchronous', { mode: 'boolean' }).notNull().default(false),
    /** The automatic failover's waits, as an admin set them: how long a primary must be gone, how long one that only does not answer must be silent, and after how many automatic failovers of the database in a day the standby built again is left unarmed. */
    goneAfterMs: integer('gone_after_ms').notNull().default(120_000),
    silentAfterMs: integer('silent_after_ms').notNull().default(600_000),
    pauseAfter: integer('pause_after').notNull().default(3),
    /** Set when the panel promoted the standby itself: what it saw of the primary (a fixed message). Null for a promotion by hand. */
    failoverReason: text('failover_reason'),
    /** A fixed message; never PostgreSQL's own log lines. */
    error: text('error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
    readyAt: integer('ready_at', { mode: 'timestamp' }),
    promotedAt: integer('promoted_at', { mode: 'timestamp' }),
    finalizedAt: integer('finalized_at', { mode: 'timestamp' }),
  },
  (t) => ({
    databaseCreatedIdx: index('database_standbys_database_created_idx').on(t.databaseId, t.createdAt),
    statusIdx: index('database_standbys_status_idx').on(t.status),
    // One live standby (building, ready or promoting) per database. The condition is
    // written out: SQLite takes no parameters in the WHERE clause of a partial index.
    liveIdx: uniqueIndex('database_standbys_live_idx')
      .on(t.databaseId)
      .where(sql`${t.status} in ('building', 'ready', 'promoting')`),
  }),
);

// ─── R3: PostgreSQL point-in-time recoveries (engine/postgresPitr.ts) ──────
// One row per recovery of a PITR-enabled database into a NEW database: the
// evidence of what was asked, what PostgreSQL replayed to and how long it took.
// The source and the result outlive each other, so both are SET NULL.
// Housekeeping prunes old rows (lib/housekeeping.ts).
export const pitrRecoveryStatus = ['running', 'completed', 'failed'] as const;
export const pitrRecoveries = sqliteTable(
  'pitr_recoveries',
  {
    id: id(),
    sourceDatabaseId: integer('source_database_id').references((): AnySQLiteColumn => databases.id, { onDelete: 'set null' }),
    databaseId: integer('database_id').references((): AnySQLiteColumn => databases.id, { onDelete: 'set null' }),
    // The requested target; NULL = the latest archived point.
    targetTime: integer('target_time', { mode: 'timestamp_ms' }),
    status: text('status', { enum: pitrRecoveryStatus }).notNull().default('running'),
    // A fixed diagnostic; never PostgreSQL's own log lines.
    error: text('error'),
    // The base backup replay started from, and where PostgreSQL stopped.
    baseBackup: text('base_backup'),
    recoveredTo: text('recovered_to'),
    restoreMs: integer('restore_ms'),
    requestedBy: integer('requested_by').references(() => users.id, { onDelete: 'set null' }),
    startedAt: ts('started_at'),
    completedAt: integer('completed_at', { mode: 'timestamp' }),
  },
  (t) => ({
    sourceIdx: index('pitr_recoveries_source_idx').on(t.sourceDatabaseId, t.startedAt),
  }),
);

export const databaseAttachments = sqliteTable(
  'database_attachments',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    databaseId: integer('database_id')
      .notNull()
      .references(() => databases.id, { onDelete: 'cascade' }),
    envAlias: text('env_alias').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({ uniq: uniqueIndex('db_attach_svc_db_idx').on(t.serviceId, t.databaseId) }),
);

// ─── service volume attachments ───────────────────────────────────────────
// Additional named volumes a service mounts alongside its primary volumeMount.
// One service can attach N volumes; the same volume can be attached to many
// services (shared). Persistence is handled by Docker named volumes — the
// attachment row only records (service, volume, path, readonly); detaching
// never deletes the underlying volume.
export const serviceVolumeAttachments = sqliteTable(
  'service_volume_attachments',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    // Docker volume name. Always starts with `nd-svc-` for managed volumes;
    // inventory lookups consult this column before the legacy
    // `nd-svc-<slug>-data` heuristic.
    volumeName: text('volume_name').notNull(),
    // Absolute container path the volume is mounted at inside the service.
    containerPath: text('container_path').notNull(),
    // Read-only mount (default false). Useful for config-only volumes.
    readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(false),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    // A service cannot mount two volumes at the same path.
    pathIdx: uniqueIndex('svc_vol_attach_svc_path_idx').on(t.serviceId, t.containerPath),
    // A service cannot attach the same volume twice (each service×volume is unique).
    volumeIdx: uniqueIndex('svc_vol_attach_svc_volume_idx').on(t.serviceId, t.volumeName),
  }),
);

// 0.16.3 file mounts: a text file the panel keeps (encrypted, like env vars)
// and mounts read-only at `container_path` in a docker service's container.
// The deploy writes it under the data directory; nothing here touches a host
// path a user chose.
export const serviceFiles = sqliteTable(
  'service_files',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    containerPath: text('container_path').notNull(),
    contentEncrypted: text('content_encrypted').notNull(),
    // UTF-8 bytes, kept so the list never decrypts.
    size: integer('size').notNull(),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => [uniqueIndex('service_files_svc_path_idx').on(t.serviceId, t.containerPath)],
);

// ─── cloudflare tunnels ───────────────────────────────────────────────────
export const tunnelStatus = ['running', 'stopped', 'error'] as const;

export const tunnels = sqliteTable(
  'tunnels',
  {
    id: id(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    tokenEncrypted: text('token_encrypted').notNull(),
    status: text('status', { enum: tunnelStatus }).notNull().default('running'),
    containerName: text('container_name').notNull(),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ slugIdx: uniqueIndex('tunnels_slug_idx').on(t.slug) }),
);

// ─── notification channels ────────────────────────────────────────────────
// G3.7: mattermost, googlechat, matrix, pagerduty, opsgenie. TS-only enum (no SQL CHECK), so no migration.
export const channelType = ['telegram', 'webhook', 'discord', 'slack', 'ntfy', 'gotify', 'pushover', 'lark', 'email', 'fcm', 'teams', 'resend', 'mattermost', 'googlechat', 'matrix', 'pagerduty', 'opsgenie'] as const;
export const notificationChannels = sqliteTable(
  'notification_channels',
  {
    id: id(),
    name: text('name').notNull(),
    type: text('type', { enum: channelType }).notNull(),
    targetEncrypted: text('target_encrypted').notNull(),
    eventFilter: text('event_filter').notNull().default(''),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    // Per-channel provider-specific knobs. Discord uses this for embed
    // title/description/color and webhook identity overrides; the
    // `dispatchChannel` switch reads the keys it cares about. Nullable
    // so channels created before G-18 PR-A keep working with their
    // existing plain-content payload. r473: the blob carries provider
    // secrets (webhook HMAC signing keys, FCM service-account private keys),
    // so it is stored as an ENVELOPE under the master key — same regime as
    // every other *_encrypted column; pre-r473 plaintext rows are rewritten
    // at boot (notifications module normalization) and read tolerantly.
    configJson: text('config_json'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ nameIdx: uniqueIndex('notification_channels_name_idx').on(t.name) }),
);

/**
 * Per-service notification subscriptions — the manifest's `notifications`
 * section (`onDeploy` / `onFailure` / `onAlert` channel names) resolves to
 * rows here. A rule ADDS deliveries for one service's events to a channel;
 * the channel's own global eventFilter keeps working exactly as before for
 * everything else (rules are additive, never subtractive).
 */
export const serviceNotificationChannels = sqliteTable(
  'service_notification_channels',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    channelId: integer('channel_id')
      .notNull()
      .references(() => notificationChannels.id, { onDelete: 'cascade' }),
    // deploy → all deploy.* outcomes; failure → deploy.failed only;
    // alert → alert.* events.
    scope: text('scope', { enum: ['deploy', 'failure', 'alert'] as const }).notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({
    ruleIdx: uniqueIndex('service_notification_channels_idx').on(t.serviceId, t.channelId, t.scope),
  }),
);

export const notificationLog = sqliteTable(
  'notification_log',
  {
    id: id(),
    channelId: integer('channel_id').references(() => notificationChannels.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    entity: text('entity'),
    status: text('status', { enum: ['sent', 'failed'] as const }).notNull().default('sent'),
    // Delivery attempts (retry with exponential backoff) for this notification.
    attempts: integer('attempts').notNull().default(1),
    error: text('error'),
    ts: ts('ts'),
  },
  (t) => ({
    channelTsIdx: index('notification_log_channel_ts_idx').on(t.channelId, t.ts),
    // r545: retention deletes `WHERE ts < ?` hourly (see audit_log_ts_idx).
    tsIdx: index('notification_log_ts_idx').on(t.ts),
  }),
);

// ─── alerting ──────────────────────────────────────────────────────────────
export const alertMetric = ['cpu', 'memory', 'cert-expiry'] as const;
export const alertOperator = ['>', '<'] as const;
export const alertStateStatus = ['ok', 'breaching', 'firing'] as const;

export const alertRules = sqliteTable(
  'alert_rules',
  {
    id: id(),
    // Null = host-wide rule (evaluated against host metrics).
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // cpu: percent (0-100); memory: MiB; cert-expiry: days remaining.
    metric: text('metric', { enum: alertMetric }).notNull(),
    operator: text('operator', { enum: alertOperator }).notNull().default('>'),
    threshold: integer('threshold').notNull(),
    // Number of consecutive 30s samples that must breach before firing.
    durationWindows: integer('duration_windows').notNull().default(1),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ nameIdx: uniqueIndex('alert_rules_name_idx').on(t.name) }),
);

// One row per rule tracking the breach lifecycle (detection → firing → recovery).
export const alertState = sqliteTable('alert_state', {
  ruleId: integer('rule_id')
    .notNull()
    .references(() => alertRules.id, { onDelete: 'cascade' })
    .unique(),
  status: text('status', { enum: alertStateStatus }).notNull().default('ok'),
  breachSince: integer('breach_since', { mode: 'timestamp' }),
  firedAt: integer('fired_at', { mode: 'timestamp' }),
  lastNotifiedAt: integer('last_notified_at', { mode: 'timestamp' }),
  lastValue: integer('last_value'),
  updatedAt: tsUpdatable('updated_at'),
});

// ─── uptime monitors and status pages (0.16.8, migration 0086) ─────────────
export const monitorKind = ['http', 'tcp'] as const;
export const monitorStatus = ['pending', 'up', 'down', 'paused'] as const;

/** A target probed from the panel host on an interval. Operator configuration. */
export const uptimeMonitors = sqliteTable(
  'uptime_monitors',
  {
    id: id(),
    name: text('name').notNull(),
    // Members who can see the service see the monitor; null = operator-only.
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: monitorKind }).notNull(),
    /** http: the URL; tcp: `host:port`. */
    target: text('target').notNull(),
    method: text('method').notNull().default('GET'),
    expectedStatus: text('expected_status').notNull().default('200-399'),
    keyword: text('keyword'),
    intervalSeconds: integer('interval_seconds').notNull().default(60),
    timeoutSeconds: integer('timeout_seconds').notNull().default(10),
    failuresBeforeDown: integer('failures_before_down').notNull().default(2),
    followRedirects: integer('follow_redirects', { mode: 'boolean' }).notNull().default(true),
    verifyTls: integer('verify_tls', { mode: 'boolean' }).notNull().default(true),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    // ── state, written by the checker ──
    status: text('status', { enum: monitorStatus }).notNull().default('pending'),
    statusSince: integer('status_since', { mode: 'timestamp' }),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastCheckedAt: integer('last_checked_at', { mode: 'timestamp' }),
    lastResponseMs: integer('last_response_ms'),
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    certExpiresAt: integer('cert_expires_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ serviceIdx: index('uptime_monitors_service_idx').on(t.serviceId) }),
);

/** One row per check. An event table: kept for days, swept hourly (`uptime-checks`). */
export const uptimeChecks = sqliteTable(
  'uptime_checks',
  {
    id: id(),
    monitorId: integer('monitor_id')
      .notNull()
      .references(() => uptimeMonitors.id, { onDelete: 'cascade' }),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    responseMs: integer('response_ms'),
    statusCode: integer('status_code'),
    error: text('error'),
    ts: ts('ts'),
  },
  (t) => ({
    monitorTsIdx: index('uptime_checks_monitor_ts_idx').on(t.monitorId, t.ts),
    tsIdx: index('uptime_checks_ts_idx').on(t.ts),
  }),
);

/** Per monitor and UTC day: what a status page's 90-day history reads. Swept by `uptime-daily`. */
export const uptimeDaily = sqliteTable(
  'uptime_daily',
  {
    id: id(),
    monitorId: integer('monitor_id')
      .notNull()
      .references(() => uptimeMonitors.id, { onDelete: 'cascade' }),
    /** `YYYY-MM-DD`, UTC. */
    day: text('day').notNull(),
    checks: integer('checks').notNull().default(0),
    failures: integer('failures').notNull().default(0),
    /** Sum of the successful checks' response times, for the day's average. */
    responseMsSum: integer('response_ms_sum').notNull().default(0),
  },
  (t) => ({
    monitorDayIdx: uniqueIndex('uptime_daily_monitor_day_idx').on(t.monitorId, t.day),
    dayIdx: index('uptime_daily_day_idx').on(t.day),
  }),
);

/** A public status page. Operator configuration; answers 404 until published. */
export const statusPages = sqliteTable(
  'status_pages',
  {
    id: id(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    notice: text('notice'),
    published: integer('published', { mode: 'boolean' }).notNull().default(false),
    showResponseTimes: integer('show_response_times', { mode: 'boolean' }).notNull().default(true),
    /** Monitor ids in display order; ids of deleted monitors are skipped. */
    monitorIds: text('monitor_ids', { mode: 'json' })
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ slugIdx: uniqueIndex('status_pages_slug_idx').on(t.slug) }),
);

// ─── relations ────────────────────────────────────────────────────────────
// ─── scheduled jobs (cron) ────────────────────────────────────────────────
export const scheduledJobs = sqliteTable(
  'scheduled_jobs',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // 5-field cron expression (minute hour dom month dow), user-local timezone.
    cron: text('cron').notNull(),
    // deploy → re-deploy the service; exec → run `command` inside the runtime
    // container; backup → snapshot the service's primary + every attached volume.
    kind: text('kind', { enum: jobKind }).notNull().default('deploy'),
    command: text('command'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    lastRunAt: integer('last_run_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({ serviceIdx: index('scheduled_jobs_service_idx').on(t.serviceId) }),
);

export const jobRuns = sqliteTable(
  'job_runs',
  {
    id: id(),
    jobId: integer('job_id')
      .notNull()
      .references(() => scheduledJobs.id, { onDelete: 'cascade' }),
    status: text('status', { enum: jobRunStatus }).notNull().default('running'),
    output: text('output').notNull().default(''),
    exitCode: integer('exit_code'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    createdAt: ts('created_at'),
  },
  (t) => ({
    jobIdx: index('job_runs_job_idx').on(t.jobId),
    // r545: retention deletes `WHERE created_at < ?` hourly, and rows carry up
    // to 60 KB of output each — a full scan of this table is the expensive one.
    createdIdx: index('job_runs_created_idx').on(t.createdAt),
  }),
);

// ─── R5: CI jobs on enrolled runners ──────────────────────────────────────
export const ciJobStatus = ['awaiting_approval', 'queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const ciAttemptStatus = ['running', 'succeeded', 'failed', 'lost', 'cancelled'] as const;

/**
 * A machine that runs CI jobs. It enrols with a one-time token whose hash is
 * kept here and pulls work over HTTPS; the panel never connects to it.
 */
export const ciRunners = sqliteTable(
  'ci_runners',
  {
    id: id(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
    capacity: integer('capacity').notNull().default(1),
    version: text('version'),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
  },
  (t) => ({ tokenIdx: uniqueIndex('ci_runners_token_idx').on(t.tokenHash) }),
);

/**
 * One requested CI run of a service at a commit. The definition (image,
 * script, labels, limits) is copied in when the job is created, so editing the
 * service's pipeline never changes a job already queued.
 */
export const ciJobs = sqliteTable(
  'ci_jobs',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ciJobStatus }).notNull().default('queued'),
    commitSha: text('commit_sha'),
    ref: text('ref'),
    image: text('image').notNull(),
    script: text('script').notNull(),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
    secretNames: text('secret_names', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
    timeoutSeconds: integer('timeout_seconds').notNull().default(1800),
    maxAttempts: integer('max_attempts').notNull().default(2),
    attempts: integer('attempts').notNull().default(0),
    // The attempt whose result counts. A finish from any other attempt is refused.
    currentAttemptId: integer('current_attempt_id'),
    trigger: text('trigger').notNull().default('manual'),
    // The deployment this job gates (a pipeline with `gateDeploys`). No FK:
    // deployments are pruned on their own schedule.
    deploymentId: integer('deployment_id'),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
    cancelledBy: integer('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
    error: text('error'),
    createdAt: ts('created_at'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
  },
  (t) => ({
    serviceIdx: index('ci_jobs_service_idx').on(t.serviceId, t.id),
    statusIdx: index('ci_jobs_status_idx').on(t.status),
    deploymentIdx: index('ci_jobs_deployment_idx').on(t.deploymentId),
  }),
);

/** One runner's try at a job. Its lease token's hash authorises every report. */
export const ciAttempts = sqliteTable(
  'ci_attempts',
  {
    id: id(),
    jobId: integer('job_id')
      .notNull()
      .references(() => ciJobs.id, { onDelete: 'cascade' }),
    runnerId: integer('runner_id').references(() => ciRunners.id, { onDelete: 'set null' }),
    number: integer('number').notNull(),
    status: text('status', { enum: ciAttemptStatus }).notNull().default('running'),
    leaseHash: text('lease_hash').notNull(),
    // Milliseconds since the epoch: leases are seconds long.
    leaseExpiresAt: integer('lease_expires_at').notNull(),
    logBytes: integer('log_bytes').notNull().default(0),
    logSeq: integer('log_seq').notNull().default(0),
    exitCode: integer('exit_code'),
    error: text('error'),
    startedAt: ts('started_at'),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
  },
  (t) => ({
    jobIdx: uniqueIndex('ci_attempts_job_number_idx').on(t.jobId, t.number),
    leaseIdx: uniqueIndex('ci_attempts_lease_idx').on(t.leaseHash),
    statusIdx: index('ci_attempts_status_idx').on(t.status),
  }),
);

// ─── remote servers (agent-based multi-server) ────────────────────────────
export const servers = sqliteTable(
  'servers',
  {
    id: id(),
    name: text('name').notNull(),
    host: text('host').notNull(),
    port: integer('port').notNull().default(4600),
    status: text('status', { enum: serverStatus }).notNull().default('offline'),
    // Shared secret the agent presents. The raw token is encrypted at rest so
    // the core can use it for exec calls; sha256 hash would be one-way.
    tokenEncrypted: text('token_encrypted').notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
    // ── 0.16 multi-node (migration 0072).
    // The capability cache, written on every successful sealed ping. Advisory
    // only: a deploy never trusts it alone (design §1.3).
    agentVersion: text('agent_version'),
    agentCaps: text('agent_caps', { mode: 'json' }).$type<string[]>(),
    agentCheckedAt: integer('agent_checked_at', { mode: 'timestamp' }),
    // Build-server role (design §6.2). Off for every existing row.
    isBuildServer: integer('is_build_server', { mode: 'boolean' }).notNull().default(false),
    buildConcurrency: integer('build_concurrency').notNull().default(1),
    // Swarm membership recorded on join (design §7.2).
    swarmNodeId: text('swarm_node_id'),
    swarmRole: text('swarm_role'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  // One row per agent endpoint. Re-running SSH bootstrap for an existing node
  // used to insert a SECOND row whose fresh token silently invalidated the
  // first row's — the old row kept saying `online` while every agentOp
  // targeting it failed auth with no hint why (r399).
  (t) => ({ hostPortUnique: uniqueIndex('servers_host_port_unique').on(t.host, t.port) }),
);

export const passwordResetTokens = sqliteTable('password_reset_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  // sha256 of the raw token — the raw value exists only in the delivery message.
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  usedAt: integer('used_at', { mode: 'timestamp' }),
  requestedFrom: text('requested_from'),
  createdAt: tsUpdatable('created_at'),
}, (t) => [index('password_reset_tokens_user_idx').on(t.userId)]);

// 0.16.3: single-use 2FA recovery codes. A set of ten is issued when 2FA is
// turned on (or regenerated) and replaces the previous set; turning 2FA off
// or re-enrolling deletes it. Only the sha256 of each code is stored.
export const userRecoveryCodes = sqliteTable('user_recovery_codes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  usedAt: integer('used_at', { mode: 'timestamp' }),
  createdAt: ts('created_at'),
}, (t) => [index('user_recovery_codes_user_idx').on(t.userId)]);

// ─── configuration center & plugins ──────────────────────────────────────────
export const configEntries = sqliteTable(
  'config_entries',
  {
    key: text('key').primaryKey(),
    pluginId: text('plugin_id'),
    value: text('value').notNull(),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    category: text('category').notNull().default('general'),
    tags: text('tags', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    description: text('description'),
    updatedAt: tsUpdatable('updated_at'),
    updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => ({
    pluginIdx: index('config_entries_plugin_idx').on(t.pluginId),
    categoryIdx: index('config_entries_category_idx').on(t.category),
  }),
);

export const installedPlugins = sqliteTable(
  'installed_plugins',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    description: text('description'),
    author: text('author'),
    icon: text('icon'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    isOfficial: integer('is_official', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: ['active', 'disabled', 'errored', 'installing'] })
      .notNull()
      .default('active'),
    error: text('error'),
    manifest: text('manifest', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'`),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    statusIdx: index('installed_plugins_status_idx').on(t.status),
  }),
);

// ─── log drains ───────────────────────────────────────────────────────────
// G3.4 added the last six; the column is plain text (no CHECK), so no migration.
export const logDrainType = ['syslog', 'loki', 'vector', 'datadog', 'http', 'elasticsearch', 'splunk', 'betterstack', 'newrelic', 'axiom', 'cloudwatch'] as const;
export const logDrainFormat = ['json', 'raw', 'rfc5424'] as const;

export const logDrains = sqliteTable(
  'log_drains',
  {
    id: id(),
    name: text('name').notNull(),
    type: text('type', { enum: logDrainType }).notNull().default('http'),
    url: text('url').notNull(),
    apiKeyEncrypted: text('api_key_encrypted'),
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'cascade' }),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    format: text('format', { enum: logDrainFormat }).notNull().default('json'),
    headersJson: text('headers_json'),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    serviceIdx: index('log_drains_service_idx').on(t.serviceId),
  }),
);

export const logDrainCursors = sqliteTable(
  'log_drain_cursors',
  {
    drainId: integer('drain_id').notNull().references(() => logDrains.id, { onDelete: 'cascade' }),
    serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
    runtimeKey: text('runtime_key').notNull(),
    binding: text('binding').notNull(),
    lastTimestamp: text('last_timestamp').notNull(),
    boundaryCount: integer('boundary_count').notNull().default(-1),
    pausedReason: text('paused_reason'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.drainId, t.runtimeKey, t.binding] }),
    timeIdx: index('log_drain_cursors_updated_idx').on(t.updatedAt),
  }),
);

/** Captured payloads contain raw application logs, so encrypt them with the normal rotating keyring. */
export const logDrainBatches = sqliteTable(
  'log_drain_batches',
  {
    id: id(),
    drainId: integer('drain_id').notNull().references(() => logDrains.id, { onDelete: 'cascade' }),
    serviceId: integer('service_id').notNull().references(() => services.id, { onDelete: 'cascade' }),
    runtimeKey: text('runtime_key').notNull(),
    binding: text('binding').notNull(),
    payloadEncrypted: text('payload_encrypted').notNull(),
    entryCount: integer('entry_count').notNull(),
    payloadBytes: integer('payload_bytes').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at'),
    lastError: text('last_error'),
    createdAt: ts('created_at'),
  },
  (t) => ({
    drainTimeIdx: index('log_drain_batches_drain_time_idx').on(t.drainId, t.nextAttemptAt, t.id),
    serviceIdx: index('log_drain_batches_service_idx').on(t.serviceId),
  }),
);

export const passwordResetTokensRelations = relations(passwordResetTokens, ({ one }) => ({
  user: one(users, { fields: [passwordResetTokens.userId], references: [users.id] }),
}));

export const configEntriesRelations = relations(configEntries, ({ one }) => ({
  updatedByUser: one(users, { fields: [configEntries.updatedBy], references: [users.id] }),
}));

export const usersRelations = relations(users, ({ many }) => ({
  apiTokens: many(apiTokens),
  webauthnCredentials: many(webauthnCredentials),
  sessions: many(sessions),
  ownedWorkspaces: many(workspaces),
  workspaceMemberships: many(workspaceMembers),
}));

export const workspacesRelations = relations(workspaces, ({ one, many }) => ({
  owner: one(users, { fields: [workspaces.ownerId], references: [users.id] }),
  members: many(workspaceMembers),
  projects: many(projects),
}));

export const workspaceMembersRelations = relations(workspaceMembers, ({ one }) => ({
  workspace: one(workspaces, { fields: [workspaceMembers.workspaceId], references: [workspaces.id] }),
  user: one(users, { fields: [workspaceMembers.userId], references: [users.id] }),
}));

export const webauthnCredentialsRelations = relations(webauthnCredentials, ({ one }) => ({
  user: one(users, { fields: [webauthnCredentials.userId], references: [users.id] }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const apiTokensRelations = relations(apiTokens, ({ one }) => ({
  user: one(users, { fields: [apiTokens.userId], references: [users.id] }),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  workspace: one(workspaces, { fields: [projects.workspaceId], references: [workspaces.id] }),
  serviceProjects: many(serviceProjects),
}));

export const servicesRelations = relations(services, ({ one, many }) => ({
  buildConfig: one(buildConfigs),
  deployments: many(deployments),
  envVars: many(envVars),
  domains: many(domains),
  volumeAttachments: many(serviceVolumeAttachments),
  projectLinks: many(serviceProjects),
  workspaceLinks: many(serviceWorkspaces),
  labelLinks: many(serviceLabels),
}));

export const labelsRelations = relations(labels, ({ one, many }) => ({
  workspace: one(workspaces, { fields: [labels.workspaceId], references: [workspaces.id] }),
  serviceLinks: many(serviceLabels),
}));

export const serviceProjectsRelations = relations(serviceProjects, ({ one }) => ({
  service: one(services, { fields: [serviceProjects.serviceId], references: [services.id] }),
  project: one(projects, { fields: [serviceProjects.projectId], references: [projects.id] }),
}));

export const serviceWorkspacesRelations = relations(serviceWorkspaces, ({ one }) => ({
  service: one(services, { fields: [serviceWorkspaces.serviceId], references: [services.id] }),
  workspace: one(workspaces, { fields: [serviceWorkspaces.workspaceId], references: [workspaces.id] }),
}));

export const serviceLabelsRelations = relations(serviceLabels, ({ one }) => ({
  service: one(services, { fields: [serviceLabels.serviceId], references: [services.id] }),
  label: one(labels, { fields: [serviceLabels.labelId], references: [labels.id] }),
}));

export const buildConfigsRelations = relations(buildConfigs, ({ one }) => ({
  service: one(services, { fields: [buildConfigs.serviceId], references: [services.id] }),
}));

export const deploymentsRelations = relations(deployments, ({ one }) => ({
  service: one(services, { fields: [deployments.serviceId], references: [services.id] }),
}));

export const envVarsRelations = relations(envVars, ({ one }) => ({
  service: one(services, { fields: [envVars.serviceId], references: [services.id] }),
}));

export const domainsRelations = relations(domains, ({ one }) => ({
  service: one(services, { fields: [domains.serviceId], references: [services.id] }),
}));

export const webhooksRelations = relations(webhooks, ({ one }) => ({
  service: one(services, { fields: [webhooks.serviceId], references: [services.id] }),
  source: one(sources, { fields: [webhooks.sourceId], references: [sources.id] }),
}));

export const metricsRelations = relations(metrics, ({ one }) => ({
  service: one(services, { fields: [metrics.serviceId], references: [services.id] }),
}));

export const databasesRelations = relations(databases, ({ one, many }) => ({
  project: one(projects, { fields: [databases.projectId], references: [projects.id] }),
  attachments: many(databaseAttachments),
}));

export const databaseAttachmentsRelations = relations(databaseAttachments, ({ one }) => ({
  service: one(services, { fields: [databaseAttachments.serviceId], references: [services.id] }),
  database: one(databases, { fields: [databaseAttachments.databaseId], references: [databases.id] }),
}));

export const serviceVolumeAttachmentsRelations = relations(serviceVolumeAttachments, ({ one }) => ({
  service: one(services, { fields: [serviceVolumeAttachments.serviceId], references: [services.id] }),
}));

export const notificationLogRelations = relations(notificationLog, ({ one }) => ({
  channel: one(notificationChannels, { fields: [notificationLog.channelId], references: [notificationChannels.id] }),
}));

export const alertRulesRelations = relations(alertRules, ({ one }) => ({
  service: one(services, { fields: [alertRules.serviceId], references: [services.id] }),
  state: one(alertState, { fields: [alertRules.id], references: [alertState.ruleId] }),
}));

export const alertStateRelations = relations(alertState, ({ one }) => ({
  rule: one(alertRules, { fields: [alertState.ruleId], references: [alertRules.id] }),
}));

export const logDrainsRelations = relations(logDrains, ({ one }) => ({
  service: one(services, { fields: [logDrains.serviceId], references: [services.id] }),
}));

// ─── type exports ─────────────────────────────────────────────────────────
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type ApiToken = typeof apiTokens.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type NewWorkspaceMember = typeof workspaceMembers.$inferInsert;
export type OidcProvider = typeof oidcProviders.$inferSelect;
export type NewOidcProvider = typeof oidcProviders.$inferInsert;
export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type Service = typeof services.$inferSelect;
export type NewService = typeof services.$inferInsert;
export type Label = typeof labels.$inferSelect;
export type NewLabel = typeof labels.$inferInsert;
export type ServiceProject = typeof serviceProjects.$inferSelect;
export type ServiceWorkspace = typeof serviceWorkspaces.$inferSelect;
export type ServiceLabel = typeof serviceLabels.$inferSelect;
export type BuildConfig = typeof buildConfigs.$inferSelect;
export type Deployment = typeof deployments.$inferSelect;
export type EnvVar = typeof envVars.$inferSelect;
export type PreviewEnvVar = typeof previewEnvVars.$inferSelect;
export type Source = typeof sources.$inferSelect;
export type GithubApp = typeof githubApps.$inferSelect;
export type NewGithubApp = typeof githubApps.$inferInsert;
export type GithubAppInstallation = typeof githubAppInstallations.$inferSelect;
export type NewGithubAppInstallation = typeof githubAppInstallations.$inferInsert;
export type ServiceGithubLink = typeof serviceGithubLinks.$inferSelect;
export type NewServiceGithubLink = typeof serviceGithubLinks.$inferInsert;
export type GithubPrComment = typeof githubPrComments.$inferSelect;
export type NewGithubPrComment = typeof githubPrComments.$inferInsert;
export type Domain = typeof domains.$inferSelect;
export type Webhook = typeof webhooks.$inferSelect;
export type Backup = typeof backups.$inferSelect;
export type Metric = typeof metrics.$inferSelect;
export type AuditLog = typeof auditLog.$inferSelect;
export type Setting = typeof settings.$inferSelect;
export type Database = typeof databases.$inferSelect;
export type NewDatabase = typeof databases.$inferInsert;
export type DatabaseAttachment = typeof databaseAttachments.$inferSelect;
export type ServiceVolumeAttachment = typeof serviceVolumeAttachments.$inferSelect;
export type NewServiceVolumeAttachment = typeof serviceVolumeAttachments.$inferInsert;
export type Tunnel = typeof tunnels.$inferSelect;
export type NotificationChannel = typeof notificationChannels.$inferSelect;
export type NotificationLog = typeof notificationLog.$inferSelect;
export type AlertRule = typeof alertRules.$inferSelect;
export type AlertState = typeof alertState.$inferSelect;
export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type BackupDestination = typeof backupDestinations.$inferSelect;
export type DatabaseBackupPolicy = typeof databaseBackupPolicies.$inferSelect;
export type DatabasePublicAccess = typeof databasePublicAccess.$inferSelect;
export type NewDatabasePublicAccess = typeof databasePublicAccess.$inferInsert;
export type TlsCertificate = typeof tlsCertificates.$inferSelect;
export type NewTlsCertificate = typeof tlsCertificates.$inferInsert;
export type DatabaseImport = typeof databaseImports.$inferSelect;
export type NewDatabaseImport = typeof databaseImports.$inferInsert;
export type DatabaseUpgrade = typeof databaseUpgrades.$inferSelect;
export type NewDatabaseUpgrade = typeof databaseUpgrades.$inferInsert;
export type DatabaseStandby = typeof databaseStandbys.$inferSelect;
export type NewDatabaseStandby = typeof databaseStandbys.$inferInsert;
export type SecretProvider = typeof secretProviders.$inferSelect;
export type NewSecretProvider = typeof secretProviders.$inferInsert;
export type TerminalSession = typeof terminalSessions.$inferSelect;
export type NewTerminalSession = typeof terminalSessions.$inferInsert;
export type TrafficRollup = typeof trafficRollups.$inferSelect;
export type NewTrafficRollup = typeof trafficRollups.$inferInsert;
export type AccessGrant = typeof accessGrants.$inferSelect;
export type NewAccessGrant = typeof accessGrants.$inferInsert;
export type ImageTransfer = typeof imageTransfers.$inferSelect;
export type NewImageTransfer = typeof imageTransfers.$inferInsert;
export type ScheduledJob = typeof scheduledJobs.$inferSelect;
export type JobRun = typeof jobRuns.$inferSelect;
export type ServerRow = typeof servers.$inferSelect;
export type WebauthnCredential = typeof webauthnCredentials.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ConfigEntry = typeof configEntries.$inferSelect;
export type NewConfigEntry = typeof configEntries.$inferInsert;
export type InstalledPlugin = typeof installedPlugins.$inferSelect;
export type NewInstalledPlugin = typeof installedPlugins.$inferInsert;
export type LogDrain = typeof logDrains.$inferSelect;
export type NewLogDrain = typeof logDrains.$inferInsert;

// ─── 0.16.1 IP inventory of the panel host ───────────────────────────────────
// What operators say about the host's addresses (lib/hostIps.ts). The
// addresses themselves are read live from the host; a row exists only for an
// address someone annotated, so a panel without rows behaves as before.
// Panel host only: a node's address is `servers.host`.
export const hostIps = sqliteTable(
  'host_ips',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** A literal IPv4 or IPv6 address, lower-case. */
    ip: text('ip').notNull(),
    label: text('label'),
    /** The address DNS records should point at; at most one row is true. */
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
    /** Dedicated to this service: no other service may publish ports on the address. */
    serviceId: integer('service_id').references(() => services.id, { onDelete: 'set null' }),
    createdAt: ts('created_at'),
    updatedAt: tsUpdatable('updated_at'),
  },
  (t) => ({
    ipUnique: uniqueIndex('host_ips_ip_unique').on(t.ip),
  }),
);
export type HostIp = typeof hostIps.$inferSelect;

// ── G5.4 Sentry-compatible error ingest ──────────────────────────────────────
// An issue is one fingerprint of one service; `first_deployment_id` is the
// deploy it first appeared under (matched by release, else the live deploy).
// Events keep a bounded copy of the payload and are swept by `error-events`.
export const errorIssueStatus = ['unresolved', 'resolved', 'ignored'] as const;
export const errorIssues = sqliteTable(
  'error_issues',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    title: text('title').notNull(),
    culprit: text('culprit'),
    level: text('level').notNull().default('error'),
    status: text('status', { enum: errorIssueStatus }).notNull().default('unresolved'),
    count: integer('count').notNull().default(1),
    firstSeen: ts('first_seen'),
    lastSeen: ts('last_seen'),
    firstRelease: text('first_release'),
    firstDeploymentId: integer('first_deployment_id').references(() => deployments.id, { onDelete: 'set null' }),
    lastDeploymentId: integer('last_deployment_id').references(() => deployments.id, { onDelete: 'set null' }),
  },
  (t) => ({
    serviceFingerprintIdx: uniqueIndex('error_issues_service_fingerprint_idx').on(t.serviceId, t.fingerprint),
    serviceLastSeenIdx: index('error_issues_service_last_seen_idx').on(t.serviceId, t.lastSeen),
  }),
);
export type ErrorIssue = typeof errorIssues.$inferSelect;

export const errorEvents = sqliteTable(
  'error_events',
  {
    id: id(),
    issueId: integer('issue_id')
      .notNull()
      .references(() => errorIssues.id, { onDelete: 'cascade' }),
    eventId: text('event_id'),
    release: text('release'),
    environment: text('environment'),
    deploymentId: integer('deployment_id').references(() => deployments.id, { onDelete: 'set null' }),
    /** The event as sent, truncated to 64 KiB. */
    payload: text('payload').notNull(),
    receivedAt: ts('received_at'),
  },
  (t) => ({
    issueReceivedIdx: index('error_events_issue_received_idx').on(t.issueId, t.receivedAt),
    receivedIdx: index('error_events_received_idx').on(t.receivedAt),
  }),
);
export type ErrorEvent = typeof errorEvents.$inferSelect;

/**
 * N15: the source maps of one release of one service, uploaded for the error
 * ingest (`lib/errorIngest.ts`): a minified stack frame is rewritten against
 * the map of its file at read time. `mapEncrypted` holds the whole `.map` JSON
 * (encrypted at rest, like `service_files`); `url` is the `filename` the
 * frames name (`/app/src/app.js`). One row per file per release.
 */
export const serviceSourceMaps = sqliteTable(
  'service_source_maps',
  {
    id: id(),
    serviceId: integer('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    /** The release the maps belong to: the commit SHA the SDK's events name. */
    release: text('release').notNull(),
    /** The file the frames name, exactly as the map's own `file` names it. */
    url: text('url').notNull(),
    mapEncrypted: text('map_encrypted').notNull(),
    // UTF-8 bytes of the map JSON, kept so the list never decrypts.
    size: integer('size').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({
    // One map per file per release: an upload replaces the file's map.
    releaseUrlIdx: uniqueIndex('service_source_maps_release_url_idx').on(t.serviceId, t.release, t.url),
    releaseIdx: index('service_source_maps_release_idx').on(t.serviceId, t.release),
  }),
);
export type ServiceSourceMap = typeof serviceSourceMaps.$inferSelect;

// ── N07: the replay window ─────────────────────────────────────────────────
/**
 * What the two replay checks remember, so that a panel restart no longer lets
 * a captured request through once more: webhook deliveries (lib/webhooks.ts)
 * and SAML assertions (lib/saml.ts) of the server. A row is the kind and a
 * digest of what identifies the request, never the request itself. It is
 * forgotten when `expires_at` passes (lib/replayWindow.ts, swept hourly).
 */
export const replayWindow = sqliteTable(
  'replay_window',
  {
    /** `<kind>:<sha256 of what identifies the request>`. */
    key: text('key').primaryKey(),
    /** In milliseconds, unlike the other timestamps here: the windows it serves are measured in them. */
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: ts('created_at'),
  },
  (t) => ({ expiresIdx: index('replay_window_expires_at_idx').on(t.expiresAt) }),
);
export type ReplayWindow = typeof replayWindow.$inferSelect;
