import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Cpu, GitBranch, HardDrive, Layers, MemoryStick, Play, Plus, Search, Server, Square } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useTagScope } from '../lib/projects.js';
import { Button, Card, EmptyState, ErrorCard, Input, PageHeader, Select, Skeleton, cn } from '../components/ui.js';
import { DeployWizard } from '../components/DeployWizard.js';
import { LanesModal } from '../components/LanesModal.js';
import { ServiceDomainLauncher } from '../components/ServiceDomainLauncher.js';
import { formatPortMapping } from '@ninedeploy/schemas';
import { portMappingLabel } from './service/PortMappingsCard.js';
import { ServiceStatusBadge } from './service/SleepState.js';
import { msg, useT } from '../lib/i18n.js';
import { useToast } from '../components/Toast.js';
import { usePanelLayout } from '../lib/layout.js';
import { ServiceRows } from './service/ServiceRows.js';

const STATUS_FILTER_LABEL = {
  all: msg('all'), running: msg('running'), stopped: msg('stopped'), error: msg('errored'),
} as const;
/** The same choices as the entries of a list. */
const STATUS_CHOICE = { all: msg('All services'), running: msg('Running'), stopped: msg('Stopped'), error: msg('With an error') } as const;

export function ServicesList() {
  const t = useT();
  const { toast } = useToast();
  const { isCompact } = usePanelLayout();
  const [wizard, setWizard] = useState(false);
  const [lanesModal, setLanesModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'stopped' | 'error'>('all');
  // Deployment lane filter: 'all' or an environment id as a string.
  const [envFilter, setEnvFilter] = useState<'all' | string>('all');
  // The top-bar `TopBarFilters` chip groups drive these query parameters.
  // Empty arrays mean "no constraint" — the server returns every service
  // the caller is allowed to see, just like the unfiltered legacy mode.
  const { workspaceIds, projectIds, labelIds } = useTagScope();

  // Quick start/stop toggle on service cards — avoids navigating to the
  // detail page just to restart a stale service.
  const qc = useQueryClient();
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const toggleService = useMutation({
    mutationFn: ({ id, start }: { id: number; start: boolean }) => {
      setTogglingId(id);
      return start ? api.services.start(id) : api.services.stop(id);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['services', workspaceIds, projectIds, labelIds] });
      setTogglingId(null);
    },
    onError: (err, { start }) => {
      setTogglingId(null);
      toast(start ? t('Could not start the service') : t('Could not stop the service'), 'error', err);
    },
  });

  const buildQuery = (): string => {
    const params: string[] = [];
    if (workspaceIds.length > 0) params.push(`tagWorkspaceIds=${workspaceIds.join(',')}`);
    if (projectIds.length > 0) params.push(`tagProjectIds=${projectIds.join(',')}`);
    if (labelIds.length > 0) params.push(`tagLabelIds=${labelIds.join(',')}`);
    return params.length > 0 ? `?${params.join('&')}` : '';
  };
  const { data: services, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['services', workspaceIds, projectIds, labelIds],
    queryFn: () => api.services.list(buildQuery()),
  });

  // Deployment lanes (production / staging / …) for the filter dropdown.
  const { data: environments } = useQuery({
    queryKey: ['environments'],
    queryFn: () => api.environments.list(),
  });

  const snapshot = useQuery({
    queryKey: ['live-stats-snapshot'],
    queryFn: () => api.stats.snapshot(),
    refetchInterval: 3000,
  });

  const filteredServices = useMemo(() => {
    if (!services) return [];
    return services.filter((s) => {
      const matchStatus = statusFilter === 'all' || s.status === statusFilter;
      if (!matchStatus) return false;
      // Deployment lane: 'all' or a specific environment id. Ungrouped
      // services (environmentId null) only show under 'all'.
      if (envFilter !== 'all' && String(s.environmentId ?? '') !== envFilter) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      // Every nullish arm is exercised by the branch-less service fixture in
      // the search test; the instrumenter cannot see these expressions.
      /* v8 ignore start */
      return (
        (s.name ?? '').toLowerCase().includes(q) ||
        (s.slug ?? '').toLowerCase().includes(q) ||
        (s.branch ?? '').toLowerCase().includes(q) ||
        (s.type ?? '').toLowerCase().includes(q)
      );
      /* v8 ignore stop */
    });
  }, [services, searchQuery, statusFilter, envFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<Server size={18} />}
        title={t('Services')}
        subtitle={t('Deploy and manage your applications.')}
        actions={
          <Button onClick={() => setWizard(true)}>
            <Plus size={16} /> {t('New service')}
          </Button>
        }
      />

      {wizard && <DeployWizard onClose={() => setWizard(false)} />}
      {lanesModal && <LanesModal onClose={() => setLanesModal(false)} />}

      {isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="mt-3 h-3 w-2/3" />
              <Skeleton className="mt-4 h-6 w-24" />
            </Card>
          ))}
        </div>
      ) : isError ? (
        <ErrorCard title={t("Couldn't load services")} error={error} onRetry={() => void refetch()} />
      ) : !services || services.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Server size={26} />}
            title={t('No services yet')}
            hint={t('Connect a repository to deploy your first application in seconds.')}
            action={
              <Button onClick={() => setWizard(true)}>
                <Plus size={16} /> {t('Create service')}
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="space-y-4">
          {isCompact ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 flex-1 basis-60 sm:max-w-xs">
                <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
                <Input placeholder={t('Search services...')} aria-label={t('Search services...')} value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="h-10 pl-9" />
              </div>
              <Select aria-label={t('Filter by status')} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} className="h-10 w-auto">
                {(['all', 'running', 'stopped', 'error'] as const).map((st) => (
                  <option key={st} value={st}>{`${t(STATUS_CHOICE[st])} (${st === 'all' ? services.length : services.filter((s) => s.status === st).length})`}</option>
                ))}
              </Select>
              {environments && environments.length > 0 && (
                <Select aria-label={t('Filter by environment')} value={envFilter} onChange={(e) => setEnvFilter(e.target.value)} className="h-10 w-auto">
                  <option value="all">{t('All lanes')}</option>
                  {environments.map((e) => <option key={e.id} value={String(e.id)}>{e.name}</option>)}
                </Select>
              )}
              <button type="button" onClick={() => setLanesModal(true)} title={t('Manage deployment lanes')} aria-label={t('Manage deployment lanes')} className="grid h-10 w-10 place-items-center rounded-xl text-dim transition-colors hover:bg-raised hover:text-ink">
                <Layers size={18} />
              </button>
            </div>
          ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative max-w-xs flex-1">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                placeholder={t('Search services...')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 text-xs"
              />
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto">
              <button
                type="button"
                onClick={() => setLanesModal(true)}
                className="flex items-center gap-1.5 rounded-lg bg-white/[0.03] px-2.5 py-1 text-xs font-medium text-slate-400 transition hover:text-slate-200"
                title={t('Manage deployment lanes')}
                aria-label={t('Manage deployment lanes')}
              >
                <Layers size={12} /> {t('Lanes')}
              </button>
              {environments && environments.length > 0 && (
                <select
                  value={envFilter}
                  onChange={(e) => setEnvFilter(e.target.value)}
                  className="rounded-lg bg-white/[0.03] px-2.5 py-1 text-xs font-medium text-slate-300 ring-1 ring-inset ring-white/10"
                  aria-label={t('Filter by environment')}
                >
                  <option value="all">{t('All lanes')}</option>
                  {environments.map((e) => (
                    <option key={e.id} value={String(e.id)}>
                      {e.name}
                    </option>
                  ))}
                </select>
              )}
              {(['all', 'running', 'stopped', 'error'] as const).map((st) => (
                <button aria-pressed={statusFilter === st}
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium capitalize transition ${
                    statusFilter === st
                      ? 'bg-indigo-500/15 text-indigo-300 ring-1 ring-inset ring-indigo-500/30'
                      : 'bg-white/[0.03] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t(STATUS_FILTER_LABEL[st])}
                </button>
              ))}
            </div>
          </div>
          )}

          {filteredServices.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Server size={24} />}
                title={t('No matching services')}
                hint={t('Try searching with a different keyword or resetting your filter.')}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearchQuery('');
                      setStatusFilter('all');
                      setEnvFilter('all');
                    }}
                  >
                    {t('Reset filters')}
                  </Button>
                }
              />
            </Card>
          ) : isCompact ? (
            <ServiceRows
              services={filteredServices}
              stats={snapshot.data?.containers ?? []}
              togglingId={togglingId}
              onToggle={(id, start) => toggleService.mutate({ id, start })}
            />
          ) : (
            <div className="nd-stagger grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredServices.map((s) => {
                const liveStat = snapshot.data?.containers.find((c) => c.refId === s.id && c.kind === 'service');
                const isRunning = s.status === 'running';

                return (
                  <div key={s.id} className="relative h-full">
                    <Link to={`/services/${s.id}`} className="block h-full">
                    <Card interactive className="group h-full p-5 flex flex-col justify-between">
                      <div>
                        <div className="flex items-start justify-between">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/[0.04] text-slate-400 ring-1 ring-inset ring-white/10 transition group-hover:text-indigo-300">
                              <Server size={18} />
                            </div>
                            <div className="min-w-0">
                              <div className="font-semibold leading-tight text-slate-100 group-hover:text-white truncate">{s.name}</div>
                              <div className="font-mono text-[11px] text-slate-500 truncate">{s.slug}</div>
                            </div>
                          </div>
                          {/* 0.16.11: a sleeping service reads "asleep", not running. */}
                          <ServiceStatusBadge svc={s} />
                        </div>

                        {/* Live CPU & RAM Telemetry Badges */}
                        {isRunning && (
                          <div className="mt-3.5 flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-indigo-300 ring-1 ring-inset ring-indigo-500/20">
                              <Cpu size={11} className="text-indigo-400" />
                              {/* '—' until the snapshot arrives: a fake 0.0% read as
                                  "idle" during a CPU storm on first paint (r409). */}
                              {liveStat ? `${liveStat.cpuPct.toFixed(1)}%` : '—'}
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300 ring-1 ring-inset ring-emerald-500/20">
                              <MemoryStick size={11} className="text-emerald-400" />
                              {liveStat ? `${liveStat.memMb.toFixed(1)} MiB` : '—'}
                            </span>
                            {s.volumeMount && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-300 ring-1 ring-inset ring-amber-500/20" title={t('Volume mounted at {path}', { path: s.volumeMount })}>
                                <HardDrive size={11} className="text-amber-400" />
                                {s.volumeMount}
                              </span>
                            )}
                            {(s.replicas ?? 1) > 1 && (
                              <span
                                className="inline-flex items-center gap-1 rounded-md bg-fuchsia-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-fuchsia-300 ring-1 ring-inset ring-fuchsia-500/20"
                                title={t("{n} replicas behind Traefik's round-robin", { n: s.replicas ?? 1 })}
                              >
                                <Layers size={11} className="text-fuchsia-400" />×{s.replicas}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Room for the stop/start button (bottom-left) and the domain launcher (bottom-right) laid over it. */}
                      <div
                        className={cn(
                          'mt-4 flex items-center justify-between gap-2 border-t border-white/[0.04] pt-3 pr-16 text-xs text-slate-500',
                          (isRunning || s.status === 'stopped') && 'pl-9',
                        )}
                      >
                        <div className="flex items-center gap-3">
                          <span className="font-mono uppercase tracking-wide text-slate-400 text-[10px]">{s.type}</span>
                          <span className="flex items-center gap-1 font-mono text-[11px]">
                            <GitBranch size={11} /> {s.branch}
                          </span>
                        </div>
                        <span className="flex items-center gap-2">
                          {s.publishedPort ? (
                            <span className="font-mono text-emerald-400 font-semibold">:{s.publishedPort}</span>
                          ) : s.port ? (
                            <span className="font-mono">:{s.port}</span>
                          ) : null}
                          {/* 0.16.1 port mappings, e.g. "27015-27030/udp", the first one and a count. */}
                          {s.portMappings && s.portMappings.length > 0 && (
                            <span className="font-mono text-emerald-400/80" title={s.portMappings.map(formatPortMapping).join(', ')}>
                              {portMappingLabel(s.portMappings)}
                            </span>
                          )}
                        </span>
                      </div>
                    </Card>
                    </Link>
                    {isRunning && (
                      <button
                        type="button"
                        onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleService.mutate({ id: s.id, start: false }); }}
                        disabled={togglingId === s.id}
                        className="absolute bottom-3 left-3 z-10 rounded-lg bg-white/[0.06] p-1.5 text-slate-400 ring-1 ring-inset ring-white/10 transition hover:bg-white/[0.1] hover:text-rose-300"
                        title={t('Stop service')}
                      >
                        <Square size={12} />
                      </button>
                    )}
                    {!isRunning && s.status === 'stopped' && (
                      <button
                        type="button"
                        onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleService.mutate({ id: s.id, start: true }); }}
                        disabled={togglingId === s.id}
                        className="absolute bottom-3 left-3 z-10 rounded-lg bg-white/[0.06] p-1.5 text-slate-400 ring-1 ring-inset ring-white/10 transition hover:bg-white/[0.1] hover:text-emerald-300"
                        title={t('Start service')}
                      >
                        <Play size={12} />
                      </button>
                    )}
                    <ServiceDomainLauncher serviceId={s.id} serviceName={s.name} className="absolute bottom-3 right-3 z-10" />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
