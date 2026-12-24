import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useT } from '../lib/i18n.js';
import { PasskeyCard, TwoFactorCard } from '../routes/settings/AccountSection.js';
import { AUTH_BUTTON, AuthFrame } from './AuthFrame.js';
import { Button } from './ui.js';

/**
 * G1.4: a workspace the user belongs to requires 2FA and this session did not
 * sign in with a second factor. The server answers only the enrolment routes,
 * so the app shows this screen instead of the layout: the setup cards for an
 * account with no second factor yet, otherwise a prompt to sign in again with
 * it. A panel without the route (404) or a failed read lets the app through.
 */
export function TwoFactorGate({ children }: { children: ReactNode }) {
  const t = useT();
  const { logout } = useAuth();
  const q = useQuery({
    queryKey: ['2fa-requirement'],
    queryFn: () => api.auth.twoFactor.requirement(),
    retry: false,
    staleTime: 60_000,
  });
  // Once the setup cards were shown they stay, so the recovery codes shown
  // right after enabling 2FA are not unmounted by the refetch it triggers.
  const [setupShown, setSetupShown] = useState(false);
  useEffect(() => {
    if (q.data?.required && !q.data.enrolled) setSetupShown(true);
  }, [q.data]);
  const held = !!q.data && q.data.required && !q.data.verified;
  if (!held) return <>{children}</>;
  const { enrolled, workspaces } = q.data!;

  const names = workspaces.map((w) => w.name).join(', ');
  const setup = !enrolled || setupShown;

  return (
    <AuthFrame
      wide={setup}
      title={t('Two-factor authentication required')}
      subtitle={enrolled
        ? t('{workspaces} requires every member to sign in with an authenticator code or a passkey. Sign out, then sign in again with it.', { workspaces: names })
        : t('{workspaces} requires two-factor authentication of every member. Set up an authenticator app or a passkey, then sign out and sign in again with it.', { workspaces: names })}
    >
      {setup && (
        <>
          <TwoFactorCard />
          <PasskeyCard />
        </>
      )}
      {/* Nothing to do here but sign in again once a second factor exists; before that, the cards come first. */}
      {enrolled
        ? <button type="button" onClick={logout} className={AUTH_BUTTON}>{t('Sign out')}</button>
        : <Button variant="secondary" className="h-11 w-full" onClick={logout}>{t('Sign out')}</Button>}
    </AuthFrame>
  );
}
