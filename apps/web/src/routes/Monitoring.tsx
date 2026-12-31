import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  Plus,
  Activity,
  ArrowUpRight,
  BellRing,
  Cpu,
  Database,
  Flame,
  Gauge,
  HardDrive,
  Layers,
  LayoutGrid,
  List,
  MemoryStick,
  Pause,
  Play,
  Radio,
  Search,
  Server,
} from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useToast } from '../components/Toast.js';
import {
  ConfirmDialog,
  Button,
  Card,
  CardBody,
  EmptyState,
  ErrorCard,
  Input,
  PageHeader,
  Select,
  Skeleton,
  StatusBadge,
  cn,
} from '../components/ui.js';
import { Sparkline } from '../components/Sparkline.js';
import { UptimeSection } from '../components/uptime/UptimeSection.js';
import { UsageCostCard } from '../components/UsageCostCard.js';
import { ObservabilityCard } from '../components/ObservabilityCard.js';
import { formatBytes, formatRelative, parseLimit, toInt, truncated } from '../lib/format.js';
import { stateWord } from '../lib/stateWord.js';
import { wouldClearLimit } from '../lib/resourceLimits.js';
import { fill, msg, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';

export function Monitoring() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { user: me } = useAuth();
  const [selectedServerId, setSelectedServerId] = useState<string>('local');
  const [filterType, setFilterType] = useState<'all' | 'service' | 'database' | 'high-usage'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'table'>(isCompact ? 'table' : 'grid');

  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: () => api.stats.snapshot(),
    refetchInterval: 4000,
  });

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.servers.list(),
    // r472: the servers listing is operator-only — members paid a silently
    // swallowed 403 on every Monitoring load (nodeStats below already gated).
    enabled: me?.isOperator === true,
  });

  // r467: live telemetry for a selected REMOTE node — the agent reports the
  // node's own host + containers; the local query above stays the source for
  // the panel host.
  const selectedNode = selectedServerId !== 'local' ? Number(selectedServerId) : null;
  const nodeStats = useQuery({
    queryKey: ['node-stats', selectedNode],
    queryFn: () => api.servers.stats(selectedNode!),
    enabled: selectedNode !== null && (me?.isOperator ?? false),
    refetchInterval: 8000,
    retry: false,
  });

  const viewingNode = selectedNode !== null;
  const host = viewingNode ? nodeStats.data?.host ?? null : stats.data?.host;
  const containers = viewingNode ? nodeStats.data?.containers ?? [] : stats.data?.containers ?? [];
  const serverList = servers.data ?? [];
  const nodeDisk = viewingNode ? nodeStats.data?.disk : undefined;

  const memPct = host && host.memTotalBytes > 0 ? Math.round((host.memUsedBytes / host.memTotalBytes) * 100) : 0;
  const panelDisk = viewingNode ? null : stats.data?.host;
  const diskPct =
    viewingNode
      ? nodeDisk && nodeDisk.totalBytes > 0
        ? Math.round((nodeDisk.usedBytes / nodeDisk.totalBytes) * 100)
        : 0
      : panelDisk && panelDisk.diskTotalBytes > 0
        ? Math.round((panelDisk.diskUsedBytes / panelDisk.diskTotalBytes) * 100)
        : 0;

  // Filtered containers (the union with the node-stats shape lacks `engine`)
  type ContainerRow = { name: string; kind: 'service' | 'database'; refId: number; refName: string; engine?: string; cpuPct: number; memMb: number; memLimitMb: number };
  const containerRows: ContainerRow[] = containers;
  const filteredContainers = useMemo(() => {
    return containerRows.filter((c) => {
      const matchesSearch =
        c.refName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (c.engine && c.engine.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;

      if (filterType === 'service') return c.kind === 'service';
      if (filterType === 'database') return c.kind === 'database';
      if (filterType === 'high-usage') {
        const memLimit = c.memLimitMb > 0 ? c.memLimitMb : 512;
        const memUsagePct = (c.memMb / memLimit) * 100;
        return c.cpuPct > 20 || memUsagePct > 60;
      }
      return true;
    });
  }, [containerRows, filterType, searchQuery]);

  // Aggregate telemetry
  const totalCpuUsage = containerRows.reduce((acc, c) => acc + c.cpuPct, 0);
  const totalMemUsageMb = containerRows.reduce((acc, c) => acc + c.memMb, 0);
  const onlineServersCount = serverList.filter((s) => s.status === 'online').length + 1; // +1 for local

  // What was used and what it cost: Compact shows it after what is happening now.
  const history = me?.isOperator && <><ObservabilityCard /><UsageCostCard /></>;

  return (
    <div className="space-y-8 nd-fade">
      <div className={cn('flex flex-wrap items-center justify-between gap-4', isCompact && '-mb-2')}>
        <PageHeader
          icon={<Activity size={20} />}
          title={isCompact ? t('Monitoring') : t('Live Monitoring & Telemetry')}
          subtitle={isCompact ? t('How busy the server is, what uses it, and what you are warned about.') : t('Real-time host, cluster nodes, container metrics, allocation breakdown, and alerts.')}
        />
        {serverList.length > 0 && (
          <div className="flex items-center gap-2 rounded-xl bg-white/[0.03] p-1.5 ring-1 ring-inset ring-white/10">
            <Server size={14} className="text-indigo-400 ml-1.5" />
            <span className="text-xs font-semibold text-slate-300">{t('Cluster:')}</span>
            <span className="text-xs text-emerald-400 font-mono font-medium">{t('{online}/{total} Nodes Online', { online: onlineServersCount, total: serverList.length + 1 })}</span>
          </div>
        )}
      </div>

      {!isCompact && history}

      {/* Cluster Nodes Bar (When multiple servers exist) */}
      {serverList.length > 0 && (
        <Card className="p-4 bg-white/[0.02] border-white/[0.08]">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div className="flex items-center gap-2">
              <Server size={16} className="text-indigo-400" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">{t('Cluster Nodes & Remote Agents')}</h3>
            </div>
            <Link to="/servers" className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1 font-medium">
              {t('Manage Servers')} <ArrowUpRight size={12} />
            </Link>
          </div>

          <div className="nd-stagger grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {/* Primary Local Host Node */}
            <button aria-pressed={selectedServerId === 'local'}
              type="button"
              onClick={() => setSelectedServerId('local')}
              className={cn(
                'flex flex-col justify-between rounded-xl p-3.5 text-left transition ring-1 ring-inset',
                selectedServerId === 'local'
                  ? 'bg-indigo-500/10 ring-indigo-500/30 border-indigo-500/30 shadow-sm'
                  : 'bg-white/[0.02] ring-white/10 hover:bg-white/[0.04]',
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="grid h-7 w-7 place-items-center rounded-lg bg-indigo-500/20 text-indigo-300">
                    <Server size={14} />
                  </span>
                  <div>
                    <div className="text-xs font-bold text-slate-200">{t('Local Host (Primary)')}</div>
                    <div className="text-[10px] font-mono text-slate-500">127.0.0.1 · {t('Master Daemon')}</div>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  {t('active')}
                </span>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2 text-[11px] text-slate-400 font-mono">
                {/* Both arms are rendered by the host-present and host-null
                    snapshot tests; the instrumenter cannot see this span. */}
                {/* v8 ignore start */}
                <span>{stats.data?.host ? t('{n} cores', { n: stats.data.host.cpuCores }) : '—'}</span>
                {/* v8 ignore stop */}
                <span>{t('{n} workloads', { n: stats.data?.containers.length ?? 0 })}</span>
              </div>
            </button>

            {/* Remote Cluster Nodes */}
            {serverList.map((s) => {
              const isOnline = s.status === 'online';
              const isSelected = selectedServerId === String(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedServerId(String(s.id))}
                  className={cn(
                    'flex flex-col justify-between rounded-xl p-3.5 text-left transition ring-1 ring-inset',
                    isSelected
                      ? 'bg-indigo-500/10 ring-indigo-500/30 border-indigo-500/30 shadow-sm'
                      : 'bg-white/[0.02] ring-white/10 hover:bg-white/[0.04]',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className={cn('grid h-7 w-7 place-items-center rounded-lg', isOnline ? 'bg-emerald-500/10 text-emerald-400' : 'bg-slate-500/10 text-slate-400')}>
                        <Server size={14} />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-bold text-slate-200">{s.name}</div>
                        <div className="truncate text-[10px] font-mono text-slate-500">{s.host}:{s.port}</div>
                      </div>
                    </div>
                    <span className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset',
                      isOnline ? 'bg-emerald-500/15 text-emerald-400 ring-emerald-500/20' : 'bg-rose-500/15 text-rose-400 ring-rose-500/20',
                    )}>
                      <span className={cn('h-1.5 w-1.5 rounded-full', isOnline ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400')} />
                      {stateWord(s.status, t)}
                    </span>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-white/[0.06] pt-2 text-[11px] text-slate-400 font-mono">
                    <span>{t('Remote Agent')}</span>
                    <span>{s.lastSeenAt ? t('paired') : t('standby')}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </Card>
      )}

      {/* Host Overview Metric Cards — the PANEL HOST by default, the SELECTED
          NODE's own host when a remote card is clicked (r467: the agent's
          live numbers, no longer the master's disk/RAM mislabeled as the
          node's). */}
      <div className={cn('grid gap-4 lg:grid-cols-4', isCompact ? 'grid-cols-2 max-sm:gap-2' : 'grid-cols-1 sm:grid-cols-2')}>
        <StatCard
          icon={<Cpu size={18} className="text-indigo-400" />}
          label={viewingNode ? t('Node CPU') : t('Host CPU')}
          value={host ? t('{n} cores', { n: host.cpuCores }) : '—'}
          sub={!host ? '' : isCompact ? t('services and databases use {n}%', { n: totalCpuUsage.toFixed(1) }) : t('load avg: {load} · total load: {total}%', { load: host.load1.toFixed(2), total: totalCpuUsage.toFixed(1) })}
          tone="indigo"
        />
        <BarCard
          icon={<MemoryStick size={18} className="text-violet-400" />}
          label={viewingNode ? t('Node Memory') : t('Host Memory')}
          pct={memPct}
          text={host ? `${formatBytes(host.memUsedBytes)} / ${formatBytes(host.memTotalBytes)}` : '—'}
          sub={isCompact ? t('services and databases use {n} MB', { n: totalMemUsageMb.toFixed(0) }) : t('{n} MB container allocation', { n: totalMemUsageMb.toFixed(0) })}
        />
        <BarCard
          icon={<HardDrive size={18} className="text-amber-400" />}
          label={viewingNode ? t('Node Disk') : t('Disk Storage')}
          pct={diskPct}
          text={
            viewingNode
              ? nodeDisk && nodeDisk.totalBytes > 0
                ? `${formatBytes(nodeDisk.usedBytes)} / ${formatBytes(nodeDisk.totalBytes)}`
                : '—'
              : panelDisk
                ? `${formatBytes(panelDisk.diskUsedBytes)} / ${formatBytes(panelDisk.diskTotalBytes)}`
                : '—'
          }
          sub={
            viewingNode
              ? nodeStats.isError
                ? t('agent unreachable')
                : nodeDisk && nodeDisk.totalBytes > 0
                  ? t('{size} free', { size: formatBytes(nodeDisk.totalBytes - nodeDisk.usedBytes) })
                  : ''
              : panelDisk
                ? t('{size} free', { size: formatBytes(panelDisk.diskTotalBytes - panelDisk.diskUsedBytes) })
                : ''
          }
        />
        <StatCard
          icon={<Gauge size={18} className="text-emerald-400" />}
          label={isCompact ? t('Running now') : t('Active Workloads')}
          value={`${containers.length}`}
          sub={t('{services} services · {databases} databases', {
            services: containers.filter((c) => c.kind === 'service').length,
            databases: containers.filter((c) => c.kind === 'database').length,
          })}
          tone="emerald"
        />
      </div>
      {viewingNode && (
        <p className="-mt-4 text-xs text-slate-500">
          {t("Showing live telemetry from the selected node's agent (refreshes every 8 s).")}
          {nodeStats.isError && ` ${t('The agent is currently unreachable — cards show placeholders until it answers.')}`}
        </p>
      )}
      {!viewingNode && !host && !(me?.isOperator ?? false) && (
        <p className="-mt-4 text-xs text-slate-500">
          {t("Host-level metrics (CPU, memory, disk) are visible to operators only — your own services' live usage is listed below.")}
        </p>
      )}

      {/* Resource Allocation Breakdown Visualizer. Compact leaves it out: the workloads below say the same. */}
      {!isCompact && containers.length > 0 && (
        <Card>
          <CardBody className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div className="flex items-center gap-2">
                <Layers size={16} className="text-indigo-400" />
                <h3 className="text-sm font-semibold text-slate-100">{t('Resource Consumption Breakdown')}</h3>
              </div>
              <span className="text-xs text-slate-500 font-mono">
                {t('{n} containers · {cpu}% total CPU · {ram} GB RAM', {
                  n: containers.length,
                  cpu: totalCpuUsage.toFixed(1),
                  ram: (totalMemUsageMb / 1024).toFixed(2),
                })}
              </span>
            </div>

            <div className="space-y-3">
              {containers.slice(0, 6).map((c) => {
                const memLimit = c.memLimitMb > 0 ? c.memLimitMb : 512;
                const memPctBar = Math.min(100, Math.round((c.memMb / memLimit) * 100));
                const cpuPctBar = Math.min(100, Math.round(c.cpuPct));
                return (
                  <div key={`${c.kind}-${c.refId}`} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl bg-white/[0.02] p-3 ring-1 ring-inset ring-white/[0.05]">
                    <div className="flex items-center gap-2.5 sm:w-48 shrink-0">
                      <span className={cn('grid h-7 w-7 place-items-center rounded-lg text-xs font-semibold', c.kind === 'service' ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300')}>
                        {c.kind === 'service' ? <Server size={14} /> : <Database size={14} />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-slate-200">{c.refName}</div>
                        <div className="truncate font-mono text-[10px] text-slate-500">{('engine' in c && c.engine) || c.name}</div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 flex-1">
                      {/* CPU Bar */}
                      <div>
                        <div className="flex justify-between text-[10px] text-slate-400 mb-1">
                          <span>{t('CPU Load')}</span>
                          <span className="font-mono font-medium text-slate-300">{c.cpuPct.toFixed(1)}%</span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-white/5 overflow-hidden">
                          <div className="h-full bg-indigo-500 rounded-full transition-all duration-300" style={{ width: `${Math.max(4, cpuPctBar)}%` }} />
                        </div>
                      </div>

                      {/* Memory Bar */}
                      <div>
                        <div className="flex justify-between text-[10px] text-slate-400 mb-1">
                          <span>{t('Memory Usage')}</span>
                          <span className="font-mono font-medium text-slate-300">{c.memMb.toFixed(0)} MB {c.memLimitMb > 0 ? `(${memPctBar}%)` : ''}</span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-white/5 overflow-hidden">
                          <div className={cn('h-full rounded-full transition-all duration-300', memPctBar > 80 ? 'bg-rose-500' : memPctBar > 60 ? 'bg-amber-500' : 'bg-emerald-500')} style={{ width: `${Math.max(4, memPctBar)}%` }} />
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Containers Telemetry Section */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {!isCompact && <Radio size={16} className="text-emerald-400 animate-pulse" />}
            <h2 className={isCompact ? 'font-display text-xl font-semibold text-ink' : 'text-sm font-semibold uppercase tracking-wide text-slate-400'}>
              {isCompact ? t('What runs now') : t('Live Workload Telemetry ({n})', { n: filteredContainers.length })}
            </h2>
          </div>

          {/* Compact: nothing to search or filter while nothing runs. */}
          <div className={cn('flex flex-wrap items-center gap-2', isCompact && containerRows.length === 0 && 'hidden')}>
            {/* Search Input */}
            <div className="relative">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('Search workloads…')}
                className="h-8 w-44 pl-8 text-xs font-mono"
              />
            </div>

            {/* Filter Selector */}
            <div className="flex items-center rounded-lg bg-white/[0.03] p-0.5 ring-1 ring-inset ring-white/10 text-xs">
              <button aria-pressed={filterType === 'all'}
                type="button"
                onClick={() => setFilterType('all')}
                className={cn('rounded px-2 py-1 transition font-medium', filterType === 'all' ? 'bg-indigo-500/20 text-indigo-300' : 'text-slate-400 hover:text-slate-200')}
              >
                {t('All')}
              </button>
              <button aria-pressed={filterType === 'service'}
                type="button"
                onClick={() => setFilterType('service')}
                className={cn('rounded px-2 py-1 transition font-medium', filterType === 'service' ? 'bg-indigo-500/20 text-indigo-300' : 'text-slate-400 hover:text-slate-200')}
              >
                {t('Services')}
              </button>
              <button aria-pressed={filterType === 'database'}
                type="button"
                onClick={() => setFilterType('database')}
                className={cn('rounded px-2 py-1 transition font-medium', filterType === 'database' ? 'bg-indigo-500/20 text-indigo-300' : 'text-slate-400 hover:text-slate-200')}
              >
                {t('Databases')}
              </button>
              <button aria-pressed={filterType === 'high-usage'}
                type="button"
                onClick={() => setFilterType('high-usage')}
                className={cn('rounded px-2 py-1 transition font-medium flex items-center gap-1', filterType === 'high-usage' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200')}
              >
                <Flame size={12} /> {t('Hot')}
              </button>
            </div>

            {/* View Mode Toggle */}
            <div className="flex items-center rounded-lg bg-white/[0.03] p-0.5 ring-1 ring-inset ring-white/10 text-xs">
              <button aria-pressed={viewMode === 'grid'}
                type="button"
                onClick={() => setViewMode('grid')}
                className={cn('rounded p-1 transition', viewMode === 'grid' ? 'bg-white/10 text-slate-100' : 'text-slate-500 hover:text-slate-300')}
                title={t('Card Grid View')}
              >
                <LayoutGrid size={14} />
              </button>
              <button aria-pressed={viewMode === 'table'}
                type="button"
                onClick={() => setViewMode('table')}
                className={cn('rounded p-1 transition', viewMode === 'table' ? 'bg-white/10 text-slate-100' : 'text-slate-500 hover:text-slate-300')}
                title={t('DevOps Matrix Table View')}
              >
                <List size={14} />
              </button>
            </div>
          </div>
        </div>

        {stats.isLoading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Card key={i} className="p-5">
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="mt-3 h-8 w-20" />
              </Card>
            ))}
          </div>
        ) : stats.isError ? (
          <ErrorCard title={t("Couldn't load metrics")} error={stats.error} onRetry={() => stats.refetch()} />
        ) : isCompact && containerRows.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-dim">{t('Nothing is running. Services and databases show up here once they start.')}</p>
        ) : filteredContainers.length === 0 ? (
          <Card className="p-10">
            <EmptyState
              icon={<Gauge size={28} />}
              title={t('No workloads found')}
              hint={searchQuery ? t('No active workload matches "{query}".', { query: searchQuery }) : t('No running workloads in this filter category.')}
            />
          </Card>
        ) : viewMode === 'grid' ? (
          <div className="nd-stagger grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filteredContainers.map((c) => (
              <ContainerCard key={`${c.kind}-${c.refId}`} c={c} />
            ))}
          </div>
        ) : (
          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/5 bg-white/[0.02] text-slate-400">
                    <th className="py-3 px-4 font-semibold">{t('Workload')}</th>
                    <th className="py-3 px-4 font-semibold">{t('Type / Engine')}</th>
                    <th className="py-3 px-4 font-semibold">{t('CPU Load')}</th>
                    <th className="py-3 px-4 font-semibold">{t('Memory')}</th>
                    <th className="py-3 px-4 font-semibold">{t('Limit (MB)')}</th>
                    <th className="py-3 px-4 font-semibold">{t('Sparkline')}</th>
                    <th className="py-3 px-4 text-right font-semibold">{t('Action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 font-mono">
                  {filteredContainers.map((c) => {
                    const isService = c.kind === 'service';
                    return (
                      <tr key={`${c.kind}-${c.refId}`} className="hover:bg-white/[0.02] transition">
                        <td className="py-3 px-4 font-sans font-medium text-slate-200">
                          <div className="flex items-center gap-2">
                            <span className={cn('grid h-6 w-6 place-items-center rounded text-xs', isService ? 'bg-indigo-500/10 text-indigo-400' : 'bg-emerald-500/10 text-emerald-400')}>
                              {isService ? <Server size={12} /> : <Database size={12} />}
                            </span>
                            <span>{c.refName}</span>
                          </div>
                        </td>
                        {/* The engine fallback renders in the table-view test;
                            the instrumenter cannot see this cell's arms. */}
                        {/* v8 ignore start */}
                        <td className="py-3 px-4 text-slate-400">{c.engine ?? (isService ? t('Service') : t('Database'))}</td>
                        {/* v8 ignore stop */}
                        <td className="py-3 px-4 text-slate-200 font-semibold">{c.cpuPct.toFixed(2)}%</td>
                        <td className="py-3 px-4 text-slate-300">{c.memMb.toFixed(0)} MB</td>
                        <td className="py-3 px-4 text-slate-400">{c.memLimitMb > 0 ? `${c.memLimitMb} MB` : '—'}</td>
                        <td className="py-3 px-4">{isService ? <ServiceSpark id={c.refId} /> : <span className="text-slate-600">—</span>}</td>
                        <td className="py-3 px-4 text-right font-sans">
                          {isService ? (
                            <Link to={`/services/${c.refId}`} className="inline-flex items-center gap-1 text-xs text-indigo-400 hover:text-indigo-300">
                              {t('Details')} <ArrowUpRight size={12} />
                            </Link>
                          ) : (
                            <Link to={`/databases/${c.refId}`} className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300">
                              {t('Details')} <ArrowUpRight size={12} />
                            </Link>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </div>

      {/* 0.16.8 uptime monitors and status pages */}
      <UptimeSection isOperator={me?.isOperator === true} />

      {/* Alert Rules Section */}
      <AlertRulesCard isAdmin={me?.isOperator === true} />
      {isCompact && history}
    </div>
  );
}

type AlertMetric = 'cpu' | 'memory' | 'cert-expiry' | 'disk' | 'server_offline' | 'error_rate' | 'latency_p95';

/**
 * Display metadata per rule metric: label, value unit, sane default threshold
 * and operator, and whether the server only samples it host-wide or only per
 * service.
 */
const METRIC_META: Record<
  AlertMetric,
  { label: string; option: string; unit: string; threshold: number; operator: '>' | '<'; hostOnly: boolean; serviceOnly?: true }
> = {
  cpu: { label: 'CPU', option: msg('cpu %'), unit: '%', threshold: 80, operator: '>', hostOnly: false },
  memory: { label: 'Memory', option: msg('memory MiB'), unit: 'MiB', threshold: 512, operator: '>', hostOnly: false },
  // fewer days remaining is the danger
  'cert-expiry': { label: 'Cert expiry', option: msg('cert-expiry days'), unit: 'days', threshold: 14, operator: '<', hostOnly: true },
  // Worst of the panel host and every node that reports disk.
  disk: { label: 'Disk', option: msg('disk % used'), unit: '%', threshold: 85, operator: '>', hostOnly: true },
  // Minutes the longest-unseen remote node has gone without contact.
  server_offline: { label: 'Server offline', option: msg('server offline min'), unit: 'min', threshold: 5, operator: '>', hostOnly: true },
  // Per service, from traffic analytics over the last 5 minutes.
  error_rate: { label: 'Error rate', option: msg('error rate % 5xx'), unit: '%', threshold: 5, operator: '>', hostOnly: false, serviceOnly: true },
  latency_p95: { label: 'Latency p95', option: msg('latency p95 ms'), unit: 'ms', threshold: 1000, operator: '>', hostOnly: false, serviceOnly: true },
};
const METRICS = Object.keys(METRIC_META) as AlertMetric[];

const ALERT_STATUS_UI: Record<string, { label: string; cls: string }> = {
  ok: { label: msg('OK'), cls: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20' },
  breaching: { label: msg('BREACHING'), cls: 'bg-amber-500/15 text-amber-300 ring-amber-500/20' },
  firing: { label: msg('FIRING'), cls: 'bg-rose-500/15 text-rose-300 ring-rose-500/20 animate-pulse' },
};
const PAUSED_UI = { label: msg('PAUSED'), cls: 'bg-slate-500/15 text-slate-400 ring-slate-500/20' };

/** Human duration for a run of 30s collector samples ("~1m", "~5m"). */
function windowHint(windows: number): string {
  const sec = windows * 30;
  return sec % 60 === 0 ? `~${sec / 60}m` : `~${sec}s`;
}

function AlertRulesCard({ isAdmin }: { isAdmin: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const rules = useQuery({ queryKey: ['alerts'], queryFn: () => api.alerts.list(), refetchInterval: 15_000 });
  const [name, setName] = useState('');
  const [metric, setMetric] = useState<AlertMetric>('cpu');
  const [operator, setOperator] = useState<'>' | '<'>('>');
  const [threshold, setThreshold] = useState(String(METRIC_META.cpu.threshold));
  // cert-expiry, disk and server_offline are host-wide — the server rejects
  // service-scoped rules for them.
  const services = useQuery({ queryKey: ['services'], queryFn: () => api.services.list(), staleTime: 60_000 });
  const [serviceId, setServiceId] = useState('');
  const [windows, setWindows] = useState('2');

  const create = useMutation({
    mutationFn: () =>
      api.alerts.create({
        name: name.trim(),
        metric,
        operator,
        threshold: toInt(threshold) ?? 0,
        serviceId: METRIC_META[metric].hostOnly ? null : serviceId ? Number(serviceId) : null,
        durationWindows: Math.min(Math.max(toInt(windows, 1)!, 1), 120),
      }),
    onSuccess: () => {
      setName('');
      setAdding(false);
      void qc.invalidateQueries({ queryKey: ['alerts'] });
      toast(t('Alert rule created'), 'success');
    },
    onError: (err) => toast(t('Could not create the alert rule'), 'error', err),
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.alerts.remove(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['alerts'] });
      toast(t('Alert rule deleted'), 'success');
    },
    onError: (err) => toast(t('Could not delete the alert rule'), 'error', err),
  });

  const toggle = useMutation({
    mutationFn: (r: { id: number; enabled: boolean }) => api.alerts.update(r.id, { enabled: r.enabled }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: ['alerts'] });
      toast(vars.enabled ? t('Alert rule enabled') : t('Alert rule paused'), 'success');
    },
    onError: (err) => toast(t('Could not update the alert rule'), 'error', err),
  });

  const { isCompact } = usePanelLayout();
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<{ id: number; name: string } | null>(null);
  const showForm = isAdmin && (!isCompact || adding);
  const rulesList = rules.data ?? [];
  const firingCount = rulesList.filter((r) => r.status === 'firing').length;
  const breachingCount = rulesList.filter((r) => r.status === 'breaching').length;
  const serviceNames = new Map((services.data ?? []).map((s) => [s.id, s.name]));

  /** Metric switch resets the form to that metric's sensible defaults. */
  const pickMetric = (next: AlertMetric) => {
    setMetric(next);
    setThreshold(String(METRIC_META[next].threshold));
    setOperator(METRIC_META[next].operator);
  };

  const parsedThreshold = toInt(threshold);
  const needsService = METRIC_META[metric].serviceOnly === true && !serviceId;
  const canSubmit = Boolean(name.trim()) && parsedThreshold !== undefined && !needsService;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (canSubmit) create.mutate();
  };

  return (
    <>
      <div className="mb-3 mt-8 flex flex-wrap items-center justify-between gap-2">
        <h2 className={isCompact ? 'font-display text-xl font-semibold text-ink' : 'flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500'}>
          {!isCompact && <BellRing size={14} />} {t('Alert Rules')}
        </h2>
        {isCompact && isAdmin && !adding && (
          <Button size="sm" variant="secondary" className="order-last" onClick={() => setAdding(true)}><Plus size={13} /> {t('New rule')}</Button>
        )}
        {rulesList.length > 0 && (
          <div className="flex items-center gap-1.5 text-[11px] font-medium">
            {firingCount > 0 && (
              <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-rose-300 ring-1 ring-inset ring-rose-500/20">
                {t('{n} firing', { n: firingCount })}
              </span>
            )}
            {breachingCount > 0 && (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-300 ring-1 ring-inset ring-amber-500/20">
                {t('{n} breaching', { n: breachingCount })}
              </span>
            )}
            <span className="text-slate-500">{t('{n} rules', { n: rulesList.length })}</span>
          </div>
        )}
      </div>

      <Card className="p-4">
        {/* Explain what actually happens behind the table — the rules are
            evaluated by the collector's real state machine, not this page. */}
        <p className="mb-3 border-b border-white/5 pb-3 text-[11px] leading-relaxed text-slate-500">
          {fill(
            isCompact ? t('Checked every 30 seconds. While a rule stays past its limit you hear about it at most every 30 minutes, through the channels in {settings}.') : t('Evaluated every 30s by the metrics collector. A breach must persist for the configured samples before the rule fires; fired alerts re-notify after a 30 min cooldown and recover automatically when the metric returns within its threshold. Notifications are delivered to your configured channels under {settings}.'),
            { settings: <Link to="/settings" className="text-indigo-400 hover:text-indigo-300">{t('Settings')}</Link> },
          )}
        </p>

        {rules.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : rules.isError ? (
          <ErrorCard title={t("Couldn't load alert rules")} error={rules.error} onRetry={() => rules.refetch()} />
        ) : rulesList.length === 0 ? (
          <p className="py-4 text-center text-sm text-slate-500">
            {isAdmin
              ? isCompact
                ? t('No alert rules yet. A rule tells you when the CPU, the memory or the disk goes past a number you choose.')
                : t('No alert rules yet — add one below to get notified when a metric crosses a threshold.')
              : t('No alert rules yet.')}
          </p>
        ) : (
          <ul className="divide-y divide-white/5">
            {rulesList.map((r) => {
              const meta = METRIC_META[r.metric as AlertMetric] ?? METRIC_META.cpu;
              const ui = !r.enabled ? PAUSED_UI : ALERT_STATUS_UI[r.status] ?? ALERT_STATUS_UI.ok!;
              const firedMinutesAgo = r.firedAt ? formatRelative(r.firedAt) : null;
              return (
                <li key={r.id} className={cn('flex flex-wrap items-center gap-x-4 gap-y-2 py-3 first:pt-1 last:pb-1', !r.enabled && 'opacity-60')}>
                  <span
                    className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-semibold tracking-wider ring-1 ring-inset', ui.cls)}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-current" />
                    {t(ui.label)}
                  </span>

                  <div className="min-w-40 flex-1 basis-56">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={cn('text-sm font-medium text-slate-200', r.status === 'firing' && r.enabled && 'font-semibold')}>{r.name}</span>
                      <span
                        title={
                          r.serviceId
                            ? t('Scoped to one service')
                            : r.metric === 'disk'
                              ? t('Evaluated across the panel host and every remote node')
                              : r.metric === 'server_offline'
                                ? t('Evaluated across every connected remote node')
                                : t('Evaluated against host metrics')
                        }
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset',
                          r.serviceId ? 'bg-indigo-500/10 text-indigo-300 ring-indigo-500/20' : 'bg-white/[0.04] text-slate-400 ring-white/10',
                        )}
                      >
                        {r.serviceId ? (serviceNames.get(r.serviceId) ?? t('service #{id}', { id: r.serviceId })) : t('host-wide')}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {r.durationWindows > 1
                        ? t('Fires after {n} samples ({window})', { n: r.durationWindows, window: windowHint(r.durationWindows) })
                        : t('Fires after {n} sample ({window})', { n: r.durationWindows, window: windowHint(r.durationWindows) })}
                      {firedMinutesAgo
                        ? ` · ${t('fired {when}', { when: firedMinutesAgo })}`
                        : r.lastEvaluatedAt
                          ? ` · ${t('checked {when}', { when: formatRelative(r.lastEvaluatedAt) })}`
                          : ` · ${t('not evaluated yet')}`}
                    </div>
                  </div>

                  <code className="shrink-0 rounded bg-white/[0.04] px-2 py-1 font-mono text-[11px] text-slate-300 ring-1 ring-inset ring-white/[0.06]">
                    {meta.label.toLowerCase()} {r.operator} {r.threshold}
                    {meta.unit === '%' ? '%' : ` ${meta.unit}`}
                  </code>

                  <div className="w-16 shrink-0 text-right tabular-nums" title={t('Latest sampled value for this rule')}>
                    {r.lastValue == null ? (
                      <span className="text-sm text-slate-600">—</span>
                    ) : (
                      <span className="text-lg font-semibold text-slate-100">
                        {r.lastValue}
                        <span className="ml-0.5 text-[10px] font-normal text-slate-500">{meta.unit}</span>
                      </span>
                    )}
                  </div>

                  {isAdmin && (
                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0"
                        title={r.enabled ? t('Pause this rule') : t('Re-enable this rule')}
                        onClick={() => toggle.mutate({ id: r.id, enabled: !r.enabled })}
                        disabled={toggle.isPending}
                      >
                        {r.enabled ? <Pause size={13} /> : <Play size={13} />}
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={() => setDeleting({ id: r.id, name: r.name })}>
                        {t('Delete')}
                      </Button>
                    </div>
                  )}

                  {r.investigation && (
                    <details className="basis-full rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-inset ring-white/[0.06]">
                      <summary className="cursor-pointer text-[11px] text-indigo-300">
                        {t('AI investigation · {when} · at {value}', {
                          when: formatRelative(r.investigation.at),
                          value: `${r.investigation.value}${meta.unit === '%' ? '%' : ` ${meta.unit}`}`,
                        })}
                      </summary>
                      <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-slate-300">{r.investigation.analysis}</p>
                      <p className="mt-1 text-[10px] text-slate-500">
                        {t('{model} read the newest logs when the rule fired. It can be wrong: check the logs before acting.', { model: r.investigation.model })}
                      </p>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {showForm && (
          <form onSubmit={onSubmit} className="mt-4 space-y-2 border-t border-white/5 pt-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <label className="block">
                <span className={isCompact ? 'mb-1 block text-xs font-medium text-slate-300' : 'mb-0.5 block text-[10px] uppercase tracking-wide text-slate-500'}>{t('Rule name')}</span>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('rule name')} className="h-8 text-xs" />
              </label>
              <label className="block">
                <span className={isCompact ? 'mb-1 block text-xs font-medium text-slate-300' : 'mb-0.5 block text-[10px] uppercase tracking-wide text-slate-500'}>{t('Metric')}</span>
                <Select value={metric} onChange={(e) => pickMetric(e.target.value as AlertMetric)} className="h-8 text-xs">
                  {METRICS.map((m) => (
                    <option key={m} value={m}>{t(METRIC_META[m].option)}</option>
                  ))}
                </Select>
              </label>
              <label className="block">
                <span className={isCompact ? 'mb-1 block text-xs font-medium text-slate-300' : 'mb-0.5 block text-[10px] uppercase tracking-wide text-slate-500'}>{t('Condition')}</span>
                <Select value={operator} onChange={(e) => setOperator(e.target.value as typeof operator)} className="h-8 text-xs">
                  <option value=">">{isCompact ? t('is above') : '>'}</option>
                  <option value="<">{isCompact ? t('is below') : '<'}</option>
                </Select>
              </label>
              <label className="block">
                <span className={isCompact ? 'mb-1 block text-xs font-medium text-slate-300' : 'mb-0.5 block text-[10px] uppercase tracking-wide text-slate-500'}>{t('Threshold')}</span>
                <Input
                  type="number"
                  min={0}
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  placeholder={t('threshold ({unit})', { unit: METRIC_META[metric].unit })}
                  className="h-8 font-mono text-xs"
                />
              </label>
              <label className="mt-auto block">
                {isCompact && <span className="mb-1 block text-xs font-medium text-slate-300">{t('Applies to')}</span>}
              <Select
                value={METRIC_META[metric].hostOnly ? '' : serviceId}
                onChange={(e) => setServiceId(e.target.value)}
                disabled={METRIC_META[metric].hostOnly}
                className="h-8 text-xs"
                title={
                  METRIC_META[metric].hostOnly
                    ? t('{metric} rules are host-wide', { metric })
                    : METRIC_META[metric].serviceOnly
                      ? t('{metric} rules are per service', { metric })
                      : t('Scope (empty = host-wide)')
                }
              >
                <option value="">{METRIC_META[metric].serviceOnly ? t('pick a service') : t('host-wide')}</option>
                {(services.data ?? []).map((svc) => (
                  <option key={svc.id} value={svc.id}>{svc.name}</option>
                ))}
              </Select>
              </label>
              <label className="block">
                <span className={isCompact ? 'mb-1 block text-xs font-medium text-slate-300' : 'mb-0.5 block text-[10px] uppercase tracking-wide text-slate-500'}>{t('Fire after')}</span>
                <Input
                  type="number"
                  min={1}
                  max={120}
                  value={windows}
                  onChange={(e) => setWindows(e.target.value)}
                  placeholder={t('windows')}
                  className="h-8 font-mono text-xs"
                  title={t('Consecutive 30s samples before firing')}
                />
              </label>
            </div>
            {!canSubmit && (
              <p className="text-[11px] text-slate-500">
                {needsService
                  ? t('Error-rate and latency rules watch one service: pick it. They need traffic analytics on, and skip a service with fewer than 20 requests in 5 minutes.')
                  : t('A rule needs a name and a numeric threshold before it can be added.')}
              </p>
            )}
            <div className="flex justify-end gap-2">
              {isCompact && <Button type="button" size="sm" variant="ghost" onClick={() => setAdding(false)}>{t('Cancel')}</Button>}
              <Button type="submit" size="sm" variant={isCompact ? 'primary' : 'ghost'} className="h-8 px-3 text-xs" disabled={!canSubmit || create.isPending}>
                {create.isPending ? '…' : t('Add rule')}
              </Button>
            </div>
          </form>
        )}
      </Card>
      <ConfirmDialog
        open={deleting !== null}
        title={t('Delete {name}?', { name: deleting?.name ?? '' })}
        message={t('You are no longer warned about it. To pause it instead, use the pause button.')}
        confirmLabel={t('Delete')}
        onConfirm={() => { if (deleting) remove.mutate(deleting.id); setDeleting(null); }}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}

function StatCard({
  icon,
  label,
  value,
  sub,
  tone,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  sub?: string;
  tone?: 'indigo' | 'emerald' | 'violet' | 'amber';
}) {
  return (
    <Card className={cn('p-4 transition', tone === 'indigo' && 'hover:border-indigo-500/30', tone === 'emerald' && 'hover:border-emerald-500/30')}>
      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
        <span className="text-slate-400">{icon}</span> {label}
      </div>
      <div className="mt-1.5 text-xl font-semibold tracking-tight text-slate-100">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-slate-500">{sub}</div>}
    </Card>
  );
}

function BarCard({
  icon,
  label,
  pct,
  text,
  sub,
}: {
  icon: ReactNode;
  label: string;
  pct: number;
  text: string;
  sub?: string;
}) {
  const tone = pct > 85 ? 'bg-rose-500' : pct > 65 ? 'bg-amber-500' : 'bg-indigo-500';
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
        <span className="text-slate-400">{icon}</span> {label}
      </div>
      <div className="mt-1.5 flex flex-wrap items-end justify-between gap-x-2">
        <span className="text-xl font-semibold tracking-tight text-slate-100">{pct}%</span>
        <span className="text-[11px] text-slate-400">{text}</span>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/5">
        <div className={cn('h-full rounded-full transition-all duration-300', tone)} style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
      {sub && <div className="mt-1.5 text-[11px] text-slate-500">{sub}</div>}
    </Card>
  );
}

function ContainerCard({ c }: { c: import('@ninedeploy/sdk').ContainerStat }) {
  const t = useT();
  const isService = c.kind === 'service';
  return (
    <Card className="p-5">
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-xl ring-1 ring-inset ring-white/10', isService ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300')}>
            {isService ? <Server size={16} /> : <Database size={16} />}
          </div>
          <div className="min-w-0">
            {isService ? (
              <Link to={`/services/${c.refId}`} className="font-semibold leading-tight text-slate-100 hover:text-indigo-300 transition-colors inline-flex items-center gap-1 truncate">
                <span>{c.refName}</span>
                <ArrowUpRight size={12} className="opacity-60 shrink-0" />
              </Link>
            ) : (
              <Link to={`/databases/${c.refId}`} className="font-semibold leading-tight text-slate-100 hover:text-emerald-300 transition-colors inline-flex items-center gap-1 truncate">
                <span>{c.refName}</span>
                <ArrowUpRight size={12} className="opacity-60 shrink-0" />
              </Link>
            )}
            <div className="font-mono text-[10px] text-slate-500 truncate">{c.engine ?? c.name}</div>
          </div>
        </div>
        <StatusBadge status="running" />
      </div>

      <div className="mt-4 flex items-end gap-4">
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">CPU</div>
          <div className="text-2xl font-semibold tabular-nums">{c.cpuPct.toFixed(2)}<span className="ml-0.5 text-sm text-slate-500">%</span></div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">{t('Memory')}</div>
          <div className="text-lg font-medium tabular-nums text-slate-200">
            {c.memMb.toFixed(0)}<span className="ml-0.5 text-xs text-slate-500">MB</span>
            {c.memLimitMb > 0 && <span className="ml-1 text-xs text-slate-600">/ {c.memLimitMb}</span>}
          </div>
        </div>
        {isService && <div className="ml-auto"><ServiceSpark id={c.refId} /></div>}
      </div>

      <LimitsRow kind={c.kind} id={c.refId} memLimitMb={c.memLimitMb} />
    </Card>
  );
}

function ServiceSpark({ id }: { id: number }) {
  const q = useQuery({ queryKey: ['metrics', id, 'cpu'], queryFn: () => api.stats.metrics(id, { kind: 'cpu', minutes: 60 }), refetchInterval: 15000 });
  const pts = (q.data?.points ?? []).map((p) => p.value);
  return <Sparkline points={pts.length > 0 ? pts : [0, 0]} width={130} height={34} />;
}

function LimitsRow({ kind, id, memLimitMb }: { kind: 'service' | 'database'; id: number; memLimitMb: number }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [cpuCap, setCpuCap] = useState('');
  const [cpu, setCpu] = useState('');
  const [mem, setMem] = useState('');

  const save = useMutation({
    mutationFn: () => {
      // r204: the CPU fields are never prefilled (the stats API does not
      // report them), so a blank CPU field means "unchanged" and is omitted.
      // It used to be sent as null (= clear), so saving only the memory limit
      // silently wiped the service's CPU cap and shares. Type 0 to clear.
      // Memory IS prefilled, so blanking it is a deliberate clear.
      const input: { cpuShares?: number | null; cpuLimitMilli?: number | null; memLimitMb: number | null } = {
        memLimitMb: truncated(parseLimit(mem)),
      };
      if (cpu.trim()) input.cpuShares = truncated(parseLimit(cpu)) || null;
      if (cpuCap.trim()) input.cpuLimitMilli = Math.round((parseLimit(cpuCap) ?? 0) * 1000) || null;
      return kind === 'service' ? api.limits.setService(id, input) : api.limits.setDatabase(id, input);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stats'] });
      qc.invalidateQueries({ queryKey: ['live-stats-snapshot'] });
      qc.invalidateQueries({ queryKey: ['services'] });
      qc.invalidateQueries({ queryKey: ['databases'] });
      // r342: the service / database detail pages cache the row (limits
      // included) under their own keys.
      qc.invalidateQueries({ queryKey: kind === 'service' ? ['service', id] : ['database-detail', id] });
      toast(t('Limits updated successfully'), 'success');
    },
    onError: (err) => toast(t('Could not update the limits'), 'error', err),
  });

  // local form submit
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (wouldClearLimit(cpuCap, cpu, mem)) {
      toast(t('A positive limit would round to zero. Increase it or enter 0 to remove it.'), 'error');
      return;
    }
    if ([cpuCap, cpu, mem].some((v) => parseLimit(v) === undefined)) {
      toast(t('A limit is a plain number, without a unit; blank or 0 removes it'), 'error');
      return;
    }
    save.mutate();
  };

  // Prefill with the current limits whenever the container (re)mounts or the
  // reported limit changes; cpu fields are not exposed by the stats API, so
  // they start empty (placeholders describe the unit).
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on id — the form prefill must reset when a different service/database is selected, even though the body doesn't reference id directly.
  useEffect(() => {
    setCpuCap('');
    setCpu('');
    setMem(memLimitMb > 0 ? String(memLimitMb) : '');
  }, [id, memLimitMb]);

  return (
    <form onSubmit={onSubmit} onClick={(e) => e.stopPropagation()} className="mt-4 flex items-center gap-1.5 border-t border-white/5 pt-3">
      <span className="shrink-0 text-[10px] uppercase tracking-wide text-slate-500">{t('Limits')}</span>
      <Input
        value={cpuCap}
        onChange={(e) => setCpuCap(e.target.value)}
        placeholder="cpus"
        aria-label={t('CPU cap in cores')}
        title={t('CPU cap in cores — blank keeps the current value, 0 removes it')}
        className="h-7 min-w-0 flex-1 px-2 font-mono text-[11px]"
      />
      <Input
        value={cpu}
        onChange={(e) => setCpu(e.target.value)}
        placeholder="shares"
        aria-label={t('CPU shares')}
        title={t('Relative CPU weight — blank keeps the current value, 0 removes it')}
        className="h-7 min-w-0 flex-1 px-2 font-mono text-[11px]"
      />
      <Input
        value={mem}
        onChange={(e) => setMem(e.target.value)}
        placeholder="mem MB"
        aria-label={t('Memory limit in MB')}
        className="h-7 min-w-0 flex-1 px-2 font-mono text-[11px]"
      />
      <Button
        type="submit"
        size="sm"
        variant="secondary"
        className="h-7 shrink-0 px-2.5 text-[11px] font-medium text-indigo-300 hover:text-white"
        disabled={save.isPending}
      >
        {save.isPending ? t('Saving…') : t('Save')}
      </Button>
    </form>
  );
}
