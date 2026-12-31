import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Check,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  HardDrive,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Cpu,
  MemoryStick,
} from 'lucide-react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import type { BackupDrillEntry, DatabaseDetail as IDatabaseDetail } from '@ninedeploy/sdk';
import { api, authedFetch } from '../lib/api.js';
import { apiUrl } from '../lib/apiUrl.js';
import { useToast } from '../components/Toast.js';
import {
  Button,
  Card,
  CardBody,
  ConfirmDialog,
  EmptyState,
  ErrorCard,
  Field,
  Input,
  Skeleton,
  StatusBadge,
  Tabs,
  cn,
} from '../components/ui.js';
import { PluginSlot } from '../components/PluginSlot.js';
import { downloadBlob, formatBytes, formatDateTime, formatDuration, parseLimit, truncated, useCopy } from '../lib/format.js';
import { wouldClearLimit } from '../lib/resourceLimits.js';
import { ContainerFileBrowser } from '../components/ContainerFileBrowser.js';
import { CardFold } from '../components/CardFold.js';
import { ActionMenu } from '../components/PageActions.js';
import { Lamp, PlainRow, RowList } from '../components/RowList.js';
import { usePanelLayout } from '../lib/layout.js';
import { DatabaseHeader } from './database/DatabaseHeader.js';
import { DatabaseOverview } from './database/DatabaseOverview.js';
import { StudioCard } from './database/StudioCard.js';
import { useBackupFeaturesOn } from './database/backupFeatures.js';
import { useDatabaseLive } from './database/useDatabaseLive.js';
import { DatabaseTopologyTab } from './database/DatabaseTopologyTab.js';
import { BackupScheduleCard } from './database/BackupScheduleCard.js';
import { BackupReplicasCard } from './database/BackupReplicasCard.js';
import { PitrCard } from './database/PitrCard.js';
import { RemotePitrCard } from './database/RemotePitrCard.js';
import { StandbyCard } from './database/StandbyCard.js';
import { UpgradeCard } from './database/UpgradeCard.js';
import { VersionCard } from './database/VersionCard.js';
import { CardGroup, limitsInWords } from './service/SettingsParts.js';
import { useWatchedQuery } from '../lib/watchQuery.js';
import { ImportCard } from './database/ImportCard.js';
import { IMPORT_DUMP_ANCHOR } from '../lib/importFile.js';
import { RestoreVerifyDialog } from './database/RestoreVerifyDialog.js';
import { PublicAccessCard } from './database/PublicAccessCard.js';
import { TunnelHintCard } from './database/TunnelHintCard.js';
import { PgbouncerCard } from './database/PgbouncerCard.js';
import { isNodeDatabase, NodeDatabaseBadge } from '../components/NodeDatabaseBadge.js';
import { ManifestTab } from './service/ManifestTab.js';
import { TerminalPanel } from '../components/terminal/TerminalPanel.js';
import { useAuth } from '../lib/auth.js';
import { ENGINE_LABEL } from '../lib/engines.js';
import { databaseAddress } from '../lib/databaseAddress.js';
import { coverPassword } from '../lib/coverPassword.js';
import { answerError } from '../lib/failureReason.js';
import { fill, msg, useT } from '../lib/i18n.js';
import { useAgo } from '../lib/useAgo.js';

/** Engines with an interactive client (`mode: 'client'`); the others get a shell only. */
export const CLIENT_ENGINES = new Set(['postgres', 'mysql', 'mariadb', 'redis', 'valkey', 'keydb', 'dragonfly']);
/** R3: engines the panel can restore into an isolated helper (server: RESTORE_VERIFICATION_ENGINES). */
const RESTORE_VERIFY_ENGINES = new Set(['postgres', 'mysql', 'mariadb', 'mongo', 'clickhouse', 'meilisearch', 'rabbitmq', 'redis', 'valkey', 'keydb', 'dragonfly']);

/** R3: the measured restore time of a restore verification ("850 ms", "1m 05s"), or null for a structural check or a restore that never finished. */
function restoreDuration(details: Record<string, unknown> | null | undefined): string | null {
  const ms = details?.verification === 'restore' ? details.restoreMs : undefined;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  return ms < 1000 ? `${Math.round(ms)} ms` : formatDuration(ms / 1000);
}

const DB_TAB_LABELS: Array<{ id: string; label: string }> = [
  { id: 'overview', label: msg('Overview') },
  { id: 'topology', label: msg('Topology') },
  { id: 'manifest', label: msg('Manifest & Inspect') },
  { id: 'files', label: msg('Files') },
  { id: 'backups', label: msg('Backups') },
  { id: 'logs', label: msg('Logs') },
  { id: 'settings', label: msg('Settings') },
];

const DB_TABS = ['overview', 'topology', 'manifest', 'files', 'backups', 'logs', 'settings'] as const;
type DbTab = (typeof DB_TABS)[number];

export function DatabaseDetail() {
  const t = useT();
  const { id: idParam } = useParams<{ id: string }>();
  const id = Number(idParam);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  // 0.15: shells (and the engine client) into the database container, operators only.
  const isOperator = useAuth().user?.isOperator === true;
  const { isCompact } = usePanelLayout();
  const [shell, setShell] = useState<'shell' | 'client' | null>(null);
  // r343: the tab is OWNED by `?tab=` (as on the service page), so deep links
  // like /databases/7?tab=backups land on that tab and the help drawer —
  // which resolves its topic from the same param — matches what is shown.
  const [searchParams] = useSearchParams();
  const { hash } = useLocation();
  const importSection = useRef<HTMLElement>(null);
  const tabParam = searchParams.get('tab');
  const activeTab: DbTab = (DB_TABS as readonly string[]).includes(tabParam ?? '') ? (tabParam as DbTab) : 'overview';
  const setActiveTab = (next: DbTab) => {
    const sp = new URLSearchParams(searchParams);
    if (next === 'overview') sp.delete('tab');
    else sp.set('tab', next);
    navigate({ search: sp.toString() });
  };
  // r560: the studio URL once THIS browser holds a fresh studio cookie — shown
  // as a fallback link in case the browser blocked the automatic new tab.
  const [studioUrl, setStudioUrl] = useState<string | null>(null);

  const dbQuery = useQuery({
    queryKey: ['database-detail', id],
    queryFn: () => api.databases.get(id),
    enabled: Number.isInteger(id) && id > 0,
    refetchInterval: 10000,
  });
  const importFocusId = activeTab === 'backups' && hash === `#${IMPORT_DUMP_ANCHOR}` && dbQuery.data?.id === id ? id : null;
  useEffect(() => {
    if (importFocusId === null) return;
    importSection.current?.scrollIntoView?.({ block: 'start' });
    importSection.current?.focus({ preventScroll: true });
  }, [importFocusId]);

  const restartMutation = useMutation({
    mutationFn: () => api.databases.restart(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database-detail', id] });
      toast(t('Database restarted'), 'success');
    },
    onError: (err) => toast(t('Could not restart database'), 'error', err),
  });

  const stopMutation = useMutation({
    mutationFn: () => api.databases.stop(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database-detail', id] });
      toast(t('Database stopped'), 'success');
    },
    onError: (err) => toast(t('Could not stop database'), 'error', err),
  });

  const startMutation = useMutation({
    mutationFn: () => api.databases.start(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database-detail', id] });
      toast(t('Database started'), 'success');
    },
    onError: (err) => toast(t('Could not start database'), 'error', err),
  });

  const startStudioMutation = useMutation({
    mutationFn: () => api.databases.startStudio(id),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['database-detail', id] });
      toast(data.port == null ? t('Web Studio ready on the database node') : t('Web Studio ready on port {port}', { port: data.port }), 'success');
      // The server answers with its same-origin proxy path (the studio itself
      // is loopback-bound); resolve it against the API origin.
      const url = apiUrl(data.url);
      setStudioUrl(url);
      // r560: a separate top-level tab, never an iframe. The studio is
      // third-party code on the panel origin; framed, `parent.sessionStorage`
      // handed any studio XSS the panel's tokens. `noopener` gives the tab a
      // fresh sessionStorage and no handle back to this window.
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    onError: (error) => { qc.invalidateQueries({ queryKey: ['database-detail', id] }); toast(error instanceof Error ? error.message : t('Could not launch Web Studio'), 'error'); },
  });

  const stopStudioMutation = useMutation({
    mutationFn: () => api.databases.stopStudio(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database-detail', id] });
      setStudioUrl(null);
      toast(t('Web Studio stopped'), 'success');
    },
    onError: (error) => { qc.invalidateQueries({ queryKey: ['database-detail', id] }); toast(error instanceof Error ? error.message : t('Could not stop Web Studio'), 'error'); },
  });

  const backupMutation = useMutation({
    mutationFn: () => api.backups.backupNow(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['backups'] });
      toast(t('Backup snapshot started'), 'success');
    },
    // S7: the server says why (for example pg_dump's exit); show it.
    onError: (err: unknown) => toast(err instanceof Error && err.message ? err.message : t('Backup failed'), 'error'),
  });

  if (dbQuery.isLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (dbQuery.isError || !dbQuery.data) {
    return (
      <ErrorCard
        title={t('Database not found')}
        error={dbQuery.error}
        onRetry={() => void dbQuery.refetch()}
      />
    );
  }

  const db = dbQuery.data;
  const isRunning = db.status === 'running';
  const address = databaseAddress(db);
  const studio = (
    <StudioCard
      db={db}
      onStart={() => startStudioMutation.mutate()}
      onStop={() => stopStudioMutation.mutate()}
      studioUrl={studioUrl}
      pending={startStudioMutation.isPending || stopStudioMutation.isPending}
    />
  );

  return (
    <div className="space-y-6">
      {isCompact ? (
        <DatabaseHeader
          db={db}
          engine={ENGINE_LABEL[db.engine] ?? db.engine}
          actions={{
            backup: () => backupMutation.mutate(),
            backingUp: backupMutation.isPending,
            start: () => startMutation.mutate(),
            restart: () => restartMutation.mutate(),
            stop: () => stopMutation.mutate(),
            shell: isOperator ? () => setShell('shell') : undefined,
            client: isOperator && CLIENT_ENGINES.has(db.engine) ? () => setShell('client') : undefined,
            moving: startMutation.isPending || stopMutation.isPending || restartMutation.isPending,
          }}
        />
      ) : (
      <div>
        <Link
          to="/databases"
          className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 transition hover:text-slate-200"
        >
          <ArrowLeft size={13} /> {t('Back to databases')}
        </Link>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-indigo-500/15 text-indigo-300 ring-1 ring-inset ring-indigo-500/30">
              <Database size={22} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="min-w-0 break-words text-xl font-bold tracking-tight text-white">{db.name}</h1>
                <StatusBadge status={db.status} />
                {/* Multi-node: the node and its reachability (the detail response carries them since 0.15.3). */}
                <NodeDatabaseBadge db={db} />
              </div>
              <p className="break-all font-mono text-xs text-slate-400">
                {ENGINE_LABEL[db.engine] ?? db.engine}
                {db.version ? ` v${db.version}` : ''}{address.host && ` · ${address.host}${address.port ? `:${address.port}` : ''}`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isRunning ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => stopMutation.mutate()}
                disabled={stopMutation.isPending}
              >
                <Square size={13} className="fill-current" />
                {t('Stop')}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => startMutation.mutate()}
                disabled={startMutation.isPending}
              >
                <Play size={13} className="fill-current text-emerald-400" />
                {t('Start')}
              </Button>
            )}

            <Button
              variant="secondary"
              size="sm"
              onClick={() => restartMutation.mutate()}
              disabled={restartMutation.isPending || !isRunning}
            >
              <RefreshCw size={13} />
              {t('Restart')}
            </Button>

            <Button
              size="sm"
              onClick={() => backupMutation.mutate()}
              disabled={backupMutation.isPending || !isRunning}
            >
              <Download size={13} />
              {t('Backup now')}
            </Button>

            {isOperator && isRunning && (
              <>
                <Button variant="secondary" size="sm" onClick={() => setShell('shell')} title={t('Open a shell in the database container')}>
                  <Terminal size={13} />
                  {t('Shell')}
                </Button>
                {CLIENT_ENGINES.has(db.engine) && (
                  <Button variant="secondary" size="sm" onClick={() => setShell('client')} title={t("Open the engine's client with the stored credentials")}>
                    <Terminal size={13} />
                    {t('Client')}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      )}

      {shell && (
        <TerminalPanel
          key={shell}
          target={{ kind: 'database', databaseId: db.id, mode: shell }}
          title={`${db.serverId != null ? `Node #${db.serverId} · ` : ''}${db.name} · ${shell === 'client' ? 'client' : 'shell'}`}
          onClose={() => setShell(null)}
        />
      )}

      {/* Tabs */}
      <Tabs
        active={activeTab}
        onChange={(tab) => setActiveTab(tab as DbTab)}
        tabs={DB_TAB_LABELS.map((tab) => ({ id: tab.id, label: t(tab.label) }))}
      />

      {/* Tab Panels */}
      {activeTab === 'overview' && (
        isCompact ? <DatabaseOverview key={db.id} db={db} studio={studio} /> : <OverviewPanel db={db} studio={studio} />
      )}
      {activeTab === 'topology' && <DatabaseTopologyTab db={db} />}
      {activeTab === 'manifest' && (
        <div className="mt-5">
          <ManifestTab serverId={db.serverId} containerName={db.containerName ?? `nd-db-${db.slug}`} />
        </div>
      )}
      {activeTab === 'files' && (
        <div className="mt-5">
          {/* Both arms render in the Files-tab tests; the instrumenter cannot
              see this fallback expression. */}
          {/* v8 ignore start */}
          <ContainerFileBrowser serverId={db.serverId} container={db.containerName ?? `nd-db-${db.slug}`} />
          {/* v8 ignore stop */}
        </div>
      )}
      {activeTab === 'backups' && (
        <BackupsTab
          key={db.id}
          db={db}
          compact={isCompact}
          importCard={(
            <section id={IMPORT_DUMP_ANCHOR} ref={importSection} tabIndex={-1} aria-label={t('Import a dump')}>
              <ImportCard key={db.id} db={db} />
            </section>
          )}
        />
      )}
      {activeTab === 'logs' && <LogsPanel dbId={db.id} isRunning={isRunning} />}
      {activeTab === 'settings' && <SettingsPanel db={db} onDeleted={() => navigate('/databases')} />}

    </div>
  );
}

// ── Overview Tab ─────────────────────────────────────────────────────────────
function OverviewPanel({ db, studio }: { db: IDatabaseDetail; studio: ReactNode }) {
  const t = useT();
  const { copied, copy } = useCopy();
  const [showPassword, setShowPassword] = useState(false);

  const credsQuery = useQuery({
    queryKey: ['database-credentials', db.id],
    queryFn: () => api.databases.credentials(db.id),
  });

  const { stats: liveStats, resource, live, message: metricsMessage } = useDatabaseLive(db);

  const creds = credsQuery.data;
  const isRunning = db.status === 'running';
  const address = databaseAddress(db);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {/* Dynamic Database Plugin Extensions */}
      <PluginSlot slot="database:tabs" className="lg:col-span-2 grid grid-cols-1 gap-3 sm:grid-cols-2" />

      {/* Connection info */}
      <div className="space-y-6">
        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Connection Details')}</h2>
            {db.connectionString && (
              <div className="flex items-center gap-2">
                {/* The password row below has the same switch; it is absent when the credentials cannot be read. */}
                {!creds && !credsQuery.isPending && (
                  <Button variant="ghost" size="sm" onClick={() => setShowPassword((v) => !v)} className="text-xs">
                    {showPassword ? t('Hide password') : t('Show password')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void copy(db.connectionString!)}
                  className="text-xs"
                >
                  {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                  {copied ? t('Copied') : t('Copy URI')}
                </Button>
              </div>
            )}
          </div>

          {db.connectionString ? (
            <div className="rounded-xl border border-white/[0.08] bg-black/40 p-3 font-mono text-xs text-indigo-300 break-all">
              {/* Selected whole only while it is whole: a covered address pasted somewhere would not connect. */}
              <span className={showPassword ? 'select-all' : undefined}>{showPassword ? db.connectionString : coverPassword(db.connectionString)}</span>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-500">
              {isRunning ? t('Connection URI is unavailable for this account. Ask a database administrator for connection details.') : t('Database is stopped. Start database to generate active connection string.')}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-2.5">
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">{t('Host (Internal)')}</span>
              <span className="break-all font-mono text-slate-200">{address.host || '—'}</span>
            </div>
            <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-2.5">
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">{t('Port')}</span>
              <span className="font-mono text-slate-200">{address.port || '—'}</span>
            </div>
            <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-2.5">
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">{t('Username')}</span>
              <span className="font-mono text-slate-200">{db.username || '—'}</span>
            </div>
            <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-2.5">
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">{t('Database')}</span>
              <span className="font-mono text-slate-200">{db.database || '—'}</span>
            </div>
          </div>

          {creds && (
            <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-3 flex items-center justify-between">
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">{t('Password')}</span>
                <span className="font-mono text-xs text-slate-200">
                  {showPassword ? creds.password : '••••••••••••••••'}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="rounded p-1 text-slate-400 hover:text-slate-200 transition"
                  title={showPassword ? t('Hide password') : t('Show password')}
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button
                  type="button"
                  onClick={() => void copy(creds.password)}
                  className="rounded p-1 text-slate-400 hover:text-slate-200 transition"
                  title={t('Copy password')}
                >
                  <Copy size={14} />
                </button>
              </div>
            </div>
          )}
        </Card>

        {/* Live CPU / RAM (from the docker stats snapshot) */}
        {isRunning && (
          <Card className="p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Activity size={16} className="text-emerald-400" />
              <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Live Resources')}</h2>
              <span className={`ml-auto inline-flex items-center gap-1.5 text-[10px] font-medium ${live ? 'text-emerald-300' : 'text-slate-500'}`}>
                {live && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />}{live ? t('live') : liveStats.isLoading || resource?.state === 'pending' ? t('waiting') : resource?.state === 'stale' ? t('stale') : t('unavailable')}
              </span>
            </div>
            {db.serverId != null && <p className="text-xs text-slate-500">{t('Source: node #{id}', { id: db.serverId })}{db.serverName ? ` · ${db.serverName}` : ''}</p>}

            {live ? (
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-3">
                  <div className="flex items-center gap-1.5 text-[10px] uppercase font-semibold text-slate-500">
                    <Cpu size={11} /> CPU
                  </div>
                  <div className="mt-1 font-mono text-xl text-slate-100">{live.cpuPct.toFixed(1)}%</div>
                </div>
                <div className="rounded-lg bg-white/[0.02] border border-white/[0.04] p-3">
                  <div className="flex items-center gap-1.5 text-[10px] uppercase font-semibold text-slate-500">
                    <MemoryStick size={11} /> RAM
                  </div>
                  <div className="mt-1 font-mono text-xl text-slate-100">
                    {live.memMb}
                    <span className="text-xs text-slate-500"> MB</span>
                  </div>
                  {(db.memLimitMb ?? 0) > 0 && (
                    <div className="mt-2">
                      <div className="h-1.5 w-full overflow-hidden rounded bg-white/5">
                        <div
                          className="h-1.5 rounded bg-indigo-500"
                          style={{ width: `${Math.min(100, (live.memMb / (db.memLimitMb ?? 1)) * 100)}%` }}
                        />
                      </div>
                      <div className="mt-1 text-[10px] text-slate-500">{t('of {n} MB limit', { n: db.memLimitMb ?? 0 })}</div>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-white/10 p-4 text-center text-xs text-slate-500">
                <p>{metricsMessage}</p>
                {liveStats.isError && <Button size="sm" variant="secondary" className="mt-2" onClick={() => void liveStats.refetch()}>{t('Retry metrics')}</Button>}
              </div>
            )}
          </Card>
        )}

        {studio}
      </div>

      {/* Linked services */}
      <div className="space-y-6">
        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Linked Applications')}</h2>
            <span className="rounded-full bg-indigo-500/10 px-2.5 py-0.5 text-xs font-medium text-indigo-300">
              {t('{n} attached', { n: db.attachedServices.length })}
            </span>
          </div>

          {db.attachedServices.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-slate-500">
              {t("No services are linked to this database yet. You can attach this database in the service's Environment tab.")}
            </div>
          ) : (
            <div className="space-y-2">
              {db.attachedServices.map((svc) => (
                <Link
                  key={svc.id}
                  to={`/services/${svc.id}`}
                  className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-white/[0.02] p-3 transition hover:border-indigo-500/30 hover:bg-white/[0.04]"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="grid h-8 w-8 place-items-center rounded-lg bg-indigo-500/15 text-indigo-300">
                      <Server size={15} />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-slate-200">{svc.name}</div>
                      <div className="font-mono text-[10px] text-slate-500">{svc.slug}</div>
                    </div>
                  </div>
                  <span className="text-xs text-indigo-400 font-medium">{t('View service →')}</span>
                </Link>
              ))}
            </div>
          )}
        </Card>

        {/* Beside the linked services, so the two columns stay balanced. */}
        {/* Runtime info card */}
        <Card className="p-5 space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Runtime & Storage')}</h2>
          <dl className="space-y-2 text-xs">
            <div className="flex justify-between border-b border-white/[0.04] pb-1.5">
              <dt className="text-slate-500">{t('Container')}</dt>
              <dd className="font-mono text-slate-200">{db.containerName ?? `nd-db-${db.slug}`}</dd>
            </div>
            <div className="flex justify-between border-b border-white/[0.04] pb-1.5">
              <dt className="text-slate-500">{t('Volume')}</dt>
              <dd className="font-mono text-slate-200">{db.volumeName ?? `nd-db-${db.slug}-data`}</dd>
            </div>
            {db.extensions && db.extensions.length > 0 && (
              <div className="flex justify-between border-b border-white/[0.04] pb-1.5">
                <dt className="text-slate-500">{t('Extensions')}</dt>
                <dd className="flex gap-1.5">
                  {db.extensions.map((ext) => (
                    <span key={ext} className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-300">
                      {ext}
                    </span>
                  ))}
                </dd>
              </div>
            )}
            <div className="flex justify-between border-b border-white/[0.04] pb-1.5">
              <dt className="text-slate-500">{t('Created')}</dt>
              <dd className="text-slate-300">{formatDateTime(db.createdAt)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">{t('CPU / RAM Limit')}</dt>
              <dd className="font-mono text-slate-200">
                {db.cpuLimitMilli ? t('{n} cores', { n: db.cpuLimitMilli / 1000 }) : db.cpuShares ? t('{n} shares', { n: db.cpuShares }) : t('Unlimited')} / {db.memLimitMb ? `${db.memLimitMb} MB` : t('Unlimited')}
              </dd>
            </div>
          </dl>
        </Card>
      </div>
    </div>
  );
}

/**
 * Compact puts the backups themselves first, and folds what few databases use:
 * copies elsewhere, recovery to a moment, a standby. One that is on, or whose
 * state could not be read, never folds.
 */
function BackupsTab({ db, compact, importCard }: { db: IDatabaseDetail; compact: boolean; importCard: ReactNode }) {
  const t = useT();
  const on = useBackupFeaturesOn(db.id);
  const cards = [
    { id: 'replicas', card: <BackupReplicasCard key="replicas" dbId={db.id} /> },
    { id: 'pitr', card: <PitrCard key="pitr" db={db} /> },
    { id: 'remote-pitr', card: <RemotePitrCard key="remote-pitr" db={db} /> },
    { id: 'standby', card: <StandbyCard key="standby" db={db} /> },
  ];
  const snapshots = <BackupsPanel dbId={db.id} dbName={db.name} engine={db.engine} />;
  if (!compact) {
    return <div className="space-y-4"><BackupScheduleCard dbId={db.id} />{cards.map((c) => c.card)}{importCard}{snapshots}</div>;
  }
  return (
    <div className="mt-5 space-y-8">
      {snapshots}
      <BackupScheduleCard dbId={db.id} />
      {cards.filter((c) => on.has(c.id)).map((c) => c.card)}
      {importCard}
      <CardFold id="database-more-backups" title={t('More ways to protect it')} hint={db.engine === 'postgres' ? t('Copies in other places, recovery to a chosen moment, a standby') : t('Copies in other places, a standby where the engine has one')}>
        {cards.filter((c) => !on.has(c.id)).map((c) => c.card)}
      </CardFold>
    </div>
  );
}

// ── Backups Tab ──────────────────────────────────────────────────────────────
function BackupsPanel({ dbId, dbName, engine }: { dbId: number; dbName: string; engine: string }) {
  const t = useT();
  const ago = useAgo();
  const { isCompact } = usePanelLayout();
  const [all, setAll] = useState(false);
  const qc = useQueryClient();
  const { toast } = useToast();
  const [pendingRestore, setPendingRestore] = useState<{ id: number; createdAt: string } | null>(null);
  // R3: the backup whose isolated restore verification dialog is open.
  const [verifyBackup, setVerifyBackup] = useState<number | null>(null);

  const backupsQuery = useQuery({
    queryKey: ['backups'],
    queryFn: () => api.backups.list(),
  });

  const dbBackups = useMemo(() => {
    return (backupsQuery.data ?? []).filter((b) => b.databaseId === dbId);
  }, [backupsQuery.data, dbId]);

  // G1.5: integrity drills (G-17) had no web control. The latest drill of
  // each backup is shown next to it; a drill checks the file, never restores.
  const drillsQuery = useQuery({
    queryKey: ['database-drills', dbId],
    queryFn: () => api.databases.drills(dbId),
    // R3: a restore verification answers at once and settles in the
    // background — poll until no drill is still running.
    refetchInterval: (q) => ((q.state.data ?? []).some((d) => d.status === 'running' || d.status === 'pending') ? 3000 : false),
  });
  const verificationRunning = (drillsQuery.data ?? []).some((d) => d.status === 'running' || d.status === 'pending');
  const latestDrill = useMemo(() => {
    const byBackup = new Map<number, BackupDrillEntry>();
    for (const d of drillsQuery.data ?? []) {
      const seen = byBackup.get(d.backupId);
      if (!seen || d.startedAt > seen.startedAt) byBackup.set(d.backupId, d);
    }
    return byBackup;
  }, [drillsQuery.data]);
  const drillMutation = useMutation({
    mutationFn: (backupId: number) => api.databases.drillBackup(dbId, { backupId }),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ['database-drills', dbId] });
      if (result.status === 'passed') toast(t('Backup check passed'), 'success');
      else if (result.status === 'failed') toast(result.error ? t('Backup check failed: {error}', { error: result.error }) : t('Backup check failed'), 'error');
      else toast(result.error ? t('Backup could not be checked: {error}', { error: result.error }) : t('Backup could not be checked'), 'error');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Backup check failed'), 'error'),
  });

  const restoreMutation = useMutation({
    mutationFn: (backupId: number) => api.backups.restore(dbId, backupId),
    onSuccess: () => {
      setPendingRestore(null);
      qc.invalidateQueries({ queryKey: ['backups'] });
      toast(t('Database restore started'), 'success');
    },
    onError: (err) => toast(t('Restore failed'), 'error', err),
  });

  const downloadBackup = async (id: number) => {
    try {
      const res = await authedFetch(`/v1/backups/${id}/download`);
      if (!res.ok) {
        toast(t('Download failed'), 'error', await answerError(res));
        return;
      }
      downloadBlob(await res.blob(), `${dbName}-backup-${id}.dump`);
    } catch (err) {
      toast(t('Download failed'), 'error', err);
    }
  };

  const dialogs = (
    <>
      {verifyBackup !== null && (
        <RestoreVerifyDialog dbId={dbId} backupId={verifyBackup} engine={engine} onClose={() => setVerifyBackup(null)} />
      )}

      {pendingRestore && (
        <ConfirmDialog
          open={true}
          title={t('Restore Database Snapshot')}
          message={t('Are you sure you want to restore the snapshot from {time}? The database will restart and current data will be replaced.', { time: formatDateTime(pendingRestore.createdAt) })}
          confirmLabel={t('Restore Snapshot')}
          onConfirm={() => restoreMutation.mutate(pendingRestore.id)}
          onClose={() => setPendingRestore(null)}
        />
      )}
    </>
  );

  // A list that could not be read is not an empty one: nobody may think there is no backup.
  if (backupsQuery.isLoading) return <Skeleton className="h-32 w-full" />;
  if (backupsQuery.isError) return <ErrorCard title={t("Couldn't load the backups")} error={backupsQuery.error} onRetry={() => void backupsQuery.refetch()} />;

  if (isCompact) {
    if (dbBackups.length === 0) {
      return <EmptyState icon={<HardDrive size={24} />} title={t('No snapshots yet')} hint={t("Create a snapshot using the 'Backup now' button in the top right.")} />;
    }
    const newest = [...dbBackups].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return (
      <section aria-labelledby="database-snapshots">
        <h2 id="database-snapshots" className="mb-3 font-display text-xl font-semibold">{t('Database Snapshots')}</h2>
        <RowList label={t('Database Snapshots')}>
          {newest.slice(0, all ? undefined : 7).map((b) => {
            const when = formatDateTime(b.createdAt);
            const usable = b.status === 'completed';
            const drill = latestDrill.get(b.id);
            const tookToRestore = drill && restoreDuration(drill.details);
            return (
              <PlainRow
                key={b.id}
                mark={<Lamp state={usable ? 'live' : b.status === 'failed' ? 'bad' : 'busy'} />}
                name={<time dateTime={new Date(b.createdAt).toISOString()}>{when}</time>}
                about={(
                  <>
                    <span>{ago(b.createdAt)}</span>
                    {usable ? <span className="tabular-nums">{formatBytes(b.sizeBytes)}</span> : <StatusBadge status={b.status} />}
                    {usable && !drill && <span>{t('Not checked yet')}</span>}
                    {drill && (
                      <span className="inline-flex flex-wrap items-center gap-2" title={drill.error ?? undefined}>
                        {t('Last check')} <StatusBadge status={drill.status} />
                        {tookToRestore && <span>{t('restored in {duration}', { duration: tookToRestore })}</span>}
                      </span>
                    )}
                  </>
                )}
                action={usable && (
                  <div className="flex items-center gap-1">
                    <Button variant="secondary" size="sm" onClick={() => setPendingRestore({ id: b.id, createdAt: b.createdAt })} aria-label={t('Restore the snapshot from {time}', { time: when })}>
                      <RotateCcw size={14} /> <span className="max-sm:hidden">{t('Restore')}</span>
                    </Button>
                    <ActionMenu
                      quiet
                      label={t('Actions for {name}', { name: when })}
                      groups={[[
                        { icon: Download, label: t('Download dump file'), run: () => void downloadBackup(b.id) },
                        { icon: ShieldCheck, label: t('Check that the file is readable'), run: () => drillMutation.mutate(b.id), disabled: drillMutation.isPending },
                        { icon: Database, label: t('Verify restore'), run: RESTORE_VERIFY_ENGINES.has(engine) ? () => setVerifyBackup(b.id) : undefined, disabled: verificationRunning },
                      ]]}
                    />
                  </div>
                )}
              />
            );
          })}
        </RowList>
        {newest.length > 7 && (
          <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className="mt-2 min-h-9 px-2 text-sm font-medium text-accent-ink hover:underline">
            {all ? t('Show fewer') : t('Show all {n}', { n: newest.length })}
          </button>
        )}
        {dialogs}
      </section>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="p-4 border-b border-white/[0.06] flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Database Snapshots')}</h2>
        <span className="text-xs text-slate-500">{t('{n} snapshot(s)', { n: dbBackups.length })}</span>
      </div>

      {dbBackups.length === 0 ? (
        <CardBody>
          <EmptyState
            icon={<HardDrive size={24} />}
            title={t('No snapshots yet')}
            hint={t("Create a snapshot using the 'Backup now' button in the top right.")}
          />
        </CardBody>
      ) : (
        /* On a narrow screen each snapshot is a block of its own: as a row, its actions were cut off by the card. */
        <div className="overflow-x-auto">
        <table className="w-full text-sm max-lg:block">
          <thead className="max-lg:sr-only">
            <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
              <th className="px-5 py-3 font-medium">{t('Status')}</th>
              <th className="px-5 py-3 font-medium">{t('Size')}</th>
              <th className="px-5 py-3 font-medium">{t('Created')}</th>
              <th className="px-5 py-3 font-medium">{t('Last check')}</th>
              <th className="px-5 py-3 text-right">{t('Actions')}</th>
            </tr>
          </thead>
          <tbody className="max-lg:block">
            {dbBackups.map((b) => (
              <tr key={b.id} className="max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:gap-x-4 max-lg:gap-y-3 max-lg:p-4 border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                <td className="max-lg:p-0 px-5 py-3">
                  <StatusBadge status={b.status} />
                </td>
                <td className="max-lg:p-0 px-5 py-3 font-mono text-xs text-slate-400">{formatBytes(b.sizeBytes)}</td>
                <td className="max-lg:p-0 px-5 py-3 text-xs text-slate-500">{formatDateTime(b.createdAt)}</td>
                <td className="max-lg:flex max-lg:items-center max-lg:gap-1.5 max-lg:p-0 px-5 py-3">
                  {/* The column's heading is not on a narrow screen. */}
                  <span aria-hidden="true" className="text-xs text-slate-500 lg:hidden">{t('Last check')}:</span>
                  {latestDrill.get(b.id) ? (
                    <div className="flex items-center gap-2">
                      <StatusBadge
                        status={latestDrill.get(b.id)!.status}
                        title={latestDrill.get(b.id)!.error ?? (latestDrill.get(b.id)!.details?.verification === 'restore'
                          ? t('Restore verified {time}', { time: formatDateTime(new Date(latestDrill.get(b.id)!.startedAt).toISOString()) })
                          : t('Checked {time}', { time: formatDateTime(new Date(latestDrill.get(b.id)!.startedAt).toISOString()) }))}
                      />
                      {restoreDuration(latestDrill.get(b.id)!.details) !== null && (
                        <span className="text-xs text-slate-500" title={t('How long the real restore took in the isolated container')}>
                          {t('restored in {duration}', { duration: restoreDuration(latestDrill.get(b.id)!.details)! })}
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="text-xs text-slate-600">{t('never')}</span>
                  )}
                </td>
                <td className="max-lg:w-full max-lg:p-0 px-5 py-3 text-right">
                  <div className="flex items-center justify-end gap-1.5 max-lg:flex-wrap max-lg:justify-start">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => drillMutation.mutate(b.id)}
                      disabled={drillMutation.isPending || b.status !== 'completed'}
                      className="text-xs"
                      title={t('Check that this dump is readable, without restoring it')}
                      aria-label={t('Check backup {id}', { id: b.id })}
                    >
                      <ShieldCheck size={12} /> {drillMutation.isPending && drillMutation.variables === b.id ? t('Checking…') : t('Check')}
                    </Button>
                    {RESTORE_VERIFY_ENGINES.has(engine) && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setVerifyBackup(b.id)}
                        disabled={verificationRunning || b.status !== 'completed'}
                        className="text-xs"
                        title={t('Restore this backup into an isolated container and check known data')}
                        aria-label={t('Verify restore of backup {id}', { id: b.id })}
                      >
                        <Database size={12} /> {t('Verify restore')}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setPendingRestore({ id: b.id, createdAt: b.createdAt })}
                      disabled={b.status !== 'completed'}
                      className="text-xs"
                      title={t('Restore database snapshot')}
                    >
                      <RotateCcw size={12} /> {t('Restore')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void downloadBackup(b.id)}
                      disabled={b.status !== 'completed'}
                      className="text-xs"
                      title={t('Download dump file')}
                    >
                      <Download size={12} />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}

      {dialogs}
    </Card>
  );
}

// ── Logs Tab ─────────────────────────────────────────────────────────────────
function LogsPanel({ dbId, isRunning }: { dbId: number; isRunning: boolean }) {
  const t = useT();
  const [lines, setLines] = useState('100');
  const { copy } = useCopy();

  const logsQuery = useQuery({
    queryKey: ['database-logs', dbId, lines],
    queryFn: () => api.databases.logs(dbId, Number(lines)),
    enabled: isRunning,
    refetchInterval: 5000,
  });

  const logs = logsQuery.data?.logs ?? [];

  return (
    <Card className="overflow-hidden">
      <div className="p-4 border-b border-white/[0.06] flex items-center justify-between bg-white/[0.01]">
        <div className="flex items-center gap-2">
          <Terminal size={15} className="text-indigo-400" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Database Engine Logs')}</h2>
        </div>

        <div className="flex items-center gap-2">
          <select aria-label={t('Lines to show')}
            value={lines}
            onChange={(e) => setLines(e.target.value)}
            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-slate-300 outline-none"
          >
            <option value="50">{t('{n} lines', { n: 50 })}</option>
            <option value="100">{t('{n} lines', { n: 100 })}</option>
            <option value="250">{t('{n} lines', { n: 250 })}</option>
            <option value="500">{t('{n} lines', { n: 500 })}</option>
          </select>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => void copy(logs.join('\n'))}
            disabled={logs.length === 0}
            className="text-xs"
          >
            <Copy size={12} /> {t('Copy logs')}
          </Button>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => void logsQuery.refetch()}
            disabled={logsQuery.isFetching}
            className="text-xs"
            title={t('Refresh logs')}
          >
            <RefreshCw size={12} className={logsQuery.isFetching ? 'animate-spin' : ''} />
          </Button>
        </div>
      </div>

      <div className="p-4 bg-slate-950 font-mono text-xs text-slate-300 max-h-[500px] overflow-y-auto space-y-0.5">
        {!isRunning ? (
          <div className="py-8 text-center text-slate-500">{t('Database is stopped. Start database to stream logs.')}</div>
        ) : logsQuery.isError && logs.length === 0 ? (
          <div role="alert" className="py-8 text-center text-rose-300">{t('The logs could not be read: {error}', { error: logsQuery.error instanceof Error ? logsQuery.error.message : String(logsQuery.error) })}</div>
        ) : logs.length === 0 ? (
          <div className="py-8 text-center text-slate-500">{t('No logs captured yet.')}</div>
        ) : (
          logs.map((line, idx) => (
            <div key={idx} className="whitespace-pre-wrap break-all hover:bg-white/[0.02] py-0.5">
              {line}
            </div>
          ))
        )}
      </div>
    </Card>
  );
}

// ── Settings Tab ─────────────────────────────────────────────────────────────
function SettingsPanel({ db, onDeleted }: { db: IDatabaseDetail; onDeleted: () => void }) {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const access = useWatchedQuery<{ enabled: boolean }>(['database-public-access', db.id]).data;
  const pool = useWatchedQuery<{ enabled: boolean }>(['database-pgbouncer', db.id]).data;
  const upgrades = useWatchedQuery<{ status: string }[]>(['database-upgrades', db.id]).data;
  const qc = useQueryClient();
  const { toast } = useToast();
  const [cpuShares, setCpuShares] = useState(db.cpuShares ? String(db.cpuShares) : '');
  // Stored in millicores (500 = 0.5 cores); the field takes decimal cores.
  const [cpuCap, setCpuCap] = useState(db.cpuLimitMilli ? String(db.cpuLimitMilli / 1000) : '');
  const [memLimitMb, setMemLimitMb] = useState(db.memLimitMb ? String(db.memLimitMb) : '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [forceDelete, setForceDelete] = useState(false);

  const limitsMutation = useMutation({
    mutationFn: () => {
      return api.databases.setLimits(db.id, {
        cpuShares: truncated(parseLimit(cpuShares)),
        cpuLimitMilli: Math.round((parseLimit(cpuCap) ?? 0) * 1000) || null,
        memLimitMb: truncated(parseLimit(memLimitMb)),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['database-detail', db.id] });
      qc.invalidateQueries({ queryKey: ['databases'] });
      qc.invalidateQueries({ queryKey: ['live-stats-snapshot'] });
      toast(t('Resource limits updated and applied'), 'success');
    },
    onError: (err) => toast(t('Could not update limits'), 'error', err),
  });

  const deleteMutation = useMutation({
    mutationFn: () => api.databases.remove(db.id, { force: forceDelete }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['databases'] });
      toast(t('Database deleted'), 'success');
      onDeleted();
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Delete failed'), 'error'),
  });

  const limits = (
      <Card className="p-5 space-y-4">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Resource Allocations')}</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Field label={t('CPU Limit (cores, hard cap)')}>
            <Input
              type="text"
              inputMode="decimal"
              placeholder={t('e.g. {value}', { value: '0.5' })}
              value={cpuCap}
              onChange={(e) => setCpuCap(e.target.value)}
            />
          </Field>
          <Field label={t('CPU Shares (relative weight, e.g. 1024)')}>
            <Input
              type="number"
              placeholder={t('e.g. {value}', { value: '1024' })}
              value={cpuShares}
              onChange={(e) => setCpuShares(e.target.value)}
            />
          </Field>
          <Field label={t('Memory Limit (MB, no swap allowance)')}>
            <Input
              type="number"
              placeholder={t('e.g. {value}', { value: '512' })}
              value={memLimitMb}
              onChange={(e) => setMemLimitMb(e.target.value)}
            />
          </Field>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-3">
          {db.status === 'running' && <p className="text-xs text-slate-400">{t('Saving restarts the database for a moment.')}</p>}
          <Button
            size="sm"
            onClick={() => {
              if (wouldClearLimit(cpuCap, cpuShares, memLimitMb)) {
                toast(t('A positive limit would round to zero. Increase it or enter 0 to remove it.'), 'error');
                return;
              }
              if ([cpuCap, cpuShares, memLimitMb].some((v) => parseLimit(v) === undefined)) {
                toast(t('A limit is a plain number, without a unit; blank or 0 removes it'), 'error');
                return;
              }
              limitsMutation.mutate();
            }}
            disabled={limitsMutation.isPending}
          >
            {t('Save resource limits')}
          </Button>
        </div>
      </Card>
  );
  const reach = (
    <>
      {/* Multi-node: on a node, public access and PgBouncer run on that node (its agent); no tunnel hint. */}
      {!isNodeDatabase(db) && <TunnelHintCard db={db} />}
      <PublicAccessCard db={db} />
      {db.engine === 'postgres' && <PgbouncerCard db={db} />}
    </>
  );
  const danger = (
      <Card className="p-5 border-rose-500/20 bg-rose-500/[0.02] space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-rose-400 uppercase tracking-wider">{t('Danger Zone')}</h2>
          <p className="text-xs text-slate-400 mt-1">
            {t('Deleting this database will permanently stop the container. Persistent volume storage is retained for safety.')}
          </p>
        </div>

        {db.attachedServices.length > 0 && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3 text-xs text-amber-200">
            {fill(
              t('{warning} This database is actively linked to {n} service(s): {services}.', {
                n: db.attachedServices.length,
                services: db.attachedServices.map((s) => s.name).join(', '),
              }),
              { warning: <strong>{t('Warning:')}</strong> },
            )}
          </div>
        )}

        <div className="flex items-center justify-between pt-2">
          {/* Compact asks only when it matters; Classic always shows the box. */}
          <label className={cn('flex items-center gap-2 text-xs text-slate-400 cursor-pointer', isCompact && db.attachedServices.length === 0 && 'invisible')}>
            <input
              type="checkbox"
              checked={forceDelete}
              onChange={(e) => setForceDelete(e.target.checked)}
              className="rounded border-slate-700 bg-slate-900 text-indigo-500"
            />
            {t('Force delete even if services are attached')}
          </label>
          <Button
            variant="danger"
            size="sm"
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={13} /> {t('Delete database')}
          </Button>
        </div>
      </Card>
  );

  return (
    <div className={isCompact ? 'space-y-6' : 'max-w-2xl space-y-6'}>
      {isCompact ? (
        <>
          {/* Up only for a database whose version nobody knows: it wants an answer before the next Start. */}
          <VersionCard db={db} />
          <div className="border-t border-line">
            <CardGroup title={t('Size')} summary={limitsInWords(db, t)} on={[]}>{limits}</CardGroup>
            <CardGroup
              title={t('Who can reach it')}
              // Says who can reach it only once that is known: "only your services" must never be a guess.
              summary={!access ? t('Tunnel, public access and connection pool') : access.enabled ? t('Your services, and the addresses you allowed from outside') : t('Only your services')}
              on={[...(access?.enabled ? [t('Public access')] : []), ...(pool?.enabled ? ['PgBouncer'] : [])]}
            >
              {reach}
            </CardGroup>
            <CardGroup title={t('Version')} summary={db.version ? `${(ENGINE_LABEL[db.engine] ?? db.engine)} ${db.version}` : (ENGINE_LABEL[db.engine] ?? db.engine)} on={upgrades?.some((u) => u.status === 'running') ? [t('Upgrade running')] : []}>
              <UpgradeCard db={db} />
            </CardGroup>
            <CardGroup title={t('Delete')} summary={t('Its data volume is kept')} on={[]}>{danger}</CardGroup>
          </div>
        </>
      ) : (
        <>
          {limits}
          {reach}
          <VersionCard db={db} />
          <UpgradeCard db={db} />
          {danger}
        </>
      )}

      {confirmDelete && (
        <ConfirmDialog
          open={true}
          title={t('Delete "{name}"?', { name: db.name })}
          message={t('Are you sure you want to delete database "{name}"? This action cannot be undone.', { name: db.name })}
          confirmLabel={t('Delete Database')}
          onConfirm={() => deleteMutation.mutate()}
          onClose={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}
