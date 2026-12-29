import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Shield, ShieldCheck, ShieldX, RefreshCw, Globe, Lock, Server, Activity, FileText, Download, Clock, AlertCircle, Upload } from 'lucide-react';
import { useState } from 'react';
import type { TraefikCertificate, TraefikInfo, TraefikStatus } from '@ninedeploy/sdk';
import { api, authedFetch } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useToast } from '../components/Toast.js';
import { Button, Card, EmptyState, ErrorCard, PageHeader, Skeleton, StatusBadge, Tabs, cn } from '../components/ui.js';
import { CertificatesCard } from './traefik/CertificatesCard.js';
import { SharedCertificatesCard } from './traefik/SharedCertificatesCard.js';
import { CustomConfigCard } from './traefik/CustomConfigCard.js';
import { TrafficAnalyticsCard } from './traefik/TrafficAnalyticsCard.js';
import { Http3Card } from './traefik/Http3Card.js';
import { useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { ActionMenu, PRIMARY_ACTION } from '../components/PageActions.js';
import { Lamp, PlainRow, RowList } from '../components/RowList.js';
import { formatDate } from '../lib/format.js';

export function Traefik() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { restart, backup, update } = useTraefikActions();
  const { user: me } = useAuth();
  const isAdmin = me?.isOperator === true;

  // r563: the SDK covers these — its types replace the page's re-declared copies.
  const info = useQuery({
    queryKey: ['traefik'],
    queryFn: () => api.traefik.get(),
    refetchInterval: 30_000,
  });

  // r562: /traefik/logs is operator-only. Querying it for every user turned
  // the member's 403 into a silent "No logs available." — and polled a
  // forbidden route every 15s. Members get an explicit message instead.
  const logs = useQuery({
    queryKey: ['traefik-logs'],
    queryFn: () => api.traefik.logs(50),
    refetchInterval: 15_000,
    enabled: isAdmin,
  });

  const [activeTab, setActiveTab] = useState('overview');

  const logsPane = !isAdmin ? (
  <Card className="p-10 text-center text-sm text-slate-500">
    {t('Traefik logs are available to instance operators only.')}
  </Card>
) : logs.isError && !logs.data ? (
  <ErrorCard title={t("Couldn't load Traefik logs")} error={logs.error} onRetry={() => void logs.refetch()} />
) : (
  <LogsTab logs={logs.data?.logs ?? []} isLoading={logs.isLoading} />
);

  if (isCompact) {
    const status = info.data?.status;
    const tab = activeTab === 'overview' ? 'routers' : activeTab;
    return (
      <div>
        <PageHeader
          title={!status ? 'Traefik' : status.running ? t('Traefik is running') : t('Traefik is not running')}
          subtitle={status && !status.running
            ? t('No domain answers until it runs again.')
            : t('Every visitor of your domains comes in through it.')}
          actions={isAdmin && status?.running && (
            <>
              {status.outdated && (
                <button type="button" onClick={() => update.mutate()} disabled={update.isPending} className={PRIMARY_ACTION}>
                  <Upload size={18} aria-hidden="true" /> {update.isPending ? t('Updating…') : t('Update to v{version}', { version: status.versionLatest ?? '' })}
                </button>
              )}
              <ActionMenu
                label={t('Traefik actions')}
                groups={[[
                  { icon: Download, label: t('Backup Certs'), run: () => backup.mutate(), disabled: backup.isPending },
                  { icon: RefreshCw, label: t('Restart'), run: () => restart.mutate(), disabled: restart.isPending },
                ]]}
              />
            </>
          )}
        />
        {info.isLoading ? <Skeleton className="h-32 w-full" /> : info.isError ? (
          <ErrorCard title={t("Couldn't load Traefik status")} error={info.error} onRetry={() => info.refetch()} />
        ) : (
          <>
            <p className="mb-6 flex flex-wrap gap-x-4 text-sm text-dim">
              {status!.version && <span>{t('Version {version}', { version: status!.version })}</span>}
              {status!.uptime && <span>{t('Uptime: {uptime}', { uptime: status!.uptime })}</span>}
              <span>{t('Ports {http} and {https}', { http: status!.ports.http, https: status!.ports.https })}</span>
            </p>
            <Tabs
              active={tab}
              onChange={setActiveTab}
              tabs={[
                { id: 'routers', label: t('Routers') },
                { id: 'certificates', label: t('Certificates') },
                { id: 'logs', label: t('Logs') },
                ...(isAdmin ? [{ id: 'custom', label: t('Custom config') }, { id: 'traffic', label: t('Traffic') }] : []),
              ]}
            />
            <div className="mt-6 space-y-6">
              {tab === 'routers' && <RouterRows data={info.data!} />}
              {tab === 'routers' && isAdmin && <Http3Card />}
              {tab === 'certificates' && <CertificateRows certificates={info.data!.certificates} />}
              {tab === 'certificates' && isAdmin && <><CertificatesCard /><SharedCertificatesCard /></>}
              {tab === 'logs' && logsPane}
              {tab === 'custom' && isAdmin && <CustomConfigCard />}
              {tab === 'traffic' && isAdmin && <TrafficAnalyticsCard />}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="nd-fade">
      <PageHeader
        icon={<Globe size={18} />}
        title="Traefik"
        subtitle={t('Reverse proxy, SSL certificates, and routing configuration.')}
      />

      {/* Status Banner */}
      {info.isLoading ? (
        <Skeleton className="mb-6 h-20 w-full" />
      ) : info.isError ? (
        <ErrorCard title={t("Couldn't load Traefik status")} error={info.error} onRetry={() => info.refetch()} />
      ) : (
        <StatusBanner status={info.data!.status} isAdmin={isAdmin} />
      )}

      {/* Tabs */}
      <Tabs
        active={activeTab}
        onChange={setActiveTab}
        tabs={[
          { id: 'overview', label: t('Overview') },
          { id: 'certificates', label: `${t('Certificates')}${info.data?.certificates?.length ? ` (${info.data.certificates.length})` : ''}` },
          { id: 'routers', label: `${t('Routers')}${info.data?.routers?.length ? ` (${info.data.routers.length})` : ''}` },
          { id: 'logs', label: t('Logs') },
          // 0.14: the custom dynamic config is operator-only (as are its routes).
          ...(isAdmin ? [{ id: 'custom', label: t('Custom config') }] : []),
          // 0.15: opt-in traffic analytics, operator-only like its routes.
          ...(isAdmin ? [{ id: 'traffic', label: t('Traffic') }] : []),
        ]}
      />

      <div className="mt-6">
        {activeTab === 'overview' && <OverviewTab data={info.data} isLoading={info.isLoading} />}
        {/* 0.16.1: HTTP/3 over 443/udp, operator-only like its route. */}
        {activeTab === 'overview' && isAdmin && <Http3Card />}
        {activeTab === 'certificates' && info.data && (
          <div className="space-y-6">
            <CertificatesTab certificates={info.data.certificates} />
            {/* 0.14: uploaded certificates — operator-only routes. */}
            {isAdmin && <CertificatesCard />}
            {isAdmin && <SharedCertificatesCard />}
          </div>
        )}
        {activeTab === 'routers' && info.data && <RoutersTab data={info.data} />}
        {activeTab === 'logs' &&
          logsPane}
        {activeTab === 'custom' && isAdmin && <CustomConfigCard />}
        {activeTab === 'traffic' && isAdmin && <TrafficAnalyticsCard />}
      </div>
    </div>
  );
}

/** The addresses a rule answers, as people write them; a rule with none is shown as it is. */
function addresses(rule: string): string {
  const hosts = [...rule.matchAll(/Host\(([^)]*)\)/g)].flatMap((m) => [...m[1]!.matchAll(/`([^`]+)`/g)].map((h) => h[1]!));
  const path = /PathPrefix\(`([^`]+)`\)/.exec(rule)?.[1];
  if (hosts.length === 0) return rule;
  return [...new Set(hosts)].map((host) => host + (path && path !== '/' ? path : '')).join(', ');
}

/** Compact: which address goes where. */
function RouterRows({ data }: { data: TraefikInfo }) {
  const t = useT();
  if (data.routers.length === 0) return <EmptyState icon={<Globe size={26} />} title={t('No routers configured.')} hint={t('Add domains to services to create routing rules.')} />;
  return (
    <RowList label={t('Routers')}>
      {data.routers.map((router) => {
        const target = data.services.find((svc) => svc.name === router.service);
        return (
          <PlainRow
            key={router.name}
            mark={router.tls ? <Lock size={18} className="text-ok" aria-hidden="true" /> : <Globe size={18} className="text-dim" aria-hidden="true" />}
            name={<span className="break-all">{addresses(router.rule)}</span>}
            about={(
              <>
                <span>{router.tls ? 'HTTPS' : 'HTTP'}</span>
                <span className="break-all" title={router.rule}>{router.name}</span>
                <span className="break-all">{target?.url || router.service}</span>
              </>
            )}
          />
        );
      })}
    </RowList>
  );
}

function CertificateRows({ certificates }: { certificates: TraefikCertificate[] }) {
  const t = useT();
  if (certificates.length === 0) return <EmptyState icon={<Shield size={26} />} title={t('No SSL certificates configured.')} hint={t("Enable SSL on domains to automatically provision Let's Encrypt certificates.")} />;
  return (
    <RowList label={t('Certificates')}>
      {certificates.map((cert) => {
        const days = cert.daysUntilExpiry;
        return (
          <PlainRow
            key={cert.domain}
            mark={<Lamp state={days === null || days > 30 ? 'live' : days > 7 ? 'busy' : 'bad'} />}
            name={<span className="break-all">{cert.domain}</span>}
            about={(
              <>
                <span>{cert.issuer}</span>
                {cert.expiresAt && <span>{t('Valid until {date}', { date: formatDate(cert.expiresAt) })}</span>}
                {days !== null && days <= 30 && <span className={days <= 7 ? 'text-bad' : 'text-busy'}>{days < 0 ? t('Expired') : t('{n} days left', { n: days })}</span>}
              </>
            )}
          />
        );
      })}
    </RowList>
  );
}

function useTraefikActions() {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();

  const restart = useMutation({
    mutationFn: () => api.traefik.restart(),
    onSuccess: () => {
      toast(t('Traefik restarted successfully'), 'success');
      qc.invalidateQueries({ queryKey: ['traefik'] });
    },
    onError: (err) => toast(t('Failed to restart Traefik'), 'error', err),
  });

  const backup = useMutation({
    mutationFn: () => api.traefik.backupCerts(),
    onSuccess: () => {
      toast(t('Certificates backed up successfully'), 'success');
    },
    onError: (err) => toast(t('Failed to backup certificates'), 'error', err),
  });

  const update = useMutation({
    // r563: the SDK has no traefik update method yet — raw call until it does.
    mutationFn: async () => {
      const res = await authedFetch('/v1/traefik/update', { method: 'POST' });
      if (!res.ok) throw new Error('Failed to update Traefik');
      return res.json() as Promise<{ ok: boolean; newVersion: string | null }>;
    },
    onSuccess: (data) => {
      // r346: the server reports newVersion: null when the registry lookup
      // fails (the pull still happened) — that used to read "updated to vnull".
      toast(data.newVersion ? t('Traefik updated to v{version}', { version: data.newVersion }) : t('Traefik updated to the latest image'), 'success');
      qc.invalidateQueries({ queryKey: ['traefik'] });
    },
    onError: (err) => toast(t('Failed to update Traefik: {error}', { error: err.message }), 'error'),
  });

  return { restart, backup, update };
}

function StatusBanner({ status, isAdmin }: { status: TraefikStatus; isAdmin: boolean }) {
  const t = useT();
  const { restart, backup, update } = useTraefikActions();

  return (
    <Card className="mb-6 overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4">
        <div className="flex items-center gap-4">
          {status.running ? (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-500/10 ring-1 ring-inset ring-emerald-500/20">
              <ShieldCheck size={24} className="text-emerald-400" />
            </div>
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-rose-500/10 ring-1 ring-inset ring-rose-500/20">
              <ShieldX size={24} className="text-rose-400" />
            </div>
          )}

          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">
                {status.running ? t('Traefik Running') : t('Traefik Stopped')}
              </h2>
              <StatusBadge status={status.running ? 'running' : 'stopped'} />
            </div>
            <div className="mt-1 flex items-center gap-3 text-sm text-slate-400">
              {status.version && (
                <span className={cn('flex items-center gap-1', status.outdated && 'text-amber-400')}>
                  <FileText size={12} />
                  v{status.version}
                  {status.outdated && status.versionLatest && (
                    <span className="text-xs">→ v{status.versionLatest}</span>
                  )}
                </span>
              )}
              {status.uptime && (
                <span className="flex items-center gap-1">
                  <Clock size={12} />
                  {t('Uptime: {uptime}', { uptime: status.uptime })}
                </span>
              )}
              <span className="flex items-center gap-1">
                <Globe size={12} />
                :{status.ports.http} / :{status.ports.https}
              </span>
            </div>
          </div>
        </div>

        {isAdmin && status.running && (
          <div className="flex items-center gap-2">
            {status.outdated && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => update.mutate()}
                disabled={update.isPending}
                className="h-8 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20"
              >
                <Upload size={14} className={cn('mr-1.5', update.isPending && 'animate-bounce')} />
                {update.isPending ? t('Updating…') : t('Update to v{version}', { version: status.versionLatest ?? '' })}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => backup.mutate()}
              disabled={backup.isPending}
              className="h-8"
            >
              <Download size={14} className="mr-1.5" />
              {backup.isPending ? t('Backing up…') : t('Backup Certs')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => restart.mutate()}
              disabled={restart.isPending}
              className="h-8"
            >
              <RefreshCw size={14} className={cn('mr-1.5', restart.isPending && 'animate-spin')} />
              {restart.isPending ? t('Restarting…') : t('Restart')}
            </Button>
          </div>
        )}
      </div>

      {/* Outdated warning */}
      {status.outdated && (
        <div className="border-t border-amber-500/20 bg-amber-500/5 px-5 py-3">
          <div className="flex items-center gap-2 text-sm text-amber-400">
            <AlertCircle size={14} />
            {t('A newer Traefik version is available (v{version}). Click "Update" to upgrade.', { version: status.versionLatest ?? '' })}
          </div>
        </div>
      )}

      {!status.running && (
        <div className="border-t border-white/5 bg-rose-500/5 px-5 py-3">
          <div className="flex items-center gap-2 text-sm text-rose-400">
            <AlertCircle size={14} />
            {t('Traefik is not running. Domain routing will be unavailable.')}
          </div>
        </div>
      )}
    </Card>
  );
}

function OverviewTab({ data, isLoading }: { data: TraefikInfo | undefined; isLoading: boolean }) {
  const t = useT();
  if (isLoading) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[1, 2, 3, 4].map((i) => (
          <Card key={i} className="p-5">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="mt-3 h-8 w-16" />
          </Card>
        ))}
      </div>
    );
  }

  if (!data) return null;

  const certStats = {
    valid: data.certificates.filter((c) => c.daysUntilExpiry === null || c.daysUntilExpiry > 30).length,
    expiring: data.certificates.filter((c) => c.daysUntilExpiry !== null && c.daysUntilExpiry <= 30 && c.daysUntilExpiry > 7).length,
    critical: data.certificates.filter((c) => c.daysUntilExpiry !== null && c.daysUntilExpiry <= 7).length,
  };

  return (
    <div className="nd-stagger grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <Card className="p-5">
        <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
          <Shield size={14} className="text-indigo-400" /> {t('Certificates')}
        </div>
        <div className="mt-2 text-2xl font-semibold">{data.certificates.length}</div>
        <div className="mt-1 flex items-center gap-2 text-xs">
          <span className="text-emerald-400">{t('{n} valid', { n: certStats.valid })}</span>
          {certStats.expiring > 0 && <span className="text-amber-400">{t('{n} expiring', { n: certStats.expiring })}</span>}
          {certStats.critical > 0 && <span className="text-rose-400">{t('{n} critical', { n: certStats.critical })}</span>}
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
          <Globe size={14} className="text-indigo-400" /> {t('Routers')}
        </div>
        <div className="mt-2 text-2xl font-semibold">{data.routers.length}</div>
        <div className="mt-1 text-xs text-slate-500">
          {t('{n} with TLS', { n: data.routers.filter((r) => r.tls).length })}
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
          <Server size={14} className="text-indigo-400" /> {t('Services')}
        </div>
        <div className="mt-2 text-2xl font-semibold">{data.services.length}</div>
        <div className="mt-1 text-xs text-slate-500">{t('load balanced')}</div>
      </Card>

      <Card className="p-5">
        <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
          <Activity size={14} className="text-indigo-400" /> {t('Middlewares')}
        </div>
        <div className="mt-2 text-2xl font-semibold">{data.middlewares.length}</div>
        <div className="mt-1 text-xs text-slate-500">{t('redirects / headers')}</div>
      </Card>
    </div>
  );
}

function CertificatesTab({ certificates }: { certificates: TraefikCertificate[] }) {
  const t = useT();
  if (certificates.length === 0) {
    return (
      <Card className="p-10 text-center">
        <Shield size={32} className="mx-auto mb-3 text-slate-600" />
        <p className="text-sm text-slate-500">{t('No SSL certificates configured.')}</p>
        <p className="mt-1 text-xs text-slate-600">
          {t("Enable SSL on domains to automatically provision Let's Encrypt certificates.")}
        </p>
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
            <th className="px-5 py-3">{t('Domain')}</th>
            <th className="px-5 py-3">{t('Issuer')}</th>
            <th className="px-5 py-3">{t('Expires')}</th>
            <th className="px-5 py-3">{t('Status')}</th>
          </tr>
        </thead>
        <tbody>
          {certificates.map((cert) => (
            <tr key={cert.domain} className="border-t border-white/5">
              <td className="px-5 py-3 font-mono text-sm">{cert.domain}</td>
              <td className="px-5 py-3 text-slate-400">{cert.issuer}</td>
              <td className="px-5 py-3 tabular-nums">
                {cert.expiresAt
                  ? formatDate(cert.expiresAt)
                  : '—'}
              </td>
              <td className="px-5 py-3">
                <CertificateBadge daysUntilExpiry={cert.daysUntilExpiry} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function CertificateBadge({ daysUntilExpiry }: { daysUntilExpiry: number | null }) {
  if (daysUntilExpiry === null) {
    return <StatusBadge status="running" />;
  }

  if (daysUntilExpiry <= 7) {
    return <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-medium text-rose-300 ring-1 ring-inset ring-rose-500/20">
      <span className="h-1.5 w-1.5 rounded-full bg-current" /> {daysUntilExpiry}d
    </span>;
  }

  if (daysUntilExpiry <= 30) {
    return <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300 ring-1 ring-inset ring-amber-500/20">
      <span className="h-1.5 w-1.5 rounded-full bg-current" /> {daysUntilExpiry}d
    </span>;
  }

  return <StatusBadge status="running" />;
}

function RoutersTab({ data }: { data: TraefikInfo }) {
  const t = useT();
  return (
    <div className="space-y-4">
      {data.routers.length === 0 ? (
        <Card className="p-10 text-center">
          <Globe size={32} className="mx-auto mb-3 text-slate-600" />
          <p className="text-sm text-slate-500">{t('No routers configured.')}</p>
          <p className="mt-1 text-xs text-slate-600">
            {t('Add domains to services to create routing rules.')}
          </p>
        </Card>
      ) : (
        data.routers.map((router) => (
          <Card key={router.name} className="p-4">
            <div className="flex items-start justify-between">
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sm font-medium">{router.name}</span>
                  {router.tls && (
                    <span className="flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                      <ShieldCheck size={10} /> TLS
                    </span>
                  )}
                </div>
                <div className="mt-2 font-mono text-xs text-slate-500">{router.rule}</div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {router.entryPoints.map((ep) => (
                    <span
                      key={ep}
                      className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400"
                    >
                      {ep}
                    </span>
                  ))}
                  <span className="text-xs text-slate-600">
                    → {router.service}
                  </span>
                </div>
              </div>
            </div>
          </Card>
        ))
      )}

      {data.services.length > 0 && (
        <>
          <h3 className="mt-6 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
            <Server size={14} /> {t('Backend Services')}
          </h3>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.services.map((svc) => (
              <Card key={svc.name} className="p-3">
                <div className="font-mono text-xs font-medium">{svc.name}</div>
                <div className="mt-1 truncate font-mono text-[10px] text-slate-500">{svc.url}</div>
                <div className="mt-1 text-[10px] text-slate-600">{svc.loadBalancer}</div>
              </Card>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function LogsTab({ logs, isLoading }: { logs: string[]; isLoading: boolean }) {
  const t = useT();
  if (isLoading) {
    return (
      <Card className="p-5">
        <Skeleton className="h-64 w-full" />
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-white/5 px-4 py-2">
        <span className="text-xs font-medium text-slate-400">{t('Recent Logs')}</span>
      </div>
      <div className="max-h-96 overflow-auto">
        {logs.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">{t('No logs available.')}</div>
        ) : (
          <pre className="p-4 font-mono text-[11px] leading-relaxed text-slate-400">
            {logs.map((line, i) => (
              <div
                key={`log-${i}-${line.slice(0, 10)}`}
                className={cn(
                  'hover:bg-white/[0.02]',
                  line.includes('error') && 'text-rose-400',
                  line.includes('warn') && 'text-amber-400',
                  line.includes('level=info') && 'text-slate-500',
                )}
              >
                {line}
              </div>
            ))}
          </pre>
        )}
      </div>
    </Card>
  );
}
