import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ChevronDown, Globe, Lock, Pencil, Plus, Trash2, Wand2 } from 'lucide-react';
import { type FormEvent, Fragment, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { useT } from '../lib/i18n.js';
import { useToast } from '../components/Toast.js';
import { Button, Card, CardBody, ConfirmDialog, EmptyState, ErrorCard, Field, Input, PageHeader, Select, Skeleton, StatusBadge, Switch, cn } from '../components/ui.js';
import { PRIMARY_ACTION } from '../components/PageActions.js';
import { usePanelLayout } from '../lib/layout.js';
import { daysUntil, DomainRows } from './domains/DomainRows.js';
import { cleanDomainInput, cleanPathInput, DomainItemRow, pastedPath, type DomainChallenge } from './service/NetworkTab.js';

import type { DomainEntry } from '@ninedeploy/sdk';

export function Domains() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const [adding, setAdding] = useState(false);
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useQuery({ queryKey: ['domains-all'], queryFn: () => api.domains.all() });
  const toggle = useMutation({
    mutationFn: (d: { id: number; ssl: boolean }) => api.domains.setSsl(d.id, d.ssl),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: ['domains-all'] });
      toast(vars.ssl ? t('HTTPS enabled for the domain') : t('HTTPS disabled — the domain now serves plain HTTP'), 'success');
    },
    onError: (err) => toast(t('Could not update the SSL setting'), 'error', err),
  });
  // Which row's management panel is open, and whether it opened on Edit.
  const [open, setOpen] = useState<{ id: number; editing: boolean } | null>(null);
  // The TXT challenge is only in create / verify responses, so keep it here.
  const [challenges, setChallenges] = useState<Record<number, DomainChallenge>>({});
  const [removing, setRemoving] = useState<DomainEntry | null>(null);
  const remove = useMutation({
    mutationFn: (d: DomainEntry) => api.domains.remove(d.serviceId, d.id),
    onSuccess: (_res, d) => {
      qc.invalidateQueries({ queryKey: ['domains-all'] });
      qc.invalidateQueries({ queryKey: ['domains', d.serviceId] });
      if (open?.id === d.id) setOpen(null);
      toast(t('{host} removed', { host: d.hostname }), 'success');
    },
    onError: (err) => toast(err instanceof Error && err.message ? err.message : t('Could not remove the domain'), 'error'),
  });

  const dialog = (
    <ConfirmDialog
      open={removing != null}
      title={t('Remove {title}?', { title: removing?.hostname ?? t('domain') })}
      message={t('The domain stops routing immediately — requests to it will fail until it is added back and verified. The service itself keeps running.')}
      confirmLabel={t('Remove')}
      onConfirm={() => removing && remove.mutate(removing)}
      onClose={() => setRemoving(null)}
    />
  );
  const managed = (d: DomainEntry, editing: boolean) => (
    <ManagedDomain
      // Remount on Edit vs Manage so the row opens in the right mode.
      key={editing ? 'edit' : 'manage'}
      entry={d}
      editing={editing}
      challenges={challenges}
      onChallenge={(id, ch) => setChallenges((c) => ({ ...c, [id]: ch }))}
      onReplaced={() => setOpen(null)}
    />
  );

  if (isCompact) {
    const empty = list.data?.length === 0;
    return (
      <div>
        <PageHeader
          title={t('Domains')}
          subtitle={t('The addresses your services answer at.')}
          actions={!adding && !empty && <button type="button" onClick={() => setAdding(true)} className={PRIMARY_ACTION}><Plus size={18} aria-hidden="true" /> {t('Add domain')}</button>}
        />
        {(adding || empty) && <AddDomainCard onChallenge={(id, ch) => setChallenges((c) => ({ ...c, [id]: ch }))} onClose={empty ? undefined : () => setAdding(false)} />}
        {list.isLoading ? <Skeleton className="h-40 w-full" /> : list.isError ? (
          <ErrorCard title={t("Couldn't load domains")} error={list.error} onRetry={() => list.refetch()} />
        ) : !empty && (
          <DomainRows
            domains={list.data ?? []}
            open={open}
            onOpen={setOpen}
            onHttps={(d) => toggle.mutate({ id: d.id, ssl: !d.ssl })}
            onRemove={setRemoving}
            managed={managed}
          />
        )}
        {dialog}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        icon={<Globe size={18} />}
        title={t('Domains')}
        subtitle={t('Routing map & SSL — where each domain points.')}
      />

      <AddDomainCard onChallenge={(id, ch) => setChallenges((c) => ({ ...c, [id]: ch }))} />

      {list.isLoading ? (
        <Card className="p-5"><Skeleton className="h-10 w-full" /></Card>
      ) : list.isError ? (
        <ErrorCard title={t("Couldn't load domains")} error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data || list.data.length === 0 ? (
        <Card><EmptyState icon={<Globe size={26} />} title={t('No domains')} hint={t("Add one above, or from a service's Network tab.")} /></Card>
      ) : (
        <Card className="overflow-x-auto">
          <table className="nd-stack w-full text-sm">
            <thead>
              <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-5 py-3 font-medium">{t('Domain')}</th>
                <th className="px-5 py-3 font-medium">{t('Routes to')}</th>
                <th className="px-5 py-3 font-medium">{t('Container')}</th>
                <th className="px-5 py-3 font-medium">SSL</th>
                <th className="px-5 py-3 font-medium">{t('Status')}</th>
                <th className="px-5 py-3 font-medium"><span className="sr-only">{t('Actions')}</span></th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((d) => (
                <Fragment key={d.id}>
                <tr className="border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                  <td className="px-5 py-3">
                    {/* r409: a pending domain is not routed — linking it just
                        opened a connection error. Plain text until verified. */}
                    {d.status === 'pending' ? (
                      <span className="font-mono text-xs text-slate-200" title={t('Awaiting DNS ownership proof — not routed yet')}>
                        {d.hostname}
                      </span>
                    ) : (
                      <a href={`http${d.ssl ? 's' : ''}://${d.hostname}`} target="_blank" rel="noreferrer" className="font-mono text-xs text-slate-200 hover:text-indigo-300">
                        {d.hostname}
                      </a>
                    )}
                    {d.path !== '/' && <span className="ml-1 font-mono text-[10px] text-slate-600">{d.path}</span>}
                  </td>
                  <td className="px-5 py-3">
                    {d.serviceName ? (
                      <Link to={`/services/${d.serviceId}`} className="flex items-center gap-1.5 text-slate-300 hover:text-indigo-300">
                        {d.serviceName} <ArrowRight size={11} className="text-slate-600" /> :{d.port ?? '?'}
                      </Link>
                    ) : (
                      <span className="text-slate-600">—</span>
                    )}
                  </td>
                  <td className="px-5 py-3 font-mono text-[11px] text-slate-500">{d.container ?? '—'}</td>
                  <td className="px-5 py-3">
                    <Switch
                      checked={d.ssl}
                      onChange={(v) => toggle.mutate({ id: d.id, ssl: v })}
                      label={d.ssl ? t('HTTPS on') : t('Enable HTTPS')}
                    />
                    {d.ssl && <Lock size={11} className="ml-1.5 inline text-emerald-400" />}
                    {d.certExpiresAt && (() => {
                      // r409: an expired cert said "cert -3d" in amber; name
                      // the state and colour it like the failure it is.
                      const days = daysUntil(d.certExpiresAt);
                      const expired = days < 0;
                      return (
                        <span
                          className={cn(
                            'ml-2 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset',
                            expired
                              ? 'bg-rose-500/15 text-rose-300 ring-rose-500/20'
                              : days < 14
                                ? 'bg-amber-500/15 text-amber-300 ring-amber-500/20'
                                : 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/20',
                          )}
                          title={expired ? t('Certificate EXPIRED — reissue by toggling HTTPS off/on') : t("Certificate expiry (Let's Encrypt)")}
                        >
                          {expired ? t('expired {n}d ago', { n: Math.abs(days) }) : t('cert {n}d', { n: days })}
                        </span>
                      );
                    })()}
                  </td>
                  <td className="px-5 py-3">
                    {/* r345: the row's real routing status. `ssl` says nothing
                        about it — a `pending` domain (ownership unproven) is
                        not routed at all, whatever its HTTPS toggle. */}
                    <span title={d.status === 'pending' ? t('Awaiting DNS ownership proof — not routed yet. Open Manage to verify it.') : undefined}>
                      <StatusBadge status={d.status} />
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    {/* Every domain write is per service; a row without one
                        (its service is gone) has nothing to manage it through. */}
                    {d.serviceName != null && (
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setOpen(open?.id === d.id && open.editing ? null : { id: d.id, editing: true })}
                          className="text-slate-500 transition hover:text-indigo-300"
                          title={t('Change hostname or path')}
                          aria-label={t('Edit {name}', { name: d.hostname })}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRemoving(d)}
                          className="text-slate-500 transition hover:text-rose-400"
                          title={t('Remove domain')}
                          aria-label={t('Remove {name}', { name: d.hostname })}
                        >
                          <Trash2 size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setOpen(open?.id === d.id ? null : { id: d.id, editing: false })}
                          className="flex items-center gap-1 rounded-full bg-slate-500/15 px-2 py-0.5 text-[10px] font-medium text-slate-300 ring-1 ring-inset ring-slate-500/20 transition hover:bg-slate-500/25"
                          title={t('Verify, DNS check, HTTPS, www redirect, security and redirect rules')}
                          aria-expanded={open?.id === d.id}
                        >
                          {t('Manage')} <ChevronDown size={11} className={cn('transition', open?.id === d.id && 'rotate-180')} />
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
                {open?.id === d.id && d.serviceName != null && (
                  <tr className="border-b border-white/5 bg-slate-950/30">
                    <td colSpan={6} className="px-5 py-3">
                      {managed(d, open.editing)}
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {dialog}
      <p className="mt-3 text-xs text-slate-600">{t("HTTPS uses Traefik's certificate on :443. On a public domain, NineDeploy provisions a Let's Encrypt cert automatically.")}</p>
    </div>
  );
}

/**
 * The service Network tab's domain row, for one entry of the routing map:
 * the global list carries only the routing summary, so the full domain
 * (security, redirects) comes from its service.
 */
function ManagedDomain({
  entry,
  editing,
  challenges,
  onChallenge,
  onReplaced,
}: {
  entry: DomainEntry;
  editing: boolean;
  challenges: Record<number, DomainChallenge>;
  onChallenge: (domainId: number, ch: DomainChallenge) => void;
  onReplaced: () => void;
}) {
  const t = useT();
  const domains = useQuery({ queryKey: ['domains', entry.serviceId], queryFn: () => api.domains.list(entry.serviceId) });
  if (domains.isLoading) return <Skeleton className="h-8 w-full" />;
  if (domains.isError) return <ErrorCard title={t("Couldn't load this domain")} error={domains.error} onRetry={() => domains.refetch()} />;
  const d = domains.data?.find((row) => row.id === entry.id);
  if (!d) return <p className="text-xs text-slate-500">{t('This domain is no longer attached to {service}.', { service: entry.serviceName ?? '' })}</p>;
  return (
    <DomainItemRow
      domain={d}
      serviceId={entry.serviceId}
      challenge={challenges[d.id] ?? null}
      onChallenge={(ch) => onChallenge(d.id, ch)}
      onReplaced={(created) => {
        if (created.verification) onChallenge(created.id, created.verification);
        onReplaced();
      }}
      initialEditing={editing}
    />
  );
}

/** Attach a domain to any service — the same add / generate the service's Network tab offers. */
function AddDomainCard({ onChallenge, onClose }: { onChallenge: (domainId: number, ch: DomainChallenge) => void; /** Compact: the card can be put away again. */ onClose?: () => void }) {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const services = useQuery({ queryKey: ['services'], queryFn: () => api.services.list(), staleTime: 60_000 });
  const [serviceId, setServiceId] = useState('');
  const [hostname, setHostname] = useState('');
  const [path, setPath] = useState('');
  const [challenge, setChallenge] = useState<{ hostname: string; ch: DomainChallenge } | null>(null);
  const sid = Number(serviceId);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['domains-all'] });
    qc.invalidateQueries({ queryKey: ['domains', sid] });
  };
  const add = useMutation({
    mutationFn: ({ host, routePath }: { host: string; routePath: string }) =>
      api.domains.create(sid, routePath === '/' ? { hostname: host } : { hostname: host, path: routePath }),
    onSuccess: (created) => {
      if (created.verification) {
        onChallenge(created.id, created.verification);
        setChallenge({ hostname: created.hostname, ch: created.verification });
        toast(t('{host} added — publish the TXT record to bring it live', { host: created.hostname }), 'info');
      } else {
        setChallenge(null);
        toast(t('{host} is routed to the service', { host: created.hostname }), 'success');
      }
      setHostname('');
      setPath('');
      refresh();
    },
    onError: (err) => toast(err instanceof Error && err.message ? err.message : t('Could not add the domain'), 'error'),
  });
  const generate = useMutation({
    mutationFn: () => api.domains.generate(sid),
    onSuccess: (d) => {
      toast(d.created ? t('{host} is routed to the service', { host: d.hostname }) : t('{host} is already attached', { host: d.hostname }), d.created ? 'success' : 'info');
      refresh();
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const host = cleanDomainInput(hostname);
    const routePath = cleanPathInput(path || pastedPath(hostname));
    setHostname(host);
    if (sid && host.includes('.')) add.mutate({ host, routePath });
  };
  const tidyHost = () => {
    // A pasted URL's path moves into the path field.
    const carried = pastedPath(hostname);
    if (carried && !path) setPath(cleanPathInput(carried));
    const host = cleanDomainInput(hostname);
    if (host !== hostname) setHostname(host);
  };
  const record = challenge && (
    <div className="mt-3 rounded-lg bg-amber-500/[0.04] px-3 py-2 text-[11px] text-slate-400 ring-1 ring-inset ring-amber-500/15">
      <p>{t('Prove you control {host}: publish this DNS record, then press Verify under Manage.', { host: challenge.hostname })}</p>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono">
        <dt className="text-slate-500">{challenge.ch.recordType}</dt>
        <dd className="break-all text-slate-200">{challenge.ch.recordName}</dd>
        <dt className="text-slate-500">{t('value')}</dt>
        <dd className="break-all text-slate-200">{challenge.ch.recordValue}</dd>
      </dl>
    </div>
  );

  if (isCompact) {
    return (
      <Card className="mb-8 p-6">
        <form onSubmit={submit}>
          <h2 className="mb-4 font-display text-xl font-semibold">{t('Add domain')}</h2>
          <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)_9rem]">
            <Field label={t('Service')}>
              <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
                <option value="">{services.isLoading ? t('Loading services…') : t('Choose a service')}</option>
                {services.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label={t('Domain')} hint={t('You can paste a full URL; its path goes to the path field.')}>
              <Input value={hostname} onChange={(e) => setHostname(e.target.value)} onBlur={tidyHost} placeholder="app.example.com" />
            </Field>
            <Field label={t('Path (optional)')}>
              <Input value={path} onChange={(e) => setPath(e.target.value)} onBlur={() => path && setPath(cleanPathInput(path))} placeholder="/api" />
            </Field>
          </div>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={!sid || !hostname.trim() || add.isPending}>{t('Add domain')}</Button>
            {onClose && <Button type="button" variant="ghost" onClick={onClose}>{t('Close')}</Button>}
            <button type="button" onClick={() => generate.mutate()} disabled={!sid || generate.isPending} className="ml-auto inline-flex min-h-10 items-center gap-2 text-sm font-medium text-accent-ink underline-offset-4 hover:underline disabled:pointer-events-none disabled:opacity-45">
              <Wand2 size={15} aria-hidden="true" /> {generate.isPending ? t('Generating…') : t('No domain? Use a free address')}
            </button>
          </div>
          {record}
        </form>
      </Card>
    );
  }

  return (
    <Card className="mb-4">
      <CardBody>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
            <Plus size={15} className="text-slate-500" /> {t('Add domain')}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => generate.mutate()}
            disabled={!sid || generate.isPending}
            title={t("Add the chosen service's automatic URL (a free sslip.io name or <slug>.<your base domain>)")}
          >
            <Wand2 size={13} /> {generate.isPending ? t('Generating…') : t('Generate URL')}
          </Button>
        </div>
        <form
          onSubmit={submit}
          className="flex flex-wrap gap-2 md:flex-nowrap"
        >
          <Select
            value={serviceId}
            onChange={(e) => setServiceId(e.target.value)}
            aria-label={t('Service')}
            className="h-9 basis-full text-xs md:w-48 md:basis-auto md:shrink-0"
          >
            <option value="">{services.isLoading ? t('Loading services…') : t('Choose a service')}</option>
            {services.data?.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </Select>
          <Input
            value={hostname}
            onChange={(e) => setHostname(e.target.value)}
            onBlur={tidyHost}
            placeholder="app.example.com"
            aria-label={t('Domain')}
            title={t('You can paste a full URL; its path goes to the path field.')}
            className="h-9 min-w-0 flex-1 basis-full md:basis-0"
          />
          <Input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            onBlur={() => path && setPath(cleanPathInput(path))}
            placeholder="/path"
            aria-label={t('Path')}
            title={t('Optional. Route only this path prefix to the service (e.g. /api); the request keeps its path.')}
            className="h-9 w-28 shrink-0 font-mono text-xs"
          />
          <Button type="submit" size="sm" variant="secondary" disabled={!sid || !hostname.trim() || add.isPending}>
            <Plus size={14} /> {t('Add')}
          </Button>
        </form>
        {record}
      </CardBody>
    </Card>
  );
}
