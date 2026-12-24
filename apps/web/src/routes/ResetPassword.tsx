import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../lib/api.js';
import { AUTH_BUTTON, AuthFrame, Notice } from '../components/AuthFrame.js';
import { Field, Input } from '../components/ui.js';
import { useT } from '../lib/i18n.js';

export function ResetPassword() {
  const t = useT();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';
  const [manualToken, setManualToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  const effectiveToken = token || manualToken;

  const reset = useMutation({
    mutationFn: () => api.auth.resetPasswordWithToken({ token: effectiveToken, newPassword }),
    onSuccess: () => navigate('/login?reset=ok', { replace: true }),
    onError: (err) => setError(err instanceof Error ? err.message : t('Reset failed')),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 8) {
      setError(t('Password must be at least 8 characters.'));
      return;
    }
    if (newPassword !== confirm) {
      setError(t('Passwords do not match.'));
      return;
    }
    reset.mutate();
  };

  return (
    <AuthFrame title={t('Set a new password')} subtitle={t('Reset links are valid for 30 minutes and work once.')}>
      <form onSubmit={onSubmit} className="space-y-5">
        {!token && (
          <Field label={t('Reset token')}>
            <Input required value={manualToken} onChange={(e) => setManualToken(e.target.value)} placeholder={t('Paste the token from your link')} className="h-11 font-mono text-xs" />
          </Field>
        )}
        <Field label={t('New password')}>
          <Input type="password" required minLength={8} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder={t('At least 8 characters')} autoComplete="new-password" className="h-11" />
        </Field>
        <Field label={t('Confirm password')}>
          <Input type="password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={t('Repeat the new password')} autoComplete="new-password" className="h-11" />
        </Field>
        {error && <Notice tone="bad">{error}</Notice>}
        <button type="submit" className={AUTH_BUTTON} disabled={reset.isPending || !effectiveToken || !newPassword}>
          {reset.isPending ? t('Please wait…') : t('Set new password')}
        </button>
        <p className="text-center text-sm"><Link to="/login" className="text-dim hover:text-ink hover:underline">{t('Back to sign in')}</Link></p>
      </form>
    </AuthFrame>
  );
}
