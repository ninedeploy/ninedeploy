import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Check, Copy, Database, HardDriveDownload, Link2, Plus, Trash2 } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useTagScope } from '../lib/projects.js';
import { useToast } from '../components/Toast.js';
import { Button, Card, ConfirmDialog, EmptyState, ErrorCard, PageHeader, Skeleton, StatusBadge, cn } from '../components/ui.js';
import { useCopy } from '../lib/format.js';
import { StorageGauge } from '../components/StorageGauge.js';
import { DatabaseWizard } from '../components/DatabaseWizard.js';
import { NodeDatabaseBadge } from '../components/NodeDatabaseBadge.js';
import { ActionMenu } from '../components/PageActions.js';
import { Row, RowList } from '../components/RowList.js';
import { ENGINE_LABEL } from '../lib/engines.js';
import { coverPassword } from '../lib/coverPassword.js';
import { useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { lamp } from '../scene/lamp.js';

export function Databases() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [wizard, setWizard] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<{ id: number; name: string; attachedServices?: Array<{ id: number; name: string; slug: string }> } | null>(null);
  const { copied, copy } = useCopy();
  // Live per-container stats (kind 'database', refId = database id) — the
  // backend already reports running managed databases in the snapshot.
  const snapshot = useQuery({
    queryKey: ['live-stats-snapshot'],
    queryFn: () => api.stats.snapshot(),
    refetchInterval: 3000,
  });
  const liveStats = new Map(
    (snapshot.data?.containers ?? []).filter((c) => c.kind === 'database').map((c) => [c.refId, c]),
  );
  // Databases are still scoped by a single project (the new many-to-many
  // tagging is services-only). We pull the first selected project from the
  // tag scope so the top-bar filter continues to narrow the list.
  const { projectIds } = useTagScope();
  const activeProjectId = projectIds[0] ?? null;

  const list = useQuery({
    queryKey: ['databases', activeProjectId],
    queryFn: () => api.databases.list(activeProjectId != null ? `?projectId=${activeProjectId}` : ''),
  });
  const remove = useMutation({
    mutationFn: ({ id, force }: { id: number; force?: boolean }) => api.databases.remove(id, { force }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['databases'] });
      toast(t('Database deleted — its volume was kept (retained)'), 'success');
    },
    onError: (err) => toast(t('Could not delete the database'), 'error', err),
  });
  const backup = useMutation({
    mutationFn: (id: number) => api.backups.backupNow(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['backups'] });
      toast(t('Backup started'), 'success');
    },
    // S7: the server says why (for example pg_dump's exit); show it.
    onError: (err: unknown) => toast(err instanceof Error && err.message ? err.message : t('Backup failed'), 'error'),
  });

  return (
    <div>
      <PageHeader
        icon={<Database size={18} />}
        title={t('Databases')}
        subtitle={t('Managed databases with persistent storage.')}
        actions={
          <Button onClick={() => setWizard(true)}>
            <Plus size={16} /> {t('New database')}
          </Button>
        }
      />

      {wizard && <DatabaseWizard onClose={() => setWizard(false)} />}

      {list.isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="mt-3 h-3 w-2/3" />
            </Card>
          ))}
        </div>
      ) : list.isError ? (
        <ErrorCard title={t("Couldn't load databases")} error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data || list.data.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Database size={26} />}
            title={t('No databases')}
            hint={t('Spin up a managed Postgres, MySQL, Redis or MongoDB instance.')}
          />
        </Card>
      ) : isCompact ? (
        <RowList label={t('Databases')}>
          {list.data.map((d) => {
            const live = liveStats.get(d.id);
            const uri = d.connectionString;
            const used = d.attachedServices ?? [];
            return (
              <Row
                key={d.id}
                to={`/databases/${d.id}`}
                name={d.name}
                lamp={lamp(d.status)}
                about={(
                  <>
                    <span>{ENGINE_LABEL[d.engine] ?? d.engine}{d.version ? ` ${d.version}` : ''}</span>
                    <span className="truncate">{used.length > 0 ? t('used by {names}', { names: used.map((s) => s.name).join(', ') }) : t('no service uses it')}</span>
                    <NodeDatabaseBadge db={d} />
                  </>
                )}
                facts={live && `${live.memMb} MB, CPU ${live.cpuPct.toFixed(1)}%`}
                state={<StatusBadge status={d.status} />}
                menu={(
                  <ActionMenu
                    quiet
                    label={t('Actions for {name}', { name: d.name })}
                    groups={[
                      [
                        { icon: HardDriveDownload, label: t('Backup now'), run: d.status === 'running' ? () => backup.mutate(d.id) : undefined, disabled: backup.isPending },
                        { icon: Copy, label: t('Copy address'), run: uri ? () => void copy(uri).then((ok) => { if (ok) toast(t('Copied'), 'success'); }) : undefined },
                      ],
                      [{ icon: Trash2, label: t('Delete'), danger: true, run: () => setPendingRemove({ id: d.id, name: d.name, attachedServices: d.attachedServices }) }],
                    ]}
                  />
                )}
              />
            );
          })}
        </RowList>
      ) : (
        <div className="nd-stagger grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.data.map((d) => (
            <Card key={d.id} interactive className="flex h-full flex-col p-5">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <div className="grid h-10 w-10 place-items-center rounded-xl bg-white/[0.04] text-indigo-300 ring-1 ring-inset ring-white/10">
                    <Database size={18} />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <Link to={`/databases/${d.id}`} className="font-semibold leading-tight text-slate-100 hover:text-indigo-300 transition">
                        {d.name}
                      </Link>
                      {d.attachedServices && d.attachedServices.length > 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-inset ring-amber-500/20"
                          title={t('In use by: {names}', { names: d.attachedServices.map((s) => s.name).join(', ') })}
                        >
                          <Link2 size={10} />
                          {t('{n} linked', { n: d.attachedServices.length })}
                        </span>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">{ENGINE_LABEL[d.engine] ?? d.engine}{d.version ? ` ${d.version}` : ''}</div>
                    <div className="mt-1 empty:hidden">
                      <NodeDatabaseBadge db={d} />
                    </div>
                  </div>
                </div>
                <StatusBadge status={d.status} />
              </div>

              <div className="mt-4 flex-1">
                {d.connectionString ? (
                  <button type="button"
                    onClick={() => void copy(d.connectionString!)}
                    className="group flex w-full items-center gap-2 rounded-lg bg-black/30 px-2.5 py-2 text-left ring-1 ring-inset ring-white/5 hover:ring-white/15"
                    title={t('Copy connection string')}
                  >
                    <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-emerald-300/90">
                      {coverPassword(d.connectionString)}
                    </code>
                    {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} className="shrink-0 text-slate-500" />}
                  </button>
                ) : (
                  <div className="rounded-lg bg-black/20 px-2.5 py-2 text-[11px] text-slate-600">{t('Not running')}</div>
                )}
                {d.status === 'running' && (
                  <div className="mt-3 space-y-2">
                    <div className="flex items-center gap-4 text-[11px] text-slate-400">
                      {liveStats.get(d.id) ? (
                        <>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                            CPU <span className="font-mono text-slate-300">{liveStats.get(d.id)!.cpuPct.toFixed(1)}%</span>
                          </span>
                          <span>
                            RAM{' '}
                            <span className="font-mono text-slate-300">{liveStats.get(d.id)!.memMb} MB</span>
                          </span>
                        </>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-slate-600">
                          <span className="h-1.5 w-1.5 rounded-full bg-slate-600" /> {t('live stats…')}
                        </span>
                      )}
                    </div>
                    <StorageGauge databaseId={d.id} />
                  </div>
                )}
              </div>

              <div className="mt-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Link
                    to={`/databases/${d.id}`}
                    className="text-xs font-medium text-indigo-400 hover:text-indigo-300 transition"
                  >
                    {t('Manage →')}
                  </Link>
                  <button type="button"
                    onClick={() => backup.mutate(d.id)}
                    disabled={backup.isPending}
                    className="flex items-center gap-1 text-xs text-slate-400 transition hover:text-indigo-300 disabled:opacity-50"
                  >
                    <HardDriveDownload size={12} /> {t('Backup')}
                  </button>
                </div>
                <button type="button"
                  onClick={() => setPendingRemove({ id: d.id, name: d.name, attachedServices: d.attachedServices })}
                  className={cn('flex items-center gap-1 text-xs text-slate-600 transition hover:text-rose-400')}
                >
                  <Trash2 size={12} /> {t('Remove')}
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={pendingRemove != null}
        title={pendingRemove?.attachedServices && pendingRemove.attachedServices.length > 0 ? t('Force delete in-use database') : t('Delete database')}
        message={
          pendingRemove?.attachedServices && pendingRemove.attachedServices.length > 0
            ? t('⚠️ Dependency warning: "{name}" is currently attached to {n} service(s) ({services}). Deleting it will immediately break these services!', {
                name: pendingRemove.name,
                n: pendingRemove.attachedServices.length,
                services: pendingRemove.attachedServices.map((s) => s.name).join(', '),
              })
            : t('Delete "{name}"? The container is removed; its data volume is kept and can be freed under Volumes.', { name: pendingRemove?.name ?? '' })
        }
        confirmLabel={pendingRemove?.attachedServices && pendingRemove.attachedServices.length > 0 ? t('Force Delete') : t('Delete')}
        onConfirm={() => pendingRemove && remove.mutate({ id: pendingRemove.id, force: (pendingRemove.attachedServices?.length ?? 0) > 0 })}
        onClose={() => setPendingRemove(null)}
      />
    </div>
  );
}
