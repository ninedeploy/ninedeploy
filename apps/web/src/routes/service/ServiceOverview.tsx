import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { Service } from '@ninedeploy/sdk';
import { PluginSlot } from '../../components/PluginSlot.js';
import { cn, Select } from '../../components/ui.js';
import { ServiceUptimeCard } from '../../components/uptime/ServiceUptimeCard.js';
import { type YardItem, YardScene } from '../../components/YardScene.js';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { useAgo } from '../../lib/useAgo.js';
import { useMediaQuery } from '../../lib/useMediaQuery.js';
import { levelsFor, type YardLink, type YardState } from '../../scene/yardLayout.js';
import { AutoscalePanel } from './AutoscalePanel.js';
import { RepoInsightsCard, runtimeRows, useServiceMetrics } from './OverviewTab.js';
import { isAsleep } from './SleepState.js';

const BUSY = new Set(['deploying', 'queued', 'building', 'creating', 'restoring', 'deleting', 'awaiting_approval', 'awaiting_ci']);
const lamp = (status: string): YardState => (status === 'running' ? 'live' : status === 'error' ? 'bad' : BUSY.has(status) ? 'busy' : 'off');

/**
 * The compact layout's Overview: the last deploy in one sentence, what the
 * service uses now and used before, and its settings as a plain list. On a
 * wide screen the service stands in its own corner of the yard, with the
 * databases it talks to.
 */
export function ServiceOverview({ svc }: { svc: Service }) {
  const t = useT();
  const [minutes, setMinutes] = useState(60);
  const m = useServiceMetrics(svc.id, svc, minutes);
  const silent = !m.isOnline && m.currentCpu == null && m.currentMem == null && minutes === 60 && !m.cpu.isError && !m.mem.isError;
  const roomForYard = useMediaQuery('(min-width: 1024px)');
  return (
    <div className="space-y-10">
      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="min-w-0 space-y-8">
          <LastDeploy serviceId={svc.id} />
          <section aria-label={t('Resource use')} className="space-y-6">
            {silent ? <p className="text-dim">{t('CPU and memory show up here once the service runs.')}</p> : (
              <>
                <Reading
                  name={t('CPU Load')} value={m.displayCpu} points={m.cpuPoints} tone="text-accent-ink"
                  note={m.cpu.isError ? t('CPU history unavailable') : m.cpuPoints.length < 2 ? t('No CPU history yet') : null}
                />
                <Reading
                  name={t('Memory Usage')} value={m.displayMem} points={m.memPoints} tone="text-sleep"
                  note={m.mem.isError ? t('Memory history unavailable') : m.memPoints.length < 2 ? t('No memory history yet') : null}
                />
              </>
            )}
            {m.isOnline && m.snapshot.isError && <p role="alert" className="text-sm text-busy">{t('Live resource sample is unavailable. Recorded history may still be available below.')}</p>}
            {/* A longer range may hold what the last hour does not. */}
            <Select aria-label={t('Service metric history range')} value={String(minutes)} onChange={(e) => setMinutes(Number(e.target.value))} className="w-auto">
              <option value="60">{t('1 hour')}</option><option value="1440">{t('24 hours')}</option><option value="10080">{t('7 days')}</option><option value="43200">{t('30 days')}</option><option value="129600">{t('90 days')}</option>
            </Select>
          </section>
        </div>
        {roomForYard && <Corner svc={svc} memMb={m.currentMem} />}
      </div>

      <section aria-labelledby="service-details">
        <h2 id="service-details" className="font-display text-xl font-semibold">{t('Details')}</h2>
        <dl className="mt-3 grid border-t border-line sm:grid-cols-2 sm:gap-x-10 xl:grid-cols-3">
          {/* The header says the status already. */}
          {runtimeRows(svc, t).slice(1).filter(([, value]) => value !== '—').map(([name, value]) => (
            <div key={name} className="flex min-w-0 items-baseline justify-between gap-4 border-b border-line py-2.5 text-sm">
              <dt className="shrink-0 text-dim">{name}</dt>
              <dd className="truncate text-right tabular-nums" title={value}>{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <AutoscalePanel serviceId={svc.id} enabled={svc.type === 'docker' && svc.autoscale != null} />
      <ServiceUptimeCard serviceId={svc.id} svc={svc} />
      <PluginSlot slot="service:overview:widget" className="grid grid-cols-1 gap-4 sm:grid-cols-2" />
      {svc.repoUrl && <RepoInsightsCard serviceId={svc.id} />}
    </div>
  );
}

/** Shares the service page's own query, so a deploy shows up here as it moves. */
function LastDeploy({ serviceId }: { serviceId: number }) {
  const t = useT();
  const ago = useAgo();
  const deploys = useQuery({ queryKey: ['deploys', serviceId], queryFn: () => api.deploys.list(serviceId) });
  const last = deploys.data?.[0];
  if (deploys.isLoading) return null;
  if (!last) return <p className="text-dim">{t('No deployments yet for this service.')}</p>;
  const at = last.finishedAt ?? last.startedAt;
  const failed = last.status === 'failed';
  return (
    <section aria-label={t('Latest Deployment')}>
      <p className={cn('text-lg font-medium', failed && 'text-bad')}>
        {failed ? t('The last deploy failed') : BUSY.has(last.status) ? t('A deploy is under way') : last.status === 'cancelled' ? t('The last deploy was cancelled') : last.status === 'superseded' ? t('The last deploy is no longer serving') : t('The last deploy went live')}
        {at && <span className="font-normal text-dim">{BUSY.has(last.status) ? t(', started {ago}', { ago: ago(at) }) : ` ${ago(at)}`}</span>}
      </p>
      <p className="mt-1 flex flex-wrap gap-x-4 text-sm text-dim">
        <span className="min-w-0 break-words">{[last.commitSha?.slice(0, 7), last.message].filter(Boolean).join(' ')}</span>
        <Link to={`/services/${serviceId}?tab=deploys`} className="text-accent-ink hover:underline">{failed ? t('See what went wrong') : t('See its log')}</Link>
      </p>
    </section>
  );
}

/** One number, large, over its own history. */
function Reading({ name, value, points, tone, note }: { name: string; value: string; points: number[]; tone: string; note: string | null }) {
  const fade = useId();
  const top = Math.max(...points, 0) || 1;
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${((i / (points.length - 1)) * 100).toFixed(2)} ${(39 - (p / top) * 36).toFixed(2)}`).join(' ');
  return (
    <div>
      <p className="text-sm text-dim">{name}</p>
      <p className="font-display text-3xl font-semibold tabular-nums tracking-tight">{value}</p>
      {points.length > 1 ? (
        <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true" className={cn('mt-2 h-16 w-full', tone)}>
          <defs>
            <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="currentColor" stopOpacity=".28" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={`${line} L100 40 L0 40 Z`} fill={`url(#${fade})`} />
          <path d={line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
      ) : null}
      {note && <p className="mt-1 text-sm text-faint">{note}</p>}
    </div>
  );
}

function Corner({ svc, memMb }: { svc: Service; memMb: number | null }) {
  const t = useT();
  const graph = useQuery({ queryKey: ['topology'], queryFn: () => api.topology.get(), refetchInterval: 15_000 });
  const items = useMemo<YardItem[]>(() => {
    const mine = new Set((graph.data?.attachments ?? []).filter((a) => a.serviceId === svc.id).map((a) => a.databaseId));
    return [
      { key: 'service', kind: 'service', name: svc.name, status: svc.status, state: isAsleep(svc) ? 'asleep' : lamp(svc.status), levels: levelsFor(memMb ?? undefined) },
      ...(graph.data?.databases ?? []).filter((d) => mine.has(d.id)).map((d): YardItem => ({
        key: `database:${d.id}`, kind: 'database', name: d.name, status: d.status, state: lamp(d.status), levels: 1, to: `/databases/${d.id}`,
      })),
    ];
  }, [graph.data, svc, memMb]);
  const links = useMemo<YardLink[]>(() => [
    ...((graph.data?.domains ?? []).some((d) => d.serviceId === svc.id) ? [{ from: 'gate', to: 'service' }] : []),
    ...items.slice(1).map((d) => ({ from: 'service', to: d.key })),
  ], [graph.data, items, svc.id]);
  return <YardScene items={items} links={links} label={t('This service and its databases')} className="h-[26rem] self-start" />;
}
