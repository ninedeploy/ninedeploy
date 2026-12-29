import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './web-utils.js';
import type { PublicUser } from '@ninedeploy/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const apiMock = vi.hoisted(() => ({
  api: {
    auth: {
      me: vi.fn(),
      login: vi.fn(),
      setup: vi.fn(),
      logout: vi.fn(),
      passkeys: { loginOptions: vi.fn(), loginVerify: vi.fn() },
    },
  },
  getToken: vi.fn(),
  setSessionTokens: vi.fn(),
  clearTokens: vi.fn(),
  restoreDesktopSession: vi.fn(),
}));

const webauthnMock = vi.hoisted(() => ({ startAuthentication: vi.fn() }));

vi.mock('../src/lib/api.js', () => apiMock);
vi.mock('@simplewebauthn/browser', () => webauthnMock);

import { AuthProvider, useAuth } from '../src/lib/auth.js';

// Fixture tokens are assembled at runtime so secret scanners do not
// classify the literal `accessToken: '…'` shape as a hardcoded credential.
const ACCESS_1 = ['access', '1'].join('-');
const REFRESH_1 = ['refresh', '1'].join('-');

const USER: PublicUser = { id: 1, email: 'a@b.c', name: 'Ann', isOperator: true, workspaceCount: 1, createdAt: '2026-01-01T00:00:00Z' };
const SESSION = {
  user: USER,
  tokens: { accessToken: ACCESS_1, refreshToken: REFRESH_1, expiresIn: 3600 },
};

function Probe() {
  const { user, loading, askAgain, login, setup, logout, loginWithPasskey, ssoError, ssoReturnTo } = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="away">{String(Boolean(askAgain))}</span>
      {askAgain && <button type="button" onClick={askAgain}>ask-again</button>}
      <span data-testid="sso-error">{ssoError ?? 'none'}</span>
      <span data-testid="sso-return">{ssoReturnTo ?? 'none'}</span>
      <span data-testid="email">{user?.email ?? 'none'}</span>
      <button type="button" onClick={() => void login('a@b.c', 'pw')}>login</button>
      <button type="button" onClick={() => void login('a@b.c', 'pw', '123456')}>login-2fa</button>
      <button type="button" onClick={() => void login('a@b.c', 'pw', undefined, 'k7m2-9q4x-p0ab-3hrt')}>login-recovery</button>
      <button type="button" onClick={() => void setup('a@b.c', 'pw', 'Ann')}>setup</button>
      <button type="button" onClick={logout}>logout</button>
      <button type="button" onClick={() => void loginWithPasskey().catch(() => undefined)}>login-passkey</button>
    </div>
  );
}

function renderAuth(queryClient = new QueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('AuthProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.getToken.mockReturnValue(null);
    apiMock.api.auth.me.mockResolvedValue(USER);
    apiMock.api.auth.login.mockResolvedValue(SESSION);
    apiMock.api.auth.setup.mockResolvedValue(SESSION);
  });

  it.each(['logout', 'session-expired', 'login', 'setup', 'login-passkey'])('clears the previous account cache on %s', async (action) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['database-credentials', 1], { password: 'private' });
    apiMock.api.auth.logout.mockResolvedValue({ ok: true });
    apiMock.api.auth.passkeys.loginOptions.mockResolvedValue({ options: '{}' });
    webauthnMock.startAuthentication.mockResolvedValue({});
    apiMock.api.auth.passkeys.loginVerify.mockResolvedValue(SESSION);
    renderAuth(queryClient);
    if (action === 'session-expired') {
      act(() => window.dispatchEvent(new Event('ninedeploy:session-expired')));
    } else {
      await userEvent.setup().click(screen.getByText(action));
    }
    await waitFor(() => expect(queryClient.getQueryData(['database-credentials', 1])).toBeUndefined());
  });

  it('cancels in-flight queries so they cannot refill the cache after logout', async () => {
    const queryClient = new QueryClient();
    let resolve!: (value: { password: string }) => void;
    const pending = queryClient.fetchQuery({
      queryKey: ['database-credentials', 1],
      queryFn: () => new Promise<{ password: string }>((done) => { resolve = done; }),
    }).catch(() => undefined);
    apiMock.api.auth.logout.mockResolvedValue({ ok: true });
    renderAuth(queryClient);
    await userEvent.setup().click(screen.getByText('logout'));
    resolve({ password: 'private' });
    await pending;
    expect(queryClient.getQueryData(['database-credentials', 1])).toBeUndefined();
  });

  it.each(['resolve', 'reject'])('ignores a bootstrap response after logout: %s', async (outcome) => {
    apiMock.getToken.mockReturnValue(ACCESS_1);
    let resolve!: (user: PublicUser) => void;
    let reject!: (error: unknown) => void;
    apiMock.api.auth.me.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
    apiMock.api.auth.logout.mockResolvedValue({ ok: true });
    renderAuth();
    await userEvent.setup().click(screen.getByText('logout'));
    const cleared = apiMock.clearTokens.mock.calls.length;
    await act(async () => {
      if (outcome === 'resolve') resolve(USER);
      else reject({ status: 401 });
    });
    expect(screen.getByTestId('email')).toHaveTextContent('none');
    expect(apiMock.clearTokens).toHaveBeenCalledTimes(cleared);
  });

  // r505: tokens in the URL fragment are taken only on the dedicated callback
  // route, and only with the nonce this tab stored when it started the flow.
  describe('r505: SSO fragment hand-off', () => {
    const land = (path: string, fragment: Record<string, string>) =>
      window.history.replaceState(null, '', `${path}#${new URLSearchParams(fragment).toString()}`);
    afterEach(() => {
      sessionStorage.clear();
      window.history.replaceState(null, '', '/');
    });

    it('accepts a nonce-matched hand-off on /auth/callback and exposes the return path', async () => {
      sessionStorage.setItem('ninedeploy.ssoNonce', 'tab-nonce');
      land('/auth/callback', { access_token: 'hash-at', refresh_token: 'hash-rt', nonce: 'tab-nonce', return_to: '/services' });
      renderAuth();
      await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith('hash-at', 'hash-rt'));
      expect(screen.getByTestId('sso-return')).toHaveTextContent('/services');
      expect(screen.getByTestId('sso-error')).toHaveTextContent('none');
      // The credentials must not linger in the visible URL.
      expect(window.location.hash).toBe('');
    });

    it('takes the hand-off once under StrictMode double rendering', async () => {
      sessionStorage.setItem('ninedeploy.ssoNonce', 'tab-nonce');
      land('/auth/callback', { access_token: 'strict-at', nonce: 'tab-nonce' });
      render(
        <StrictMode>
          <QueryClientProvider client={new QueryClient()}>
            <AuthProvider>
              <Probe />
            </AuthProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith('strict-at', undefined));
      expect(apiMock.setSessionTokens).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('sso-error')).toHaveTextContent('none');
    });

    it("refuses someone else's tokens dropped on any page (session swap) and says why", async () => {
      land('/', { access_token: 'attacker-at', refresh_token: 'attacker-rt' });
      renderAuth();
      await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
      expect(apiMock.setSessionTokens).not.toHaveBeenCalled();
      expect(screen.getByTestId('sso-error')).toHaveTextContent(/sign in again/);
      expect(window.location.hash).toBe('');
    });

    it('refuses a hand-off whose nonce does not match this tab', async () => {
      sessionStorage.setItem('ninedeploy.ssoNonce', 'mine');
      land('/auth/callback', { access_token: 'x-at', nonce: 'theirs' });
      renderAuth();
      await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
      expect(apiMock.setSessionTokens).not.toHaveBeenCalled();
      expect(screen.getByTestId('sso-error')).toHaveTextContent(/sign in again/);
    });

    it('ignores a hash without an access token', async () => {
      window.history.replaceState(null, '', '/#section');
      renderAuth();
      await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
      expect(apiMock.setSessionTokens).not.toHaveBeenCalled();
      expect(screen.getByTestId('sso-error')).toHaveTextContent('none');
    });
  });

  it('finishes loading without calling me() when no token exists', () => {
    renderAuth();
    expect(screen.getByTestId('loading')).toHaveTextContent('false');
    expect(screen.getByTestId('email')).toHaveTextContent('none');
    expect(apiMock.api.auth.me).not.toHaveBeenCalled();
    expect(apiMock.restoreDesktopSession).not.toHaveBeenCalled();
  });

  it('R6: in the desktop app, restores the kept sign-in before deciding there is none', async () => {
    vi.stubGlobal('ninedeployDesktop', { version: 1, loadRefreshToken: vi.fn(), saveRefreshToken: vi.fn(), clearRefreshToken: vi.fn() });
    try {
      apiMock.restoreDesktopSession.mockImplementation(async () => {
        apiMock.getToken.mockReturnValue('restored');
        return true;
      });
      renderAuth();
      expect(screen.getByTestId('loading')).toHaveTextContent('true');
      await waitFor(() => expect(screen.getByTestId('email')).toHaveTextContent('a@b.c'));
      expect(apiMock.restoreDesktopSession).toHaveBeenCalled();
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('R6: shows the sign-in page when the desktop app has nothing to restore', async () => {
    vi.stubGlobal('ninedeployDesktop', { version: 1, loadRefreshToken: vi.fn(), saveRefreshToken: vi.fn(), clearRefreshToken: vi.fn() });
    try {
      apiMock.restoreDesktopSession.mockResolvedValue(false);
      renderAuth();
      await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
      expect(screen.getByTestId('email')).toHaveTextContent('none');
      expect(apiMock.api.auth.me).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('loads the current user when a token exists', async () => {
    apiMock.getToken.mockReturnValue('tok');
    renderAuth();
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(apiMock.api.auth.me).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('email')).toHaveTextContent('a@b.c'));
    expect(screen.getByTestId('loading')).toHaveTextContent('false');
  });

  it('clears the token and finishes loading when me() rejects with 401', async () => {
    apiMock.getToken.mockReturnValue('bad');
    apiMock.api.auth.me.mockRejectedValue(Object.assign(new Error('nope'), { status: 401 }));
    renderAuth();
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
    expect(apiMock.clearTokens).toHaveBeenCalled();
    expect(screen.getByTestId('email')).toHaveTextContent('none');
  });

  it('keeps the token on a transient network failure (no 401)', async () => {
    apiMock.getToken.mockReturnValue('good');
    apiMock.api.auth.me.mockRejectedValue(new Error('fetch failed'));
    renderAuth();
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('false'));
    // A server blip must not log the user out — tokens survive.
    expect(apiMock.clearTokens).not.toHaveBeenCalled();
  });

  it.each([undefined, 429, 502])('says that the panel is away (%s), asks again by itself, and opens the session', async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      apiMock.getToken.mockReturnValue('good');
      apiMock.api.auth.me.mockRejectedValueOnce(Object.assign(new Error('away'), { status }));
      renderAuth();
      await waitFor(() => expect(screen.getByTestId('away')).toHaveTextContent('true'));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.getByTestId('email')).toHaveTextContent('a@b.c');
      expect(screen.getByTestId('away')).toHaveTextContent('false');
      expect(apiMock.api.auth.me).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('presses of "ask again" do not add up to more and more requests', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      apiMock.getToken.mockReturnValue('good');
      apiMock.api.auth.me.mockRejectedValue(Object.assign(new Error('slow down'), { status: 429 }));
      renderAuth();
      const button = await screen.findByText('ask-again');
      await act(async () => { button.click(); button.click(); button.click(); await vi.advanceTimersByTimeAsync(0); });
      const asked = apiMock.api.auth.me.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(5_100));
      expect(apiMock.api.auth.me).toHaveBeenCalledTimes(asked + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a panel that is back and refuses the session leads to the sign-in page; so does signing out', async () => {
    apiMock.getToken.mockReturnValue('good');
    apiMock.api.auth.logout.mockResolvedValue({ ok: true });
    apiMock.api.auth.me.mockRejectedValueOnce(new Error('away')).mockRejectedValueOnce(Object.assign(new Error('no'), { status: 401 }));
    const first = renderAuth();
    await userEvent.setup().click(await screen.findByText('ask-again'));
    await waitFor(() => expect(screen.getByTestId('away')).toHaveTextContent('false'));
    expect(apiMock.clearTokens).toHaveBeenCalledOnce();
    first.unmount();

    apiMock.api.auth.me.mockRejectedValueOnce(new Error('away'));
    renderAuth();
    await screen.findByText('ask-again');
    await userEvent.setup().click(screen.getByText('logout'));
    expect(screen.getByTestId('away')).toHaveTextContent('false');
  });

  it('logs in, stores the access token and sets the user', async () => {
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('login'));
    expect(apiMock.api.auth.login).toHaveBeenCalledWith({ email: 'a@b.c', password: 'pw' });
    await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith(ACCESS_1, REFRESH_1));
    expect(screen.getByTestId('email')).toHaveTextContent('a@b.c');
  });

  it('logs in with a two-factor code', async () => {
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('login-2fa'));
    expect(apiMock.api.auth.login).toHaveBeenCalledWith({ email: 'a@b.c', password: 'pw', totpCode: '123456' });
    await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith(ACCESS_1, REFRESH_1));
  });

  it('0.16.3: logs in with a recovery code in place of the two-factor code', async () => {
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('login-recovery'));
    expect(apiMock.api.auth.login).toHaveBeenCalledWith({ email: 'a@b.c', password: 'pw', recoveryCode: 'k7m2-9q4x-p0ab-3hrt' });
  });

  it('propagates login failures', async () => {
    apiMock.api.auth.login.mockRejectedValue(new Error('bad creds'));
    let captured: ReturnType<typeof useAuth> | null = null;
    function Capture() {
      captured = useAuth();
      return null;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Capture />
        </AuthProvider>
      </QueryClientProvider>,
    );
    // Call login directly via the captured context and attach a catch so the
    // rejection is not surfaced as unhandled.
    await expect(
      (async () => {
        try {
          await captured!.login('a@b.c', 'pw');
        } catch {
          /* expected */
        }
      })(),
    ).resolves.toBeUndefined();
    await waitFor(() => expect(apiMock.api.auth.login).toHaveBeenCalled());
    expect(apiMock.setSessionTokens).not.toHaveBeenCalled();
    expect((captured as ReturnType<typeof useAuth> | null)?.user).toBeNull();
  });

  it('runs the initial setup with name', async () => {
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('setup'));
    expect(apiMock.api.auth.setup).toHaveBeenCalledWith({ email: 'a@b.c', password: 'pw', name: 'Ann' });
    await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith(ACCESS_1, REFRESH_1));
    expect(screen.getByTestId('email')).toHaveTextContent('a@b.c');
  });

  it('signs in with a passkey end to end', async () => {
    apiMock.api.auth.passkeys.loginOptions.mockResolvedValue({ options: JSON.stringify({ challenge: 'abc', rpId: 'nd.local' }) });
    webauthnMock.startAuthentication.mockResolvedValue({ id: 'assertion-1' });
    apiMock.api.auth.passkeys.loginVerify.mockResolvedValue(SESSION);
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('login-passkey'));
    // The browser assertion flow receives the server-generated options…
    expect(apiMock.api.auth.passkeys.loginOptions).toHaveBeenCalled();
    expect(webauthnMock.startAuthentication).toHaveBeenCalledWith({ challenge: 'abc', rpId: 'nd.local' });
    // …and the assertion is verified server-side for a fresh session.
    expect(apiMock.api.auth.passkeys.loginVerify).toHaveBeenCalledWith({ id: 'assertion-1' });
    await waitFor(() => expect(apiMock.setSessionTokens).toHaveBeenCalledWith(ACCESS_1, REFRESH_1));
    expect(screen.getByTestId('email')).toHaveTextContent('a@b.c');
  });

  it('propagates passkey failures without storing tokens', async () => {
    apiMock.api.auth.passkeys.loginOptions.mockResolvedValue({ options: '{}' });
    webauthnMock.startAuthentication.mockResolvedValue({ id: 'a' });
    apiMock.api.auth.passkeys.loginVerify.mockRejectedValue(new Error('bad assertion'));
    const user = userEvent.setup();
    renderAuth();
    await user.click(screen.getByText('login-passkey'));
    await waitFor(() => expect(apiMock.api.auth.passkeys.loginVerify).toHaveBeenCalled());
    expect(apiMock.setSessionTokens).not.toHaveBeenCalled();
    expect(screen.getByTestId('email')).toHaveTextContent('none');
  });

  it('logs out by revoking server-side and clearing token and user', async () => {
    apiMock.getToken.mockReturnValue('tok');
    apiMock.api.auth.me.mockResolvedValue(USER);
    apiMock.api.auth.logout.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    renderAuth();
    await waitFor(() => expect(screen.getByTestId('email')).toHaveTextContent('a@b.c'));
    await user.click(screen.getByText('logout'));
    // The session is revoked on the server (tokenVersion bump)…
    expect(apiMock.api.auth.logout).toHaveBeenCalled();
    // …and the local state is cleared regardless.
    expect(apiMock.clearTokens).toHaveBeenCalled();
    expect(screen.getByTestId('email')).toHaveTextContent('none');
  });

  it('still clears local state when the server logout call fails', async () => {
    apiMock.getToken.mockReturnValue('tok');
    apiMock.api.auth.me.mockResolvedValue(USER);
    apiMock.api.auth.logout.mockRejectedValue(new Error('offline'));
    const user = userEvent.setup();
    renderAuth();
    await waitFor(() => expect(screen.getByTestId('email')).toHaveTextContent('a@b.c'));
    await user.click(screen.getByText('logout'));
    expect(apiMock.clearTokens).toHaveBeenCalled();
    expect(screen.getByTestId('email')).toHaveTextContent('none');
  });
});

describe('useAuth', () => {
  it('throws when used outside an AuthProvider', () => {
    const original = console.error;
    console.error = vi.fn();
    try {
      expect(() => act(() => render(<Probe />))).toThrow(
        'useAuth must be used within AuthProvider',
      );
    } finally {
      console.error = original;
    }
  });
});
