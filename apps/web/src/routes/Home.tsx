import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Sparkles, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { DeployBox } from '../components/DeployBox.js';
import { GettingStartedCard } from '../components/GettingStartedCard.js';
import { PluginSlot } from '../components/PluginSlot.js';
import { ServiceDomainLauncher } from '../components/ServiceDomainLauncher.js';
import { useToast } from '../components/Toast.js';
import { cn, ErrorCard, Skeleton } from '../components/ui.js';
import { LAMP, type YardItem, YardScene } from '../components/YardScene.js';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { msg, useT } from '../lib/i18n.js';
import { useAgo } from '../lib/useAgo.js';
import { levelsFor, type YardLink, type YardState } from '../scene/yardLayout.js';

const WORDS: Record<string, string> = {
  idle: msg('idle'), deploying: msg('deploying'), running: msg('running'), stopped: msg('stopped'), error: msg('error'), deleting: msg('deleting'),
  queued: msg('queued'), building: msg('building'), creating: msg('creating'), restoring: msg('restoring'),
};
const BUSY = new Set(['deploying', 'queued', 'building', 'deleting', 'creating', 'restoring']);

/** The empty yard: one container on its way down, waiting for a name. */
const WAITING: YardItem[] = [{ key: 'first', kind: 'service', state: 'busy', levels: 1, name: '', status: '' }];
const NO_LINKS: YardLink[] = [];

/**
 * The compact layout's front page. It answers three things, in this order:
 * is everything all right, what is running, and how do I put something up.
 */
export function Home() {
  const t = useT();
  const ago = useAgo();
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const dash = useQuery({ queryKey: ['dashboard'], queryFn: () => api.dashboard.get(), refetchInterval: 5000 });
  const snapshot = useQuery({ queryKey: ['live-stats-snapshot'], queryFn: () => api.stats.snapshot(), refetchInterval: 3000 });
  const graph = useQuery({ queryKey: ['topology'], queryFn: () => api.topology.get(), refetchInterval: 15_000 });
  const list = useQuery({ queryKey: ['services'], queryFn: () => api.services.list(), refetchInterval: 15_000 });

  const memory = useMemo(() => new Map((snapshot.data?.containers ?? []).map((c) => [`${c.kind}:${c.refId}`, c])), [snapshot.data]);
  const services = useMemo(() => {
    // 0.16.11: a sleeping service does not answer the probe, and is not down.
    const asleep = new Set((list.data ?? []).filter((s) => s.asleepAt != null).map((s) => s.id));
    return (dash.data?.health ?? []).map((h) => {
      const sleeping = h.status === 'running' && h.healthy !== true && asleep.has(h.serviceId);
      const sick = h.status === 'error' || (h.status === 'running' && h.healthy === false && !sleeping);
      const state: YardState = sleeping ? 'asleep' : sick ? 'bad' : BUSY.has(h.status) ? 'busy' : h.status === 'running' ? 'live' : 'off';
      const words = sleeping ? t('asleep') : h.status === 'running' && h.healthy === false ? t('not answering') : t(WORDS[h.status] ?? h.status);
      return { ...h, state, words, use: memory.get(`service:${h.serviceId}`) };
    });
  }, [dash.data, list.data, memory, t]);

  const items = useMemo<YardItem[]>(() => [
    ...services.map((s): YardItem => ({
      key: `service:${s.serviceId}`, kind: 'service', state: s.state, levels: levelsFor(s.use?.memMb), name: s.name, status: s.words, to: `/services/${s.serviceId}`,
    })),
    ...(graph.data?.databases ?? []).map((d): YardItem => ({
      key: `database:${d.id}`, kind: 'database', levels: 1, name: d.name, status: t(WORDS[d.status] ?? d.status), to: `/databases/${d.id}`,
      state: d.status === 'running' ? 'live' : d.status === 'error' ? 'bad' : BUSY.has(d.status) ? 'busy' : 'off',
    })),
  ], [services, graph.data, t]);
  const links = useMemo<YardLink[]>(() => [
    ...[...new Set((graph.data?.domains ?? []).map((d) => d.serviceId))].map((id) => ({ from: 'gate', to: `service:${id}` })),
    ...(graph.data?.attachments ?? []).map((a) => ({ from: `service:${a.serviceId}`, to: `database:${a.databaseId}` })),
  ], [graph.data]);

  if (dash.isLoading) {
    return (
      <div role="status" aria-label={t('Loading…')} className="space-y-6">
        <Skeleton className="h-12 w-80 max-w-full" />
        <Skeleton className="h-[26rem] w-full rounded-2xl" />
      </div>
    );
  }
  if (!dash.data) return <ErrorCard title={t("Couldn't load the dashboard")} error={dash.error} onRetry={() => dash.refetch()} />;

  const s = dash.data.stats;
  const sick = services.filter((service) => service.state === 'bad');
  const troubled = items.filter((item) => item.kind === 'database' && item.state === 'bad');
  const sickDbs = troubled.length;
  const empty = s.services === 0;
  // The scene is for a yard one can take in at a glance; the list below has everything.
  const drawn = items.length <= 60;

  return (
    <div className="space-y-10">
      <section className="space-y-5 pt-2">
        <div className="relative z-10">
          <h1 className="text-balance font-display text-3xl font-bold tracking-tight md:text-[2.75rem] md:leading-[1.1]">
            {empty
              ? t('Deploy your first app')
              : sick.length === 0
                ? sickDbs === 0
                  ? t('All systems operational')
                  : sickDbs > 1 ? t('{n} databases need attention', { n: sickDbs }) : t('{n} database needs attention', { n: 1 })
                : sick.length > 1
                  ? t('{n} services need attention', { n: sick.length })
                  : t('{n} service needs attention', { n: 1 })}
          </h1>
          <p className="mt-2 max-w-[60ch] text-dim">
            {empty
              ? t('Paste where your app lives. NineDeploy builds it, gives it an address and keeps it running.')
              : t('{running} of {services} services running, {databases} databases.', { running: s.running, services: s.services, databases: s.databases })}
          </p>
        </div>
        <div className="relative z-10"><DeployBox /></div>
        {drawn && (
          <YardScene
            items={empty ? WAITING : items}
            links={empty ? NO_LINKS : links}
            showNames={!empty}
            label={t('Services and databases')}
            className="-mx-4 h-[17rem] md:-mx-8 md:-mt-24 md:h-[31rem]"
          />
        )}
      </section>

      {!empty && (
        <section aria-labelledby="home-services">
          <div className="mb-2 flex items-baseline justify-between">
            <h2 id="home-services" className="font-display text-xl font-semibold">{t('Services')}</h2>
            <Link to="/services" className="text-sm text-accent-ink hover:underline">{t('See all')}</Link>
          </div>
          <ul className="divide-y divide-line">
            {troubled.map((item) => (
              <li key={item.key} className="group relative flex min-h-16 items-center gap-4 py-3">
                <span aria-hidden="true" className={cn('h-2.5 w-2.5 shrink-0 rounded-full', LAMP.bad)} />
                <div className="min-w-0 flex-1">
                  <Link to={item.to!} className="font-semibold after:absolute after:inset-0 group-hover:text-accent-ink">{item.name}</Link>
                  <p className="truncate text-sm text-bad">{t('Database')}: {item.status}</p>
                </div>
              </li>
            ))}
            {[...services].sort((a, b) => RANK[a.state] - RANK[b.state]).slice(0, 12).map((service) => (
              <li key={service.serviceId} className="group relative flex min-h-16 items-center gap-4 py-3">
                <span aria-hidden="true" className={cn('h-2.5 w-2.5 shrink-0 rounded-full', LAMP[service.state])} />
                <div className="min-w-0 flex-1">
                  <Link to={`/services/${service.serviceId}`} className="font-semibold after:absolute after:inset-0 group-hover:text-accent-ink">{service.name}</Link>
                  <p className={cn('truncate text-sm', service.state === 'bad' ? 'text-bad' : 'text-dim')}>{service.words}</p>
                </div>
                {service.use && (
                  <dl className="hidden gap-6 text-sm tabular-nums text-dim sm:flex">
                    <div className="flex gap-1.5"><dt className="text-faint">{t('CPU')}</dt><dd>{service.use.cpuPct.toFixed(1)}%</dd></div>
                    <div className="flex gap-1.5"><dt className="text-faint">{t('Memory')}</dt><dd>{service.use.memMb.toFixed(0)} MiB</dd></div>
                  </dl>
                )}
                {service.lastDeploy && <span className="hidden w-32 text-right text-sm text-faint md:block">{ago(service.lastDeploy)}</span>}
                <span className="relative z-10 empty:hidden"><ServiceDomainLauncher serviceId={service.serviceId} serviceName={service.name} label /></span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {isOperator && <GettingStartedCard />}
      {snapshot.data?.host && <HostLine host={snapshot.data.host} />}
      <PluginSlot slot="dashboard:overview" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" />
      <OtherStarts isOperator={isOperator} />
    </div>
  );
}

const RANK: Record<YardState, number> = { bad: 0, busy: 1, live: 2, asleep: 3, off: 4 };

/** The server itself, in one line: three meters that only raise their voice when they are high. */
function HostLine({ host }: { host: NonNullable<Awaited<ReturnType<typeof api.stats.snapshot>>['host']> }) {
  const t = useT();
  const share = (used: number, total: number) => (total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0);
  const meters = [
    { label: t('Processor'), value: share(host.load1 ?? 0, Math.max(1, host.cpuCores)) },
    { label: t('Memory'), value: share(host.memUsedBytes, host.memTotalBytes) },
    { label: t('Disk'), value: share(host.diskUsedBytes, host.diskTotalBytes) },
  ];
  return (
    <section aria-labelledby="home-server">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 id="home-server" className="font-display text-xl font-semibold">{t('This server')}</h2>
        <Link to="/monitoring" className="text-sm text-accent-ink hover:underline">{t('Monitoring')}</Link>
      </div>
      <dl className="grid gap-x-10 gap-y-4 sm:grid-cols-3">
        {meters.map((meter) => (
          <div key={meter.label}>
            <div className="mb-2 flex justify-between text-sm"><dt className="text-dim">{meter.label}</dt><dd className="font-semibold tabular-nums">{meter.value}%</dd></div>
            <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-line">
              <div className={cn('h-full rounded-full transition-[width] duration-700', meter.value > 85 ? 'bg-bad' : meter.value > 70 ? 'bg-busy' : 'bg-accent')} style={{ width: `${Math.max(2, meter.value)}%` }} />
            </div>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Import and the demo: rarely needed, so they close the page instead of opening it. */
function OtherStarts({ isOperator }: { isOperator: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const demo = useMutation({
    mutationFn: () => api.demo.seed(),
    onSuccess: (res) => {
      for (const key of ['dashboard', 'services', 'projects', 'deploys', 'topology']) qc.invalidateQueries({ queryKey: [key] });
      toast(t('Next.js Demo created — first build queued for {name}', { name: res.services[0]?.name ?? t('the demo service') }), 'success');
    },
    onError: (err) => toast(t('Could not create the demo'), 'error', err),
  });
  const importFile = async (file: File) => {
    setImporting(true);
    try {
      const res = await api.services.importBundle(JSON.parse(await file.text()));
      navigate(`/services/${res.serviceId}`);
    } catch (err) {
      setImporting(false);
      toast(t('Import failed: {message}', { message: err instanceof Error ? err.message : t('Import failed') }), 'error');
    }
  };
  const look = 'inline-flex items-center gap-2 text-sm text-dim transition-colors hover:text-ink disabled:opacity-50';
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-3 border-t border-line pt-6">
      <input ref={fileRef} type="file" accept=".json" className="hidden" aria-label={t('Import service')} onChange={(e) => { const file = e.target.files?.[0]; if (file) void importFile(file); e.target.value = ''; }} />
      <button type="button" className={look} disabled={importing} onClick={() => fileRef.current?.click()}><Upload size={15} /> {importing ? t('Importing…') : t('Import service')}</button>
      {isOperator && <button type="button" className={look} disabled={demo.isPending} onClick={() => demo.mutate()}><Sparkles size={15} /> {demo.isPending ? t('Creating Demo…') : t('Load Next.js Demo')}</button>}
      <Link to="/hub" className={look}>{t('Browse one-click apps')} <ArrowRight size={15} /></Link>
    </div>
  );
}
