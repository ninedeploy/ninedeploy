import { type ReactNode, createContext, useContext, useEffect, useRef, useState } from 'react';
import type { PublicUser } from '@ninedeploy/sdk';
import { useQueryClient } from '@tanstack/react-query';
import { api, clearTokens, getToken, restoreDesktopSession, setSessionTokens } from './api.js';
import { desktopBridge } from './desktop.js';
import { clearSsoFragmentResult, takeSsoFragment, type SsoFragmentResult } from './sso.js';

/** How often the panel is asked again while it does not say who is signed in. */
const ASK_AGAIN_MS = 5_000;

interface AuthContextValue {
  user: PublicUser | null;
  loading: boolean;
  /**
   * Set while this browser holds a session that the panel could not check: it is restarting,
   * updating, or refusing requests for a moment. Asks again now; it also asks by itself.
   */
  askAgain?: (() => void) | null;
  /** `recoveryCode` (0.16.3) stands in for `totpCode` when the authenticator is lost. */
  login: (email: string, password: string, totpCode?: string, recoveryCode?: string) => Promise<void>;
  /**
   * `setupToken` (0.16): the installer's one-time token, when the instance requires one.
   * `acmeEmail` (A2): also the Let's Encrypt email, when none is configured yet.
   */
  setup: (email: string, password: string, name?: string, setupToken?: string, acmeEmail?: string) => Promise<void>;
  /** Passwordless sign-in with a registered passkey (WebAuthn). */
  loginWithPasskey: () => Promise<void>;
  logout: () => void;
  /** r505: why SSO tokens in the URL were refused (shown on the login page). */
  ssoError: string | null;
  /** r505: where an accepted SSO sign-in should land (the callback route reads it). */
  ssoReturnTo: string | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const sessionRevision = useRef(0);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [askAgain, setAskAgain] = useState<(() => void) | null>(null);
  // r505: SSO tokens arrive in the URL fragment. They are taken during the
  // FIRST render — before any child route can navigate and drop the hash —
  // and only on the callback route with this tab's nonce (see lib/sso.ts).
  // Any other `#access_token=` (a link built by someone else, or a flow a
  // pre-update page started) is stripped and refused.
  const [sso] = useState<SsoFragmentResult>(takeSsoFragment);

  useEffect(() => {
    const revision = sessionRevision.current;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (sso.kind === 'accepted') queryClient.clear();
    clearSsoFragmentResult();

    const loadUser = () => {
      clearTimeout(timer);
      if (!getToken()) {
        setLoading(false);
        return;
      }
      api.auth
        .me()
        .then((currentUser) => {
          if (!active || revision !== sessionRevision.current) return;
          setUser(currentUser);
          setAskAgain(null);
        })
        .catch((err: unknown) => {
          if (!active || revision !== sessionRevision.current) return;
          // Only an explicit 401 means the credential is dead. A network blip
          // (fetch failed, 502 from a restarting proxy) must NOT wipe the
          // stored tokens — that logged the user out because the server blinked.
          const status = (err as { status?: number } | null)?.status;
          if (status === 401 || status === 403) {
            clearTokens();
            setAskAgain(null);
            return;
          }
          // Nor may it look like one: the sign-in page would say that the session is gone.
          // Two presses of "Try now" are two answers; one timer is enough.
          clearTimeout(timer);
          setAskAgain(() => loadUser);
          timer = setTimeout(loadUser, ASK_AGAIN_MS);
        })
        .finally(() => { if (active) setLoading(false); });
    };
    // R6: a desktop window starts without a tab session, but the desktop app
    // may hold a sign-in from an earlier window.
    if (!getToken() && desktopBridge()) {
      void restoreDesktopSession().then(() => {
        if (!active) return;
        if (revision === sessionRevision.current) loadUser();
        else setLoading(false);
      });
    } else {
      loadUser();
    }
    return () => { active = false; clearTimeout(timer); };
  }, [queryClient, sso]);

  useEffect(() => {
    // The API layer fires this when a token refresh is rejected (revoked or
    // expired refresh token). Dropping `user` sends every RequireAuth route
    // back to /login instead of leaving the SPA "logged in" but broken.
    const onSessionExpired = () => {
      sessionRevision.current++;
      queryClient.clear();
      setAskAgain(null);
      setUser(null);
    };
    window.addEventListener('ninedeploy:session-expired', onSessionExpired);
    return () => window.removeEventListener('ninedeploy:session-expired', onSessionExpired);
  }, [queryClient]);

  const value: AuthContextValue = {
    user,
    loading,
    askAgain,
    ssoError: sso.kind === 'refused' ? sso.message : null,
    ssoReturnTo: sso.kind === 'accepted' ? sso.returnTo : null,
    login: async (email, password, totpCode, recoveryCode) => {
      const session = await api.auth.login(
        totpCode ? { email, password, totpCode } : recoveryCode ? { email, password, recoveryCode } : { email, password },
      );
      sessionRevision.current++;
      queryClient.clear();
      setSessionTokens(session.tokens.accessToken, session.tokens.refreshToken);
      setUser(session.user);
    },
    setup: async (email, password, name, setupToken, acmeEmail) => {
      const session = await api.auth.setup({ email, password, name, ...(setupToken ? { setupToken } : {}), ...(acmeEmail ? { acmeEmail } : {}) });
      sessionRevision.current++;
      queryClient.clear();
      setSessionTokens(session.tokens.accessToken, session.tokens.refreshToken);
      setUser(session.user);
    },
    loginWithPasskey: async () => {
      const { startAuthentication } = await import('@simplewebauthn/browser');
      const { options } = await api.auth.passkeys.loginOptions();
      const assertion = await startAuthentication(JSON.parse(options) as Parameters<typeof startAuthentication>[0]);
      const session = await api.auth.passkeys.loginVerify(assertion);
      sessionRevision.current++;
      queryClient.clear();
      setSessionTokens(session.tokens.accessToken, session.tokens.refreshToken);
      setUser(session.user);
    },
    logout: () => {
      sessionRevision.current++;
      // Revoke the session server-side (bumps tokenVersion so outstanding
      // access/refresh tokens die), then clear the local state. Best-effort:
      // local cleanup must happen even if the API call fails (e.g. offline).
      void api.auth.logout().catch(() => undefined);
      clearTokens();
      queryClient.clear();
      setAskAgain(null);
      setUser(null);
    },
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
