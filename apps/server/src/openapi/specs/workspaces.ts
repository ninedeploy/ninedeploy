import {
  operatorGrant,
  passwordReset,
  userCreate,
  workspaceCreate,
  workspaceDefaultLimitsPatch,
  workspaceInvitationCreate,
  workspaceLimitsPatch,
  workspaceMemberAdd,
  workspaceMemberRoleUpdate,
  workspaceTwoFactorInput,
  workspaceUpdate,
  usageQuery,
} from '@ninedeploy/schemas';
import type { RouteSpecMap } from '../types.js';

/**
 * ROUTE_SPECS fragment: workspaces (routes that predate 0.15). Owner: task T4.
 * Floors mirror the authorization matrix (`test/authzMatrix.test.ts`, which
 * cross-checks every entry); bodies name the zod schema the handler parses.
 */
export const workspacesSpecs: RouteSpecMap = {
  'GET /v1/workspaces': {
    summary: 'List the workspaces the caller belongs to',
    tag: 'workspaces',
    floor: 'authed',
    responseType: 'WorkspaceEntry[]',
  },
  'POST /v1/workspaces': {
    summary: 'Create a workspace',
    tag: 'workspaces',
    floor: 'authed',
    body: workspaceCreate,
    responseType: 'WorkspaceEntry',
    validation: 'zod',
  },
  'GET /v1/workspaces/:id': {
    summary: 'Get a workspace with its members',
    tag: 'workspaces',
    floor: 'viewer',
    responseType: 'WorkspaceDetail',
  },
  'PATCH /v1/workspaces/:id': {
    summary: 'Update a workspace',
    tag: 'workspaces',
    floor: 'admin',
    body: workspaceUpdate,
    responseType: 'WorkspaceEntry',
    validation: 'zod',
  },
  'GET /v1/workspaces/:id/limits': {
    summary: "The workspace's limits and what it holds now",
    tag: 'workspaces',
    description:
      'N17. Each limit is 0 = none. `services` counts the services tagged into the workspace and `databases` those in its projects — ephemeral PR previews and their database copies are not counted — and `deploys` the building or deploying deploys of its services right now. `maxCpuMilli` and `maxMemoryMb` are budgets: `cpuMilli` and `memoryMb` are what the Docker services in the workspace hold against them (each declared limit times the most containers the service can run) plus what its databases declare, and `cpuUndeclared` and `memoryUndeclared` count the Docker services, `cpuUndeclaredDatabases` and `memoryUndeclaredDatabases` the databases, that declare no limit — while there is one, nothing joins or grows in that budget. `maxBackupStorageMb` is the backup storage budget: `backupStorageBytes` is what the completed backups of the workspace\'s databases occupy, their dumps and the backups of their volumes. `maxVolumeStorageMb` is the volume storage budget — soft, nothing is refused: `volumeStorageBytes` is what the workspace\'s services\' volumes occupy at their newest hourly disk sample (within 25 hours), and `volumeStorageUnknown` counts the sampled services whose sample is older or missing.',
    floor: 'viewer',
    responseType: 'WorkspaceLimits',
    mcp: {
      name: 'get_workspace_limits',
      description:
        'Workspace limits (services, databases, deploys at once, and the CPU, memory, backup and volume storage budgets; 0 = none) and what the workspace holds against each, with how many of its Docker services and databases declare no limit. The volume storage budget is soft (hourly samples; the Doctor reports a workspace over it). Read-only: an operator sets them from the panel or the CLI.',
      readOnly: true,
    },
  },
  'PATCH /v1/workspaces/:id/limits': {
    summary: "Set a workspace's limits",
    tag: 'workspaces',
    description:
      'N17. A field left out keeps its value; 0 removes the limit. The limits hold for every caller, operators included: a service joins the workspace, a database is filed in one of its projects and a deploy of its services starts only while the workspace is under them (409 `workspace_limit_reached`). The budgets are in milli-CPU and MB: a Docker service holds its declared limit times the most containers it can run, a service with no limit declared joins no workspace that has a budget for it, and a change that raises a charge needs room. The backup storage budget is in MB: a backup of a database in the workspace is refused before it is taken while its backups (their dumps, and the backups of their volumes) and the new one would not fit; one already taken is never deleted. The volume storage budget is in MB and soft: nothing is refused, and the Doctor reports a workspace over it. A limit may be set below what the workspace holds; nothing new is admitted there until it is under the limit again. Audited workspace.limits.set.',
    floor: 'operator',
    body: workspaceLimitsPatch,
    responseType: 'WorkspaceLimits',
    validation: 'zod',
  },
  'GET /v1/workspaces/default-limits': {
    summary: 'The limits every new workspace starts with, and whether a resource must belong to one',
    tag: 'workspaces',
    description:
      'N17. `0` is none. Every workspace made after the default is set starts with these limits — one a member creates, and the personal one a sign-in makes — so a new workspace is not a way around the limits. It changes no workspace that exists. `requireWorkspace` is the one rule of the instance that is no workspace’s: on, a caller who is not an operator makes no resource outside every workspace.',
    floor: 'authed',
    responseType: 'WorkspaceDefaultLimits',
    mcp: {
      name: 'get_workspace_default_limits',
      description:
        'The limits (services, databases, deploys at once, and the CPU, memory, backup and volume storage budgets; 0 = none) that every new workspace starts with, and `requireWorkspace`: on, a caller who is not an operator makes no resource outside every workspace (a service has to be tagged into a workspace, a database filed in a project). Read-only: an operator sets them from the panel or the CLI.',
      readOnly: true,
    },
  },
  'PATCH /v1/workspaces/default-limits': {
    summary: 'Set the limits new workspaces start with, and whether a resource must belong to a workspace',
    tag: 'workspaces',
    description:
      'N17. A field left out keeps its value; 0 removes the limit. It changes no workspace that exists: a workspace’s own limits are set with `PATCH /v1/workspaces/:id/limits`. `requireWorkspace` closes the way around every limit that a resource outside all of them was: while it is on, a caller who is not an operator gets 403 `workspace_required` for a service named into no workspace, a clone of one in none, a change that would leave one in none, and a database with no project. Operators are not bound. Audited workspace.default_limits.set.',
    floor: 'operator',
    body: workspaceDefaultLimitsPatch,
    responseType: 'WorkspaceDefaultLimits',
    validation: 'zod',
  },
  'GET /v1/workspaces/:id/usage': {
    summary: "What the workspace's services used in a window",
    tag: 'workspaces',
    description:
      'N17. The figures of `GET /v1/usage` for the services tagged into the workspace, each with the deploys started in the window, and their total. A service in two workspaces is in both. `cost` and `currency` are filled for an instance operator only: the cost is the instance’s, not the workspace’s. A window longer than `historyDays` under-counts CPU and memory.',
    floor: 'viewer',
    query: usageQuery,
    responseType: 'WorkspaceUsage',
    validation: 'zod',
    mcp: {
      name: 'get_workspace_usage',
      description:
        'What a workspace’s services used in a window (CPU core-hours, memory and disk GB-hours, egress, requests, deploys started) and the workspace total — the figures of the usage report. Cost only for an instance operator. Read-only.',
      readOnly: true,
    },
  },
  'GET /v1/workspaces/:id/usage/download': {
    summary: "Download the workspace's usage as CSV",
    tag: 'workspaces',
    description:
      'N17. The rows of `GET /v1/workspaces/:id/usage` as a UTF-8 CSV, opened by a byte order mark: one row per service, then `Total`. The `cost` column is there for an instance operator only. A cell that would run as a formula in a spreadsheet (it starts with `=`, `+`, `-` or `@`) is prefixed with an apostrophe.',
    floor: 'viewer',
    query: usageQuery,
    responseType: 'string',
    validation: 'zod',
  },
  'GET /v1/workspaces/:id/two-factor': {
    summary: "The workspace's two-factor requirement",
    tag: 'workspaces',
    description: 'G1.4. With `membersWithout`, the members who have neither TOTP nor a passkey.',
    floor: 'viewer',
    responseType: 'WorkspaceTwoFactorView',
  },
  'PUT /v1/workspaces/:id/two-factor': {
    summary: 'Require two-factor authentication of every member',
    tag: 'workspaces',
    description:
      'G1.4. A member session that did not sign in with a second factor is held to the enrolment routes on its next request (403 `two_factor_required` elsewhere). `ssoExemptProviders` (`oidc:<id>`, `sso:<id>`) exempts sessions from those SSO providers; GitHub sign-ins never are. Turning it on needs the caller’s own session to pass it (409 `enrol_first`). API tokens are not held. Audited workspace.two_factor.set.',
    floor: 'admin',
    body: workspaceTwoFactorInput,
    responseType: 'WorkspaceTwoFactorView',
    validation: 'zod',
  },
  'DELETE /v1/workspaces/:id': {
    summary: 'Delete a workspace',
    tag: 'workspaces',
    floor: 'owner',
    responseType: '{ ok: boolean }',
  },
  'GET /v1/workspaces/:id/invitations': {
    summary: "List a workspace's invitations",
    tag: 'workspaces',
    floor: 'admin',
    responseType: 'WorkspaceInvitationEntry[]',
  },
  'POST /v1/workspaces/:id/invitations': {
    summary: 'Invite someone to a workspace',
    tag: 'workspaces',
    floor: 'admin',
    body: workspaceInvitationCreate,
    responseType: 'WorkspaceInvitationEntry',
    validation: 'zod',
  },
  'DELETE /v1/workspaces/:id/invitations/:inviteId': {
    summary: 'Revoke a pending invitation',
    tag: 'workspaces',
    floor: 'admin',
    responseType: '{ ok: boolean }',
  },
  'POST /v1/workspaces/:id/members': {
    summary: 'Add a member (or invite an unregistered address)',
    tag: 'workspaces',
    floor: 'admin',
    body: workspaceMemberAdd,
    responseType: 'WorkspaceMemberEntry | WorkspaceMemberInviteEntry',
    validation: 'zod',
  },
  'PATCH /v1/workspaces/:id/members/:memberId': {
    summary: "Change a member's role or transfer ownership",
    tag: 'workspaces',
    floor: 'admin',
    body: workspaceMemberRoleUpdate,
    responseType: 'WorkspaceMemberEntry',
    validation: 'zod',
  },
  'DELETE /v1/workspaces/:id/members/:memberId': {
    summary: 'Remove a member (or leave the workspace)',
    tag: 'workspaces',
    floor: 'admin',
    responseType: '{ ok: boolean }',
  },
  'GET /v1/workspaces/:wid/email-templates': {
    summary: "List a workspace's email templates and overrides",
    tag: 'workspaces',
    floor: 'member',
    responseType: '{ workspaceId: number; templates: EmailTemplateEntry[] }',
  },
  'POST /v1/workspaces/:wid/email-templates/preview': {
    summary: 'Render an email template preview',
    tag: 'workspaces',
    floor: 'member',
    localBody: 'emailTemplates.ts#previewBody',
    responseType: 'EmailTemplateRender',
    validation: 'zod',
  },
  'PUT /v1/workspaces/:wid/email-templates/:name': {
    summary: "Set a workspace's email template override",
    tag: 'workspaces',
    floor: 'admin',
    localBody: 'emailTemplates.ts#setBody',
    responseType: '{ ok: boolean }',
    validation: 'zod',
  },
  'DELETE /v1/workspaces/:wid/email-templates/:name': {
    summary: "Reset a workspace's email template override",
    tag: 'workspaces',
    floor: 'admin',
    responseType: '{ ok: boolean }',
  },
  'GET /v1/invitations/:token': {
    summary: 'Preview an invitation by its token',
    tag: 'workspaces',
    floor: 'token',
    responseType: 'WorkspaceInvitationPublic',
  },
  'POST /v1/invitations/:token/accept': {
    summary: 'Accept an invitation as the signed-in user',
    tag: 'workspaces',
    floor: 'token',
    responseType: '{ ok: boolean; workspaceId: number; role: WorkspaceRole }',
  },
  'GET /v1/users': {
    summary: 'List users',
    tag: 'users',
    floor: 'operator',
    responseType: 'PublicUser[]',
  },
  'POST /v1/users': {
    summary: 'Create a user',
    tag: 'users',
    floor: 'operator',
    body: userCreate,
    responseType: 'PublicUser',
    validation: 'zod',
  },
  'DELETE /v1/users/:id': {
    summary: 'Delete a user',
    tag: 'users',
    floor: 'operator',
    bodyType: '{ transferTo?: unknown }',
    queryType: '{ transferTo?: string }',
    validation: 'handler',
  },
  'PATCH /v1/users/:id/operator': {
    summary: 'Grant or revoke the instance-operator flag',
    tag: 'users',
    floor: 'operator',
    body: operatorGrant,
    responseType: '{ ok: boolean; id: number; isOperator: boolean }',
    validation: 'zod',
  },
  'PATCH /v1/users/:id/password': {
    summary: "Set a user's password",
    tag: 'users',
    floor: 'operator',
    body: passwordReset,
    responseType: '{ ok: boolean }',
    validation: 'zod',
  },
  'POST /v1/users/:id/reset-link': {
    summary: 'Issue a one-time password reset link for a user',
    tag: 'users',
    floor: 'operator',
    responseType: '{ url: string; expiresAt: string }',
    sensitive: true,
  },
};
