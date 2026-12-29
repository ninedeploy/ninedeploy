import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Bell, Check, ChevronDown, ChevronUp, GitBranch, Globe, HardDrive, Link2, Lock, type LucideIcon, Rocket, Server, X,
} from 'lucide-react';
import { Link } from 'react-router';
import type { OnboardingStepId } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { useOpenDeploy } from '../lib/deployLauncher.js';
import { msg, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { useToast } from './Toast.js';
import { cn } from './ui.js';

interface StepCopy {
  title: string;
  hint: string;
  cta: string;
  icon: LucideIcon;
  /** A route, or 'deploy' to open the Deploy Wizard. */
  to: string | 'deploy';
}

const STEPS: Record<OnboardingStepId, StepCopy> = {
  auto_url: {
    title: msg('Give services a URL'),
    hint: msg('Free sslip.io test URLs or your wildcard domain — no DNS work per app.'),
    cta: msg('Set up'),
    icon: Link2,
    to: '/settings?section=security&open=services',
  },
  git_source: {
    title: msg('Connect your Git provider'),
    hint: msg('GitHub App, GitLab, Gitea or Bitbucket — private repos and push-to-deploy.'),
    cta: msg('Connect'),
    icon: GitBranch,
    to: '/sources',
  },
  first_service: {
    title: msg('Create your first service'),
    hint: msg('From a Git repo, a Docker image, a Compose file or one of 300+ templates.'),
    cta: msg('New service'),
    icon: Rocket,
    to: 'deploy',
  },
  first_deploy: {
    title: msg('See it go live'),
    hint: msg('The first successful build and health check.'),
    cta: msg('Open queue'),
    icon: Server,
    to: '/deploys',
  },
  custom_domain: {
    title: msg('Add your own domain'),
    hint: msg('Point a DNS record here and attach it to a service.'),
    cta: msg('Domains'),
    icon: Globe,
    to: '/domains',
  },
  https: {
    title: msg('Turn on HTTPS'),
    hint: msg("Set a Let's Encrypt email; certificates are issued and renewed automatically."),
    cta: msg('Set email'),
    icon: Lock,
    to: '/settings?section=security&open=address',
  },
  notifications: {
    title: msg('Get notified'),
    hint: msg('Deploy results and alerts in Slack, Discord, Telegram, email and more.'),
    cta: msg('Add channel'),
    icon: Bell,
    to: '/settings?section=notifications',
  },
  backups: {
    title: msg('Back up your data'),
    hint: msg('An S3 destination for database, volume and panel backups.'),
    cta: msg('Add destination'),
    icon: HardDrive,
    to: '/backups',
  },
};

/**
 * 0.16.1 Getting started: the operator's setup checklist on the Dashboard,
 * every step derived server-side (`GET /v1/onboarding`). Hidden once dismissed;
 * collapsed by default once the required steps are done, and always in Compact,
 * where the collapsed list still shows the one step that comes next.
 */
export function GettingStartedCard() {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const openDeploy = useOpenDeploy();
  const { isCompact } = usePanelLayout();
  const q = useQuery({ queryKey: ['onboarding'], queryFn: () => api.onboarding.get(), refetchInterval: 15_000 });
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const dismiss = useMutation({
    mutationFn: (dismissed: boolean) => api.onboarding.setDismissed(dismissed),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['onboarding'] }),
    onError: (err) => toast(t('Could not save the setting'), 'error', err),
  });

  const data = q.data;
  if (!data || data.completed === data.total) return null;
  // Hidden, but never lost: one quiet line brings the checklist back.
  if (data.dismissed) {
    return (
      <button
        type="button"
        onClick={() => dismiss.mutate(false)}
        disabled={dismiss.isPending}
        className="text-xs text-slate-500 transition hover:text-slate-300"
      >
        {t('Setup: {done} of {total} done · Show checklist', { done: data.completed, total: data.total })}
      </button>
    );
  }
  const open = expanded ?? (!data.ready && !isCompact);
  const nextStep = data.steps.find((s) => !s.done && !s.optional) ?? data.steps.find((s) => !s.done);

  const shown = open ? data.steps : isCompact && nextStep ? [nextStep] : [];

  return (
    <section aria-label={t('Getting started')}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-xl font-semibold">{data.ready ? t('Your panel is ready — a few extras left') : t('Set up your panel')}</h2>
          <p className="mt-0.5 text-sm tabular-nums text-dim">{t('{done} of {total}', { done: data.completed, total: data.total })}</p>
        </div>
        <button type="button" onClick={() => setExpanded(!open)} aria-expanded={open} aria-label={open ? t('Collapse checklist') : t('Expand checklist')} className={ICON}>
          {open ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
        </button>
        <button
          type="button"
          onClick={() => dismiss.mutate(true)}
          disabled={dismiss.isPending}
          aria-label={t('Hide the checklist')}
          title={t('Hide the checklist (a link on the Dashboard brings it back)')}
          className={ICON}
        >
          <X size={17} />
        </button>
      </div>
      {/* One mark per step, filled as it is done. */}
      <div role="progressbar" aria-valuemin={0} aria-valuemax={data.total} aria-valuenow={data.completed} aria-label={t('Setup progress')} className="mt-3 flex gap-1.5">
        {data.steps.map((s) => <span key={s.id} className={cn('h-1.5 flex-1 rounded-full', s.done ? 'bg-ok' : s.id === nextStep?.id ? 'bg-busy' : 'bg-line')} />)}
      </div>

      {shown.length > 0 && (
        <ol className="mt-3 divide-y divide-line">
          {shown.map((s) => {
            const step = STEPS[s.id];
            const copy = { ...step, title: t(step.title), hint: t(step.hint), cta: t(step.cta) };
            const Icon = copy.icon;
            const isNext = s.id === nextStep?.id;
            const look = cn(
              'inline-flex h-9 shrink-0 items-center rounded-lg px-3.5 text-sm font-medium transition hover:brightness-110',
              isNext ? 'bg-accent text-on-accent' : 'bg-raised text-ink',
            );
            return (
              <li key={s.id} className="flex items-center gap-4 py-3">
                {s.done ? <Check size={18} className="shrink-0 text-ok" /> : <Icon size={18} className="shrink-0 text-faint" />}
                <div className="min-w-0 flex-1">
                  <p className={cn('font-medium', s.done && 'text-faint')}>
                    {copy.title}
                    {s.optional && !s.done && <span className="ml-2 text-sm font-normal text-faint">{t('optional')}</span>}
                  </p>
                  {!s.done && <p className="text-sm text-dim">{copy.hint}</p>}
                </div>
                {!s.done && (copy.to === 'deploy' && !isCompact
                  ? <button type="button" onClick={() => openDeploy()} aria-label={`${copy.cta}: ${copy.title}`} className={look}>{copy.cta}</button>
                  : <Link to={copy.to === 'deploy' ? '/new' : copy.to} aria-label={`${copy.cta}: ${copy.title}`} className={look}>{copy.cta}</Link>)}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

const ICON = 'grid h-9 w-9 shrink-0 place-items-center rounded-lg text-faint transition-colors hover:bg-raised hover:text-ink';
