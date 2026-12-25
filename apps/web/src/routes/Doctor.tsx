import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Loader2, RefreshCw, Stethoscope, Wrench } from 'lucide-react';
import type { DoctorFinding, DoctorReport } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { Badge, Button, Card, CardBody, ConfirmDialog, EmptyState, ErrorCard, PageHeader, Skeleton } from '../components/ui.js';
import { useToast } from '../components/Toast.js';
import { useAuth } from '../lib/auth.js';
import { msg, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { SECOND_ACTION } from '../components/PageActions.js';
import { Lamp, PlainRow, RowList } from '../components/RowList.js';
import type { YardState } from '../scene/yardLayout.js';

function fmtBytes(n: number | null | undefined): string {
  if (n == null || n <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

const SEVERITY_LABEL: Record<DoctorFinding['severity'], string> = {
  critical: msg('critical'),
  warn: msg('warn'),
  info: msg('info'),
};

const SEVERITY_TONE: Record<DoctorFinding['severity'], 'rose' | 'amber' | 'sky'> = {
  critical: 'rose',
  warn: 'amber',
  info: 'sky',
};

/** Destructive repairs confirm; self-healing or advisory-safe ones run directly. */
function needsConfirm(finding: DoctorFinding): boolean {
  return finding.action === 'delete_volume' || finding.action === 'remove_container' || finding.action === 'remove_network' || finding.action === 'remove_node_network'
    || finding.action === 'remove_deploy_leftover' || finding.action === 'set_healthcheck_running';
}

export function Doctor() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [confirming, setConfirming] = useState<DoctorFinding | null>(null);

  const scan = useQuery({
    queryKey: ['doctor-report'],
    queryFn: () => api.doctor.scan() as Promise<DoctorReport>,
    // r472: the scan is admin-only; the render guard below only changes what
    // is DISPLAYED — a member hitting the URL directly must not fire it.
    enabled: user?.isOperator === true,
  });

  const fix = useMutation({
    mutationFn: (findingId: string) => api.doctor.fix({ findingId }),
    onSuccess: (res) => {
      toast(t('Fixed: {action}', { action: String(res.action) }), 'info');
      // The fix response already carries the post-fix report — seed the cache
      // with it instead of invalidating, which would trigger a THIRD full
      // scan (fix already scans before and after executing) per click.
      qc.setQueryData(['doctor-report'], res.report);
    },
    onError: (err: Error) => toast(err.message ?? t('Fix failed'), 'error'),
  });

  if (!user?.isOperator) {
    return <PageHeader title={t('Doctor')} subtitle={t('Host-wide analysis and cleanup — operators only.')} />;
  }

  const report = scan.data;
  const findings = report?.findings ?? [];
  const grouped = {
    critical: findings.filter((f) => f.severity === 'critical'),
    warn: findings.filter((f) => f.severity === 'warn'),
    info: findings.filter((f) => f.severity === 'info'),
  };

  const dialogs = (
    <ConfirmDialog
      open={confirming !== null}
      title={confirming ? t('Fix: {action}', { action: String(confirming.action) }) : ''}
      message={
        confirming?.action
          ? t('This will {action} {target}. For volumes this DESTROYS the data permanently. The action re-validates live state before executing.', {
              action: confirming.action.replaceAll('_', ' '),
              target: confirming.target.name ?? confirming.target.id ?? '',
            })
          : ''
      }
      confirmLabel={t('Fix it')}
      onConfirm={() => {
        if (confirming) fix.mutate(confirming.id);
        setConfirming(null);
      }}
      onClose={() => setConfirming(null)}
    />
  );

  if (isCompact) {
    const free = report && report.totals.reclaimableBytes > 0 ? fmtBytes(report.totals.reclaimableBytes) : null;
    const groups: Array<[string, DoctorFinding[], YardState]> = [
      [t('Broken'), grouped.critical, 'bad'], [t('Worth a look'), grouped.warn, 'busy'], [t('Can be tidied up'), grouped.info, 'off'],
    ];
    return (
      <div className="space-y-10">
        <PageHeader
          title={!report ? t('Doctor') : grouped.critical.length > 0 ? t('Something is broken') : grouped.warn.length > 0 ? t('Something needs a look') : t('Your servers are healthy')}
          subtitle={report
            ? [t('The disk is {n}% full.', { n: report.host.diskUsedPercent }), free && t('{size} of it can be freed.', { size: free })].filter(Boolean).join(' ')
            : t('Looks for what is broken, left behind or filling the disk, here and on your nodes.')}
          actions={(
            <button type="button" onClick={() => scan.refetch()} disabled={scan.isFetching} className={SECOND_ACTION}>
              <RefreshCw size={18} aria-hidden="true" className={scan.isFetching ? 'animate-spin' : undefined} /> {t('Look again')}
            </button>
          )}
        />
        {scan.isLoading && <Skeleton className="h-40" />}
        {scan.isError && !report && <ErrorCard title={t('The Doctor scan failed')} error={scan.error} onRetry={() => void scan.refetch()} />}
        {report && findings.length === 0 && (
          <EmptyState icon={<CheckCircle2 size={26} />} title={t('Nothing to fix')} hint={t('No dead containers, orphan volumes, desynced rows or bloat were found on this host.')} />
        )}
        {groups.map(([title, group, state]) => group.length > 0 && (
          <section key={title}>
            <h2 className="mb-3 font-display text-xl font-semibold">{title}</h2>
            <RowList label={title}>
              {group.map((f) => (
                <PlainRow
                  key={f.id}
                  mark={state === 'busy' ? <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-busy" /> : <Lamp state={state} />}
                  name={<span className="break-words">{f.title}</span>}
                  about={(
                    <>
                      {f.sizeBytes != null && f.sizeBytes > 0 && <span className="font-medium tabular-nums text-ink">{fmtBytes(f.sizeBytes)}</span>}
                      <span className="max-w-[75ch]" title={f.id}>{f.detail}</span>
                    </>
                  )}
                  action={f.action && (
                    <Button variant="secondary" onClick={() => (needsConfirm(f) ? setConfirming(f) : fix.mutate(f.id))} disabled={fix.isPending} aria-label={t('Fix {name}', { name: f.title })}>
                      {t('Fix')}
                    </Button>
                  )}
                />
              ))}
            </RowList>
          </section>
        ))}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Stethoscope className="h-6 w-6" />}
        title={t('Doctor')}
        subtitle={t('Finds what is broken, left behind or filling the disk on this host and its nodes. A fix checks the live state again before it touches anything.')}
        actions={
          <Button variant="secondary" onClick={() => scan.refetch()} disabled={scan.isFetching}>
            {scan.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t('Scan')}
          </Button>
        }
      />

      {scan.isLoading && <Skeleton className="h-40" />}

      {/* r562: a failed scan rendered as a blank page under the header. */}
      {scan.isError && !report && (
        <ErrorCard title={t('The Doctor scan failed')} error={scan.error} onRetry={() => void scan.refetch()} />
      )}

      {report && (
        <Card>
          <CardBody className="flex flex-wrap items-center gap-x-8 gap-y-3">
            <span className="flex items-center gap-2 text-sm font-medium">
              {report.healthy ? (
                <>
                  <CheckCircle2 className="h-5 w-5 text-emerald-500" /> {t('All clear — no warnings')}
                </>
              ) : (
                <>
                  <Stethoscope className="h-5 w-5 text-amber-500" /> {t('{n} finding(s)', { n: report.totals.findings })}
                </>
              )}
            </span>
            <span className="text-sm text-slate-400">
              {t('Disk {disk}% · Images {images} · Volumes {volumes} · Build cache {cache}', {
                disk: report.host.diskUsedPercent,
                images: fmtBytes(report.host.dockerImagesBytes),
                volumes: fmtBytes(report.host.dockerVolumesBytes),
                cache: fmtBytes(report.host.dockerBuildCacheBytes),
              })}
            </span>
            <span className="text-sm text-slate-400">
              {t('Reclaimable:')} <strong>{fmtBytes(report.totals.reclaimableBytes)}</strong>
            </span>
          </CardBody>
        </Card>
      )}

      {report && findings.length === 0 && (
        <EmptyState
          icon={<CheckCircle2 className="h-8 w-8 text-emerald-500" />}
          title={t('Nothing to fix')}
          hint={t('No dead containers, orphan volumes, desynced rows or bloat were found on this host.')}
        />
      )}

      {(['critical', 'warn', 'info'] as const).map((sev) =>
        grouped[sev].length ? (
          <div key={sev} className="space-y-2">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
              {t(SEVERITY_LABEL[sev])} ({grouped[sev].length})
            </h3>
            {grouped[sev].map((f) => (
              <Card key={f.id}>
                <CardBody className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={SEVERITY_TONE[f.severity]}>{t(SEVERITY_LABEL[f.severity])}</Badge>
                      <span className="font-medium">{f.title}</span>
                      {f.sizeBytes != null && f.sizeBytes > 0 && <Badge tone="neutral">{fmtBytes(f.sizeBytes)}</Badge>}
                    </div>
                    <p className="text-sm text-slate-400">{f.detail}</p>
                    <p className="font-mono text-xs text-slate-500">{f.id}</p>
                  </div>
                  {f.action && (
                    <Button
                      variant="secondary"
                      onClick={() => (needsConfirm(f) ? setConfirming(f) : fix.mutate(f.id))}
                      disabled={fix.isPending}
                    >
                      {fix.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wrench className="h-4 w-4" />}
                      {t('Fix')}
                    </Button>
                  )}
                </CardBody>
              </Card>
            ))}
          </div>
        ) : null,
      )}

      {dialogs}
    </div>
  );
}
