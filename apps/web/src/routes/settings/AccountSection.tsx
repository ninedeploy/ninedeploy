import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Fingerprint, KeyRound, MonitorSmartphone, QrCode, Smartphone } from 'lucide-react';
import { api, setSessionTokens } from '../../lib/api.js';
import { useToast } from '../../components/Toast.js';
import { QrCode as QrCodeImage } from '../../components/QrCode.js';
import { Button, Card, CardBody, Skeleton } from '../../components/ui.js';
import { downloadBlob, formatDateTime, useCopy } from '../../lib/format.js';
import { fill, useT } from '../../lib/i18n.js';

/** Account: self-service password change + two-factor authentication. */
export function AccountSection() {
  const t = useT();
  const { toast } = useToast();
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNext, setPwNext] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  // r603: passkeys survive a password change — say so, and point at them.
  const [passkeysLeft, setPasskeysLeft] = useState(0);
  const changePassword = useMutation({
    mutationFn: (input: { currentPassword: string; newPassword: string }) => api.auth.changePassword(input),
    onSuccess: (session) => {
      // The endpoint revoked every other session and returned a fresh pair —
      // persist it so the caller stays logged in.
      setSessionTokens(session.tokens.accessToken, session.tokens.refreshToken);
      setPwCurrent('');
      setPwNext('');
      setPwConfirm('');
      setPasskeysLeft(session.passkeysRemaining ?? 0);
      toast(t('Password changed — other sessions signed out'), 'success');
    },
    onError: () => toast(t('Password change failed'), 'error'),
  });

  const submitPassword = () => {
    if (pwNext !== pwConfirm) {
      toast(t('New passwords do not match'), 'error');
      return;
    }
    if (pwNext.length < 8) {
      toast(t('New password must be at least 8 characters'), 'error');
      return;
    }
    changePassword.mutate({ currentPassword: pwCurrent, newPassword: pwNext });
  };

  return (
    <>
      <Card className="mb-5">
        <CardBody>
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
            <KeyRound size={14} /> {t('Account')}
          </h2>
          <p className="mb-4 text-xs text-slate-500">
            {t('Changing your password signs out every other session of this account.')}
          </p>
          <div className="grid max-w-md gap-3">
            <label className="block">
              <span className="mb-1 block text-xs text-slate-500">{t('Current password')}</span>
              <input
                type="password"
                value={pwCurrent}
                onChange={(e) => setPwCurrent(e.target.value)}
                autoComplete="current-password"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs text-slate-500">{t('New password')}</span>
              <input
                type="password"
                value={pwNext}
                onChange={(e) => setPwNext(e.target.value)}
                autoComplete="new-password"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs text-slate-500">{t('Confirm new password')}</span>
              <input
                type="password"
                value={pwConfirm}
                onChange={(e) => setPwConfirm(e.target.value)}
                autoComplete="new-password"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            <div>
              <Button onClick={submitPassword} disabled={changePassword.isPending || !pwCurrent || !pwNext}>
                {changePassword.isPending ? t('Changing…') : t('Change password')}
              </Button>
            </div>
            {passkeysLeft > 0 && (
              <p
                role="status"
                className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
              >
                {fill(
                  passkeysLeft === 1
                    ? t("You still have {n} passkey — a password change does not remove them, and each one can still sign in. Remove any you don't recognise in {link}.", { n: passkeysLeft })
                    : t("You still have {n} passkeys — a password change does not remove them, and each one can still sign in. Remove any you don't recognise in {link}.", { n: passkeysLeft }),
                  {
                    link: (
                      <a href="#passkeys" className="underline hover:text-amber-200">
                        {t('the passkey list')}
                      </a>
                    ),
                  },
                )}
              </p>
            )}
          </div>
        </CardBody>
      </Card>

      <TwoFactorCard />
      <SsoLinkCard />
      <PasskeyCard />
      <SessionsCard />
    </>
  );
}

function SsoLinkCard() {
  const t = useT();
  const { toast } = useToast();
  const providers = useQuery({
    // r342: same key as Login — SsoSection invalidates this one on save.
    queryKey: ['public-oidc-providers'],
    queryFn: () => api.auth.oidc.publicProviders(),
  });
  const link = useMutation({
    mutationFn: (slug: string) => api.auth.oidc.link(slug),
    onSuccess: ({ authUrl }) => window.location.assign(authUrl),
    onError: (error) => toast(error instanceof Error ? error.message : t('Could not link SSO account'), 'error'),
  });
  // G3.6: SAML identities link the same way.
  const samlProviders = useQuery({ queryKey: ['public-saml-providers'], queryFn: () => api.auth.saml.publicProviders(), retry: false });
  const linkSaml = useMutation({
    mutationFn: (id: number) => api.auth.saml.link(id),
    onSuccess: ({ authUrl }) => window.location.assign(authUrl),
    onError: (error) => toast(error instanceof Error ? error.message : t('Could not link SSO account'), 'error'),
  });

  return (
    <Card className="mb-5">
      <CardBody>
        <h2 className="mb-1 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Single sign-on')}</h2>
        <p className="mb-4 text-xs text-slate-500">
          {t('Link your existing account before signing in with an SSO provider. You will continue to the provider to verify your identity.')}
        </p>
        {providers.isLoading ? <Skeleton className="h-10 w-full" /> : providers.isError ? (
          <p role="alert" className="text-xs text-rose-400">{t('Could not load SSO providers.')}</p>
        ) : !providers.data?.length && !samlProviders.data?.length ? (
          <p className="text-xs text-slate-500">{t('No SSO providers are configured.')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {(providers.data ?? []).map((provider) => (
              <Button key={provider.id} onClick={() => link.mutate(provider.slug)} disabled={link.isPending}>
                {link.isPending && link.variables === provider.slug ? t('Connecting…') : t('Link {name}', { name: provider.name })}
              </Button>
            ))}
            {(samlProviders.data ?? []).map((provider) => (
              <Button key={`saml-${provider.id}`} onClick={() => linkSaml.mutate(provider.id)} disabled={linkSaml.isPending}>
                {linkSaml.isPending && linkSaml.variables === provider.id ? t('Connecting…') : t('Link {name}', { name: provider.name })}
              </Button>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

// ── Passkeys (WebAuthn) ────────────────────────────────────────────────────
export function PasskeyCard() {
  const t = useT();
  const { toast } = useToast();
  const [name, setName] = useState('');
  // r502: registering a passkey needs step-up — the current password, or a
  // sign-in from the last 10 minutes (SSO-only accounts have no password).
  const [stepPassword, setStepPassword] = useState('');
  const queryClient = useQueryClient();

  const passkeys = useQuery({ queryKey: ['passkeys'], queryFn: () => api.auth.passkeys.list() });

  const register = useMutation({
    mutationFn: async () => {
      const { startRegistration } = await import('@simplewebauthn/browser');
      const { options } = await api.auth.passkeys.registerOptions(stepPassword ? { password: stepPassword } : undefined);
      const attestation = await startRegistration(JSON.parse(options) as Parameters<typeof startRegistration>[0]);
      const label = name || 'Passkey';
      return api.auth.passkeys.registerVerify(
        stepPassword ? { name: label, response: attestation, password: stepPassword } : { name: label, response: attestation },
      );
    },
    onSuccess: () => {
      setName('');
      setStepPassword('');
      void queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      // G1.4: a passkey satisfies a workspace's 2FA requirement.
      void queryClient.invalidateQueries({ queryKey: ['2fa-requirement'] });
      toast(t('Passkey added'), 'success');
    },
    onError: (err) => toast(err instanceof Error && err.message ? t('Passkey setup failed: {error}', { error: err.message }) : t('Passkey setup failed or cancelled'), 'error'),
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.auth.passkeys.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      toast(t('Passkey removed'), 'success');
    },
    onError: () => toast(t('Could not remove passkey'), 'error'),
  });

  return (
    <Card id="passkeys" className="mb-5 scroll-mt-4">
      <CardBody>
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
          <Fingerprint size={14} /> {t('Passkeys')}
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          {t("Sign in with biometrics or a security key — no password needed. The relying party is bound to this instance's hostname, so passkeys only work on the URL they were registered on. Adding one asks for your current password; if your account signs in only through SSO, sign in again and add it within 10 minutes.")}
        </p>
        <div className="mb-4 flex max-w-md flex-wrap items-end gap-2">
          <label className="min-w-36 flex-1">
            <span className="mb-1 block text-xs text-slate-500">{t('Label')}</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="MacBook Touch ID"
              className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
          </label>
          <label className="min-w-36 flex-1">
            <span className="mb-1 block text-xs text-slate-500">{t('Your password')}</span>
            <input
              type="password"
              value={stepPassword}
              onChange={(e) => setStepPassword(e.target.value)}
              placeholder={t("Confirm it's you")}
              autoComplete="current-password"
              className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
          </label>
          <Button size="sm" onClick={() => register.mutate()} disabled={register.isPending}>
            {register.isPending ? t('Waiting for authenticator…') : t('Add passkey')}
          </Button>
        </div>
        {passkeys.isLoading ? (
          <Skeleton className="h-10 w-full" />
        ) : !passkeys.data || passkeys.data.length === 0 ? (
          <p className="text-xs text-slate-600">{t('No passkeys registered yet.')}</p>
        ) : (
          <ul className="space-y-1">
            {passkeys.data.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between rounded-lg bg-white/[0.02] px-3 py-2 text-xs ring-1 ring-inset ring-white/5"
              >
                <span className="text-slate-300">{p.name}</span>
                <span className="flex items-center gap-3">
                  {/* r603: created-at only — last use is not recorded for passkeys. */}
                  <span className="text-slate-500">{t('Added {date}', { date: formatDateTime(p.createdAt) })}</span>
                  <button type="button" onClick={() => remove.mutate(p.id)} className="text-rose-400 hover:text-rose-300">
                    {t('Remove')}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

// ── Active sessions ────────────────────────────────────────────────────────
function SessionsCard() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api.auth.sessions.list(),
    refetchInterval: 15000,
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api.auth.sessions.revoke(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      toast(t('Session revoked'), 'success');
    },
    onError: () => toast(t('Could not revoke session'), 'error'),
  });

  return (
    <Card className="mb-5">
      <CardBody>
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
          <MonitorSmartphone size={14} /> {t('Active sessions')}
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          {t('Devices holding a valid refresh token for your account. Revoking signs that device out on its next request.')}
        </p>
        {sessions.isLoading ? (
          <Skeleton className="h-10 w-full" />
        ) : !sessions.data || sessions.data.length === 0 ? (
          <p className="text-xs text-slate-600">{t('No active sessions.')}</p>
        ) : (
          <ul className="space-y-1">
            {sessions.data.map((s) => (
              <li
                key={s.id}
                className="flex items-center justify-between gap-3 rounded-lg bg-white/[0.02] px-3 py-2 text-xs ring-1 ring-inset ring-white/5"
              >
                <span className="min-w-0">
                  <span className="block truncate text-slate-300">
                    {s.current && <span className="mr-2 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">{t('this device')}</span>}
                    {s.ip ?? t('unknown ip')}
                  </span>
                  <span className="block truncate text-slate-600" title={s.userAgent ?? undefined}>
                    {s.userAgent ?? t('unknown client')}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-3">
                  <span className="text-slate-500">{s.lastUsedAt ? formatDateTime(s.lastUsedAt) : formatDateTime(s.createdAt)}</span>
                  {!s.current && (
                    <button type="button" onClick={() => revoke.mutate(s.id)} className="text-rose-400 hover:text-rose-300">
                      {t('Revoke')}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

// ── Two-factor (TOTP) ─────────────────────────────────────────────────────
export function TwoFactorCard() {
  const t = useT();
  const { toast } = useToast();
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string; replacing?: boolean } | null>(null);
  const [code, setCode] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  // r502: the password confirmed at setup is also the step-up proof enable
  // needs; held only until enable succeeds or the setup is abandoned.
  const [stepPassword, setStepPassword] = useState('');
  const [showSetupPassword, setShowSetupPassword] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [showDisable, setShowDisable] = useState(false);
  // 0.16.3: recovery codes are shown once — right after enabling or regenerating.
  const [shownCodes, setShownCodes] = useState<string[] | null>(null);
  const qc = useQueryClient();
  const [turnedOff, setTurnedOff] = useState(false);
  // The same read as the recovery codes'. While it is unknown (an older panel) both ways stay open.
  const isOn = useQuery({ queryKey: ['2fa-recovery'], queryFn: () => api.auth.twoFactor.recoveryCodes.status(), retry: false }).data?.totpEnabled;

  // Replacing the app needs a code of the one in use, or a recovery code. While
  // it is unknown whether 2FA is on, the server's answer brings the field up.
  const [proofAsked, setProofAsked] = useState(false);
  const needsProof = isOn === true || proofAsked;
  const [useRecovery, setUseRecovery] = useState(false);
  const [proof, setProof] = useState('');
  const proofReady = !needsProof || (useRecovery ? proof.trim() !== '' : proof.length === 6);
  const clearProof = () => {
    setProof('');
    setUseRecovery(false);
    setProofAsked(false);
  };
  const doSetup = useMutation({
    mutationFn: () =>
      api.auth.twoFactor.setup({
        password: setupPassword,
        ...(needsProof ? (useRecovery ? { recoveryCode: proof.trim() } : { code: proof }) : {}),
      }),
    onSuccess: (res) => {
      setSetup(res);
      clearProof();
      setCode('');
      setStepPassword(setupPassword);
      setSetupPassword('');
      setShowSetupPassword(false);
      // A panel older than 0.24.5 turns the earlier enrolment off here, with its recovery codes.
      setTurnedOff(isOn === true && res.replacing !== true);
      void qc.invalidateQueries({ queryKey: ['2fa-recovery'] });
      void qc.invalidateQueries({ queryKey: ['2fa-requirement'] });
    },
    onError: (err) => {
      const errCode = (err as { code?: string } | null)?.code;
      if (errCode === 'totp_required') setProofAsked(true);
      else if (errCode === 'totp_invalid') toast(t('That code is wrong or was already used. Wait for the next one.'), 'error');
      else if (errCode === 'recovery_code_invalid') toast(t('That recovery code is wrong or was already used.'), 'error');
      else toast(showSetupPassword ? t('Could not start 2FA setup — check your password') : t('Could not start 2FA setup'), 'error');
    },
  });
  const enable = useMutation({
    mutationFn: () => api.auth.twoFactor.enable(code, stepPassword || undefined),
    onSuccess: (res) => {
      setSetup(null);
      setCode('');
      setStepPassword('');
      setShownCodes(res.recoveryCodes ?? null);
      void qc.invalidateQueries({ queryKey: ['2fa-recovery'] });
      void qc.invalidateQueries({ queryKey: ['2fa-requirement'] });
      toast(t('Two-factor authentication enabled'), 'success');
    },
    onError: (err) => {
      const errCode = (err as { code?: string } | null)?.code;
      if (errCode === 'invalid_password' || errCode === 'reauth_required') {
        toast(err instanceof Error && err.message ? err.message : t('Confirm your password and try again'), 'error');
      } else {
        toast(t('Invalid or expired code'), 'error');
      }
    },
  });
  const disable = useMutation({
    mutationFn: () => api.auth.twoFactor.disable({ password: disablePassword, code: disableCode }),
    onSuccess: () => {
      setShowDisable(false);
      setDisablePassword('');
      setDisableCode('');
      setSetup(null);
      toast(t('Two-factor authentication disabled — you were signed out everywhere'), 'info');
      setTimeout(() => window.location.assign('/login'), 1500);
    },
    onError: () => toast(t('Could not disable 2FA — check your password and code'), 'error'),
  });

  const { copy: copyText } = useCopy();
  const copy = async (value: string) => {
    const ok = await copyText(value);
    if (ok) toast(t('Copied'), 'success');
    else toast(t('Copy failed'), 'error');
  };

  return (
    <Card className="mb-5">
      <CardBody>
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
          <Smartphone size={14} /> {t('Two-factor authentication')}
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          {t('Require a time-based one-time code (TOTP) from an authenticator app in addition to your password.')}
        </p>

        {shownCodes && <RecoveryCodesShown codes={shownCodes} onDone={() => setShownCodes(null)} />}

        {!setup && !showDisable && !showSetupPassword && !shownCodes && <RecoveryCodesStatus onIssued={setShownCodes} />}

        {!setup && !showDisable && !showSetupPassword && (
          <div className="flex gap-2">
            <Button size="sm" variant={isOn ? 'secondary' : 'primary'} onClick={() => setShowSetupPassword(true)} disabled={doSetup.isPending}>
              {doSetup.isPending ? t('Generating…') : isOn ? t('Replace the authenticator app') : t('Set up 2FA')}
            </Button>
            {isOn !== false && (
              <Button size="sm" variant="secondary" onClick={() => setShowDisable(true)}>
                {t('Disable 2FA')}
              </Button>
            )}
          </div>
        )}

        {showSetupPassword && !setup && isOn && (
          <p className="mb-3 max-w-md text-xs text-slate-400">
            {t('The app you use now and your recovery codes keep working until you confirm a code from the new app. Then you get new recovery codes.')}
          </p>
        )}
        {showSetupPassword && !setup && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (setupPassword && proofReady) doSetup.mutate();
            }}
            className="grid max-w-md gap-3 rounded-lg border border-slate-700 bg-white/[0.02] p-4"
          >
            <label>
              <span className="mb-1 block text-xs text-slate-400">{t('Confirm your current password')}</span>
              <input
                type="password"
                value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)}
                placeholder={t('Password')}
                autoComplete="current-password"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            {needsProof && (
              <div>
                <label>
                  <span className="mb-1 block text-xs text-slate-400">{useRecovery ? t('Recovery code') : t('Code from the app you use now')}</span>
                  <input
                    key={useRecovery ? 'recovery' : 'code'}
                    value={proof}
                    onChange={(e) => setProof(useRecovery ? e.target.value : e.target.value.replace(/\D/g, '').slice(0, 6))}
                    inputMode={useRecovery ? 'text' : 'numeric'}
                    maxLength={useRecovery ? 40 : undefined}
                    placeholder={useRecovery ? 'xxxx-xxxx-xxxx-xxxx' : '123456'}
                    autoComplete={useRecovery ? 'off' : 'one-time-code'}
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 font-mono text-sm outline-none focus:border-indigo-500"
                  />
                </label>
                {useRecovery && <p className="mt-1 text-xs text-slate-500">{t('It is used up here, even if you do not finish.')}</p>}
                <button
                  type="button"
                  onClick={() => {
                    setUseRecovery((v) => !v);
                    setProof('');
                  }}
                  className="mt-1.5 text-left text-xs text-slate-400 hover:text-slate-200 hover:underline"
                >
                  {useRecovery ? t('Use the code from your authenticator app') : t('Lost your authenticator? Use a recovery code')}
                </button>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" disabled={!setupPassword || !proofReady || doSetup.isPending}>
                {doSetup.isPending ? t('Generating…') : t('Continue')}
              </Button>
              <button
                type="button"
                onClick={() => {
                  setShowSetupPassword(false);
                  setSetupPassword('');
                  clearProof();
                }}
                className="text-xs text-slate-400 hover:underline"
              >
                {t('Cancel')}
              </button>
            </div>
          </form>
        )}

        {setup && (
          <div className="max-w-md space-y-4 rounded-2xl border border-amber-500/30 bg-amber-500/[0.04] p-5">
            {setup.replacing && (
              <p className="text-xs text-slate-400">{t('Your old app still works. It stops once you confirm a code from the new one.')}</p>
            )}
            {turnedOff && (
              <p role="alert" className="text-xs font-medium text-amber-300">{t('Two-factor sign-in is off now. Finish this step to turn it on again.')}</p>
            )}
            <div>
              <p className="text-sm font-semibold text-amber-200 flex items-center gap-1.5">
                <QrCode size={16} /> {t('Scan QR Code with Authenticator')}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {t('Scan this QR code with Google Authenticator, 1Password, Bitwarden, or Aegis.')}
              </p>
            </div>

            {/* Visual QR Code Box. `components/QrCode` owns the rendering —
                this card used to carry a second, hand-rolled copy of the same
                `QRCode.toDataURL` effect while the shared component sat unused
                (and hi-DPI: it renders at 2× the CSS size). */}
            <div className="flex justify-center py-2">
              <QrCodeImage value={setup.otpauthUri} size={176} alt={t('Two-factor authentication QR code')} />
            </div>

            <div className="space-y-2 pt-1">
              <div className="text-[11px] font-medium text-slate-400">{t('Manual Entry Secret Key:')}</div>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-lg bg-black/50 px-2.5 py-2 font-mono text-xs text-amber-200 border border-white/5">
                  {setup.secret}
                </code>
                <Button size="sm" variant="secondary" onClick={() => copy(setup.secret)} className="shrink-0 text-xs">
                  {t('Copy')}
                </Button>
              </div>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (code.length === 6) enable.mutate();
              }}
              className="space-y-3 pt-3 border-t border-white/[0.06]"
            >
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-amber-200">
                  {t('Verify with 6-digit Authenticator Code')}
                </span>
                <div className="flex items-center gap-2">
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    inputMode="numeric"
                    placeholder="123456"
                    className="w-36 rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-2 font-mono text-base tracking-widest text-center text-white outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                  />
                  <Button type="submit" size="md" disabled={code.length !== 6 || enable.isPending}>
                    {enable.isPending ? t('Verifying…') : t('Enable 2FA')}
                  </Button>
                </div>
              </label>
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setSetup(null);
                    setStepPassword('');
                  }}
                  className="text-xs text-slate-400 hover:text-slate-200 hover:underline"
                >
                  {t('Cancel setup')}
                </button>
              </div>
            </form>
          </div>
        )}

        {showDisable && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (disablePassword && disableCode.length === 6) disable.mutate();
            }}
            className="grid max-w-md gap-3 rounded-lg border border-rose-500/30 bg-rose-500/[0.05] p-4"
          >
            <p className="text-xs text-rose-200">{t('Confirm with your password and a current 2FA code.')}</p>
            <input
              type="password"
              value={disablePassword}
              onChange={(e) => setDisablePassword(e.target.value)}
              placeholder={t('Password')}
              autoComplete="current-password"
              className="rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
            <input
              type="text"
              value={disableCode}
              onChange={(e) => setDisableCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder={t('6-digit code')}
              inputMode="numeric"
              className="w-36 rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 font-mono text-sm outline-none focus:border-indigo-500"
            />
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="danger" disabled={!disablePassword || disableCode.length !== 6 || disable.isPending}>
                {disable.isPending ? t('Disabling…') : t('Disable 2FA')}
              </Button>
              <button type="button" onClick={() => setShowDisable(false)} className="text-xs text-slate-400 hover:underline">
                {t('Cancel')}
              </button>
            </div>
          </form>
        )}
      </CardBody>
    </Card>
  );
}


// ── Two-factor recovery codes (0.16.3) ───────────────────────────────────
/** How many codes are left, a warning at none, and a new set (password + a current code). */
function RecoveryCodesStatus({ onIssued }: { onIssued: (codes: string[]) => void }) {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // An older panel has no such route: the read fails and nothing is shown.
  const status = useQuery({ queryKey: ['2fa-recovery'], queryFn: () => api.auth.twoFactor.recoveryCodes.status(), retry: false });
  const regenerate = useMutation({
    mutationFn: () => api.auth.twoFactor.recoveryCodes.regenerate({ code, password }),
    onSuccess: (res) => {
      setOpen(false);
      setPassword('');
      setCode('');
      onIssued(res.recoveryCodes);
      void qc.invalidateQueries({ queryKey: ['2fa-recovery'] });
    },
    onError: (err: Error) => toast(err.message || t('Could not create new recovery codes'), 'error'),
  });

  if (!status.data?.totpEnabled) return null;
  const { remaining } = status.data;
  return (
    <div className="mb-4 max-w-md rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <span className={remaining === 0 ? 'text-amber-300' : 'text-slate-400'}>
          {remaining === 0
            ? t('No recovery codes. Create a set so a lost phone does not lock you out.')
            : remaining === 1
              ? t('{n} recovery code left.', { n: remaining })
              : t('{n} recovery codes left.', { n: remaining })}
        </span>
        {!open && (
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
            {remaining === 0 ? t('Create recovery codes') : t('New recovery codes')}
          </Button>
        )}
      </div>
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password && code.length === 6) regenerate.mutate();
          }}
          className="mt-3 grid gap-2"
        >
          <p className="text-slate-500">{t('A new set replaces the old one: the codes you saved before stop working.')}</p>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('Password')}
            aria-label={t('Password')}
            autoComplete="current-password"
            className="rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
            placeholder={t('6-digit code')}
            aria-label={t('Authenticator code')}
            inputMode="numeric"
            className="w-36 rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 font-mono text-sm outline-none focus:border-indigo-500"
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={!password || code.length !== 6 || regenerate.isPending}>
              {regenerate.isPending ? t('Creating…') : t('Create new codes')}
            </Button>
            <button type="button" onClick={() => setOpen(false)} className="text-xs text-slate-400 hover:underline">
              {t('Cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** The codes of a new set, shown once, to copy or download. */
function RecoveryCodesShown({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const t = useT();
  const { toast } = useToast();
  const { copy } = useCopy();
  const text = codes.join('\n');
  return (
    <div className="mb-4 max-w-md space-y-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.04] p-5">
      <div>
        <p className="text-sm font-semibold text-emerald-200">{t('Save your recovery codes')}</p>
        <p className="mt-1 text-xs text-slate-400">
          {t('If you lose your authenticator, sign in with one of these instead of a code. Each works once. They are shown only now.')}
        </p>
      </div>
      <ul className="grid grid-cols-2 gap-1.5 font-mono text-xs text-slate-200" aria-label={t('Recovery codes')}>
        {codes.map((c) => (
          <li key={c} className="rounded bg-black/40 px-2 py-1 text-center">
            {c}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => void copy(text).then((ok) => toast(ok ? t('Copied') : t('Copy failed'), ok ? 'success' : 'error'))}>
          {t('Copy')}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => downloadBlob(`${text}\n`, 'ninedeploy-recovery-codes.txt', 'text/plain')}>
          {t('Download')}
        </Button>
        <Button size="sm" onClick={onDone}>
          {t('I saved them')}
        </Button>
      </div>
    </div>
  );
}
