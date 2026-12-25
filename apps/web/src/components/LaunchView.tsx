import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ExternalLink, X } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { msg, useT } from '../lib/i18n.js';
import { useDeployLogs } from '../lib/useDeployLogs.js';
import type { YardState } from '../scene/yardLayout.js';
import { parsePipelineStages, type StageId } from './PipelineStepper.js';
import { cn } from './ui.js';
import { type YardItem, YardScene } from './YardScene.js';

const OVER = new Set(['running', 'failed', 'cancelled', 'superseded']);
/** What each step is doing, for someone who has never deployed anything. */
const DOING: Record<StageId, string> = {
  PREPARE: msg('Fetching your app'), BUILD: msg('Building it'), BOOT: msg('Starting it'), HEALTHCHECK: msg('Checking that it answers'),
  CANARY: msg('Sending it the first visitors'), PROXY_SWAP: msg('Connecting its address'), CLEANUP: msg('Tidying up'), COMPLETE: msg('Live'),
};
const GATE_LINK = [{ from: 'gate', to: 'app' }];

/**
 * A deploy as it happens, on the page it was started from: the container
 * comes down as the pipeline's own steps finish, and the page ends with the
 * app's address or with the reason it stopped.
 */
export function LaunchView({ serviceId, deploymentId, name, onRetry, onLive }: { serviceId: number; deploymentId: number; name: string; onRetry: () => void; onLive?: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const deploys = useQuery({
    queryKey: ['deploys', serviceId, 'launch', deploymentId],
    queryFn: () => api.deploys.list(serviceId),
    retry: 2,
    refetchInterval: (query) => {
      const now = query.state.data?.find((d) => d.id === deploymentId)?.status;
      // A hiccup in the middle is waited out; a list that never came is not.
      return (query.state.status === 'error' && !query.state.data) || (query.state.data && now === undefined) || OVER.has(now ?? '') ? false : 1500;
    },
  });
  const row = deploys.data?.find((d) => d.id === deploymentId);
  const lost = deploys.data ? !row : deploys.isError;
  const status: string = row?.status ?? 'queued';
  const live = status === 'running';
  const failed = status === 'failed' || status === 'cancelled';
  const replaced = status === 'superseded';
  const { lines } = useDeployLogs(serviceId, deploymentId);
  const stages = useMemo(() => parsePipelineStages(lines, status), [lines, status]);
  const domains = useQuery({ queryKey: ['domains-all'], queryFn: () => api.domains.all(), enabled: live });
  const address = (domains.data ?? []).find((d) => d.serviceId === serviceId && !d.hostname.startsWith('*.'));
  const url = address ? `${address.ssl ? 'https' : 'http'}://${address.hostname}${address.path && address.path !== '/' ? address.path : ''}` : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per settled status; onLive is a fresh arrow on each render.
  useEffect(() => {
    if (!OVER.has(status)) return;
    for (const key of ['dashboard', 'services', 'topology', 'domains-all']) qc.invalidateQueries({ queryKey: [key] });
    if (status === 'running') onLive?.();
  }, [status, qc]);

  const done = stages.filter((s) => s.status === 'success').length;
  // Between two steps none is running: the finished one stays named, not the queue the deploy left long ago.
  const step = stages.find((s) => s.status === 'running') ?? stages.findLast((s) => s.status === 'success');
  const broken = stages.find((s) => s.status === 'failed');
  const state: YardState = live ? 'live' : failed ? 'bad' : lost || replaced ? 'off' : 'busy';
  const items = useMemo<YardItem[]>(
    () => [{ key: 'app', kind: 'service', state, levels: 1, lift: live || lost || replaced ? 0 : 0.8 * (1 - done / stages.length), name, status: '' }],
    [state, live, lost, replaced, done, stages.length, name],
  );
  const title = live
    ? t('{name} is live', { name })
    : failed
      ? t('{name} did not start', { name })
      : lost
        ? t('This deploy was not found')
      : replaced
        ? t('A newer deploy took over')
      : status === 'awaiting_approval'
        ? t('Waiting for a workspace admin to approve')
        : status === 'awaiting_ci'
          ? t('Waiting for CI')
          : step ? t(DOING[step.id]) : t('Waiting for its turn');
  const tail = lines.replace(/^##\[stage:.*$/gm, '').trimEnd().split('\n').filter(Boolean).slice(-200);

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-balance font-display text-3xl font-bold tracking-tight md:text-[2.75rem] md:leading-[1.1]" aria-live="polite">{title}</h1>
        {failed && <p className="mt-2 max-w-[70ch] wrap-anywhere text-bad">{broken?.detail ? t(broken.detail) : t('The last lines below say why.')}</p>}
        {live && <p className="mt-2 max-w-[60ch] text-dim">{!url && domains.isSuccess ? t('It runs, but it has no address yet. Give it a domain to open it from outside.') : t('From now on it stays up: if it stops, it is started again.')}</p>}
        {lost && deploys.isError && <p className="mt-2 max-w-[70ch] text-dim">{deploys.error.message}</p>}
        {!live && !failed && !lost && !replaced && <p className="mt-2 text-dim">{t('You can leave this page: the deploy goes on without it.')}</p>}
      </div>

      <YardScene items={items} links={GATE_LINK} showNames={false} label={name} className="-mx-4 h-64 md:-mx-8 md:h-[24rem]" />

      <ol className="grid gap-x-6 gap-y-3 sm:grid-cols-4 lg:grid-cols-7" aria-label={t('Deploy steps')}>
        {stages.map((stage) => (
          <li key={stage.id} className="flex items-center gap-2.5 sm:block">
            <span aria-hidden="true" className="relative block h-1 w-10 overflow-hidden rounded-full bg-line sm:mb-2 sm:w-full">
              <span className={cn('absolute inset-0 origin-left rounded-full transition-transform duration-500', stage.status === 'pending' ? 'scale-x-0' : stage.status === 'running' ? 'nd-shimmer scale-x-100 bg-busy' : stage.status === 'failed' ? 'scale-x-100 bg-bad' : 'scale-x-100 bg-ok')} />
            </span>
            <span className={cn('flex items-center gap-1.5 text-sm', stage.status === 'pending' ? 'text-faint' : stage.status === 'failed' ? 'font-semibold text-bad' : stage.status === 'running' ? 'font-semibold text-ink' : 'text-dim')}>
              {stage.status === 'success' && <Check size={14} className="text-ok" />}
              {stage.status === 'failed' && <X size={14} />}
              {t(stage.label)}
            </span>
          </li>
        ))}
      </ol>

      <div className="flex flex-wrap items-center gap-3">
        {live && url && (
          <a href={url} target="_blank" rel="noreferrer" className={cn(BIG, 'bg-accent text-on-accent hover:brightness-110')}>
            {t('Open {address}', { address: address!.hostname })} <ExternalLink size={17} />
          </a>
        )}
        {live && !url && <Link to={`/services/${serviceId}?tab=network`} className={cn(BIG, 'bg-accent text-on-accent hover:brightness-110')}>{t('Add a domain')}</Link>}
        {failed && <button type="button" onClick={onRetry} className={cn(BIG, 'bg-accent text-on-accent hover:brightness-110')}>{t('Change and try again')}</button>}
        <Link to={`/services/${serviceId}${failed ? '?tab=deploys' : ''}`} className={cn(BIG, 'bg-raised text-ink hover:brightness-110')}>{t('Go to the service')}</Link>
      </div>

      {tail.length > 0 && (
        <details open={failed} className="group">
          <summary className="cursor-pointer text-sm text-dim hover:text-ink">{t('What the server is doing')}</summary>
          <pre className="mt-3 max-h-80 overflow-auto rounded-xl bg-surface p-4 text-xs leading-relaxed text-dim">{tail.join('\n')}</pre>
        </details>
      )}
    </section>
  );
}

const BIG = 'inline-flex h-12 items-center gap-2 rounded-xl px-5 font-semibold transition active:scale-[.98]';
