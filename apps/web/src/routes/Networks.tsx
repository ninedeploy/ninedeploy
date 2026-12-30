import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Cable, Network, Plus, ShieldAlert, Trash2, Unplug, X } from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useToast } from '../components/Toast.js';
import { ActionMenu, PRIMARY_ACTION } from '../components/PageActions.js';
import { CardFold } from '../components/CardFold.js';
import { PlainRow, RowList } from '../components/RowList.js';
import { Button, Card, ConfirmDialog, EmptyState, ErrorCard, Field, Input, PageHeader, Select, Skeleton } from '../components/ui.js';
import { usePanelLayout } from '../lib/layout.js';
import { fill, useT } from '../lib/i18n.js';
import { registeredNodes } from '../lib/multiNode.js';

type NetworkRow = {
  name: string;
  driver: string;
  members: string[];
  isManaged?: boolean;
};

// Mirror of the server-side `lib/managedNamespace.ts` prefixes. The server is
// the authority — this is purely so the attach form can warn the operator
// *before* the round-trip, not to authorize anything.
const MANAGED_CONTAINER_PREFIXES = [/^nd-svc-/, /^nd-db-/, /^ninedeploy/];
const isLikelyManagedContainer = (name: string): boolean =>
  MANAGED_CONTAINER_PREFIXES.some((re) => re.test(name));

/** Docker network management: list, create, delete, attach/detach containers. */
/** The server gives this to operators only; a member is told so and asks for nothing. */
export function Networks() {
  const t = useT();
  const { user } = useAuth();
  if (user?.isOperator === false) return <PageHeader title={t('Docker Networks')} subtitle={t('The networks of the server — operators only.')} />;
  return <NetworksPage />;
}

function NetworksPage() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  // '' is the panel host; a node's id lists and changes that node's networks through its agent.
  const [hostId, setHostId] = useState('');
  const nodeId = hostId === '' ? null : Number(hostId);
  const on = nodeId == null ? {} : { serverId: nodeId };
  const servers = useQuery({ queryKey: ['servers'], queryFn: () => api.servers.list() });
  const nodes = registeredNodes(servers.data);
  const list = useQuery({
    queryKey: nodeId == null ? ['networks'] : ['networks', 'node', nodeId],
    queryFn: () => (nodeId == null ? api.networks.list() : api.networks.list({ serverId: nodeId })),
    refetchInterval: 15000,
  });

  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDriver, setNewDriver] = useState<'bridge' | 'overlay'>('bridge');
  const [attachTo, setAttachTo] = useState<string | null>(null);
  const [container, setContainer] = useState('');
  const [pendingDelete, setPendingDelete] = useState<NetworkRow | null>(null);

  const [pendingDetach, setPendingDetach] = useState<{ network: string; container: string } | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['networks'] });

  const create = useMutation({
    mutationFn: () => api.networks.create({ name: newName, driver: newDriver, ...on }),
    onSuccess: () => {
      setNewName('');
      setShowCreate(false);
      invalidate();
      toast(t('Network created'), 'success');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Create failed'), 'error'),
  });

  const remove = useMutation({
    mutationFn: (name: string) => (nodeId == null ? api.networks.remove(name) : api.networks.remove(name, nodeId)),
    onSuccess: () => {
      invalidate();
      toast(t('Network deleted'), 'success');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Delete failed'), 'error'),
  });

  const attach = useMutation({
    // The attach card only renders while attachTo is set, so it is non-null here.
    mutationFn: () => api.networks.attach({ network: attachTo!, container, ...on }),
    onSuccess: () => {
      setAttachTo(null);
      setContainer('');
      invalidate();
      toast(t('Container attached'), 'success');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Attach failed'), 'error'),
  });

  const detach = useMutation({
    mutationFn: (input: { network: string; container: string }) => api.networks.detach({ ...input, ...on }),
    onSuccess: () => {
      invalidate();
      toast(t('Container detached'), 'success');
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Detach failed'), 'error'),
  });

  const networks = list.data?.networks ?? [];
  const attachLooksManaged = isLikelyManagedContainer(container);

  const nameOk = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(newName);
  const managedWarning = attachLooksManaged && (
    <div
      role="alert"
      className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
    >
      <ShieldAlert size={13} className="mt-0.5 shrink-0" />
      <span>
        {fill(t('{container} looks like a NineDeploy-managed container. The server will reject this attach — managed containers must stay on their reserved networks.'), {
          container: <span className="font-mono">{container}</span>,
        })}
      </span>
    </div>
  );
  const hostSelect = nodes.length > 0 && (
    <Select
      aria-label={t('Network host')}
      value={hostId}
      onChange={(e) => {
        // What was open or asked belonged to the other host.
        setHostId(e.target.value);
        setAttachTo(null);
        setPendingDelete(null);
        setPendingDetach(null);
      }}
      className="h-8 w-56 text-xs"
    >
      <option value="">{t('Panel host')}</option>
      {nodes.map((n) => (
        <option key={n.id} value={String(n.id)}>{n.name}{n.status === 'online' ? '' : ` — ${n.status}`}</option>
      ))}
    </Select>
  );
  const dialogs = (
    <ConfirmDialog
      open={pendingDelete != null}
      title={t('Delete network')}
      message={
        pendingDelete ? (
          <div className="space-y-3">
            <p>
              {fill(t('Network {name} will be removed. Every attached container will be disconnected from it.'), {
                name: <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[11px]">{pendingDelete.name}</code>,
              })}
            </p>
            {pendingDelete.members.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs uppercase tracking-wider text-slate-500">
                  {t('Containers that will lose connectivity')}
                </p>
                <ul className="flex flex-wrap gap-1.5">
                  {pendingDelete.members.map((m) => (
                    <li
                      key={m}
                      className="flex items-center gap-1.5 rounded bg-white/[0.04] px-2 py-0.5 font-mono text-[11px] text-slate-300 ring-1 ring-inset ring-white/5"
                    >
                      {m}
                      {isLikelyManagedContainer(m) && (
                        <span className="rounded bg-amber-500/15 px-1 text-[9px] font-medium text-amber-300">{t('managed')}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          ''
        )
      }
      confirmLabel={t('Delete')}
      onConfirm={() => pendingDelete && remove.mutate(pendingDelete.name)}
      onClose={() => setPendingDelete(null)}
    />
  );

  if (isCompact) {
    const own = networks.filter((n) => !n.isManaged);
    const kept = networks.filter((n) => n.isManaged);
    const rows = (list: NetworkRow[], label: string) => (
      <RowList label={label}>
        {list.map((n) => (
          <PlainRow
            key={n.name}
            mark={<Network size={18} className="text-dim" aria-hidden="true" />}
            name={<span className="break-all">{n.name}</span>}
            about={(
              <>
                <span>{n.members.length === 0 ? t('No attached containers') : n.members.length === 1 ? t('{n} container attached', { n: 1 }) : t('{n} containers attached', { n: n.members.length })}</span>
                {n.driver !== 'bridge' && <span>{n.driver}</span>}
              </>
            )}
            action={(
              <ActionMenu
                quiet
                label={t('Actions for {name}', { name: n.name })}
                groups={[
                  [{ icon: Cable, label: t('Attach a container'), run: () => { setAttachTo(n.name); setContainer(''); } }],
                  [{ icon: Trash2, label: t('Delete network'), run: n.isManaged ? undefined : () => setPendingDelete(n), danger: true }],
                ]}
              />
            )}
          >
            {n.members.length > 0 && (
              <ul aria-label={t('Containers on {name}', { name: n.name })} className="mt-2.5 flex flex-wrap gap-2 pl-[2.1rem]">
                {n.members.map((m) => (
                  <li key={m} className="flex min-h-8 items-center gap-1 rounded-lg bg-raised pl-3 text-sm">
                    <span className="break-all">{m}</span>
                    <button type="button" onClick={() => setPendingDetach({ network: n.name, container: m })} disabled={detach.isPending} title={t('Detach')} aria-label={t('Detach {name}', { name: m })} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-dim hover:text-bad disabled:opacity-45">
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {attachTo === n.name && (
              <form className="mt-4 flex flex-wrap items-end gap-2 sm:pl-[2.1rem]" onSubmit={(e) => { e.preventDefault(); if (container) attach.mutate(); }}>
                <div className="w-full max-w-xs"><Field label={t('Container name')}><Input autoFocus value={container} onChange={(e) => setContainer(e.target.value)} placeholder="my-app-42" /></Field></div>
                <Button type="submit" disabled={attach.isPending || !container}>{attach.isPending ? t('Attaching…') : t('Attach')}</Button>
                <Button type="button" variant="ghost" onClick={() => setAttachTo(null)}>{t('Cancel')}</Button>
                {managedWarning}
              </form>
            )}
          </PlainRow>
        ))}
      </RowList>
    );
    return (
      <div>
        <PageHeader
          title={t('Docker Networks')}
          subtitle={t('Containers on the same network reach each other by name. Services and databases get theirs by themselves.')}
          actions={<>{hostSelect}{!showCreate && <button type="button" onClick={() => setShowCreate(true)} className={PRIMARY_ACTION}><Plus size={18} aria-hidden="true" /> {t('New network')}</button>}</>}
        />
        {showCreate && (
          <Card className="mb-8 p-6">
            <form onSubmit={(e) => { e.preventDefault(); if (nameOk) create.mutate(); }}>
              <h2 className="mb-4 font-display text-xl font-semibold">{t('New network')}</h2>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('Name')}><Input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="my-network" /></Field>
                <Field label={t('Reaches')}>
                  <Select value={newDriver} onChange={(e) => setNewDriver(e.target.value as 'bridge' | 'overlay')}>
                    <option value="bridge">{t('This server (bridge)')}</option>
                    <option value="overlay">{t('Every server of the Swarm (overlay)')}</option>
                  </Select>
                </Field>
              </div>
              <div className="mt-5 flex gap-2">
                <Button type="submit" disabled={create.isPending || !nameOk}>{create.isPending ? t('Creating…') : t('Create')}</Button>
                <Button type="button" variant="ghost" onClick={() => setShowCreate(false)}>{t('Cancel')}</Button>
              </div>
            </form>
          </Card>
        )}
        {list.isLoading ? <Skeleton className="h-24 w-full" /> : list.isError ? (
          <ErrorCard title={t("Couldn't load networks")} error={list.error} onRetry={() => list.refetch()} />
        ) : networks.length === 0 ? (
          <EmptyState icon={<Network size={26} />} title={t('No user-defined networks')} hint={t('Create one to connect containers across services.')} />
        ) : (
          <div className="space-y-8">
            {own.length > 0
              ? rows(own, t('Your networks'))
              : <p className="text-dim">{t('You have made none. Create one to connect containers across services.')}</p>}
            {kept.length > 0 && (
              <CardFold id="kept-networks" title={t('Kept by NineDeploy')} hint={t('One for each service and database, {n} in all', { n: kept.length })}>
                <div>{rows(kept, t('Kept by NineDeploy'))}</div>
              </CardFold>
            )}
          </div>
        )}
        {dialogs}
        <ConfirmDialog
          open={pendingDetach != null}
          title={t('Detach {name}?', { name: pendingDetach?.container ?? '' })}
          message={t('It can no longer reach the other containers on {network}. If it is what brings visitors in, the site stops answering.', { network: pendingDetach?.network ?? '' })}
          confirmLabel={t('Detach')}
          onConfirm={() => pendingDetach && detach.mutate(pendingDetach)}
          onClose={() => setPendingDetach(null)}
        />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        icon={<Network size={18} />}
        title={t('Docker Networks')}
        subtitle={t('{n} user-defined networks', { n: networks.length })}
        actions={
          <>
            {hostSelect}
            <Button size="sm" onClick={() => setShowCreate((v) => !v)}>
              <Plus size={13} /> {t('New network')}
            </Button>
          </>
        }
      />

      {showCreate && (
        <Card className="mb-5 p-5">
          <div className="flex max-w-lg items-end gap-3">
            <label className="flex-1">
              <span className="mb-1 block text-xs text-slate-500">{t('Name')}</span>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="my-network"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            <label>
              <span className="mb-1 block text-xs text-slate-500">{t('Driver')}</span>
              <select
                value={newDriver}
                onChange={(e) => setNewDriver(e.target.value as 'bridge' | 'overlay')}
                className="rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              >
                <option value="bridge">bridge</option>
                <option value="overlay">overlay</option>
              </select>
            </label>
            <Button
              size="sm"
              onClick={() => create.mutate()}
              disabled={create.isPending || !nameOk}
            >
              {create.isPending ? t('Creating…') : t('Create')}
            </Button>
          </div>
        </Card>
      )}

      {attachTo && (
        <Card className="mb-5 p-5">
          <p className="mb-3 text-sm text-slate-300">
            {fill(t('Attach a container to {network}'), { network: <span className="font-mono text-indigo-300">{attachTo}</span> })}
          </p>
          <div className="flex max-w-lg items-end gap-3">
            <label className="flex-1">
              <span className="mb-1 block text-xs text-slate-500">{t('Container name')}</span>
              <input
                value={container}
                onChange={(e) => setContainer(e.target.value)}
                placeholder="my-app-42"
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            </label>
            <Button size="sm" onClick={() => attach.mutate()} disabled={attach.isPending || !container}>
              <Cable size={13} /> {attach.isPending ? t('Attaching…') : t('Attach')}
            </Button>
            <button type="button" onClick={() => setAttachTo(null)} className="text-xs text-slate-400 hover:underline">
              {t('Cancel')}
            </button>
          </div>
          {managedWarning}
        </Card>
      )}

      {list.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : list.isError ? (
        <ErrorCard title={t("Couldn't load networks")} error={list.error} onRetry={() => list.refetch()} />
      ) : networks.length === 0 ? (
        <Card>
          <EmptyState icon={<Network size={26} />} title={t('No user-defined networks')} hint={t('Create one to connect containers across services.')} />
        </Card>
      ) : (
        <div className="space-y-3">
          {networks.map((n) => (
            <Card key={n.name} className="p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-100">{n.name}</span>
                    <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-500">{n.driver}</span>
                    {n.isManaged && (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">{t('managed')}</span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    {n.members.length === 0
                      ? t('No attached containers')
                      : n.members.length === 1
                        ? t('{n} container attached', { n: n.members.length })
                        : t('{n} containers attached', { n: n.members.length })}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setAttachTo(n.name)}>
                    <Cable size={13} /> {t('Attach')}
                  </Button>
                  {!n.isManaged && (
                    <Button size="sm" variant="danger" onClick={() => setPendingDelete(n)} disabled={remove.isPending}>
                      <Trash2 size={13} /> {t('Delete')}
                    </Button>
                  )}
                </div>
              </div>
              {n.members.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {n.members.map((m) => (
                    <span
                      key={m}
                      className="group flex items-center gap-1.5 rounded-lg bg-white/[0.03] px-2 py-1 font-mono text-[11px] text-slate-400 ring-1 ring-inset ring-white/5"
                    >
                      {m}
                      {isLikelyManagedContainer(m) && (
                        <span
                          title={t('NineDeploy-managed container')}
                          className="rounded bg-indigo-500/15 px-1 text-[9px] font-medium text-indigo-300"
                        >
                          {t('managed')}
                        </span>
                      )}
                      <button
                        type="button"
                        title={t('Detach')}
                        onClick={() => detach.mutate({ network: n.name, container: m })}
                        className="text-slate-600 opacity-0 transition-opacity group-hover:opacity-100 hover:text-rose-400"
                      >
                        <Unplug size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {dialogs}
    </div>
  );
}
