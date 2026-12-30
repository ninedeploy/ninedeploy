import { z } from '@oxog/vld';
import { stepUpWithCode } from './auth.js';
import { slug } from './common.js';

export const workspaceRoleEnum = z.enum(['owner', 'admin', 'member', 'viewer']);
export type WorkspaceRole = z.infer<typeof workspaceRoleEnum>;

/** Roles that may be GRANTED directly when adding a member or creating an
 *  invitation. 'owner' is deliberately excluded: the PATCH member route is
 *  the only place that performs the full ownership transfer (demote the
 *  current owner, re-key `workspaces.ownerId`) — an owner-rank row inserted
 *  through add/invite would mint owner authority without that bookkeeping. */
export const assignableWorkspaceRoleEnum = z.enum(['admin', 'member', 'viewer']);
export type AssignableWorkspaceRole = z.infer<typeof assignableWorkspaceRoleEnum>;

export const workspaceCreate = z.object({
  name: z.string().trim().min(2).max(63),
  slug: slug.optional(),
  description: z.string().trim().max(500).optional(),
});
export type WorkspaceCreate = z.infer<typeof workspaceCreate>;
export type WorkspaceCreateInput = WorkspaceCreate;

export const workspaceUpdate = z
  .object({
    name: z.string().trim().min(2).max(63).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to update' });
export type WorkspaceUpdate = z.infer<typeof workspaceUpdate>;
export type WorkspaceUpdateInput = WorkspaceUpdate;

// ─── Workspace limits (N17) ─────────────────────────────────────────────────
const resourceLimit = z.number().int().min(0).max(1_000_000);
/** A budget is a sum over services, so it may be larger than any one service's limit (1,024 cores, 4 TB in a container's limits). */
const CPU_BUDGET_MAX = 100_000_000;
const MEMORY_BUDGET_MAX = 4_194_304_000;
/** The backup storage budget is a sum over a workspace's databases, so it shares the memory budget's headroom. */
const BACKUP_BUDGET_MAX = MEMORY_BUDGET_MAX;
/** The volume storage budget is a sum over a workspace's services' volumes; the same headroom. */
const VOLUME_BUDGET_MAX = MEMORY_BUDGET_MAX;

/**
 * PATCH /v1/workspaces/:id/limits — instance operators only. A field left
 * out keeps its value; `0` removes the limit (the default). A limit may be
 * set below what the workspace already holds: nothing new is admitted there
 * until the workspace is under it again. The budgets are in milli-CPU and MB.
 */
export const workspaceLimitsPatch = z
  .object({
    maxServices: resourceLimit.optional(),
    maxDatabases: resourceLimit.optional(),
    maxConcurrentDeploys: z.number().int().min(0).max(64).optional(),
    maxCpuMilli: z.number().int().min(0).max(CPU_BUDGET_MAX).optional(),
    maxMemoryMb: z.number().int().min(0).max(MEMORY_BUDGET_MAX).optional(),
    maxBackupStorageMb: z.number().int().min(0).max(BACKUP_BUDGET_MAX).optional(),
    maxVolumeStorageMb: z.number().int().min(0).max(VOLUME_BUDGET_MAX).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to update' });
export type WorkspaceLimitsPatch = z.infer<typeof workspaceLimitsPatch>;
export type WorkspaceLimitsPatchInput = z.input<typeof workspaceLimitsPatch>;

/** GET /v1/workspaces/:id/limits — the limits (0 = none) and what the workspace holds now. */
export interface WorkspaceLimits {
  workspaceId: number;
  maxServices: number;
  maxDatabases: number;
  maxConcurrentDeploys: number;
  /** Services tagged into the workspace. Ephemeral PR previews are not counted. */
  services: number;
  /** Databases in the workspace's projects. Preview copies are not counted. */
  databases: number;
  /** Deploys of the workspace's services that are running now. */
  deploys: number;
  /** The CPU budget in milli-CPU (0 = none). */
  maxCpuMilli: number;
  /** What the workspace's Docker services hold against it: each declared limit times the most containers the service can run. */
  cpuMilli: number;
  /** Docker services in the workspace that declare no CPU limit. Each keeps a CPU-budgeted workspace from taking anything new. */
  cpuUndeclared: number;
  /** The memory budget in MB (0 = none). */
  maxMemoryMb: number;
  memoryMb: number;
  memoryUndeclared: number;
  /** Databases in the workspace that declare no CPU limit. Each keeps a CPU-budgeted workspace from taking anything new. */
  cpuUndeclaredDatabases: number;
  memoryUndeclaredDatabases: number;
  /** The backup storage budget in MB (0 = none). */
  maxBackupStorageMb: number;
  /** What the workspace's backups occupy, in bytes: the completed backups of its databases, and the backups of their volumes. */
  backupStorageBytes: number;
  /** The volume storage budget in MB (0 = none). Soft: nothing is refused, the Doctor reports a workspace over it. */
  maxVolumeStorageMb: number;
  /** What the workspace's services' volumes occupy, in bytes: the newest disk sample of each service that has one from the last 25 hours. */
  volumeStorageBytes: number;
  /** Services in the workspace whose volumes are sampled but have no fresh sample: their use is unknown for now. */
  volumeStorageUnknown: number;
}

/**
 * PATCH /v1/workspaces/default-limits — instance operators only. The limits
 * a workspace made afterwards starts with, and the one rule that is no
 * workspace's: `requireWorkspace`. A field left out keeps its value.
 */
export const workspaceDefaultLimitsPatch = z
  .object({
    maxServices: resourceLimit.optional(),
    maxDatabases: resourceLimit.optional(),
    maxConcurrentDeploys: z.number().int().min(0).max(64).optional(),
    maxCpuMilli: z.number().int().min(0).max(CPU_BUDGET_MAX).optional(),
    maxMemoryMb: z.number().int().min(0).max(MEMORY_BUDGET_MAX).optional(),
    maxBackupStorageMb: z.number().int().min(0).max(BACKUP_BUDGET_MAX).optional(),
    maxVolumeStorageMb: z.number().int().min(0).max(VOLUME_BUDGET_MAX).optional(),
    /**
     * A resource outside every workspace is charged to none: an untagged
     * service, a database with no project. When this is on, a caller who is
     * not an instance operator makes none — a service has to be tagged into a
     * workspace and a database filed in a project. An operator is not bound.
     */
    requireWorkspace: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to update' });
export type WorkspaceDefaultLimitsPatch = z.infer<typeof workspaceDefaultLimitsPatch>;
export type WorkspaceDefaultLimitsPatchInput = z.input<typeof workspaceDefaultLimitsPatch>;

/** GET /v1/workspaces/default-limits — what every workspace made afterwards starts with (0 = none, the default), and whether a resource must belong to a workspace. */
export interface WorkspaceDefaultLimits {
  maxServices: number;
  maxDatabases: number;
  maxConcurrentDeploys: number;
  maxCpuMilli: number;
  maxMemoryMb: number;
  /** The backup storage budget in MB (0 = none). */
  maxBackupStorageMb: number;
  /** The volume storage budget in MB (0 = none). Soft: nothing is refused, the Doctor reports a workspace over it. */
  maxVolumeStorageMb: number;
  /** Off by default. On: a caller who is not an operator makes no resource outside every workspace (see `workspaceDefaultLimitsPatch`). */
  requireWorkspace: boolean;
}

export const workspaceMemberAdd = z.object({
  email: z.string().email(),
  role: assignableWorkspaceRoleEnum.default('member'),
});
export type WorkspaceMemberAdd = z.infer<typeof workspaceMemberAdd>;
export type WorkspaceMemberAddInput = WorkspaceMemberAdd;

export const workspaceMemberRoleUpdate = z.object({
  role: workspaceRoleEnum,
});
export type WorkspaceMemberRoleUpdate = z.infer<typeof workspaceMemberRoleUpdate>;
export type WorkspaceMemberRoleUpdateInput = WorkspaceMemberRoleUpdate;

export interface WorkspaceMemberEntry {
  id: number;
  workspaceId: number;
  userId: number;
  email: string;
  name: string | null;
  role: WorkspaceRole;
  createdAt: string;
}

/**
 * Response from POST /v1/workspaces/:id/members when the address is NOT a
 * registered user yet. The server creates a pending invitation and returns
 * the accept URL (also emailed when an SMTP channel is configured).
 */
export interface WorkspaceMemberInviteEntry {
  kind: 'invitation';
  id: number;
  workspaceId: number;
  email: string;
  role: WorkspaceRole;
  acceptUrl: string;
  expiresAt: string;
  createdAt: string;
}

export interface WorkspaceEntry {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  ownerId: number;
  myRole: WorkspaceRole;
  memberCount: number;
  projectCount: number;
  createdAt: string;
  updatedAt: string;
}
export type Workspace = WorkspaceEntry;

export interface WorkspaceDetail extends WorkspaceEntry {
  members: WorkspaceMemberEntry[];
}

// ─── Workspace Invitations ──────────────────────────────────────────────────
// A pending invite lets an owner/admin onboard an address that may or may not
// have a `users` row yet. While the row is outstanding, the only way the
// address becomes a workspace member is by visiting the accept URL (or by
// being promoted by an auto-accept hook on first login / OIDC).
export const workspaceInvitationCreate = z.object({
  email: z.string().email().max(254),
  role: assignableWorkspaceRoleEnum.default('member'),
});
export type WorkspaceInvitationCreate = z.infer<typeof workspaceInvitationCreate>;
export type WorkspaceInvitationCreateInput = WorkspaceInvitationCreate;

export interface WorkspaceInvitationEntry {
  id: number;
  workspaceId: number;
  email: string;
  role: WorkspaceRole;
  invitedByUserId: number;
  invitedByName: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: number | null;
  revokedAt: string | null;
  createdAt: string;
}

/** Public view of an invitation (token is only returned once at create time). */
export interface WorkspaceInvitationPublic {
  workspaceId: number;
  workspaceName: string;
  workspaceSlug: string;
  email: string;
  role: WorkspaceRole;
  invitedByName: string | null;
  expiresAt: string;
}

// ─── OIDC & OAuth2 SSO Schemas ───────────────────────────────────────────────
/**
 * r507: one allowed email domain for an SSO provider (`corp.com`; a leading
 * `@` is tolerated and dropped). Matching is exact — list subdomains you mean.
 */
export const oidcAllowedDomain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((v) => v.replace(/^@/, ''))
  .pipe(
    z
      .string()
      .min(3)
      .max(253)
      .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/, 'must be a domain like corp.com'),
  );
const oidcAllowedDomains = z.array(oidcAllowedDomain).max(50);

export const oidcProviderCreate = z.object({
  name: z.string().trim().min(2).max(63),
  slug: slug,
  issuerUrl: z.string().trim().url().nullable().optional(),
  clientId: z.string().trim().min(1).max(255),
  clientSecret: z.string().trim().min(1).max(500),
  scopes: z.string().trim().default('openid profile email'),
  enabled: z.boolean().default(true),
  autoEnroll: z.boolean().default(true),
  /**
   * @deprecated F1014: IGNORED for OIDC sign-ins. Since D1/F146 a user an OIDC
   * provider enrolls always owns their own personal workspace, and an OIDC
   * provider maps users into no team workspace, so nothing reads this role.
   * Team seats come from invitations (which carry their own role) or SCIM.
   * Still accepted and stored so existing clients and rows keep working.
   */
  defaultRole: z.enum(['admin', 'member']).default('member'),
  /** r507: empty (the default) = any verified email the IdP vouches for. */
  allowedDomains: oidcAllowedDomains.optional(),
  /** The caller's own proof: whoever runs the provider says who signs in through it. */
  ...stepUpWithCode.shape,
});
export type OidcProviderCreate = z.infer<typeof oidcProviderCreate>;
/**
 * What a client sends: fields with a server-side default are optional (F1014:
 * so a caller never has to send the deprecated `defaultRole`). Same shape as
 * the other `*Input` aliases (`z.input`).
 */
export type OidcProviderCreateInput = z.input<typeof oidcProviderCreate>;

export const oidcProviderUpdate = z
  .object({
    name: z.string().trim().min(2).max(63).optional(),
    issuerUrl: z.string().trim().url().nullable().optional(),
    clientId: z.string().trim().min(1).max(255).optional(),
    clientSecret: z.string().trim().min(1).max(500).optional(),
    scopes: z.string().trim().optional(),
    enabled: z.boolean().optional(),
    autoEnroll: z.boolean().optional(),
    /** @deprecated F1014: ignored for OIDC sign-ins; see oidcProviderCreate.defaultRole. */
    defaultRole: z.enum(['admin', 'member']).optional(),
    allowedDomains: oidcAllowedDomains.optional(),
    /** The caller's own proof, needed when `issuerUrl` or `clientId` changes. */
    ...stepUpWithCode.shape,
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to update' });
export type OidcProviderUpdate = z.infer<typeof oidcProviderUpdate>;
export type OidcProviderUpdateInput = OidcProviderUpdate;

export interface OidcProviderEntry {
  id: number;
  name: string;
  slug: string;
  issuerUrl: string | null;
  clientId: string;
  scopes: string;
  enabled: boolean;
  autoEnroll: boolean;
  /**
   * @deprecated F1014: the stored value, echoed for compatibility. It has no
   * effect on OIDC sign-ins; see oidcProviderCreate.defaultRole.
   */
  defaultRole: 'admin' | 'member';
  /** r507: email domains allowed to sign in / enroll; empty = unrestricted. */
  allowedDomains: string[];
  createdAt: string;
  updatedAt: string;
}

export interface OidcPublicProvider {
  id: number;
  name: string;
  slug: string;
  authUrl: string;
}
