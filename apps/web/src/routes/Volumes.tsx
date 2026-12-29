import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Archive, ArrowUpRight, Database, ExternalLink, FolderOpen, HardDrive, Layers, Lock, Package, Plus, Server, Trash2 } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useToast } from '../components/Toast.js';
import { ActionMenu, SECOND_ACTION } from '../components/PageActions.js';
import { PlainRow, RowList } from '../components/RowList.js';
import { usePanelLayout } from '../lib/layout.js';
import { Button, Card, ConfirmDialog, EmptyState, ErrorCard, Field, Input, PageHeader, Select, Skeleton, cn } from '../components/ui.js';
import { errorMessage, registeredNodes } from '../lib/multiNode.js';
import { formatBytes } from '../lib/format.js';
import { VolumeBrowser } from '../components/VolumeBrowser.js';
import { VolumeBackupsPanel } from '../components/VolumeBackupsPanel.js';
import { fill, useT } from '../lib/i18n.js';

export function Volumes() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  // Multi-node host switcher: '' = the panel host (today's inventory, cached
  // under ['volumes'] as everywhere else); a node id lists that node's
  // managed volumes through its agent.
  const [hostId, setHostId] = useState('');
  const nodeId = hostId === '' ? null : Number(hostId);
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.servers.list(),
    enabled: user?.isOperator === true,
  });
  const nodes = registeredNodes(servers.data);
  const list = useQuery({
    queryKey: nodeId == null ? ['volumes'] : ['volumes', 'node', nodeId],
    queryFn: () => (nodeId == null ? api.volumes.list() : api.volumes.list({ serverId: nodeId })),
    // Instance-wide inventory is admin-only (L-12) — a member landing here
    // directly must not fire (and poll) a refused call.
    enabled: user?.isOperator === true,
  });
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [browsing, setBrowsing] = useState<{ name: string; serverId?: number } | null>(null);
  // Snapshot history for one volume, expanded under the grid. Volume
  // backups used to be reachable only from a service's Volumes tab, which
  // left every retained (owner-less) volume with no way to snapshot or
  // restore it at all.
  const [snapshotting, setSnapshotting] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (name: string) => (nodeId == null ? api.volumes.remove(name) : api.volumes.remove(name, { serverId: nodeId })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['volumes'] });
      toast(t('Volume deleted'), 'success');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Delete failed'), 'error'),
  });
  const prune = useMutation({
    mutationFn: () => api.volumes.prune(),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['volumes'] });
      toast(t('Pruned {n} retained volume(s) (freed {size})', { n: data.deleted, size: formatBytes(data.freedBytes) }), 'success');
      setConfirmPrune(false);
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Prune failed'), 'error'),
  });
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const create = useMutation({
    mutationFn: (name: string) => api.volumes.create(nodeId == null ? { name } : { name, serverId: nodeId }),
    onSuccess: (res) => {
      setNewName('');
      setCreating(false);
      qc.invalidateQueries({ queryKey: ['volumes'] });
      toast(t('Volume {name} created', { name: res.name }), 'success');
    },
    onError: (err) => toast(errorMessage(err, t('Could not create the volume')), 'error'),
  });
  const newNameValid = /^nd-(?:svc|db)-[a-z0-9][a-z0-9_.-]*$/.test(newName.trim());
  const hostName = nodeId == null ? t('panel host') : (nodes.find((n) => n.id === nodeId)?.name ?? t('node #{id}', { id: nodeId }));
  const total = (list.data ?? []).reduce((s, v) => s + v.sizeBytes, 0);
  const max = Math.max(1, ...(list.data ?? []).map((v) => v.sizeBytes));
  const retainedList = (list.data ?? []).filter((v) => !v.owner);
  const retained = retainedList.length;
  const retainedBytes = retainedList.reduce((s, v) => s + v.sizeBytes, 0);

  if (!user?.isOperator) {
    return <PageHeader icon={<Layers size={18} />} title={t('Volumes & Storage')} subtitle={t('Instance-wide storage inventory — operators only.')} />;
  }

  const hostSelect = nodes.length > 0 && (
    <Select
      aria-label={t('Volume host')}
      value={hostId}
      onChange={(e) => {
        setHostId(e.target.value);
        setBrowsing(null);
        setSnapshotting(null);
      }}
      className="h-8 w-56 text-xs"
    >
      <option value="">{t('Panel host')}</option>
      {nodes.map((n) => (
        <option key={n.id} value={String(n.id)} disabled={n.features?.volumes === false}>
          {n.name}
          {n.features?.volumes === false ? ` (${t('update the agent')})` : n.status === 'online' ? '' : ` — ${n.status}`}
        </option>
      ))}
    </Select>
  );
  const dialogs = (
    <>
      <ConfirmDialog
        open={pendingDelete != null}
        title={t('Delete volume')}
        message={pendingDelete
          ? fill(t('Volume {name} and all data in it will be removed permanently. This cannot be undone.'), { name: <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[11px]">{pendingDelete}</code> })
          : ''}
        confirmLabel={t('Delete')}
        confirmWord={pendingDelete ?? undefined}
        onConfirm={() => pendingDelete && remove.mutate(pendingDelete)}
        onClose={() => setPendingDelete(null)}
      />

      <ConfirmDialog
        open={confirmPrune}
        title={t('Prune retained volumes')}
        message={t('Permanently delete {n} retained volume(s) and free {size} of disk space? This cannot be undone.', { n: retained, size: formatBytes(retainedBytes) })}
        confirmLabel={t('Prune all')}
        onConfirm={() => prune.mutate()}
        onClose={() => setConfirmPrune(false)}
      />
    </>
  );

  if (isCompact) {
    const bySize = (list.data ?? []).slice().sort((a, b) => b.sizeBytes - a.sizeBytes);
    const rows = (volumes: typeof bySize, label: string) => (
      <RowList label={label}>
        {volumes.map((v) => {
          const Icon = !v.owner ? HardDrive : v.owner.kind === 'database' ? Database : Server;
          return (
            <PlainRow
              key={v.name}
              mark={<Icon size={18} className="text-dim" aria-hidden="true" />}
              name={v.owner?.id
                ? <Link to={v.owner.kind === 'database' ? `/databases/${v.owner.id}` : `/services/${v.owner.id}`} className="break-words underline-offset-4 hover:underline">{v.owner.name}</Link>
                : <span className="break-all">{v.owner?.name ?? v.name}</span>}
              about={(
                <>
                  <span className="font-medium tabular-nums text-ink">{formatBytes(v.sizeBytes)}</span>
                  {v.owner && <span>{v.inUse ? t('In use') : t('Stopped')}</span>}
                  {v.owner && <span className="break-all">{v.name}</span>}
                </>
              )}
              action={(
                <ActionMenu
                  quiet
                  label={t('Actions for {name}', { name: v.name })}
                  groups={[
                    [
                      { icon: FolderOpen, label: t('Browse its files'), run: () => setBrowsing({ name: v.name, ...(nodeId == null ? {} : { serverId: nodeId }) }) },
                      { icon: Archive, label: snapshotting === v.name ? t('Close its snapshots') : t('Snapshots'), run: nodeId == null ? () => setSnapshotting((cur) => (cur === v.name ? null : v.name)) : undefined },
                    ],
                    // A running container holds it: Docker would refuse.
                    [{ icon: Trash2, label: t('Delete volume'), run: v.inUse ? undefined : () => setPendingDelete(v.name), danger: true }],
                  ]}
                />
              )}
            >
              {snapshotting === v.name && <div className="mt-4 rounded-xl bg-surface p-4 sm:ml-[2.1rem]"><VolumeBackupsPanel volumeName={v.name} /></div>}
            </PlainRow>
          );
        })}
      </RowList>
    );
    const owned = bySize.filter((v) => v.owner);
    return (
      <div className="space-y-10">
        <PageHeader
          title={t('Volumes')}
          subtitle={t('Where services and databases keep their files. A new deploy does not touch them.')}
          actions={(
            <>
              {hostSelect}
              {!creating && <button type="button" onClick={() => setCreating(true)} className={SECOND_ACTION}><Plus size={18} aria-hidden="true" /> {t('New volume')}</button>}
            </>
          )}
        />
        {creating && (
          <Card className="p-6">
            <form onSubmit={(e) => { e.preventDefault(); if (newNameValid) create.mutate(newName.trim()); }}>
              <h2 className="mb-4 font-display text-xl font-semibold">{t('New volume')}</h2>
              <div className="max-w-md">
                <Field label={t('Name')} hint={t('Starts with nd-svc- or nd-db-, then small letters, digits, dots and dashes.')}>
                  <Input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="nd-svc-app-data" />
                </Field>
              </div>
              <div className="mt-5 flex gap-2">
                <Button type="submit" disabled={!newNameValid || create.isPending} title={t('Create a managed volume on the {host}', { host: hostName })}>{t('Create')}</Button>
                <Button type="button" variant="ghost" onClick={() => setCreating(false)}>{t('Cancel')}</Button>
              </div>
            </form>
          </Card>
        )}
        {list.isLoading ? <Skeleton className="h-40 w-full" /> : list.isError ? (
          <ErrorCard title={t("Couldn't load volumes")} error={list.error} onRetry={() => list.refetch()} />
        ) : bySize.length === 0 ? (
          <EmptyState icon={<HardDrive size={26} />} title={t('No volumes')} hint={t('Deploy a service with a volume or create a database.')} />
        ) : (
          <>
            {owned.length > 0 && (
              <section>
                <h2 className="mb-3 font-display text-xl font-semibold">{t('In your services and databases')}</h2>
                {rows(owned, t('In your services and databases'))}
              </section>
            )}
            {retained > 0 && (
              <section>
                <div className="mb-3 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
                  <div>
                    <h2 className="font-display text-xl font-semibold">{t('Left behind')}</h2>
                    <p className="mt-1 max-w-[65ch] text-sm text-dim">{t('Their database or service was deleted, the data was kept. A database made again with the same name finds it.')}</p>
                  </div>
                  {nodeId == null && <Button variant="secondary" onClick={() => setConfirmPrune(true)} disabled={prune.isPending}>{t('Delete them all ({size})', { size: formatBytes(retainedBytes) })}</Button>}
                </div>
                {rows(retainedList.slice().sort((a, b) => b.sizeBytes - a.sizeBytes), t('Left behind'))}
              </section>
            )}
          </>
        )}
        {nodeId == null && <DockerResources />}
        {browsing && <VolumeBrowser volume={browsing.name} serverId={browsing.serverId} onClose={() => setBrowsing(null)} />}
        {dialogs}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        icon={<Layers size={18} />}
        title={t('Volumes & Storage')}
        subtitle={`${t('{n} volumes · {size} used', { n: list.data?.length ?? 0, size: formatBytes(total) })}${retained > 0 ? ` · ${t('{n} retained ({size})', { n: retained, size: formatBytes(retainedBytes) })}` : ''}`}
        actions={
          retained > 0 && nodeId == null ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setConfirmPrune(true)}
              className="text-xs"
              disabled={prune.isPending}
            >
              <Trash2 size={13} /> {t('Prune retained ({n})', { n: retained })}
            </Button>
          ) : undefined
        }
      />

      <DockerResources />

      <div className="mb-3 mt-8 flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Persistent volumes')}</h2>
        <div className="flex flex-wrap items-end gap-2">
          {hostSelect}
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (newNameValid) create.mutate(newName.trim());
            }}
          >
            <Input
              aria-label={t('New volume name')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="nd-svc-app-data"
              className="h-8 w-48 font-mono text-xs"
            />
            <Button type="submit" size="sm" variant="secondary" disabled={!newNameValid || create.isPending} title={t('Create a managed volume on the {host}', { host: hostName })}>
              <Plus size={13} /> {t('Create')}
            </Button>
          </form>
        </div>
      </div>
      {nodeId != null && (
        <p className="mb-3 text-xs text-slate-500">
          {fill(t('Volumes on {host}, through its agent. Browse files on the selected node; volume snapshots are available on the panel host.'), { host: <span className="text-slate-300">{hostName}</span> })}
        </p>
      )}
      {list.isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => <Card key={i} className="p-5"><Skeleton className="h-12 w-full" /></Card>)}
        </div>
      ) : list.isError ? (
        <ErrorCard title={t("Couldn't load volumes")} error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data || list.data.length === 0 ? (
        <Card><EmptyState icon={<HardDrive size={26} />} title={t('No volumes')} hint={t('Deploy a service with a volume or create a database.')} /></Card>
      ) : (
        <div className="nd-stagger grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.data.map((v) => {
            const isRetained = !v.owner;
            const ownerHref = v.owner?.id
              ? v.owner.kind === 'database'
                ? `/databases/${v.owner.id}`
                : `/services/${v.owner.id}`
              : null;

            return (
              <Card key={v.name} interactive className="p-5 flex flex-col justify-between">
                <div>
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-2.5">
                      <span className={cn('grid h-9 w-9 place-items-center rounded-xl ring-1 ring-inset ring-white/10 shrink-0', isRetained ? 'bg-amber-500/10 text-amber-300' : v.owner?.kind === 'database' ? 'bg-emerald-500/10 text-emerald-300' : 'bg-indigo-500/10 text-indigo-300')}>
                        {isRetained ? <HardDrive size={16} /> : v.owner?.kind === 'database' ? <Database size={16} /> : <Server size={16} />}
                      </span>
                      <div className="min-w-0">
                        {ownerHref ? (
                          <Link
                            to={ownerHref}
                            className="group inline-flex items-center gap-1 font-semibold leading-tight text-slate-100 transition hover:text-indigo-400"
                            title={t('Navigate to {kind}: {name}', { kind: v.owner?.kind ?? '', name: v.owner?.name ?? '' })}
                          >
                            <span className="truncate">{v.owner?.name}</span>
                            <ArrowUpRight size={13} className="text-slate-400 opacity-80 group-hover:text-indigo-400 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-transform shrink-0" />
                          </Link>
                        ) : (
                          <div className="font-semibold leading-tight text-slate-100">{v.owner?.name ?? t('Retained')}</div>
                        )}
                        <div className="font-mono text-[10px] text-slate-500">
                          {isRetained ? t('no active owner') : `${v.owner!.kind}${v.owner!.engine ? ` · ${v.owner!.engine}` : ''}`}
                        </div>
                      </div>
                    </div>
                    <span className="text-sm font-semibold tabular-nums text-slate-200 shrink-0">{formatBytes(v.sizeBytes)}</span>
                  </div>

                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/5">
                    <div className={cn('h-full rounded-full transition-all', isRetained ? 'bg-amber-500/70' : 'bg-indigo-500/70')} style={{ width: `${Math.max(3, (v.sizeBytes / max) * 100)}%` }} />
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-white/[0.06] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className={cn('rounded px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide', v.inUse ? 'bg-rose-500/10 text-rose-300' : isRetained ? 'bg-amber-500/15 text-amber-300' : 'bg-emerald-500/10 text-emerald-300/80')}>
                      {v.inUse ? t('in use · locked') : isRetained ? t('retained · reusable') : t('attached · stopped')}
                    </span>
                    {ownerHref && (
                      <Link
                        to={ownerHref}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 hover:text-indigo-300 transition"
                      >
                        <span>{v.owner?.kind === 'database' ? t('DB') : t('Service')}</span>
                        <ExternalLink size={10} />
                      </Link>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button type="button"
                      onClick={() => setBrowsing({ name: v.name, ...(nodeId == null ? {} : { serverId: nodeId }) })}
                      className="rounded-lg p-1.5 text-slate-500 transition hover:bg-white/5 hover:text-[var(--nd-accent)]"
                      title={t('Browse files in this volume')}
                    >
                      <FolderOpen size={14} />
                    </button>
                    {nodeId == null && <button type="button"
                      onClick={() => setSnapshotting((cur) => (cur === v.name ? null : v.name))}
                      className={cn(
                        'rounded-lg p-1.5 transition hover:bg-white/5',
                        snapshotting === v.name ? 'text-amber-300' : 'text-slate-500 hover:text-amber-300',
                      )}
                      title={t('Snapshots — back up, restore or download this volume')}
                      aria-expanded={snapshotting === v.name}
                      aria-label={t('Snapshots for {name}', { name: v.name })}
                    >
                      <Archive size={14} />
                    </button>}
                    {!v.inUse && (
                      <button type="button"
                        onClick={() => setPendingDelete(v.name)}
                        className="rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/10 hover:text-rose-400"
                        title={t('Delete volume (destructive)')}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                    {v.inUse && <span title={t('Attached to a running {kind} — stop it first', { kind: v.owner?.kind ?? t('workload') })}><Lock size={13} className="text-slate-600 ml-1" /></span>}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
      {snapshotting && (
        <div className="mt-4 rounded-xl border border-amber-500/20 bg-amber-500/[0.02] p-4">
          <div className="mb-3 flex items-center justify-between">
            <p className="font-mono text-[11px] text-slate-400">{snapshotting}</p>
            <Button size="sm" variant="secondary" onClick={() => setSnapshotting(null)}>{t('Close')}</Button>
          </div>
          <VolumeBackupsPanel volumeName={snapshotting} />
        </div>
      )}
      {browsing && <VolumeBrowser volume={browsing.name} serverId={browsing.serverId} onClose={() => setBrowsing(null)} />}

      <p className="mt-3 text-xs text-slate-600">
        {fill(t('Deleting a database keeps its volume (marked {retained}) so data survives — recreating the same database reuses it. Remove a volume here only to free disk. {link}.'), {
          retained: <span className="text-amber-400">{t('retained')}</span>,
          link: <Link to="/backups" className="text-indigo-400 hover:underline">{t('Backups')}</Link>,
        })}
      </p>

      {dialogs}
    </div>
  );
}

function DockerResources() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const res = useQuery({ queryKey: ['docker-resources'], queryFn: () => api.system.resources(), refetchInterval: 20000 });
  const prune = useMutation({
    mutationFn: () => api.system.pruneImages(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['docker-resources'] });
      toast(t('Image prune finished'), 'success');
    },
    onError: (err) => toast(t('Prune failed'), 'error', err),
  });
  const s = res.data?.imagesSummary;

  if (isCompact) {
    if (!s) return null;
    const free = s.reclaimable && !/^0 ?B/.test(s.reclaimable) ? s.reclaimable : null;
    return (
      <section className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div>
          <h2 className="font-display text-xl font-semibold">{t('Docker images')}</h2>
          <p className="mt-1 text-sm text-dim">{free ? t('They use {size}. {free} of it can be freed.', { size: s.size, free }) : t('They use {size}, and none of it can be freed.', { size: s.size })}</p>
        </div>
        {free && <Button variant="secondary" onClick={() => prune.mutate()} disabled={prune.isPending}>{t('Free it up')}</Button>}
      </section>
    );
  }

  return (
    <Card className="p-5">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
          <Package size={15} className="text-slate-500" /> {t('Docker resources')}
        </div>
        <Button size="sm" variant="secondary" onClick={() => prune.mutate()} disabled={prune.isPending}>
          <Trash2 size={13} /> {t('Prune images')}
        </Button>
      </div>
      <div className="nd-stagger grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Metric label={t('Network')} value={res.data?.network ?? '—'} />
        <Metric label={t('Containers')} value={String(res.data?.containers ?? '—')} />
        <Metric label={t('Volumes')} value={String(res.data?.volumes ?? '—')} />
        <Metric label={t('Images')} value={s ? t('{active}/{total} active', { active: s.active, total: s.total }) : '—'} />
      </div>
      {s && (
        <p className="mt-3 text-xs text-slate-500">
          {fill(t('Images use {size}'), { size: <span className="text-slate-300">{s.size}</span> })}
          {s.reclaimable && s.reclaimable !== '0B' && <> · {fill(t('{size} reclaimable'), { size: <span className="text-amber-400">{s.reclaimable}</span> })}</>}.
        </p>
      )}
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-white/[0.03] px-3 py-2">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-0.5 truncate font-mono text-sm text-slate-200">{value}</div>
    </div>
  );
}
