// Client surface: auth, workspaces, users, scim, sso, accessGrants, access.
// Split out of the former single-file SDK entry (src/index.ts); the public
// surface is re-exported unchanged from there.
import type {
  ActiveSession,
  ApiToken,
  PasskeyCredential,
  CreateApiTokenInput,
  CreatedApiToken,
  Login,
  PasswordChange,
  PasswordChangeResult,
  PasswordReset,
  PublicUser,
  Refresh,
  Register,
  Setup,
  Session,
  StepUpWithCode,
  UserCreate,
  WorkspaceEntry,
  WorkspaceDetail,
  WorkspaceCreateInput,
  WorkspaceUpdateInput,
  WorkspaceMemberEntry,
  WorkspaceMemberInviteEntry,
  WorkspaceMemberAddInput,
  WorkspaceMemberRoleUpdateInput,
  OidcPublicProvider,
  WorkspaceInvitationEntry,
  WorkspaceInvitationPublic,
  WorkspaceRole,
  OidcProviderEntry,
  OidcProviderCreateInput,
  OidcProviderUpdateInput,
  AccessGrant,
  AccessGrantCreate,
  AccessGrantListQuery,
  AccessGrantUpdate,
  AccessMe,
  ProjectAccessEntry,
  TwoFactorRequirementView,
  WorkspaceLimits,
  WorkspaceLimitsPatchInput,
  WorkspaceDefaultLimitsPatchInput,
  WorkspaceTwoFactorInput,
  WorkspaceTwoFactorView,
  WorkspaceDefaultLimits,
  WorkspaceUsage,
} from '@ninedeploy/schemas';
import { apiGetUrl } from '../apiPath.js';
import type { TokenIntrospection } from '../types.js';
import type { Transport } from '../transport.js';

export interface AuthApi {
  auth: {
    /** `setupTokenRequired` (0.16): the first-run bootstrap needs the installer's setup token. */
    status: () => Promise<{ initialized: boolean; allowRegistration?: boolean; setupTokenRequired?: boolean; acmeConfigured?: boolean }>;
    /**
     * Introspect the current bearer token. Returns the
     * token's id (when opaque), name, scopes, expiry and
     * the operator flag. Interactive sessions (JWT) report
     * `scopes: ['session']`. The MCP server uses this to
     * discover the token's authority before registering
     * tools.
     */
    introspectToken: () => Promise<TokenIntrospection>;
    setup: (input: Setup) => Promise<Session>;
    register: (input: Register) => Promise<Session>;
    login: (input: Login) => Promise<Session>;
    refresh: (input: Refresh) => Promise<Session>;
    logout: () => Promise<{ ok: boolean }>;
    /** Self-service password change; revokes other sessions, returns a fresh token pair
     *  and (r603) how many passkeys still sign in to the account. */
    changePassword: (input: PasswordChange) => Promise<PasswordChangeResult>;
    /** Request a reset link (always 200 — no user enumeration). */
    forgotPassword: (email: string) => Promise<{ ok: boolean }>;
    /** Complete a reset with a single-use token; revokes all sessions. */
    resetPasswordWithToken: (input: { token: string; newPassword: string }) => Promise<{ ok: boolean }>;
    twoFactor: {
      /**
       * Generate a pending secret + otpauth URI (auth required). Since 0.10.36
       * (r502) the server wants step-up proof: the current password, or a
       * sign-in from the last 10 minutes (else 403 `reauth_required`).
       */
      /**
       * `replacing`: 2FA was on and stays on with the app in use until a code of the new one is confirmed.
       * An older panel leaves it out, and has turned 2FA off.
       * With 2FA on, send `code` (of the app in use) or `recoveryCode` too (else 400 `totp_required`).
       * Either is spent by the call.
       */
      setup: (input?: { password: string; code?: string; recoveryCode?: string }) => Promise<{ secret: string; otpauthUri: string; replacing?: boolean }>;
      /**
       * Turn 2FA on. `password` is the r502 step-up proof (see `setup`).
       * 0.16.3: the answer carries the ten single-use recovery codes, shown only here.
       */
      enable: (code: string, password?: string) => Promise<{ ok: boolean; totpEnabled: boolean; recoveryCodes?: string[] }>;
      disable: (input: { password: string; code: string }) => Promise<{ ok: boolean; totpEnabled: boolean }>;
      /** 0.16.3 recovery codes: how many are unused, and a new set (password + a current code) that replaces the old one. */
      recoveryCodes: {
        status: () => Promise<{ totpEnabled: boolean; remaining: number }>;
        regenerate: (input: { code: string; password?: string }) => Promise<{ recoveryCodes: string[] }>;
      };
      /** G1.4: what the workspace 2FA policies ask of this session (403 `two_factor_required` elsewhere until enrolled). */
      requirement: () => Promise<TwoFactorRequirementView>;
    };
    me: () => Promise<PublicUser>;
    tokens: {
      create: (input?: CreateApiTokenInput) => Promise<CreatedApiToken>;
      list: () => Promise<ApiToken[]>;
      remove: (id: number) => Promise<void>;
    };
    passkeys: {
      /**
       * Start a registration ceremony (returns JSON options for the browser
       * API). Since 0.10.36 (r502) registration needs step-up proof: the
       * current password, or a sign-in from the last 10 minutes (else 403
       * `reauth_required`). With 2FA on it also needs `code` or `recoveryCode`
       * (else 400 `totp_required`); either is spent by the call.
       */
      registerOptions: (input?: { password?: string; code?: string; recoveryCode?: string }) => Promise<{ options: string }>;
      /** Complete registration: verify the browser response, store the credential. */
      registerVerify: (input: { name: string; response: unknown; password?: string }) => Promise<PasskeyCredential>;
      list: () => Promise<PasskeyCredential[]>;
      remove: (id: number) => Promise<void>;
      /** Start a passwordless login ceremony (discoverable credentials). */
      loginOptions: () => Promise<{ options: string }>;
      /** Complete passkey login — returns a full session on success. */
      loginVerify: (response: unknown) => Promise<Session>;
    };
    sessions: {
      list: () => Promise<ActiveSession[]>;
      revoke: (id: number) => Promise<{ ok: boolean }>;
    };
    /** G3.6: SAML providers for the sign-in page; start each `authUrl` like an OIDC one. */
    saml: {
      publicProviders: () => Promise<Array<{ id: number; name: string; authUrl: string }>>;
      /** Link a SAML identity to the signed-in account: open the answer's `authUrl`. Needs the account's own proof, as `oidc.link` does. */
      link: (id: number, proof?: StepUpWithCode) => Promise<{ authUrl: string }>;
    };
    oidc: {
      publicProviders: () => Promise<OidcPublicProvider[]>;
      /**
       * Link an identity to the signed-in account: open the answer's `authUrl`.
       * It signs the account in from then on, so it needs the account's own
       * `proof`: the password, and with two-factor on `code` or `recoveryCode`
       * (403 `reauth_required`, 400 `totp_required`).
       */
      link: (slug: string, proof?: StepUpWithCode) => Promise<{ authUrl: string }>;
      listProviders: () => Promise<OidcProviderEntry[]>;
      list: () => Promise<OidcProviderEntry[]>;
      createProvider: (input: OidcProviderCreateInput) => Promise<OidcProviderEntry>;
      create: (input: OidcProviderCreateInput) => Promise<OidcProviderEntry>;
      updateProvider: (id: number, input: OidcProviderUpdateInput) => Promise<OidcProviderEntry>;
      update: (id: number, input: OidcProviderUpdateInput) => Promise<OidcProviderEntry>;
      deleteProvider: (id: number) => Promise<{ ok: boolean }>;
      delete: (id: number) => Promise<{ ok: boolean }>;
      callback: (slug: string, payload: { code: string; state: string }) => Promise<Session>;
    };
  };
  workspaces: {
    list: () => Promise<WorkspaceEntry[]>;
    get: (id: number) => Promise<WorkspaceDetail>;
    create: (input: WorkspaceCreateInput) => Promise<WorkspaceEntry>;
    update: (id: number, input: WorkspaceUpdateInput) => Promise<WorkspaceEntry>;
    delete: (id: number) => Promise<{ ok: boolean }>;
    /** G1.4: require TOTP or a passkey of every member (admins and owners). */
    twoFactor: {
      get: (id: number) => Promise<WorkspaceTwoFactorView>;
      set: (id: number, input: WorkspaceTwoFactorInput) => Promise<WorkspaceTwoFactorView>;
    };
    /** N17: the workspace's limits (0 = none) and what it holds now. Only an instance operator may set them. */
    limits: {
      get: (id: number) => Promise<WorkspaceLimits>;
      set: (id: number, input: WorkspaceLimitsPatchInput) => Promise<WorkspaceLimits>;
    };
    /**
     * N17: the limits every workspace made afterwards starts with (0 = none),
     * and `requireWorkspace` — on, a caller who is not an operator makes no
     * resource outside every workspace. Anyone reads them; only an instance
     * operator sets them, and it changes no workspace that exists.
     */
    defaultLimits: {
      get: () => Promise<WorkspaceDefaultLimits>;
      set: (input: WorkspaceDefaultLimitsPatchInput) => Promise<WorkspaceDefaultLimits>;
    };
    /**
     * N17: what the workspace's services used in a window (`days`, 1–90; 30
     * without it) — the figures of `system.usage.report`. The cost inside is an
     * instance operator's; everyone else reads usage without it.
     */
    usage: {
      get: (id: number, opts?: { days?: number }) => Promise<WorkspaceUsage>;
      /** The same rows as the CSV file the panel downloads. */
      csv: (id: number, opts?: { days?: number }) => Promise<string>;
    };
    /**
     * Add a member by email. r604: only an instance operator gets a direct
     * add (a `WorkspaceMemberEntry`) for a registered address; for everyone
     * else the answer is always an invitation (`kind: 'invitation'`), so the
     * response does not reveal whether the address has an account.
     */
    addMember: (id: number, input: WorkspaceMemberAddInput) => Promise<WorkspaceMemberEntry | WorkspaceMemberInviteEntry>;
    /**
     * Create a pending invitation for an email address that is not a member of
     * the workspace yet (r604: registered or not).
     * r334: the response is the invitation row only — the server does NOT
     * return an `acceptUrl` here (the token travels in the `x-invitation-token`
     * response header and in the invite email). `addMember` returns the accept
     * link in its body for the same case.
     */
    inviteMember: (id: number, input: WorkspaceMemberAddInput) => Promise<WorkspaceInvitationEntry>;
    listInvitations: (id: number) => Promise<WorkspaceInvitationEntry[]>;
    revokeInvitation: (id: number, inviteId: number) => Promise<{ ok: boolean }>;
    /** Look up a pending invitation by its public token (no auth required). */
    previewInvitation: (token: string) => Promise<WorkspaceInvitationPublic>;
    /** Accept an invitation as the currently authenticated user. */
    acceptInvitation: (token: string) => Promise<{ ok: boolean; workspaceId: number; role: WorkspaceRole }>;
    updateMemberRole: (id: number, memberId: number, input: WorkspaceMemberRoleUpdateInput) => Promise<WorkspaceMemberEntry>;
    removeMember: (id: number, memberId: number) => Promise<{ ok: boolean }>;
  };
  users: {
    list: () => Promise<PublicUser[]>;
    /**
     * Operator-only: create a user directly (no registration flow needed).
     * The new account has no workspace memberships — an existing owner/admin
     * must invite it into at least one workspace before it can act.
     */
    create: (input: UserCreate) => Promise<PublicUser>;
    /**
     * Operator-only: delete a user. The `users.role` column was removed when
     * authorization became workspace-only; the legacy `setRole` is gone with
     * it. Role changes go through `workspaces.updateMemberRole`.
     * Workspaces the user owns are transferred, not deleted: to the caller,
     * or to `opts.transferTo` (an existing, active user id).
     */
    remove: (id: number, opts?: { transferTo?: number }) => Promise<void>;
    /**
     * Operator reset of another user's password (revokes their sessions). When
     * that user is an operator it needs the caller's own proof too: `password`,
     * and with two-factor on `code` or `recoveryCode`.
     */
    resetPassword: (id: number, input: PasswordReset) => Promise<{ ok: boolean }>;
    /** Mint a one-time reset link for a user (returned exactly once). For an operator it needs `proof`, as `resetPassword` does. */
    resetLink: (id: number, proof?: StepUpWithCode) => Promise<{ url: string; expiresAt: string }>;
    /**
     * Operator-only: turn another user's two-factor sign-in off, for someone
     * who lost both the authenticator app and the recovery codes. Their
     * sessions end; the password and passkeys stay. Needs the caller's own
     * proof, as `setOperator` does, and a session, not an API token.
     */
    reset2fa: (id: number, proof: StepUpWithCode) => Promise<{ ok: boolean }>;
    /**
     * Operator-only: grant or revoke the INSTANCE-operator flag.
     *
     * Not a workspace role — this is the flag that gates operator-only routes
     * and the host-privilege boundary (PM2/compose deploys, lifecycle hooks,
     * docker-socket templates). Creating a workspace does NOT confer it. The
     * last remaining operator cannot be demoted.
     *
     * Granting it needs the caller's own `proof`: the password, and with
     * two-factor on `code` or `recoveryCode` (403 `reauth_required`, 400
     * `totp_required`). Revoking it does not.
     */
    setOperator: (id: number, isOperator: boolean, proof?: StepUpWithCode) => Promise<{ ok: boolean; id: number; isOperator: boolean }>;
  };
  scim: {
    /** SCIM 2.0 provisioning tokens (operator-managed). */
    listTokens: () => Promise<Array<{ id: number; name: string; workspaceId: number; createdAt: string | null; lastUsedAt: string | null; revoked: boolean }>>;
    /** The plaintext token is returned exactly once — only its sha256 persists. */
    createToken: (input: { name: string; workspaceId: number }) => Promise<{ id: number; token: string }>;
    revokeToken: (id: number) => Promise<{ ok: boolean }>;
  };
  sso: {
    /** Every configured OIDC / SAML provider. G-22. */
    listProviders: () => Promise<{
      providers: Array<{ id: number; type: 'oidc' | 'saml'; name: string; createdAt: string }>;
    }>;
    /** Add a provider (OIDC issuer URL or SAML metadata URL lives in `config`). Needs the caller's own proof, in `input`. */
    addProvider: (input: {
      type: 'oidc' | 'saml';
      name: string;
      config: Record<string, unknown>;
    } & StepUpWithCode) => Promise<{ ok: boolean; id?: number; name?: string; type?: 'oidc' | 'saml'; error?: string }>;
    /** Remove a provider by id. */
    removeProvider: (id: number) => Promise<{ ok: boolean }>;
  };
  /** Project and environment access grants (0.15, raise-only). Workspace admin floor. */
  accessGrants: {
    list: (workspaceId: number, query?: Partial<AccessGrantListQuery>) => Promise<AccessGrant[]>;
    create: (workspaceId: number, input: AccessGrantCreate) => Promise<AccessGrant>;
    /**
     * Change the role, suspend (`suspended: true`) or reinstate
     * (`suspended: false`), or both. A grant the user's identity provider
     * suspended cannot be reinstated here (409 `grant_suspended_by_idp`).
     */
    update: (workspaceId: number, grantId: number, input: AccessGrantUpdate) => Promise<AccessGrant>;
    delete: (workspaceId: number, grantId: number) => Promise<{ ok: boolean }>;
  };
  access: {
    /** The caller's own grants and the workspaces reached only through them. */
    me: () => Promise<AccessMe>;
    /** Who reaches a project and how (project admin). */
    project: (projectId: number) => Promise<ProjectAccessEntry[]>;
  };
}

export function authApi(t: Transport): AuthApi {
  const { get, send, request } = t;
  return {
    auth: {
      status: () => get<{ initialized: boolean; allowRegistration?: boolean; setupTokenRequired?: boolean; acmeConfigured?: boolean }>('/v1/auth/status'),
      introspectToken: () => get<TokenIntrospection>('/v1/auth/token'),
      setup: (input) => send<Session>('POST', '/v1/setup', input),
      register: (input) => send<Session>('POST', '/v1/auth/register', input),
      login: (input) => send<Session>('POST', '/v1/auth/login', input),
      refresh: (input) => send<Session>('POST', '/v1/auth/refresh', input),
      /** Revoke this user's outstanding JWTs server-side (tokenVersion bump). */
      logout: () => send<{ ok: boolean }>('POST', '/v1/auth/logout', {}),
      changePassword: (input) => send<PasswordChangeResult>('POST', '/v1/auth/password', input),
      forgotPassword: (email) => send<{ ok: boolean }>('POST', '/v1/auth/forgot-password', { email }),
      resetPasswordWithToken: (input) => send<{ ok: boolean }>('POST', '/v1/auth/reset-password', input),
      twoFactor: {
        setup: (input?: { password: string; code?: string; recoveryCode?: string }) => send<{ secret: string; otpauthUri: string; replacing?: boolean }>('POST', '/v1/auth/2fa/setup', input ?? {}),
        enable: (code, password) =>
          send<{ ok: boolean; totpEnabled: boolean; recoveryCodes?: string[] }>('POST', '/v1/auth/2fa/enable', password ? { code, password } : { code }),
        disable: (input) => send<{ ok: boolean; totpEnabled: boolean }>('POST', '/v1/auth/2fa/disable', input),
        recoveryCodes: {
          status: () => get<{ totpEnabled: boolean; remaining: number }>('/v1/auth/2fa/recovery-codes'),
          regenerate: (input) => send<{ recoveryCodes: string[] }>('POST', '/v1/auth/2fa/recovery-codes', input),
        },
        requirement: () => get<TwoFactorRequirementView>('/v1/auth/2fa/requirement'),
      },
      me: () => get<PublicUser>('/v1/auth/me'),
      tokens: {
        create: (input) => send<CreatedApiToken>('POST', '/v1/auth/tokens', input ?? {}),
        list: () => get<ApiToken[]>('/v1/auth/tokens'),
        remove: async (id) => {
          await request(`/v1/auth/tokens/${id}`, { method: 'DELETE' });
        },
      },
      passkeys: {
        registerOptions: (input) =>
          send<{ options: string }>('POST', '/v1/auth/passkey/register/options', input && Object.values(input).some(Boolean) ? input : undefined),
        registerVerify: (input) =>
          send<PasskeyCredential>('POST', '/v1/auth/passkey/register/verify', {
            name: input.name,
            response: input.response as Record<string, unknown>,
            ...(input.password ? { password: input.password } : {}),
          }),
        list: () => get<PasskeyCredential[]>('/v1/auth/passkey'),
        remove: async (id) => {
          await request(`/v1/auth/passkey/${id}`, { method: 'DELETE' });
        },
        loginOptions: () => send<{ options: string }>('POST', '/v1/auth/passkey/login/options'),
        loginVerify: (response) =>
          send<Session>('POST', '/v1/auth/passkey/login/verify', { response: response as Record<string, unknown> }),
      },
      sessions: {
        list: () => get<ActiveSession[]>('/v1/auth/sessions'),
        revoke: (id) => send<{ ok: boolean }>('DELETE', `/v1/auth/sessions/${id}`),
      },
      saml: {
        publicProviders: () => get<Array<{ id: number; name: string; authUrl: string }>>('/v1/auth/saml/providers/public'),
        link: (id, proof) => send<{ authUrl: string }>('POST', `/v1/auth/saml/${id}/link`, proof ?? {}),
      },
      oidc: {
        publicProviders: () => get<OidcPublicProvider[]>('/v1/auth/oidc/providers/public'),
        link: (slug, proof) => request<{ authUrl: string }>(`/v1/auth/oidc/${encodeURIComponent(slug)}/link`, { method: 'POST', credentials: 'include', ...(proof && { body: proof }) }),
        listProviders: () => get<OidcProviderEntry[]>('/v1/auth/oidc/providers'),
        list: () => get<OidcProviderEntry[]>('/v1/auth/oidc/providers'),
        createProvider: (input) => send<OidcProviderEntry>('POST', '/v1/auth/oidc/providers', input),
        create: (input) => send<OidcProviderEntry>('POST', '/v1/auth/oidc/providers', input),
        updateProvider: (id, input) => send<OidcProviderEntry>('PATCH', `/v1/auth/oidc/providers/${id}`, input),
        update: (id, input) => send<OidcProviderEntry>('PATCH', `/v1/auth/oidc/providers/${id}`, input),
        deleteProvider: (id) => send<{ ok: boolean }>('DELETE', `/v1/auth/oidc/providers/${id}`),
        delete: (id) => send<{ ok: boolean }>('DELETE', `/v1/auth/oidc/providers/${id}`),
        callback: (slug, payload) => send<Session>('POST', `/v1/auth/oidc/${encodeURIComponent(slug)}/callback`, payload),
      },
    },
    workspaces: {
      list: () => get<WorkspaceEntry[]>('/v1/workspaces'),
      get: (id) => get<WorkspaceDetail>(`/v1/workspaces/${id}`),
      create: (input) => send<WorkspaceEntry>('POST', '/v1/workspaces', input),
      update: (id, input) => send<WorkspaceEntry>('PATCH', `/v1/workspaces/${id}`, input),
      twoFactor: {
        get: (id) => get<WorkspaceTwoFactorView>(`/v1/workspaces/${id}/two-factor`),
        set: (id, input) => send<WorkspaceTwoFactorView>('PUT', `/v1/workspaces/${id}/two-factor`, input),
      },
      limits: {
        get: (id) => get<WorkspaceLimits>(`/v1/workspaces/${id}/limits`),
        set: (id, input) => send<WorkspaceLimits>('PATCH', `/v1/workspaces/${id}/limits`, input),
      },
      defaultLimits: {
        get: () => get<WorkspaceDefaultLimits>('/v1/workspaces/default-limits'),
        set: (input) => send<WorkspaceDefaultLimits>('PATCH', '/v1/workspaces/default-limits', input),
      },
      usage: {
        get: (id, opts) => get<WorkspaceUsage>(`/v1/workspaces/${id}/usage?days=${opts?.days ?? 30}`),
        csv: (id, opts) => t.text(`/v1/workspaces/${id}/usage/download?days=${opts?.days ?? 30}`),
      },
      delete: (id) => send<{ ok: boolean }>('DELETE', `/v1/workspaces/${id}`),
      addMember: (id, input) =>
        send<WorkspaceMemberEntry | WorkspaceMemberInviteEntry>('POST', `/v1/workspaces/${id}/members`, input),
      inviteMember: (id, input) =>
        send<WorkspaceInvitationEntry>('POST', `/v1/workspaces/${id}/invitations`, input),
      listInvitations: (id) => get<WorkspaceInvitationEntry[]>(`/v1/workspaces/${id}/invitations`),
      revokeInvitation: (id, inviteId) =>
        send<{ ok: boolean }>('DELETE', `/v1/workspaces/${id}/invitations/${inviteId}`),
      previewInvitation: (token) => get<WorkspaceInvitationPublic>(`/v1/invitations/${encodeURIComponent(token)}`),
      acceptInvitation: (token) =>
        send<{ ok: boolean; workspaceId: number; role: WorkspaceRole }>(
          'POST',
          `/v1/invitations/${encodeURIComponent(token)}/accept`,
        ),
      updateMemberRole: (id, memberId, input) => send<WorkspaceMemberEntry>('PATCH', `/v1/workspaces/${id}/members/${memberId}`, input),
      removeMember: (id, memberId) => send<{ ok: boolean }>('DELETE', `/v1/workspaces/${id}/members/${memberId}`),
    },
    users: {
      list: () => get<PublicUser[]>('/v1/users'),
      create: (input) => send<PublicUser>('POST', '/v1/users', input),
      resetPassword: (id, input) => send<{ ok: boolean }>('PATCH', `/v1/users/${id}/password`, input),
      resetLink: (id, proof) => send<{ url: string; expiresAt: string }>('POST', `/v1/users/${id}/reset-link`, proof),
      reset2fa: (id, proof) => send<{ ok: boolean }>('POST', `/v1/users/${id}/2fa/reset`, proof),
      setOperator: (id, isOperator, proof) =>
        send<{ ok: boolean; id: number; isOperator: boolean }>('PATCH', `/v1/users/${id}/operator`, { isOperator, ...proof }),
      remove: async (id, opts) => {
        // r540: owned workspaces go to the caller unless `transferTo` names another user.
        const q = opts?.transferTo != null ? `?transferTo=${encodeURIComponent(String(opts.transferTo))}` : '';
        await request(`/v1/users/${id}${q}`, { method: 'DELETE' });
      },
    },
    scim: {
      listTokens: () =>
        get<Array<{ id: number; name: string; workspaceId: number; createdAt: string | null; lastUsedAt: string | null; revoked: boolean }>>('/v1/scim/tokens'),
      createToken: (input) =>
        send<{ id: number; token: string }>('POST', '/v1/scim/tokens', input),
      revokeToken: (id) => send<{ ok: boolean }>('DELETE', `/v1/scim/tokens/${id}`),
    },
    sso: {
      listProviders: () => get<{
        providers: Array<{ id: number; type: 'oidc' | 'saml'; name: string; createdAt: string }>;
      }>('/v1/sso/providers'),
      addProvider: (input) => send<{
        ok: boolean;
        id?: number;
        name?: string;
        type?: 'oidc' | 'saml';
        error?: string;
      }>('POST', '/v1/sso/providers', input),
      removeProvider: (id) => send<{ ok: boolean }>('DELETE', `/v1/sso/providers/${id}`),
    },
    accessGrants: {
      list: (workspaceId, query) =>
        get<AccessGrant[]>(apiGetUrl(`/v1/workspaces/${workspaceId}/access-grants`, { ...query })),
      create: (workspaceId, input) => send<AccessGrant>('POST', `/v1/workspaces/${workspaceId}/access-grants`, input),
      update: (workspaceId, grantId, input) =>
        send<AccessGrant>('PATCH', `/v1/workspaces/${workspaceId}/access-grants/${grantId}`, input),
      delete: (workspaceId, grantId) =>
        send<{ ok: boolean }>('DELETE', `/v1/workspaces/${workspaceId}/access-grants/${grantId}`),
    },
    access: {
      me: () => get<AccessMe>('/v1/access/me'),
      project: (projectId) => get<ProjectAccessEntry[]>(`/v1/projects/${projectId}/access`),
    },
  };
}
