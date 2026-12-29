import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { ServiceLifecycleView } from '@ninedeploy/sdk';
import {
  Activity, ArrowLeft, Boxes, ChevronDown, Copy, Download, ExternalLink, FileCode2, FileStack, FolderTree, GitBranch, Globe, HardDrive, KeyRound, LayoutDashboard, Network, Play, Rocket, RotateCcw, Settings, ShieldAlert, Square, Terminal, Workflow,
} from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, authedFetch } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { ContainerTerminal } from '../../components/ContainerTerminal.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, ConfirmDialog, ErrorCard, Skeleton, cn } from '../../components/ui.js';
import { downloadBlob } from '../../lib/format.js';
import { OverviewTab } from './OverviewTab.js';
import { ServiceHeader } from './ServiceHeader.js';
import { ServiceOverview } from './ServiceOverview.js';
import { ServiceTrafficCard } from './ServiceTrafficCard.js';
import { ArchitectureTab } from './ArchitectureTab.js';
import { ManifestTab } from './ManifestTab.js';
import { ComposeTab } from './ComposeTab.js';
import { RuntimeLogsCard } from './RuntimeLogsCard.js';
import { ShippedLogSearchCard } from './ShippedLogSearchCard.js';
import { ErrorsCard } from './ErrorsCard.js';
import { DeploysTab, IN_FLIGHT, WAITING } from './DeploysTab.js';
import { UploadSourceCard } from '../../components/UploadSource.js';
import { EnvironmentTab } from './EnvironmentTab.js';
import { NetworkTab } from './NetworkTab.js';
import { VolumesTab } from './VolumesTab.js';
import { SettingsTab } from './SettingsTab.js';
import { FrameworkTab } from './FrameworkTab.js';
import { ActivityTab } from './ActivityTab.js';
import { CiTab } from './CiTab.js';
import { DangerZone } from './DangerZone.js';
import { CanaryPanel } from './CanaryPanel.js';
import { ServiceStatusBadge, SleepActions, NodeSleepState } from './SleepState.js';
import { NodeLifecycleCard } from './NodeLifecycleCard.js';

import { ContainerFileBrowser } from '../../components/ContainerFileBrowser.js';
import { ServiceDomainLauncher } from '../../components/ServiceDomainLauncher.js';
import { fill, msg, useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';

type TabId = 'overview' | 'terminal' | 'architecture' | 'manifest' | 'compose' | 'deploys' | 'ci' | 'environment' | 'network' | 'volumes' | 'files' | 'framework' | 'settings' | 'activity' | 'danger';

const SERVICE_TABS: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: msg('Overview'), icon: LayoutDashboard },
  { id: 'terminal', label: msg('Terminal & Exec'), icon: Terminal },
  { id: 'architecture', label: msg('Architecture'), icon: Network },
  { id: 'manifest', label: msg('Manifest & Traefik'), icon: FileCode2 },
  // Inline compose stacks only — see `visibleTabs`.
  { id: 'compose', label: msg('Compose File'), icon: FileStack },
  { id: 'deploys', label: msg('Deploys'), icon: Rocket },
  { id: 'ci', label: msg('CI'), icon: Workflow },
  { id: 'environment', label: msg('Environment'), icon: KeyRound },
  { id: 'network', label: msg('Network & Domains'), icon: Globe },
  { id: 'volumes', label: msg('Volumes & Storage'), icon: HardDrive },
  { id: 'files', label: msg('File Browser'), icon: FolderTree },
  { id: 'framework', label: msg('Framework'), icon: Boxes },
  { id: 'settings', label: msg('Settings'), icon: Settings },
  { id: 'activity', label: msg('Activity Logs'), icon: Activity },
  { id: 'danger', label: msg('Danger Zone'), icon: ShieldAlert },
];

/**
 * A3 compact layout: the same tabs and `?tab=` keys (deep links, journeys and
 * help topics keep working), six of them up front under shorter names and
 * the rest under "More", which opens by itself when one of them is active.
 */
const COMPACT_PRIMARY: TabId[] = ['overview', 'deploys', 'environment', 'network', 'activity', 'settings'];
const COMPACT_MORE: TabId[] = ['volumes', 'terminal', 'files', 'manifest', 'compose', 'ci', 'framework', 'architecture', 'danger'];
const COMPACT_LABEL: Partial<Record<TabId, string>> = { network: msg('Domains'), activity: msg('Logs') };

/** Past tense for the lifecycle toast (`${action}ed` read "Service stoped"). */
const LIFECYCLE_DONE = { stop: msg('Service stopped'), start: msg('Service started'), restart: msg('Service restarted') } as const;
const LIFECYCLE_SUPERSEDED = {
  start: msg('Start request superseded by a newer action'),
  stop: msg('Stop request superseded by a newer action'),
  restart: msg('Restart request superseded by a newer action'),
} as const;
const LIFECYCLE_PENDING = {
  start: msg('Start requested; runtime verification is pending'),
  stop: msg('Stop requested; runtime verification is pending'),
  restart: msg('Restart requested; runtime verification is pending'),
} as const;

export function ServiceDetail() {
  const t = useT();
  const params = useParams();
  const id = Number(params['id']);
  const qc = useQueryClient();
  const { user } = useAuth();
  const { toast } = useToast();
  const [activeDeploy, setActiveDeploy] = useState<number | null>(null);
  const [searchParams] = useSearchParams();
  // The tab is OWNED by `?tab=` on every render of this route, not read
  // once: React Router keeps this component mounted across param changes,
  // so a `useState` initializer ignores later `?tab=` deep links (e.g.
  // "View Live Logs →" linking to /services/5?tab=deploys from Overview).
  const tabParam = searchParams.get('tab');
  const switchTab = (next: TabId) => {
    const sp = new URLSearchParams(searchParams);
    if (next === 'overview') sp.delete('tab');
    else sp.set('tab', next);
    navigate({ search: sp.toString() });
  };
  const navigate = useNavigate();
  const { isCompact } = usePanelLayout();
  const [moreOpen, setMoreOpen] = useState(false);

  // A non-numeric :id (e.g. /services/abc) must not leak NaN into every
  // query/mutation — treat it as "not found" and bounce to the list.
  useEffect(() => {
    if (!Number.isInteger(id) || id <= 0) navigate('/services', { replace: true });
  }, [id, navigate]);

  const service = useQuery({
    queryKey: ['service', id],
    queryFn: () => api.services.get(id),
    enabled: Number.isInteger(id),
    refetchInterval: (q) => (q.state.data?.status === 'deploying' ? 2000 : false),
  });
  const lifecycleState = useQuery({
    queryKey: ['service-lifecycle', id], queryFn: () => api.services.lifecycle(id),
    enabled: service.data?.type === 'docker' && service.data.serverId != null && service.data.orchestrator !== 'swarm',
    refetchInterval: query => query.state.data?.command && !['completed', 'superseded'].includes(query.state.data.command.phase) ? 1000 : 30_000,
  });
  const lifecycleCommand = lifecycleState.data?.command;
  useEffect(() => {
    if (lifecycleCommand?.current && lifecycleCommand.phase === 'completed') {
      void qc.invalidateQueries({ queryKey: ['service', id] });
      void qc.invalidateQueries({ queryKey: ['services'] });
    }
  }, [lifecycleCommand, id, qc]);
  const deploys = useQuery({
    queryKey: ['deploys', id],
    queryFn: () => api.deploys.list(id),
    enabled: Number.isInteger(id),
    // 0.16.13: a deploy waiting for approval is not in flight, but it changes
    // when an admin decides — keep looking, more slowly.
    refetchInterval: (q) =>
      q.state.data?.some((d) => IN_FLIGHT.includes(d.status))
        ? 2000
        : q.state.data?.some((d) => d.status === WAITING)
          ? 10_000
          : false,
  });

  // A new service id must not inherit the previous service's selected
  // deployment: the route element is reused, so state keyed to the old id
  // would open a deploy-logs stream for a deployment that does not belong
  // to this service. React's recommended "adjust state on prop change"
  // pattern. Object.is, not !==: /services/abc yields id=NaN and NaN !== NaN
  // would loop re-renders forever.
  const [prevId, setPrevId] = useState(id);
  if (!Object.is(prevId, id)) {
    setPrevId(id);
    setActiveDeploy(null);
  }

  // Follow the newest deployment while the user is on the newest one. r211:
  // a redeploy queued from another tab (compose save, volume attach/detach)
  // used to leave the Deploys tab on the previous build's log; an explicitly
  // picked older deployment is still left alone.
  const latestSeenRef = useRef<number | null>(null);
  useEffect(() => {
    const latest = deploys.data?.[0]?.id;
    if (latest == null) return;
    if (activeDeploy == null || activeDeploy === latestSeenRef.current) setActiveDeploy(latest);
    latestSeenRef.current = latest;
  }, [deploys.data, activeDeploy]);

  // Redeploying a LIVE service is intentional but easy to hit by accident —
  // the button sits next to Restart/Stop — so a running service requires a
  // confirmation before the build is queued.
  const [confirmRedeploy, setConfirmRedeploy] = useState(false);

  // r299: the deploy is keyed on the service it was triggered FOR. A quick
  // navigation to another service before the trigger answered used to open
  // the Deploys tab of the new page on the old service's deployment id.
  const currentIdRef = useRef(id);
  useEffect(() => {
    currentIdRef.current = id;
  }, [id]);
  const trigger = useMutation({
    mutationFn: (serviceId: number) => api.deploys.trigger(serviceId),
    onSuccess: (res, serviceId) => {
      qc.invalidateQueries({ queryKey: ['deploys', serviceId] });
      qc.invalidateQueries({ queryKey: ['service', serviceId] });
      if (serviceId !== currentIdRef.current) return;
      setActiveDeploy(res.deploymentId);
      switchTab('deploys');
    },
    onError: (err) => toast(err instanceof Error ? t('Deploy failed: {message}', { message: err.message }) : t('Deploy failed'), 'error'),
  });

  const lifecycle = useMutation({
    mutationFn: ({ action, serviceId }: { action: 'stop' | 'start' | 'restart'; serviceId: number }) => api.services[action](serviceId),
    onSuccess: (result, { action, serviceId }) => {
      qc.invalidateQueries({ queryKey: ['service', serviceId] });
      if (action === 'stop') void qc.invalidateQueries({ queryKey: ['deploys', serviceId] });
      if (result?.pending) {
        const known = qc.getQueryData<ServiceLifecycleView>(['service-lifecycle', serviceId])?.command;
        if (known && result.lifecycle && (known.id > result.lifecycle.id || known.id === result.lifecycle.id && ['completed', 'superseded'].includes(known.phase))) {
          void qc.invalidateQueries({ queryKey: ['service-lifecycle', serviceId] }); return;
        }
        qc.setQueryData(['service-lifecycle', serviceId], { command: result.lifecycle ?? null });
        void qc.invalidateQueries({ queryKey: ['service-lifecycle', serviceId] });
        if (serviceId !== id) return;
        toast(result.lifecycle?.phase === 'superseded' ? t(LIFECYCLE_SUPERSEDED[action]) : t(LIFECYCLE_PENDING[action]), 'info');
      } else if (serviceId === id) toast(t(LIFECYCLE_DONE[action]), 'success');
    },
    onError: (error, { serviceId }) => { if (serviceId === id) toast(error instanceof Error ? error.message : t('Action failed'), 'error'); },
  });

  // Danger zone: delete the service (type-the-name confirm).
  const [confirmDelete, setConfirmDelete] = useState('');
  const removeService = useMutation({
    mutationFn: () => api.services.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['services'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      toast(t('Service deleted'), 'success');
      navigate('/services');
    },
    onError: (err) => toast(t('Delete failed'), 'error', err),
  });

  const cloneMutation = useMutation({
    mutationFn: () => api.services.clone(id),
    onSuccess: (cloned) => {
      qc.invalidateQueries({ queryKey: ['services'] });
      toast(t('Service cloned: {name}', { name: cloned.name }), 'success');
      navigate(`/services/${cloned.id}`);
    },
    onError: (err) => toast(t('Clone failed'), 'error', err),
  });

  const [showRuntimeLogs, setShowRuntimeLogs] = useState(false);
  // N10: the compact Logs tab shows the runtime log without asking. This is
  // whether the person hid it there. The classic header has its own toggle.
  const [logsHiddenOnTab, setLogsHiddenOnTab] = useState(false);
  const [showExec, setShowExec] = useState(false);

  const doExportService = async () => {
    try {
      toast(t('Exporting service…'), 'info');
      const res = await authedFetch(api.services.exportUrl(id));
      if (!res.ok) throw new Error('Export failed');
      downloadBlob(await res.blob(), `${svc?.slug ?? 'service'}-export.json`);
      toast(t('Service exported'), 'success');
    } catch (err) {
      toast(t('Export failed'), 'error', err);
    }
  };
  const svc = service.data;
  const unselectedNode = svc?.type === 'docker' && svc.serverId != null && svc.orchestrator !== 'swarm' && svc.runtimeId === null;
  const initialNodeWork = unselectedNode &&
    (deploys.data ?? []).some(deploy => IN_FLIGHT.includes(deploy.status) || deploy.status === WAITING);
  // The Compose File tab edits `composeContent`, which only an INLINE stack
  // has: a git-repo compose service keeps its file in the repository, where
  // the next checkout would overwrite anything typed here. Hidden — and not
  // reachable by `?tab=compose` either — for every other service.
  // Framework reads the repository, so compact leaves it out for a ready-made image.
  // These read the container itself, which the server lets operators do only.
  const operatorTabs: TabId[] = user?.isOperator === false ? ['terminal', 'manifest', 'files'] : [];
  const visibleTabs = SERVICE_TABS.filter((tabDef) => !operatorTabs.includes(tabDef.id) && (
    tabDef.id === 'compose' ? !!svc?.composeContent : tabDef.id !== 'framework' || !isCompact || !svc || !!svc.repoUrl
  ));
  const tab: TabId = visibleTabs.some((tabDef) => tabDef.id === tabParam) ? (tabParam as TabId) : 'overview';
  // A3/N10: compact's Logs tab owns the runtime log while it is open.
  const logsOnTab = isCompact && tab === 'activity';
  // The header button says what it does: whether the runtime log is on the page.
  const runtimeLogsShown = svc?.runtimeId != null && (isCompact ? logsOnTab && !logsHiddenOnTab : showRuntimeLogs);
  const byId = (ids: TabId[]) => ids.flatMap((tid) => visibleTabs.filter((tabDef) => tabDef.id === tid));
  const primaryTabs = byId(COMPACT_PRIMARY);
  const moreTabs = byId(COMPACT_MORE);
  // An active More tab keeps the group open, so a deep link never lands on a hidden tab.
  const moreActive = COMPACT_MORE.includes(tab);
  const moreShown = moreOpen || moreActive;
  const renderTab = (tabDef: (typeof SERVICE_TABS)[number]) => {
    const Icon = tabDef.icon;
    const isActive = tab === tabDef.id;
    const isDanger = tabDef.id === 'danger';
    const label = (isCompact && COMPACT_LABEL[tabDef.id]) || tabDef.label;
    return (
      <button
        key={tabDef.id}
        type="button"
        role="tab"
        aria-selected={isActive}
        aria-controls="service-tab-panel"
        ref={isActive ? activeTabRef : undefined}
        onClick={() => switchTab(tabDef.id)}
        className={isCompact ? cn(
          'relative shrink-0 whitespace-nowrap px-3 py-2.5 text-sm font-medium transition-colors after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full',
          isActive ? 'text-ink after:bg-accent' : isDanger ? 'text-bad hover:brightness-110' : 'text-dim hover:text-ink',
        ) : cn(
          'flex shrink-0 items-center gap-2 whitespace-nowrap rounded-xl px-3 py-2 text-left text-xs font-medium transition-all lg:w-full lg:gap-3',
          isActive
            ? isDanger
              ? 'bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-500/30 font-semibold'
              : 'bg-indigo-500/15 text-indigo-200 ring-1 ring-inset ring-indigo-500/30 font-semibold shadow-sm'
            : isDanger
              ? 'text-rose-400/80 hover:bg-rose-500/10 hover:text-rose-300'
              : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200',
        )}
      >
        {!isCompact && <Icon size={15} className={cn(isActive ? (isDanger ? 'text-rose-400' : 'text-indigo-400') : 'opacity-70')} />}
        <span>{t(label)}</span>
      </button>
    );
  };
  // In the one-row tab strip (below lg) the active tab may sit off-screen.
  // N10: also once the strip exists. A deep link selects its tab before the
  // service has loaded, so there was nothing to scroll to yet, and on a
  // phone the selected tab stayed outside the strip.
  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const serviceId = svc?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the tab changes or the strip appears; the ref itself is stable.
  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tab, serviceId]);
  // Redeploying a LIVE service is intentional but easy to hit by accident —
  // the button sits next to Restart/Stop — so a running service requires a
  // confirmation before the build is queued.
  const requestDeploy = () => {
    if (svc?.status === 'running') setConfirmRedeploy(true);
    else trigger.mutate(id);
  };
  const move = (action: 'stop' | 'start' | 'restart') => () => lifecycle.mutate({ action, serviceId: id });
  const canStart = svc?.status === 'stopped' && !unselectedNode;
  const commandOpen = lifecycleCommand?.current && !['completed', 'superseded'].includes(lifecycleCommand.phase) && lifecycleCommand.action !== 'stop';
  const canStopEarly = svc?.status !== 'running' && (initialNodeWork || commandOpen);
  const activeDeployRow = deploys.data?.find((d) => d.id === activeDeploy) ?? null;

  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    const cur = activeDeployRow?.status ?? null;
    const wasInFlight = lastStatus.current != null && IN_FLIGHT.includes(lastStatus.current);
    const nowTerminal = cur != null && !IN_FLIGHT.includes(cur);
    if (wasInFlight && nowTerminal) qc.invalidateQueries({ queryKey: ['service', id] });
    lastStatus.current = cur;
  }, [activeDeployRow?.status, qc, id]);

  if (service.isError) {
    return (
      <Card className="p-10 text-center">
        <p className="text-sm font-medium text-rose-300">{t("Couldn't load this service.")}</p>
        <p className="mt-1 text-xs text-slate-500">{t('It may have been deleted, or the server is unreachable.')}</p>
        <div className="mt-4 flex justify-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => service.refetch()}>{t('Retry')}</Button>
          <Link to="/services"><Button size="sm" variant="ghost">{t('Back to services')}</Button></Link>
        </div>
      </Card>
    );
  }

  if (service.isLoading || !svc) {
    return (
      <Card className="p-6">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="mt-3 h-4 w-2/3" />
      </Card>
    );
  }

  return (
    <div className="nd-fade">
      {isCompact ? (
        <ServiceHeader
          svc={svc}
          sleep={svc.status === 'running' && <SleepActions svc={svc} command={lifecycleCommand} />}
          actions={{
            deploy: requestDeploy,
            deploying: trigger.isPending,
            start: canStart ? move('start') : undefined,
            restart: svc.status === 'running' ? move('restart') : undefined,
            stop: svc.status === 'running' || canStopEarly ? move('stop') : undefined,
            shell: svc.runtimeId ? () => switchTab('terminal') : undefined,
            clone: () => cloneMutation.mutate(),
            exportFile: doExportService,
            moving: lifecycle.isPending,
          }}
        />
      ) : (
      <>
      <Link to="/services" className="inline-flex items-center gap-1.5 text-sm text-slate-400 transition hover:text-slate-200">
        <ArrowLeft size={14} /> {t('Services')}
      </Link>

      <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">{svc.name}</h1>
            {/* 0.16.11: "asleep" with since when while the service sleeps. */}
            <ServiceStatusBadge svc={svc} since />
          </div>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-slate-500">
            <span className="uppercase tracking-wide text-slate-400">{svc.type}</span>
            <span className="flex items-center gap-1">
              <GitBranch size={12} /> {svc.branch}
            </span>
            {svc.port && <span>: {svc.port}</span>}
            <span className="truncate">{svc.repoUrl ?? svc.image}</span>
          </p>
          <NodeSleepState svc={svc} />
          {svc.autoUrl && (
            <a
              href={`http://${svc.autoUrl}`}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-3 py-1.5 font-mono text-xs text-emerald-300 ring-1 ring-inset ring-emerald-500/20 transition hover:bg-emerald-500/15"
            >
              <ExternalLink size={12} /> {svc.autoUrl}
            </a>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ServiceDomainLauncher serviceId={id} serviceName={svc.name} label />
          <Button onClick={requestDeploy} disabled={trigger.isPending}>
            <Rocket size={16} /> {trigger.isPending ? t('Triggering…') : t('Deploy')}
          </Button>
          <Button
            variant="secondary"
            size="md"
            onClick={() => cloneMutation.mutate()}
            disabled={cloneMutation.isPending}
            title={t('Clone service configuration and environment variables')}
          >
            <Copy size={15} /> {cloneMutation.isPending ? t('Cloning…') : t('Clone')}
          </Button>
          {svc.status === 'running' && (
            <>
              {/* 0.16.11: Wake now while asleep, Sleep now while awake with Sleep when idle on. */}
              <SleepActions svc={svc} command={lifecycleCommand} />
              <Button variant="secondary" size="md" onClick={() => lifecycle.mutate({ action: 'restart', serviceId: id })} disabled={lifecycle.isPending} title={t('Restart')}>
                <RotateCcw size={15} /> {t('Restart')}
              </Button>
              <Button variant="secondary" size="md" onClick={() => lifecycle.mutate({ action: 'stop', serviceId: id })} disabled={lifecycle.isPending} title={t('Stop')}>
                <Square size={15} /> {t('Stop')}
              </Button>
            </>
          )}
          {canStart && (
            <Button variant="secondary" size="md" onClick={() => lifecycle.mutate({ action: 'start', serviceId: id })} disabled={lifecycle.isPending}>
              <Play size={15} /> {t('Start')}
            </Button>
          )}
          {canStopEarly && (
            <Button variant="secondary" size="md" onClick={() => lifecycle.mutate({ action: 'stop', serviceId: id })} disabled={lifecycle.isPending} title={t('Stop')}>
              <Square size={15} /> {t('Stop')}
            </Button>
          )}
          {svc.runtimeId && (
            <Button
              variant="ghost"
              size="md"
              onClick={() => setShowRuntimeLogs((v) => !v)}
            >
              <Terminal size={15} /> {runtimeLogsShown ? t('Hide logs') : t('Runtime logs')}
            </Button>
          )}
          {svc.runtimeId && (
            <Button variant="ghost" size="md" onClick={() => setShowExec((v) => !v)}>
              <Terminal size={15} /> {showExec ? t('Hide shell') : t('Exec')}
            </Button>
          )}
          <Button variant="ghost" size="md" onClick={doExportService} title={t('Export service')}>
            <Download size={15} /> {t('Export')}
          </Button>
        </div>
      </div>
      </>
      )}

      {/* 0.16.9: a canary runs for minutes and needs Promote / Abort from
          whichever tab is open, so it sits under the header, not in a tab.
          Polled only while a deploy is in flight, on a panel that reports
          canary settings for a docker service. */}
      <CanaryPanel
        serviceId={id}
        serverId={svc.serverId}
        enabled={svc.type === 'docker' && svc.canary !== undefined && (deploys.data ?? []).some((d) => IN_FLIGHT.includes(d.status))}
      />

      {/* Compact: the Logs tab shows runtime logs itself; never stream them twice. */}
      {!logsOnTab && runtimeLogsShown && <RuntimeLogsCard serviceId={id} slug={svc.slug} />}
      <NodeLifecycleCard serviceId={id} command={lifecycleState.data?.command ?? null} />
      {lifecycleState.isError && <ErrorCard title={t('Could not load runtime commands')} error={lifecycleState.error} onRetry={() => void lifecycleState.refetch()} />}

      {!isCompact && showExec && svc.runtimeId && tab !== 'terminal' && (
        <div className="mt-5">
          <ContainerTerminal serviceId={id} serviceName={svc.name} onClose={() => setShowExec(false)} />
        </div>
      )}

      {/* Service Detail Layout: Left Vertical Sidebar + Right Content Pane */}
      <div className={cn('flex flex-col items-start gap-6', isCompact ? 'mt-8' : 'mt-6 lg:flex-row')}>
        {/* Left Vertical Navigation Menu */}
        {/* Below lg: one scrolling row of tabs; as a list it pushed the tab's
            content a whole phone screen down. */}
        <aside className={cn('w-full min-w-0 shrink-0', !isCompact && 'lg:w-60')}>
          <div
            className={cn(
              'flex',
              isCompact
                ? 'items-center border-b border-line'
                : 'gap-1 overflow-x-auto rounded-2xl border border-white/[0.06] bg-white/[0.02] p-2 lg:block lg:space-y-1 lg:overflow-visible',
            )}
          >
            {!isCompact && <div className="hidden px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-slate-500 lg:block">
              {t('Service Navigation')}
            </div>}
            {isCompact && (
              // The six tabs scroll inside their own box, so More stays beside them on
              // screen: the row is wider than a phone, and More is what reaches the other eight.
              <div className="-ml-3 flex min-w-0 overflow-x-auto [scrollbar-width:none]">
                {primaryTabs.map(renderTab)}
              </div>
            )}
            {!isCompact && visibleTabs.map(renderTab)}
            {isCompact && moreTabs.length > 0 && (
              <button
                type="button"
                aria-expanded={moreShown}
                aria-controls="service-more-tabs"
                // While one of its tabs is open the group cannot close, so the button says so instead of doing nothing.
                disabled={moreActive}
                title={moreActive ? t('Open a tab above to close More') : undefined}
                onClick={() => setMoreOpen((v) => !v)}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap px-3 py-2.5 text-sm font-medium text-dim transition-colors hover:text-ink disabled:cursor-default disabled:text-faint"
              >
                <span>{t('More')}</span>
                <ChevronDown size={15} className={cn('transition-transform', moreShown && 'rotate-180')} />
              </button>
            )}
          </div>
          {/* The tabs under More are a second row; on a phone it scrolls. */}
          {isCompact && moreShown && (
            <div id="service-more-tabs" className="nd-fade -ml-3 flex overflow-x-auto border-b border-line [scrollbar-width:none]">
              {moreTabs.map(renderTab)}
            </div>
          )}
        </aside>

        {/* Right Content Pane */}
        {/* S7: a div, not a second <main>: the Layout owns the page's one main. */}
        <div id="service-tab-panel" role="tabpanel" className="flex-1 min-w-0 w-full">
          {tab === 'overview' && (
            <>
              {isCompact ? <ServiceOverview key={id} svc={svc} /> : <OverviewTab serviceId={id} svc={svc} />}
              {/* 0.15: per-service traffic analytics (opt-in instance-wide). */}
              <ServiceTrafficCard serviceId={id} />
            </>
          )}
          {tab === 'terminal' && (
            <div className="space-y-4">
              {/* Both terminal states render across the exec tests; the
                  instrumenter cannot see this condition. */}
              {/* v8 ignore start */}
              {svc.runtimeId ? (
                <ContainerTerminal serviceId={id} serviceName={svc.name} />
              ) : (
              /* v8 ignore stop */
                <NotDeployed hint={t('Deploy this service first to launch an interactive container shell.')} />
              )}
            </div>
          )}
          {tab === 'architecture' && <ArchitectureTab service={svc} />}
          {tab === 'manifest' && (svc.runtimeId ? <ManifestTab service={svc} /> : <NotDeployed hint={t('Deploy this service first: this page reads what Docker really runs.')} />)}
          {tab === 'compose' && svc.composeContent && <ComposeTab service={svc} />}
          {tab === 'deploys' && svc.type === 'docker' && !svc.repoUrl && !svc.image && !svc.composeContent && (
            // 0.16.1: a service built from uploaded archives takes new versions here.
            <UploadSourceCard serviceId={id} />
          )}
          {tab === 'deploys' && (
            <DeploysTab
              serviceId={id}
              repoUrl={svc.repoUrl ?? null}
              deploys={deploys.data ?? []}
              loading={deploys.isLoading}
              activeId={activeDeploy}
              onSelect={setActiveDeploy}
              showRuntimeRecovery={svc.type === 'docker'}
            />
          )}
          {tab === 'ci' && <CiTab key={id} serviceId={id} isPreview={svc.previewParentServiceId != null} />}
          {tab === 'environment' && <EnvironmentTab serviceId={id} svc={svc} />}
          {tab === 'network' && <NetworkTab key={id} serviceId={id} svc={svc} />}
          {tab === 'volumes' && <VolumesTab key={id} serviceId={id} svc={svc} />}
          {tab === 'files' && (
            <div>
              {svc.runtimeId ? <ContainerFileBrowser serverId={svc.serverId} container={svc.runtimeId} /> : <NotDeployed hint={t('Deploy this service first to look at the files in its container.')} />}
            </div>
          )}
          {/* key={id}: navigating service→service keeps this route mounted
              (only the param changes), and the tabs hold per-service useState
              (limits, replicas, preview pattern, target node) — without the
              key, service B's Settings form opened with service A's values
              and Save wrote them onto B. */}
          {tab === 'settings' && <SettingsTab key={id} serviceId={id} svc={svc} />}
          {tab === 'framework' && <FrameworkTab serviceId={id} svc={svc} />}
          {tab === 'activity' && (
            <>
              {logsOnTab && svc.runtimeId && (
                <Button variant="ghost" size="sm" className="mb-3" onClick={() => setLogsHiddenOnTab((v) => !v)}>
                  <Terminal size={15} /> {runtimeLogsShown ? t('Hide logs') : t('Runtime logs')}
                </Button>
              )}
              {logsOnTab && runtimeLogsShown && <RuntimeLogsCard serviceId={id} slug={svc.slug} />}
              <ActivityTab serviceId={id} name={svc.name} />
              <ShippedLogSearchCard serviceId={id} />
              {/* G5.4: errors reported by Sentry SDKs. */}
              <ErrorsCard serviceId={id} />
            </>
          )}
          {tab === 'danger' && (
            <DangerZone
              slug={svc.slug}
              name={svc.name}
              confirmDelete={confirmDelete}
              setConfirmDelete={setConfirmDelete}
              onDelete={() => removeService.mutate()}
              deleting={removeService.isPending}
            />
          )}
        </div>

        <ConfirmDialog
          open={confirmRedeploy}
          title={t('Redeploy "{name}"?', { name: svc.name })}
          message={fill(
            t('{name} is currently running. Triggering a deploy builds a new version while the current one keeps serving traffic — once it passes the healthcheck, traffic switches over and the previous container retires.'),
            { name: <strong>{svc.name}</strong> },
          )}
          confirmLabel={t('Redeploy')}
          onConfirm={() => {
            setConfirmRedeploy(false);
            trigger.mutate(id);
          }}
          onClose={() => setConfirmRedeploy(false)}
        />
      </div>
    </div>
  );
}

/** A tab about the container of a service that has none yet. */
function NotDeployed({ hint }: { hint: string }) {
  const t = useT();
  return (
    <Card className="mt-5">
      <CardBody className="py-8 text-center text-slate-400">
        <Terminal size={32} className="mx-auto mb-2 text-slate-600" />
        <p className="text-sm font-semibold text-slate-300">{t('Container is not deployed')}</p>
        <p className="mt-1 text-xs text-slate-500">{hint}</p>
      </CardBody>
    </Card>
  );
}
