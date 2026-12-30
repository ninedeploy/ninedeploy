import type { FastifyPluginAsync } from 'fastify';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { ssoProviders, type DB } from '@ninedeploy/db';
import { stepUpWithCode } from '@ninedeploy/schemas';
import { deleteOwnedSettings } from '../lib/ownedSettings.js';
import {
  discover as oidcDiscover,
  exchangeCode as oidcExchangeCode,
  type OidcConfig,
  verifyIdToken as oidcVerifyIdToken,
} from '../lib/oidc.js';
import {
  checkAssertionConditions,
  checkAssertionNotReplayed,
  decodeSamlResponse,
  extractSamlSubject,
  parseIdpMetadata,
  readIssuer,
  verifyAssertionDigest,
  verifySignedInfo,
} from '../lib/saml.js';
import { issueSessionTokens } from '../lib/sessions.js';
import { resolveSamlConfig } from '../lib/samlLogin.js';
import { findUserByEmail, SSO_TOTP_REFUSAL } from '../lib/authHelpers.js';
import { audit } from '../lib/audit.js';
import { assertCallerPresent, PROOF_LIMIT } from '../lib/secondFactor.js';
import { decrypt, encrypt } from '../lib/crypto.js';

import {
  clearSsoCookies,
  readSsoCookies,
  safeStateEqual,
  setSsoCookies,
} from '../lib/ssoCookie.js';

/**
 * SSO HTTP surface — Sprint 5, Gap G-22 (PR #23).
 *
 * Endpoints:
 *   - `GET /v1/sso/providers`              — list every provider
 *   - `POST /v1/sso/providers`             — create a new provider
 *   - `DELETE /v1/sso/providers/:id`       — remove a provider
 *   - `GET /v1/sso/:name/login`            — start the OIDC / SAML
 *                                              login (302 to IdP)
 *   - `GET /v1/sso/:name/callback`         — finalize the OIDC flow
 *
 * SAML: since G3.6 a SAML provider is created only with a configuration that
 * can sign people in, and sign-in runs through `modules/samlLogin.ts`
 * (`/v1/auth/saml/*`, node-saml). The `/:name/saml-callback` consumer below
 * still answers `SAML_UNAVAILABLE`; it was never a login path.
 *
 * PR #23 ships the provider list / create / delete + the OIDC
 * login + callback. The SAML wire path lands in the same PR (via
 * the `parseIdpMetadata` helper); the assertion consumer is
 * deliberately stubbed so the integration test for OIDC can land
 * today. The next patch adds the SAML POST consumer + the matching
 * UI affordance.
 *
 * The module never logs secret material. The `config_json` blob (which
 * carries the OIDC clientSecret) is encrypted at rest with the master key
 * (r435): see `parseProviderConfig` and the boot normalization below.
 */
/**
 * r354 — SAML sign-in is NOT available, and the API says so instead of
 * accepting a provider that can never sign anyone in.
 *
 * The assertion consumer below was only ever reachable by a caller that is
 * ALREADY signed in (module-wide `authenticate` + `requireInteractive`, and
 * the minted session must belong to that same account), so an IdP's browser
 * form POST — which carries no Bearer header — got 401 before the handler
 * ran. Making it public is not a patch-sized change that can be done safely:
 *
 *   - `lib/saml.ts` verifies `<SignedInfo>` over its raw bytes and digests
 *     the raw assertion bytes: there is no Exclusive XML Canonicalization and
 *     no enveloped-signature transform. Every mainstream IdP (Okta, Entra ID,
 *     ADFS, Keycloak, Google) signs the c14n form with the `<Signature>`
 *     enveloped INSIDE the signed element, which this verifier can never
 *     match — the tests pass only because they sign a detached,
 *     pre-canonical shape. A reachable login would still not work.
 *   - The panel never emits an `<AuthnRequest>`, so there is no request ID
 *     to bind `InResponseTo` to; the only binding available would be a
 *     RelayState cookie over IdP-initiated responses.
 *   - Exposing a hand-rolled, regex-based XML-DSig verifier to
 *     unauthenticated callers is exactly the surface that produced r093
 *     (signature wrapping). Doing it for a feature that still cannot
 *     interoperate would add risk without adding a working login.
 *
 * So: creating a SAML provider is refused with this message, `/:name/login`
 * answers it for any SAML row created before this release, and the
 * authenticated consumer stays as it was (it cannot sign in anyone who is not
 * already signed in as that same account). A working SAML login needs a
 * vetted XML-DSig implementation (c14n + transforms) plus SP-initiated
 * AuthnRequest/InResponseTo binding — a feature release, not a patch. Use an
 * OIDC provider (`/v1/auth/oidc/*`) meanwhile; most SAML IdPs also speak OIDC.
 */
export const SAML_UNAVAILABLE =
  'SAML sign-in is not available in this release: the panel cannot yet verify standard (canonicalized, enveloped) SAML signatures. Configure the identity provider as an OIDC provider instead (Settings → SSO & OIDC).';

interface SsoProviderListItem {
  id: number;
  type: 'oidc' | 'saml';
  name: string;
  createdAt: string;
}

/**
 * r435: decrypt a stored provider config, tolerating rows written before
 * secrets were encrypted at rest (bare JSON starts with `{`; an envelope
 * starts with `v<digits>:`).
 */
function parseProviderConfig(raw: string): OidcConfig {
  return JSON.parse(raw.startsWith('{') ? raw : decrypt(raw)) as OidcConfig;
}

export const ssoRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db as DB;

  // r435 boot normalization: encrypt any pre-r435 cleartext rows in place so
  // the key-rotation registry below only ever sees envelopes. Idempotent —
  // encrypted rows are left untouched — and best-effort: a failure logs and
  // skips (the tolerant read path above keeps the panel working either way).
  try {
    const legacy = await db.query.ssoProviders.findMany({});
    for (const row of legacy) {
      if (row.configJson.startsWith('{')) {
        await db
          .update(ssoProviders)
          .set({ configJson: encrypt(row.configJson), updatedAt: new Date() })
          .where(eq(ssoProviders.id, row.id));
      }
    }
  } catch {
    /* fresh installs and test fixtures without the table — nothing to do */
  }

  app.addHook('onRequest', app.authenticate);

  // Provider configuration controls a trust boundary for the whole instance.
  // Keep every management operation operator-only; a regular authenticated
  // user must never be able to register an IdP that asserts an operator email.
  // The login/callback routes below intentionally remain authentication-only.
  // GET /providers — read-only list
  app.get('/providers', { preHandler: [app.requireAdmin] }, async () => {
    const rows = await db.select().from(ssoProviders);
    const list: SsoProviderListItem[] = rows.map((r) => ({
      id: r.id,
      type: r.type as 'oidc' | 'saml',
      name: r.name,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    }));
    return { providers: list };
  });

  // POST /providers — create
  app.post<{ Body: { type: 'oidc' | 'saml'; name: string; config: Record<string, unknown> } }>(
    '/providers',
    { preHandler: [app.requireAdmin], config: { rateLimit: PROOF_LIMIT } },
    async (req) => {
      const { type, name, config } = req.body ?? ({} as Record<string, unknown>);
      if (type !== 'oidc' && type !== 'saml') {
        return { ok: false, error: '`type` must be "oidc" or "saml"' };
      }
      // G3.6: a SAML provider is created only with a configuration the
      // sign-in can use (lib/samlLogin.ts), so a row never sits unusable.
      if (type === 'saml') {
        try {
          resolveSamlConfig(config);
        } catch (err) {
          return { ok: false, code: 'saml_config_invalid', error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (typeof name !== 'string' || name.length === 0) {
        return { ok: false, error: '`name` is required' };
      }
      if (!config || typeof config !== 'object') {
        return { ok: false, error: '`config` is required (object)' };
      }
      if (await db.query.ssoProviders.findFirst({ where: eq(ssoProviders.name, name), columns: { id: true } })) {
        return { ok: false, error: `An SSO provider named "${name}" already exists` };
      }
      // Whoever runs the provider says who signs in through it. Last, so that a refusal spends no code.
      await assertCallerPresent(db, req, stepUpWithCode.parse(req.body), { ssoProvider: name });
      try {
        // r435: the config blob carries the OIDC clientSecret — store it
        // under the master key, not cleartext. Rows written before this
        // change hold bare JSON and keep working (see parseProviderConfig);
        // the boot normalization below rewrites them once.
        const [row] = await db
          .insert(ssoProviders)
          .values({ type, name, configJson: encrypt(JSON.stringify(config)) })
          .returning();
        void audit(db, req.user?.id ?? null, 'sso.provider_create', `${type}:${name}`);
        return { ok: true, id: row?.id, name, type };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // DELETE /providers/:id — remove
  app.delete<{ Params: { id: string } }>('/providers/:id', { preHandler: [app.requireAdmin] }, async (req) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: '`id` must be a positive integer' };
    const [gone] = await db.delete(ssoProviders).where(eq(ssoProviders.id, id)).returning();
    if (gone) void audit(db, req.user?.id ?? null, 'sso.provider_delete', `${gone.type}:${gone.name}`);
    // S2: the SAML identity links of this provider. The sweep catches a miss.
    if (gone) await deleteOwnedSettings(db, 'ssoProvider', gone.id).catch((err: unknown) => req.log.warn({ err, providerId: gone.id }, 'could not remove the SSO provider settings rows'));
    return { ok: true };
  });

  // GET /:name/login — start the OIDC login
  app.get<{ Params: { name: string } }>('/:name/login', async (req, reply) => {
    const provider = await db.query.ssoProviders.findFirst({
      where: eq(ssoProviders.name, req.params.name),
    });
    if (!provider) return { ok: false, error: `SSO provider "${req.params.name}" not found` };
    // G3.6: SAML signs in through its own routes (modules/samlLogin.ts).
    if (provider.type === 'saml') return reply.redirect(`/v1/auth/saml/${provider.id}/login${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
    if (provider.type !== 'oidc') {
      return { ok: false, error: `Provider "${req.params.name}" is not an OIDC provider` };
    }
    const config = parseProviderConfig(provider.configJson);
    const discovery = await oidcDiscover(config);
    // PR #31: the `state` + `nonce` are now stored in HttpOnly
    // cookies instead of being echoed to the client. The IdP only
    // sees `state` (it has no use for `nonce`); the callback
    // reads both cookies back and verifies the round-trip.
    // Both come from the CSPRNG: the nonce is the OIDC replay
    // defense, and a predictable nonce is worth nothing.
    const state = `state-${randomBytes(16).toString('hex')}`;
    const nonce = `nonce-${randomBytes(16).toString('hex')}`;
    setSsoCookies({
      reply,
      provider: provider.name,
      state,
      nonce,
      isHttps: (req.protocol ?? 'http') === 'https',
    });
    const url = `${discovery.authorization_endpoint}?response_type=code&client_id=${encodeURIComponent(config.clientId)}&redirect_uri=${encodeURIComponent(config.redirectUri)}&scope=${encodeURIComponent((config.scopes ?? ['openid', 'email', 'profile']).join(' '))}&state=${encodeURIComponent(state)}&nonce=${encodeURIComponent(nonce)}`;
    return { ok: true, redirectUrl: url };
  });

  // GET /:name/callback — finalize the OIDC flow (Sprint 6 PR #30,
  // PR #31 cookie work). The IdP redirects the browser here with
  // `?code=…&state=…` after the user signs in. The route:
  //   1. looks up the registered OIDC provider,
  //   2. reads the `state` + `nonce` cookies the login route set
  //      and verifies the `state` query parameter matches the
  //      cookie (CSRF defense — without this an attacker can
  //      complete a sign-in the attacker started),
  //   3. exchanges the authorization code at the IdP's
  //      `token_endpoint`,
  //   4. verifies the returned `id_token` (JWKS RS256, iss/aud/exp
  //      + the nonce the cookie carried),
  //   5. finds the matching local user by the `email` claim,
  //   6. mints the same access + refresh token pair the email/
  //      password flow produces.
  app.get<{ Params: { name: string }; Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    '/:name/callback',
    { onRequest: [app.requireInteractive] },
    async (req, reply) => {
      const provider = await db.query.ssoProviders.findFirst({
        where: eq(ssoProviders.name, req.params.name),
      });
      if (!provider) return { ok: false, error: `SSO provider "${req.params.name}" not found` };
      if (provider.type !== 'oidc') {
        return { ok: false, error: `Provider "${req.params.name}" is not an OIDC provider` };
      }
      // The IdP can redirect back with `?error=…&error_description=…`
      // when the user denies consent or the auth request was bad.
      // Surface the upstream error verbatim — the panel renders it
      // in the SSO error toast. Clear the state cookies either way
      // so a retry does not inherit a stale `state`.
      if (req.query?.error) {
        clearSsoCookies({ reply, provider: provider.name });
        const description = req.query.error_description ?? req.query.error;
        return { ok: false, error: `OIDC provider error: ${description}` };
      }
      const code = req.query?.code;
      if (!code) return { ok: false, error: 'Missing `code` query parameter' };
      const cookies = readSsoCookies({
        cookieHeader: req.headers.cookie,
        provider: provider.name,
      });
      if (!cookies) {
        return {
          ok: false,
          error: 'OIDC state cookie is missing or expired. Restart the sign-in flow.',
        };
      }
      const queryState = req.query?.state;
      if (!queryState || !safeStateEqual(queryState, cookies.state)) {
        clearSsoCookies({ reply, provider: provider.name });
        return { ok: false, error: 'OIDC `state` does not match the cookie (CSRF check failed)' };
      }
      const config = parseProviderConfig(provider.configJson);
      let claims: Awaited<ReturnType<typeof oidcVerifyIdToken>>;
      try {
        const discovery = await oidcDiscover(config);
        const tokens = await oidcExchangeCode(discovery, config, code);
        if (!tokens.id_token) {
          clearSsoCookies({ reply, provider: provider.name });
          return { ok: false, error: 'OIDC token response is missing `id_token`' };
        }
        // The cookie carries the `nonce` the auth request emitted.
        // The id_token's `nonce` claim must match — that's the OIDC
        // spec's replay defense. Empty cookies.nonce would mean
        // someone tampered with the cookie value, which the safe
        // equality check above already rejected.
        claims = await oidcVerifyIdToken(discovery, config, tokens.id_token, cookies.nonce);
      } catch (err) {
        clearSsoCookies({ reply, provider: provider.name });
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      // Sign-in succeeded: clear the auth-flow cookies so a stale
      // state from a previous attempt cannot be replayed.
      clearSsoCookies({ reply, provider: provider.name });
      if (!claims.email) {
        return { ok: false, error: 'OIDC id_token is missing the `email` claim' };
      }
      // The email is the join key onto a local account, so it must be one the
      // IdP attests (r094) — same rule as the /v1/auth OIDC callback.
      if (claims.email_verified !== true) {
        return { ok: false, error: 'OIDC sign-in denied: the IdP does not attest `email_verified` for this address' };
      }
      const user = await findUserByEmail(db, claims.email);
      if (!user) {
        return {
          ok: false,
          error: `OIDC sign-in denied: no local user matches ${claims.email}. Operators must be invited first.`,
        };
      }
      if (user.id !== req.user!.id) return { ok: false, error: 'SSO identity must match the signed-in account' };
      if (user.totpEnabled) return { ok: false, error: SSO_TOTP_REFUSAL };
      const issued = await issueSessionTokens(db, user, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        method: { amr: 'sso', idp: `sso:${provider.id}` },
      });
      // F544: a minted session is a sign-in — audit it like every other path.
      void audit(db, user.id, 'auth.sso_login', `${provider.name} (${claims.email})`, undefined, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return {
        ok: true,
        provider: provider.name,
        subject: { sub: claims.sub, email: claims.email },
        tokens: issued,
      };
    },
  );

  // POST /:name/saml-callback — Sprint 6 PR #23-b, SAML assertion
  // consumer. The IdP POSTs a base64-encoded `<samlp:Response>` here
  // after the user signs in. We decode, parse the IdP-issued
  // metadata to get the signing certificate, verify the XML
  // signature, extract the federated identity (NameID + email
  // attribute), look up the matching local user, and mint a
  // session. Unknown users are rejected — SAML is for existing
  // operators, not a public sign-up path. (Invitations remain the
  // operator-issuance flow.)
  //
  // r354: this consumer is deliberately NOT public — it stays behind the
  // module's `authenticate` + `requireInteractive` and only re-issues a
  // session for the account that is already signed in. It is not a login
  // path; see SAML_UNAVAILABLE for why SAML login is refused instead.
  app.post<{ Params: { name: string }; Body: { SAMLResponse?: string } }>(
    '/:name/saml-callback',
    { onRequest: [app.requireInteractive] },
    async (req) => {
      const provider = await db.query.ssoProviders.findFirst({
        where: eq(ssoProviders.name, req.params.name),
      });
      if (!provider) return { ok: false, error: `SSO provider "${req.params.name}" not found` };
      if (provider.type !== 'saml') {
        return { ok: false, error: `Provider "${req.params.name}" is not a SAML provider` };
      }
      const samlResponseB64 = req.body?.SAMLResponse;
      if (!samlResponseB64) {
        return { ok: false, error: 'Missing `SAMLResponse` body field' };
      }
      let decoded: string;
      let subject: ReturnType<typeof extractSamlSubject>;
      let certPem: string;
      let idpEntityId: string | null = null;
      let spEntityId: string | null = null;
      let spAcsUrl: string | null = null;
      try {
        decoded = decodeSamlResponse(samlResponseB64);
        // The subject is read only AFTER signature + digest verification, and
        // only from the exact assertion the signature covers (r093).
        // The IdP cert comes from the metadata the operator registered.
        // r442: parseProviderConfig, not bare JSON.parse — the boot
        // normalization encrypts pre-r435 rows (including every legacy SAML
        // row this route serves), and a bare parse would throw on the
        // envelope forever.
        const metadata = parseProviderConfig(provider.configJson) as {
          idpMetadata?: string;
          spEntityId?: string;
          spAcsUrl?: string;
        };
        if (!metadata.idpMetadata) {
          return { ok: false, error: 'SAML provider has no idpMetadata configured' };
        }
        // Operator-declared SP bindings: when set, the assertion Audience and
        // the response Destination/Recipient are validated against them
        // below. Unset means the corresponding check is skipped.
        spEntityId = typeof metadata.spEntityId === 'string' && metadata.spEntityId.trim() !== ''
          ? metadata.spEntityId.trim()
          : null;
        spAcsUrl = typeof metadata.spAcsUrl === 'string' && metadata.spAcsUrl.trim() !== ''
          ? metadata.spAcsUrl.trim()
          : null;
        const parsed = parseIdpMetadata(metadata.idpMetadata);
        idpEntityId = parsed.entityId;
        certPem = `-----BEGIN CERTIFICATE-----\n${parsed.signingCert.replace(/\s+/g, '')}\n-----END CERTIFICATE-----`;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      // Verify the SAML response signature. The `<SignedInfo>` block
      // is the canonicalized payload the IdP signed; the
      // `<SignatureValue>` carries the base64-encoded signature. We
      // pull both out of the response XML inline here — the
      // IdP-side flow does not give us pre-parsed pieces.
      const signedInfoMatch = /<ds:SignedInfo[\s\S]*?<\/ds:SignedInfo>/.exec(decoded);
      const signatureValueMatch = /<ds:SignatureValue[^>]*>([\s\S]*?)<\/ds:SignatureValue>/.exec(decoded);
      if (!signedInfoMatch || !signatureValueMatch) {
        return { ok: false, error: 'SAML response: missing <ds:SignedInfo> or <ds:SignatureValue>' };
      }
      const signatureB64 = signatureValueMatch[1]!.replace(/\s+/g, '');
      const signedInfo = signedInfoMatch[0]!;
      let valid: boolean;
      try {
        valid = verifySignedInfo({ signedInfo, signatureB64, certPem });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!valid) {
        return { ok: false, error: 'SAML response: signature verification failed' };
      }
      // Bind the verified signature to THIS response's assertion (digest
      // check) and enforce the IdP's validity window — without these, a
      // legitimately signed response could be rewritten to name a different
      // user (assertion substitution) or replayed forever.
      // `assertionBlock` is the single element the signed Reference names;
      // everything below reads it and nothing else — reading "the first
      // <Assertion>" separately per check is what made wrapping possible.
      let assertionBlock: string;
      try {
        assertionBlock = verifyAssertionDigest({ decodedXml: decoded, signedInfo });
        checkAssertionConditions(assertionBlock);
        // Replay defence: the conditions window is minutes wide, so a
        // captured (correctly signed) response replays as a fresh sign-in
        // within it. The replay window (lib/replayWindow.ts) refuses a second
        // acceptance of the same assertion ID, across panel restarts too.
        await checkAssertionNotReplayed(db, assertionBlock);
        subject = extractSamlSubject(assertionBlock);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      // Issuer binding: both the response and the assertion must name the
      // entity the operator's metadata declares. Without this, a second IdP
      // the same trust chain touches (or a crafted response naming another
      // issuer) could ride on an unrelated signature.
      const responseIssuer = readIssuer(decoded);
      const assertionIssuer = readIssuer(assertionBlock);
      if (idpEntityId !== null && (responseIssuer !== idpEntityId || assertionIssuer !== idpEntityId)) {
        return { ok: false, error: 'SAML response: issuer does not match the configured IdP entityID' };
      }
      // This panel only accepts IdP-initiated (unsolicited) responses — it
      // never emits an AuthnRequest, so a response answering SOME OTHER SP's
      // request (InResponseTo present) has no valid flow here.
      if (/\bInResponseTo="/.test(decoded)) {
        return { ok: false, error: 'SAML response carries InResponseTo, but this panel never initiates SAML requests' };
      }
      // Audience restriction: enforced when the operator declared the SP
      // entity id in the provider config (`spEntityId`). An assertion scoped
      // to a different service provider must not sign this panel in.
      if (spEntityId !== null) {
        const audiences = [...assertionBlock.matchAll(/<(?:[A-Za-z0-9]+:)?Audience\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?Audience>/g)]
          .map((m) => m[1]?.trim() ?? '');
        // F852: an assertion with NO <Audience> is scoped to nobody in
        // particular — refuse it too (Web SSO profile §4.1.4.2 requires one).
        if (!audiences.includes(spEntityId)) {
          return { ok: false, error: 'SAML response: assertion Audience does not include this panel’s entity ID' };
        }
      }
      // Destination / Recipient binding: enforced when the operator declared
      // this panel's ACS URL (`spAcsUrl`). A response handed to a DIFFERENT
      // service provider's endpoint — even correctly signed and scoped — must
      // not replay here.
      if (spAcsUrl !== null) {
        const destination = decoded.match(/<(?:[A-Za-z0-9]+:)?Response\b[^>]*\bDestination="([^"]*)"/)?.[1];
        if (destination !== undefined && destination !== spAcsUrl) {
          return { ok: false, error: 'SAML response: Destination is not this panel’s ACS URL' };
        }
        const recipient = assertionBlock.match(/\bRecipient="([^"]*)"/)?.[1];
        // F853: Destination sits on the UNSIGNED wrapper (the signature covers
        // only the assertion), so the signed Recipient is the binding that
        // counts — an absent one is refused, not skipped.
        if (recipient !== spAcsUrl) {
          return { ok: false, error: 'SAML response: SubjectConfirmationData Recipient is not this panel’s ACS URL' };
        }
      }
      // Map the federated identity to a local user. The IdP's
      // `email` attribute is the canonical join key; if the IdP
      // didn't send one we fall back to the NameID, but only when
      // it already looks like an email. Anything else is a
      // misconfiguration we surface, not paper over.
      const lookupEmail = subject.email ?? (subject.nameId.includes('@') ? subject.nameId : null);
      if (!lookupEmail) {
        return { ok: false, error: 'SAML response: no email attribute and NameID is not email-shaped' };
      }
      const user = await findUserByEmail(db, lookupEmail);
      if (!user) {
        return {
          ok: false,
          error: `SAML sign-in denied: no local user matches ${lookupEmail}. Operators must be invited first.`,
        };
      }
      if (user.id !== req.user!.id) return { ok: false, error: 'SSO identity must match the signed-in account' };
      if (user.totpEnabled) return { ok: false, error: SSO_TOTP_REFUSAL };
      const tokens = await issueSessionTokens(db, user, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        method: { amr: 'sso', idp: `sso:${provider.id}` },
      });
      // F544: a minted session is a sign-in — audit it like every other path.
      void audit(db, user.id, 'auth.sso_login', `${provider.name} (${lookupEmail})`, undefined, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return {
        ok: true,
        provider: provider.name,
        subject: { nameId: subject.nameId, email: lookupEmail },
        tokens,
      };
    },
  );
};
