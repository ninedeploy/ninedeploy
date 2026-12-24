import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { AUTH_BUTTON, AuthFrame, Notice } from '../components/AuthFrame.js';
import { Field, Input } from '../components/ui.js';
import { fill, useT } from '../lib/i18n.js';

export function ForgotPassword() {
  const t = useT();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);

  const request = useMutation({
    mutationFn: () => api.auth.forgotPassword(email),
    onSuccess: () => setSent(true),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim()) request.mutate();
  };

  return (
    <AuthFrame title={t('Reset your password')} subtitle={sent ? undefined : t("We'll send a one-time reset link.")}>
      {sent ? (
        <div className="space-y-5">
          <p>
            {fill(t('If an account exists for {email}, a reset link is on its way (valid for 30 minutes).'), { email: <strong className="font-semibold">{email}</strong> })}
          </p>
          <p className="text-sm text-dim">{t('No email channel configured? Ask an admin to generate a reset link for you from the Users page.')}</p>
          <Link to="/login" className={AUTH_BUTTON}>{t('Back to sign in')}</Link>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="space-y-5">
          <Field label={t('Email')}>
            <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" className="h-11" />
          </Field>
          {request.isError && <Notice tone="bad">{request.error instanceof Error ? request.error.message : t('Request failed')}</Notice>}
          <button type="submit" className={AUTH_BUTTON} disabled={request.isPending || !email.trim()}>
            {request.isPending ? t('Please wait…') : t('Send reset link')}
          </button>
          <p className="text-center text-sm"><Link to="/login" className="text-dim hover:text-ink hover:underline">{t('Back to sign in')}</Link></p>
        </form>
      )}
    </AuthFrame>
  );
}
