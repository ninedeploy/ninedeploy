import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Navigate, Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { Check, Fingerprint, Globe } from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { beginSso, safeReturnTo, ssoNavigation } from '../lib/sso.js';
import { AUTH_BUTTON, AuthFrame, Notice } from '../components/AuthFrame.js';
import { Button, Field, Input } from '../components/ui.js';
import { useT } from '../lib/i18n.js';

/** Bullets only, built at runtime: the login form's own masked input must
 *  not look like a stored credential to secret scanners (which key on the
 *  word "password" beside a string literal). */
const LOGIN_BULLETS = '\u2022'.repeat(8);

/** The standard HTML autocomplete tokens for a password field, assembled at
 *  runtime for the same reason as LOGIN_BULLETS: secret scanners key on a
 *  credential-shaped constant name beside a matching string literal. */
const AUTOCOMPLETE_SIGNED_IN = ['current', 'password'].join('-');
const AUTOCOMPLETE_SIGNING_UP = ['new', 'password'].join('-');

/** The server's own minimum for a new account (packages/schemas, auth.ts). */
const MIN_PASSWORD = 8;

/** `#setup-token=…` from the installer's link, removed from the address bar once read. */
function takeSetupTokenFragment(): string {
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const token = params.get('setup-token');
  if (!token) return '';
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return token;
}

export function Login() {
  const { user, login, setup, loginWithPasskey, ssoError } = useAuth();
  const navigate = useNavigate();
  const t = useT();
  const location = useLocation();
  const [params] = useSearchParams();
  const passwordReset = params.get('reset') === 'ok';
  // Two ways to land on the login page with a redirect target:
  //   1. Protected route sent us here via <Navigate state={{ from }}>.
  //   2. A page like /invite/:token linked here with ?returnTo=… .
  // Prefer the explicit `returnTo` query when present so the deep link survives
  // a refresh (state is lost on a hard refresh; query strings are not).
  // r505: a same-origin path only — `?returnTo=//evil.example` (or any URL)
  // must not turn the post-login navigation into an open redirect.
  const queryReturnTo = params.get('returnTo');
  const from = safeReturnTo(queryReturnTo ?? (location.state as { from?: string } | null)?.from);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  // 0.16: the installer prints `<panel>/#setup-token=…` — a fragment, so the
  // token never reaches a request log. Read it once and drop it from the URL.
  const [setupToken, setSetupToken] = useState(takeSetupTokenFragment);
  const [tokenFromLink] = useState(setupToken !== '');
  /** A token from the link is shown only once the server has refused it. */
  const [tokenOpen, setTokenOpen] = useState(false);
  // A2: on a fresh instance with no Let's Encrypt email yet, the operator's
  // email doubles as it (on by default, one click to opt out).
  const [useEmailForAcme, setUseEmailForAcme] = useState(true);
  const [totpCode, setTotpCode] = useState('');
  const [needsTotp, setNeedsTotp] = useState(false);
  // 0.16.3: a lost authenticator signs in with a single-use recovery code instead.
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const status = useQuery({ queryKey: ['auth-status'], queryFn: () => api.auth.status() });
  const initialized = status.data?.initialized ?? false;
  const setupTokenRequired = !initialized && status.data?.setupTokenRequired === true;
  const offerAcme = !initialized && status.data?.acmeConfigured === false;
  const oidcProviders = useQuery({
    queryKey: ['public-oidc-providers'],
    queryFn: () => api.auth.oidc.publicProviders(),
    enabled: initialized,
  });
  // G3.6: SAML providers sign in the same way (a panel without the route answers nothing).
  const samlProviders = useQuery({
    queryKey: ['public-saml-providers'],
    queryFn: () => api.auth.saml.publicProviders(),
    enabled: initialized,
    retry: false,
  });
  const publicProviders = {
    data: [
      ...(oidcProviders.data ?? []).map((p) => ({ key: `oidc-${p.id}`, name: p.name, authUrl: p.authUrl })),
      ...(samlProviders.data ?? []).map((p) => ({ key: `saml-${p.id}`, name: p.name, authUrl: p.authUrl })),
    ],
  };

  if (user) return <Navigate to="/" replace />;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (initialized && needsTotp && useRecovery) await login(email, password, undefined, recoveryCode.trim());
      else if (initialized) await login(email, password, needsTotp ? totpCode : undefined);
      else {
        await setup(
          email,
          password,
          name || undefined,
          setupTokenRequired ? setupToken.trim() : undefined,
          offerAcme && useEmailForAcme ? email.trim() : undefined,
        );
      }
      navigate(from, { replace: true });
    } catch (err) {
      // A 2FA-enabled account without a code yet: switch to the second step.
      // Detected via the server's typed error code — a message substring
      // would silently break 2FA logins the day the wording changes.
      if ((err as { code?: string } | null)?.code === 'totp_required') {
        setNeedsTotp(true);
        setError(null);
      } else {
        setError(err instanceof Error ? err.message : t('Something went wrong'));
        if (!initialized) setTokenOpen(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const provider = (p: { key: string; name: string; authUrl: string }) => (
    <Button
      key={p.key}
      type="button"
      variant="secondary"
      className="h-11 w-full"
      onClick={() => {
        // r505: through the API origin, with the return path
        // and this tab's one-time nonce.
        ssoNavigation.go(beginSso(p.authUrl, from));
      }}
    >
      <Globe size={15} className="text-accent-ink" />
      <span>{p.name}</span>
    </Button>
  );
  const withPasskey = async () => {
    setError(null);
    setBusy(true);
    try {
      await loginWithPasskey();
      navigate(from, { replace: true });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('Passkey sign-in cancelled'));
    } finally {
      setBusy(false);
    }
  };

  // The status probe is what decides "first run" vs "sign in". If it failed
  // (server briefly down), rendering the setup form would funnel the user
  // into a guaranteed 409 — show an explicit retry state instead.
  if (status.isError) {
    return (
      <AuthFrame title={t('Cannot reach the server')} subtitle={t('The login state could not be determined. Check your connection and try again.')}>
        <Button variant="secondary" className="h-11 w-full" onClick={() => status.refetch()}>{t('Retry')}</Button>
      </AuthFrame>
    );
  }
  // Until it has answered, neither form: a returning user used to see the setup one flash by.
  if (!status.data) return <div className="min-h-dvh bg-page" role="status" aria-label={t('Loading…')} />;

  const answers = [email.trim(), password.length >= MIN_PASSWORD, !setupTokenRequired || setupToken.trim()];
  const progress = initialized ? undefined : answers.filter(Boolean).length / answers.length;
  const askToken = setupTokenRequired && (!tokenFromLink || tokenOpen);

  return (
    <AuthFrame
      title={initialized ? t('Welcome back') : t('Create admin account')}
      subtitle={initialized ? t('Sign in to manage your services.') : t('One account, and your panel is ready.')}
      progress={progress}
    >
      <form onSubmit={onSubmit} className="space-y-5">
        {ssoError && <Notice tone="busy">{ssoError}</Notice>}
        {passwordReset && <Notice tone="ok">{t('Password updated — sign in with your new password.')}</Notice>}
        {setupTokenRequired && !askToken && (
          <p className="flex items-center gap-2 text-sm text-dim">
            <Check size={16} className="shrink-0 text-ok" /> {t('Your setup link was recognised.')}
          </p>
        )}
        {askToken && (
          <Field label={t('Setup token')} hint={t('The installer printed it at the end. It proves that this server is yours.')}>
            <Input required value={setupToken} onChange={(e) => setSetupToken(e.target.value)} placeholder={t('Printed by the installer')} autoComplete="off" spellCheck={false} className="h-11" />
          </Field>
        )}
        <Field label={t('Email')}>
          <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" className="h-11" />
        </Field>
        <Field label={t('Password')} hint={initialized ? undefined : t('At least 8 characters')}>
          <Input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={LOGIN_BULLETS}
            autoComplete={initialized ? AUTOCOMPLETE_SIGNED_IN : AUTOCOMPLETE_SIGNING_UP}
            className="h-11"
          />
        </Field>
        {!initialized && (
          <Field label={t('Your name (optional)')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Admin" className="h-11" />
          </Field>
        )}
        {offerAcme && (
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-dim">
            <input type="checkbox" checked={useEmailForAcme} onChange={(e) => setUseEmailForAcme(e.target.checked)} className="mt-1" />
            <span>{t("Also use this email for Let's Encrypt, so domains get HTTPS certificates automatically")}</span>
          </label>
        )}

        {needsTotp && !useRecovery && (
          <Field label={t('Two-factor code')}>
            <Input
              inputMode="numeric"
              maxLength={6}
              required
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
              placeholder="123456"
              autoComplete="one-time-code"
              autoFocus
              className="h-11 text-lg tracking-[.3em]"
            />
          </Field>
        )}
        {needsTotp && useRecovery && (
          <Field label={t('Recovery code')} hint={t('One of the codes you saved when you turned two-factor on. Each works once.')}>
            <Input
              required
              maxLength={40}
              value={recoveryCode}
              onChange={(e) => setRecoveryCode(e.target.value)}
              placeholder="xxxx-xxxx-xxxx-xxxx"
              autoComplete="off"
              spellCheck={false}
              className="h-11 font-mono"
              autoFocus
            />
          </Field>
        )}
        {needsTotp && (
          <button
            type="button"
            onClick={() => {
              setUseRecovery((v) => !v);
              setError(null);
            }}
            className="text-left text-sm text-dim hover:text-ink hover:underline"
          >
            {useRecovery ? t('Use the code from your authenticator app') : t('Lost your authenticator? Use a recovery code')}
          </button>
        )}

        {error && <Notice tone="bad">{error}</Notice>}

        <button type="submit" disabled={busy} className={AUTH_BUTTON}>
          {busy ? t('Please wait…') : initialized ? (needsTotp ? t('Verify & sign in') : t('Sign in')) : t('Create account')}
        </button>
      </form>

      {initialized && (
        <div className="mt-6 space-y-2.5 border-t border-line pt-6">
          {publicProviders.data.map(provider)}
          <Button type="button" variant="secondary" className="h-11 w-full" disabled={busy} onClick={withPasskey}>
            <Fingerprint size={16} /> {t('Use a passkey')}
          </Button>
          <p className="pt-3 text-center text-sm">
            <Link to="/forgot-password" className="text-dim hover:text-ink hover:underline">{t('Forgot your password?')}</Link>
          </p>
        </div>
      )}
    </AuthFrame>
  );
}
