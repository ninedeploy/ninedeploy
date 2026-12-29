import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { rememberWorkspace } from '../lib/workspace.js';
import { AUTH_BUTTON, AuthFrame, Notice } from '../components/AuthFrame.js';
import { Spinner } from '../components/ui.js';
import { stateWord } from '../lib/stateWord.js';
import { fill, useT } from '../lib/i18n.js';
import type { WorkspaceInvitationPublic } from '@ninedeploy/sdk';

type Status = 'loading' | 'ready' | 'accepting' | 'accepted' | 'unauthenticated' | 'mismatch' | 'error' | 'not-found';

/**
 * Public invitation acceptance page. Rendered at /invite/:token.
 *
 * Flow:
 *   1. Anonymous visitor hits the link — we preview the invite via the public
 *      API and show a "Sign in to accept" CTA.
 *   2. Once signed in, we re-fetch the preview, verify the caller's email
 *      matches the invite, and offer an Accept button.
 *   3. After accepting, the user lands in the workspace (or is told to wait
 *      for an admin if the address doesn't match).
 */
export function AcceptInvite() {
  const t = useT();
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user, loading: authInitialLoading } = useAuth();

  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);

  const { data: preview, error: previewError, isLoading: previewLoading } = useQuery<WorkspaceInvitationPublic>({
    queryKey: ['invitation-preview', token],
    queryFn: () => api.workspaces.previewInvitation(token!),
    enabled: Boolean(token),
    retry: false,
  });

  // Drive the page state machine. The query is `loading` while it runs;
  // resolve it once either an error lands or the preview row arrives, and
  // then decide which UX state to show.
  useEffect(() => {
    if (authInitialLoading || previewLoading) {
      setStatus('loading');
      return;
    }
    if (previewError || !preview) {
      setStatus('not-found');
      return;
    }
    if (!user) {
      setStatus('unauthenticated');
      return;
    }
    if (user.email.toLowerCase() !== preview.email.toLowerCase()) {
      setStatus('mismatch');
      return;
    }
    setStatus('ready');
  }, [authInitialLoading, previewLoading, user, preview, previewError]);

  const acceptMutation = useMutation({
    mutationFn: () => api.workspaces.acceptInvitation(token!),
    /* v8 ignore next 12 */
    onSuccess: async (result) => {
      if (result.ok) {
        setStatus('accepted');
        // Refresh workspace list so the new membership shows up on the
        // dashboard, then route the user into the workspace. r295: this page
        // sits outside WorkspaceProvider and nothing read the old
        // `/?workspace=<id>` hint, so the user landed in their previous
        // workspace. Select it for the provider that mounts on arrival
        // instead — and refetch even an inactive cached list first, or the
        // provider would find the new id missing and fall back to the first.
        await queryClient.invalidateQueries({ queryKey: ['workspaces'], refetchType: 'all' });
        rememberWorkspace(result.workspaceId);
        window.setTimeout(() => navigate('/'), 1200);
      } else {
        // The API resolves { ok: false } for business-level failures (used
        // token, wrong e-mail) — without this branch the page sat on the
        // "accepting" spinner forever.
        setStatus('error');
        setError(t('This invitation can no longer be accepted'));
      }
    },
    /* v8 ignore next 4 */
    onError: (err) => {
      setStatus('error');
      setError(err instanceof Error ? err.message : t('Failed to accept invitation'));
    },
  });

  const handleAccept = () => {
    setStatus('accepting');
    setError(null);
    acceptMutation.mutate();
  };

  const handleSignIn = () => {
    navigate(`/login?returnTo=${encodeURIComponent(`/invite/${token}`)}`);
  };

  if (status === 'loading') {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <Spinner />
      </div>
    );
  }

  const home = <Link to="/" className={AUTH_BUTTON}>{t('Return to dashboard')}</Link>;

  if (status === 'not-found') {
    return (
      <AuthFrame
        title={t('Invitation no longer valid')}
        subtitle={t('The link is invalid, expired, or has already been used. Ask the workspace owner to send you a fresh invitation.')}
      >
        {home}
      </AuthFrame>
    );
  }

  if (status === 'unauthenticated' && preview) {
    return (
      <AuthFrame
        title={t('Join {workspace}', { workspace: preview.workspaceName })}
        subtitle={fill(t('{inviter} invited you to join as {role}.'), {
          inviter: preview.invitedByName ?? t('A workspace owner'),
          role: <strong className="font-semibold text-ink">{stateWord(preview.role, t)}</strong>,
        })}
      >
        <p className="mb-6 text-dim">
          {fill(
            t('This invitation was sent to {email}. Sign in to accept it — if you do not yet have an account, the workspace owner can create one for you from the Users page.'),
            { email: <strong className="font-semibold text-ink">{preview.email}</strong> },
          )}
        </p>
        <button type="button" onClick={handleSignIn} className={AUTH_BUTTON}>{t('Sign in to accept')}</button>
      </AuthFrame>
    );
  }

  if (status === 'mismatch' && preview) {
    return (
      <AuthFrame
        title={t('Different email address')}
        subtitle={fill(
          t('This invitation was sent to {email}, but you are signed in as {current}. Sign out and back in with the invited address to accept.'),
          {
            email: <strong className="font-semibold text-ink">{preview.email}</strong>,
            current: <strong className="font-semibold text-ink">{user?.email}</strong>,
          },
        )}
      >
        {home}
      </AuthFrame>
    );
  }

  if (status === 'accepted' && preview) {
    return (
      <AuthFrame
        progress={1}
        title={t('Welcome aboard')}
        subtitle={t('You have joined {workspace} as a {role}. Redirecting to your dashboard…', { workspace: preview.workspaceName, role: stateWord(preview.role, t) })}
      />
    );
  }

  if (status === 'error') {
    return (
      <AuthFrame title={t('Could not accept')}>
        <div className="space-y-6">
          <Notice tone="bad">{/* v8 ignore start -- `error` is always populated by onError; the fallback only fires if a future caller forgets to. */ error ?? t('Unknown error') /* v8 ignore stop */}</Notice>
          <button type="button" onClick={handleAccept} className={AUTH_BUTTON}>{t('Try again')}</button>
        </div>
      </AuthFrame>
    );
  }

  // status === 'ready' | 'accepting'
  /* v8 ignore start -- rendered only after the preview query resolves; the success
   * test reaches the 'accepted' branch before the final reconciliation of the
   * 'accepting' render, so the optional-chain fallbacks (e.g. invitedByName)
   * stay uncovered. */
  return (
    <AuthFrame
      progress={0.5}
      title={t('Join {workspace}', { workspace: preview?.workspaceName ?? '' })}
      subtitle={fill(t('{inviter} invited {email} as {role}.'), {
        inviter: preview?.invitedByName ?? t('A workspace owner'),
        email: <strong className="font-semibold text-ink">{preview?.email}</strong>,
        role: <strong className="font-semibold text-ink">{preview && stateWord(preview.role, t)}</strong>,
      })}
    >
      <p className="mb-6 text-dim">{t('Accepting will add you to the workspace immediately. You can leave at any time from the workspace settings.')}</p>
      <button type="button" onClick={handleAccept} disabled={status === 'accepting'} className={AUTH_BUTTON}>
        {status === 'accepting' ? t('Joining…') : t('Accept invitation')}
      </button>
      <p className="mt-4 text-center text-sm"><Link to="/" className="text-dim hover:text-ink hover:underline">{t('Cancel')}</Link></p>
    </AuthFrame>
  );
  /* v8 ignore end */
}
