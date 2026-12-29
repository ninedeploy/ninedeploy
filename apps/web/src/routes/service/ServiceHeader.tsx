import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Copy, Download, ExternalLink, Play, RotateCcw, Rocket, Square, SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Service } from '@ninedeploy/sdk';
import { ActionMenu, PRIMARY_ACTION, SECOND_ACTION } from '../../components/PageActions.js';
import { ServiceDomainLauncher } from '../../components/ServiceDomainLauncher.js';
import { LoadNote } from '../../components/ui.js';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { NodeSleepState, ServiceStatusBadge } from './SleepState.js';

export interface ServiceActions {
  deploy: () => void;
  deploying: boolean;
  /** Each is left out while the service is in a state that has no use for it. */
  start?: (() => void) | undefined;
  restart?: (() => void) | undefined;
  stop?: (() => void) | undefined;
  shell?: (() => void) | undefined;
  clone: () => void;
  exportFile: () => void;
  /** A start, stop or restart is on its way. */
  moving: boolean;
}

/**
 * The compact layout's service header: what it is, whether it runs, where it
 * answers, and the one thing people come for. The rest is one click away.
 */
export function ServiceHeader({ svc, actions, sleep }: { svc: Service; actions: ServiceActions; sleep: ReactNode }) {
  const t = useT();
  const domains = useQuery({ queryKey: ['domains-all'], queryFn: () => api.domains.all(), staleTime: 15_000 });
  const own = (domains.data ?? []).filter((d) => d.serviceId === svc.id);
  // One address is a link; a choice of them is the launcher's list.
  const only = own.length === 1 && !own[0]!.hostname.startsWith('*.') ? own[0]! : null;
  const path = only?.path && only.path !== '/' ? only.path : '';
  const address = only
    ? { href: `${only.ssl ? 'https' : 'http'}://${only.hostname}${path}`, text: `${only.hostname}${path}` }
    : own.length === 0 && svc.autoUrl ? { href: `http://${svc.autoUrl}`, text: svc.autoUrl } : null;
  const from = svc.repoUrl ? svc.repoUrl.replace(/^https?:\/\/([^/@]*@)?/, '').replace(/\.git$/, '') : svc.image;

  return (
    <header>
      <Link to="/services" className="inline-flex items-center gap-1.5 text-sm text-dim hover:text-ink">
        <ArrowLeft size={15} /> {t('Services')}
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-x-8 gap-y-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="break-words font-display text-3xl font-bold tracking-tight md:text-[2.75rem] md:leading-[1.1]">{svc.name}</h1>
            <ServiceStatusBadge svc={svc} since />
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5">
            {address && (
              <a href={address.href} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1.5 break-all font-medium text-accent-ink hover:underline">
                {address.text} <ExternalLink size={14} className="shrink-0" />
              </a>
            )}
            {!address && <ServiceDomainLauncher serviceId={svc.id} serviceName={svc.name} label />}
            {domains.isError && !domains.data && <LoadNote onRetry={() => void domains.refetch()}>{t('The domains could not be loaded.')}</LoadNote>}
            {from && <span className="break-all text-sm text-dim">{svc.repoUrl ? t('{repo}, branch {branch}', { repo: from, branch: svc.branch }) : from}</span>}
          </div>
          <NodeSleepState svc={svc} />
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <button
            type="button"
            onClick={actions.deploy}
            disabled={actions.deploying}
            className={PRIMARY_ACTION}
          >
            <Rocket size={17} aria-hidden="true" /> {actions.deploying ? t('Triggering…') : t('Deploy')}
          </button>
          {sleep}
          {actions.start && (
            <button type="button" onClick={actions.start} disabled={actions.moving} className={SECOND_ACTION}><Play size={16} aria-hidden="true" /> {t('Start')}</button>
          )}
          <ActionMenu
            label={t('Service actions')}
            groups={[
              [
                { icon: RotateCcw, label: t('Restart'), run: actions.restart, disabled: actions.moving },
                { icon: Square, label: t('Stop'), run: actions.stop, disabled: actions.moving },
                { icon: SquareTerminal, label: t('Open a shell'), run: actions.shell },
              ],
              [
                { icon: Copy, label: t('Clone'), run: actions.clone },
                { icon: Download, label: t('Export'), run: actions.exportFile },
              ],
            ]}
          />
        </div>
      </div>
    </header>
  );
}
