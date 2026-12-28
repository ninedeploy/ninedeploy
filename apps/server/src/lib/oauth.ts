import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { guardedFetch } from './egressGuard.js';
import { forbidden, HttpError, networkReason } from './errors.js';
import { answerObject, oddAnswer } from './upstreamAnswer.js';

const SIGN_IN_TIMEOUT_MS = 15_000;
/** Every call has a limit: the person signing in waits for it, and a silent provider held the request open. */
const within = (init: RequestInit = {}): RequestInit => ({ ...init, signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS) });
/** The sign-in provider did not do its part. The reason reaches the sign-in page instead of a bare 500. */
const providerFailed = (message: string): HttpError => new HttpError(502, 'sso_provider_failed', message);

export interface OidcTokenResponse {
  access_token: string;
  id_token?: string;
  token_type?: string;
}

export interface OidcUserInfo {
  sub: string;
  email: string;
  /** True when the IdP attests the email (or it is GitHub's verified primary). */
  emailVerified: boolean;
  name?: string | null;
}

/** Generate a signed state parameter for OAuth2/OIDC CSRF protection */
export interface OAuthLinkContext {
  userId: number;
  sessionJti: string;
  tokenVersion: number;
  providerFingerprint: string;
}

/**
 * r505: the browser's own one-time value for this sign-in. The web keeps it
 * in sessionStorage when it starts the flow; the callback echoes it in the
 * token fragment, and the web accepts tokens only when it matches — so a
 * link carrying someone else's tokens cannot sign a victim's tab in.
 */
export const CLIENT_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export function generateOAuthState(providerSlug: string, returnTo?: string, link?: OAuthLinkContext, clientNonce?: string): string {
  const nonce = randomBytes(16).toString('hex');
  const payload = JSON.stringify({
    slug: providerSlug,
    returnTo: returnTo ?? '/',
    nonce,
    ts: Date.now(),
    ...(link && { link }),
    ...(clientNonce && { cn: clientNonce }),
  });
  const signature = createHmac('sha256', config.jwt.secret).update(payload).digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${signature}`;
}

/** Verify a signed state parameter (constant-time signature compare) */
export function verifyOAuthState(state: string): { slug: string; returnTo: string; link?: OAuthLinkContext; clientNonce?: string } | null {
  try {
    const [payloadB64, signature] = state.split('.');
    if (!payloadB64 || !signature) return null;
    const payloadJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const expectedSig = createHmac('sha256', config.jwt.secret).update(payloadJson).digest('base64url');
    const a = Buffer.from(signature);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const data = JSON.parse(payloadJson);
    // 15 minute TTL on OAuth login initiation
    if (!Number.isFinite(data.ts) || data.ts > Date.now() || Date.now() - data.ts > 15 * 60 * 1000) return null;
    if (data.link !== undefined && (
      !Number.isSafeInteger(data.link?.userId) || data.link.userId <= 0 ||
      typeof data.link.sessionJti !== 'string' || !data.link.sessionJti ||
      !Number.isSafeInteger(data.link.tokenVersion) ||
      typeof data.link.providerFingerprint !== 'string' || !data.link.providerFingerprint
    )) return null;
    const clientNonce = typeof data.cn === 'string' && CLIENT_NONCE_PATTERN.test(data.cn) ? data.cn : undefined;
    return { slug: data.slug, returnTo: data.returnTo, ...(data.link && { link: data.link }), ...(clientNonce && { clientNonce }) };
  } catch {
    return null;
  }
}

/** Fetch OIDC discovery document */
export async function fetchOidcConfiguration(issuerUrl: string): Promise<{ authorization_endpoint: string; token_endpoint: string; userinfo_endpoint?: string }> {
  const cleanIssuer = issuerUrl.replace(/\/+$/, '');
  const res = await guardedFetch(`${cleanIssuer}/.well-known/openid-configuration`, within()).catch((err: unknown) => {
    throw providerFailed(`${cleanIssuer} could not be reached: ${networkReason(err)}`);
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw providerFailed(`Failed to fetch OIDC discovery configuration from ${cleanIssuer}: ${res.statusText}`);
  }
  const doc = (await res.json().catch(() => null)) as { authorization_endpoint: string; token_endpoint: string; userinfo_endpoint?: string } | null;
  // F816: a 200 that is not a discovery document must not be used, and the
  // authorization endpoint is handed to the browser (the link flow's SPA calls
  // location.assign on it) — http(s) only. The callback path needs only the
  // token endpoint, so a doc without authorization_endpoint is not refused here.
  const isHttpUrl = (value: unknown): boolean => {
    if (typeof value !== 'string') return false;
    try {
      const { protocol } = new URL(value);
      return protocol === 'https:' || protocol === 'http:';
    } catch {
      return false;
    }
  };
  if (!isHttpUrl(doc?.token_endpoint) || (doc?.authorization_endpoint !== undefined && !isHttpUrl(doc.authorization_endpoint))) {
    throw providerFailed(`OIDC discovery document from ${cleanIssuer} lacks a valid authorization_endpoint/token_endpoint`);
  }
  return doc!;
}

/** Exchange authorization code at OIDC token endpoint */
export async function exchangeOidcCode(
  tokenEndpoint: string,
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<OidcTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  });

  const res = await guardedFetch(tokenEndpoint, within({
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  }));

  if (!res.ok) {
    const text = await res.text();
    throw providerFailed(`OIDC token exchange failed (${res.status}): ${text.slice(0, 300)}`);
  }

  // F817: some IdPs answer 200 with an OAuth error body; never treat a
  // response without an access token as success.
  const tokens = (await res.json().catch(() => null)) as (Partial<OidcTokenResponse> & { error?: unknown; error_description?: unknown }) | null;
  if (typeof tokens?.access_token !== 'string' || !tokens.access_token) {
    const reason = [tokens?.error_description, tokens?.error].find((v): v is string => typeof v === 'string' && v !== '');
    throw providerFailed(`OIDC token exchange failed: ${reason ?? 'missing access_token'}`);
  }
  return tokens as OidcTokenResponse;
}

/** Fetch user profile info from OIDC userinfo endpoint */
export async function fetchOidcUserInfo(userinfoEndpoint: string, accessToken: string): Promise<OidcUserInfo> {
  const res = await guardedFetch(userinfoEndpoint, within({
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  }));

  if (!res.ok) {
    const text = await res.text();
    throw providerFailed(`Failed to fetch userinfo (${res.status}): ${text.slice(0, 300)}`);
  }

  const json = await answerObject<Record<string, unknown>>(res, 'The sign-in provider');
  // Only a real `email` claim may identify the user. `preferred_username` is
  // typically a self-chosen handle — accepting it as an email lets an attacker
  // set it to a victim's address and log in as them.
  // F818: a non-string or blank claim is a missing email, not a TypeError.
  const email = typeof json['email'] === 'string' ? json['email'].trim() : '';
  if (!email) {
    throw providerFailed('OIDC userinfo did not contain an email address');
  }
  // An IdP-attested unverified address must never link to (or auto-enroll)
  // a local account — 403, not an opaque 500, so operators see the reason.
  if (json['email_verified'] === false) {
    throw forbidden('SSO email address is not verified; refusing to link or auto-enroll an account');
  }

  if (typeof json['sub'] !== 'string' || !json['sub'].trim()) {
    throw forbidden('OIDC userinfo did not contain a stable subject');
  }
  return {
    sub: json['sub'],
    email: email.toLowerCase(),
    emailVerified: json['email_verified'] === true,
    name: (json['name'] as string) ?? null,
  };
}

/** GitHub OAuth2 code exchange & user fetch */
export async function exchangeGitHubCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<OidcUserInfo> {
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', within({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  }));

  if (!tokenRes.ok) {
    await tokenRes.body?.cancel().catch(() => undefined);
    throw providerFailed(`GitHub token exchange failed: ${tokenRes.statusText}`);
  }

  const tokenData = await answerObject<{ access_token?: string; error?: string; error_description?: string }>(tokenRes, 'GitHub');
  if (!tokenData.access_token) {
    throw providerFailed(tokenData.error_description ?? tokenData.error ?? 'Missing GitHub access token');
  }

  const userRes = await fetch('https://api.github.com/user', within({
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      'User-Agent': 'NineDeploy',
      Accept: 'application/vnd.github+json',
    },
  }));

  if (!userRes.ok) {
    await userRes.body?.cancel().catch(() => undefined);
    throw providerFailed(`Failed to fetch GitHub profile: ${userRes.statusText}`);
  }

  const userProfile = await answerObject<{ id: number; login: string; name?: string | null; email?: string | null }>(userRes, 'GitHub');
  // The id is who signs in: "undefined" would be one account for everybody.
  if (!Number.isInteger(userProfile.id) || typeof userProfile.login !== 'string' || !userProfile.login) throw oddAnswer('GitHub', 'the profile has no id');
  let email = userProfile.email;
  let emailVerified = Boolean(email);

  if (!email) {
    // Fetch user verified primary email
    const emailsRes = await fetch('https://api.github.com/user/emails', within({
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        'User-Agent': 'NineDeploy',
        Accept: 'application/vnd.github+json',
      },
    }));
    if (emailsRes.ok) {
      const emailList = (await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
      const primary = emailList.find((e) => e.primary && e.verified) ?? emailList.find((e) => e.verified) ?? emailList[0];
      if (primary) {
        email = primary.email;
        emailVerified = primary.verified === true;
      }
    } else {
      await emailsRes.body?.cancel().catch(() => undefined);
    }
  }

  if (!email) {
    // Synthetic namespace (no public email): NOT a verified address. The SSO
    // callback must never link this to a pre-existing local account — an
    // attacker who pre-registers `victim@github.user` would otherwise share
    // the real GitHub user's account.
    email = `${userProfile.login}@github.user`;
    emailVerified = false;
  }

  return {
    sub: String(userProfile.id),
    email: email.toLowerCase().trim(),
    emailVerified,
    name: userProfile.name ?? userProfile.login,
  };
}
