import { eq } from 'drizzle-orm';
import type { DB } from '@ninedeploy/db';
import { apiTokens, sessions, users } from '@ninedeploy/db';
import type { AuthUser } from '../plugins/auth.js';
import { sha256 } from './crypto.js';
import { MCP_TOKEN_PREFIX } from './mcpAudience.js';
import { verifyJwt, type AppJwtPayload } from './jwt.js';
import { sessionAuthMethod } from './sessionMethod.js';
import { bindAuthCredential } from './authCredential.js';
import { twoFactorRequirement } from './twoFactorPolicy.js';

/**
 * Narrow an API-token-authed user in place: only an explicit `operator` scope
 * may carry the instance-operator flag. The HTTP `authenticate` hook applies
 * this to every request; the `/v1/events` WebSocket resolves the bearer
 * itself and must apply it too — without it, a scope-restricted token of an
 * operator sees the global event feed, including operator-only system events
 * and every other tenant's activity.
 */
export function narrowScopes(user: { isOperator: boolean; tokenScopes?: string[] | null }): void {
  // Only a PRESENT scope list narrows: `null`/undefined means an interactive
  // session or a legacy unrestricted token, which keep the owner's flag.
  if (Array.isArray(user.tokenScopes) && !user.tokenScopes.includes('operator')) {
    user.isOperator = false;
  }
}

/**
 * Resolve a raw bearer credential to a user (id only) + the instance-operator
 * flag read from `users.is_instance_operator`.
 *
 * The legacy global `users.role` column is gone (migration `0034` rebuilds the
 * table without it), so the JWT no longer carries a role, the DB no longer has
 * one, and nothing here reads one. The `isOperator` flag is computed fresh
 * on every call, so granting or revoking it takes effect on the next request —
 * not the next access-token refresh. It is deliberately NOT derived from
 * workspace membership (that inference let any member self-promote by creating
 * a workspace); see `lib/resourceAccess.ts`.
 *
 * The user is rejected when:
 *   • the credential is invalid (signature, expiry, format)
 *   • the underlying user no longer exists
 *   • the token was issued before the user's `tokenVersion` was bumped
 *     (logout / password change → all outstanding JWTs for that user are
 *     invalidated)
 *   • r503: the access token names a session (`jti`) whose row is revoked,
 *     expired, missing or someone else's — revoking ONE session from the
 *     account page now ends its access token on the next request instead of
 *     up to 15 minutes later
 *
 * Shared by the HTTP `authenticate` pre-handler and the WebSocket log stream
 * (which cannot easily set Authorization headers).
 */
export async function resolveUser(db: DB, token: string, opts: { audience?: 'api' | 'mcp' } = {}): Promise<AuthUser | null> {
  // R4: an OAuth access token issued for remote MCP is good for the MCP
  // endpoint and the tool calls it makes, nowhere else (its audience).
  if (token.startsWith(MCP_TOKEN_PREFIX) && opts.audience !== 'mcp') return null;
  // JWT access token (three dot-separated segments).
  if (token.split('.').length === 3) {
    let payload: AppJwtPayload;
    try {
      payload = await verifyJwt(token);
    } catch {
      return null;
    }
    if (payload.type !== 'access') return null;
    const userId = Number(payload.sub);
    // r503: the session lookup is one unique-index read (sessions.jti) run
    // alongside the user load, so a request pays no extra round trip. Access
    // tokens minted before every token carried a jti have none; they are
    // accepted on the tokenVersion check alone and expire within minutes.
    const [baseUser, sessionLive] = await Promise.all([
      loadBaseUser(db, userId),
      payload.jti ? sessionIsLive(db, payload.jti, userId) : Promise.resolve(true),
    ]);
    if (!baseUser || !sessionLive) return null;
    // Reject tokens minted before the current tokenVersion (revoked sessions).
    // ver is mandatory: a token without it skips revocation entirely.
    if (payload.ver === undefined || payload.ver !== baseUser.tokenVersion) return null;
    // Interactive sessions are never scope-restricted; scopes are an
    // API-token concept.
    // G1.4: a workspace that requires 2FA holds a session that did not prove it to the enrolment routes.
    const method = sessionAuthMethod(payload);
    const twoFactor = await twoFactorRequirement(db, baseUser.id, method);
    return bindAuthCredential({
      id: baseUser.id,
      isOperator: baseUser.isInstanceOperator,
      tokenScopes: null,
      viaApiToken: false,
      ...(twoFactor.required && !twoFactor.verified && { twoFactorPending: true, twoFactorEnrolled: twoFactor.enrolled }),
      ...(method.amr && { sessionAmr: method.amr }),
      ...(method.idp && { sessionIdp: method.idp }),
    },
      payload.jti ? { kind: 'session', jti: payload.jti } : { kind: 'legacy-access', expiresAt: payload.exp ?? Math.floor(Date.now() / 1000) });
  }

  // Opaque API token — compare by sha256 hash. Revoked by row deletion.
  const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, sha256(token)) });
  if (!row) return null;
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
  const baseUser = await loadBaseUser(db, row.userId);
  if (!baseUser) return null;
  // Scopes ride along so the auth plugin can narrow the request (it has the
  // HTTP method; this function does not). An empty list means unrestricted —
  // see `apiTokenScope` in @ninedeploy/schemas for why.
  const scopes = Array.isArray(row.scopes) ? row.scopes : [];
  return bindAuthCredential({
    id: baseUser.id,
    isOperator: baseUser.isInstanceOperator,
    tokenScopes: scopes.length > 0 ? scopes : null,
    viaApiToken: true,
  }, { kind: 'api-token', hash: sha256(token) });
}

interface LoadedUser {
  id: number;
  tokenVersion: number;
  /**
   * `users.is_instance_operator` — the ONLY source of the operator flag.
   *
   * The legacy `users.role` column used to be read here as a second grant path
   * ("role === 'admin' also means operator"). Migration `0034` rebuilds the
   * `users` table without that column, so the branch was unreachable in
   * production and existed purely to keep test fixtures passing — a second,
   * dead authorization path in the auth core, kept alive by its own tests.
   * Migration `0038` deliberately backfills the flag NARROWLY (bootstrap user +
   * owners/admins of the oldest workspace); honouring a stray `role` column
   * would have quietly widened exactly the grant that migration set out to
   * close. Removed.
   */
  isInstanceOperator: boolean;
}

/** The session row behind an access token's `jti` is present, unrevoked, unexpired and the caller's. */
async function sessionIsLive(db: DB, jti: string, userId: number): Promise<boolean> {
  const row = await db.query.sessions.findFirst({ where: eq(sessions.jti, jti) });
  if (!row || row.revokedAt || row.userId !== userId) return false;
  return row.expiresAt.getTime() > Date.now();
}

/**
 * Whether `userId` is an instance operator now, and not deactivated.
 *
 * N16: a metrics token (`nd://scope/read/metrics`) is narrowed like any
 * scoped token, so `AuthUser.isOperator` is false for it although the one
 * route it may reach is an operator's. That route asks this about its owner
 * on every request: the token stops working when the owner stops being an
 * operator, as an `operator`-scoped token does.
 */
export async function isInstanceOperator(db: DB, userId: number): Promise<boolean> {
  return (await loadBaseUser(db, userId))?.isInstanceOperator === true;
}

async function loadBaseUser(db: DB, userId: number): Promise<LoadedUser | null> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  // r151: a deactivated account's outstanding API tokens and access JWTs stop
  // working too (SCIM bumps tokenVersion, but API tokens don't carry it).
  if (!user || user.deactivatedAt) return null;
  return {
    id: user.id,
    tokenVersion: user.tokenVersion,
    isInstanceOperator: user.isInstanceOperator === true,
  };
}
