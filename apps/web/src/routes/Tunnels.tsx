import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Check, Cloud, Copy, ExternalLink, Info, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useToast } from '../components/Toast.js';
import { Button, Card, ConfirmDialog, EmptyState, ErrorCard, Field, Input, PageHeader, Skeleton, StatusBadge } from '../components/ui.js';
import { fill, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { CardFold } from '../components/CardFold.js';
import { ActionMenu, PRIMARY_ACTION, SECOND_ACTION } from '../components/PageActions.js';
import { Lamp, PlainRow, RowList } from '../components/RowList.js';

const TRAEFIK_ORIGIN = 'http://ninedeploy-traefik:80';

function CloudflareSetupGuide({ onCopy }: { onCopy: (label: string, value: string) => Promise<void> }) {
  const t = useT();
  const hl = (text: string) => <span className="text-slate-200">{text}</span>;
  const code = (text: string) => <code className="text-cyan-300">{text}</code>;
  return (
    <Card className="mb-5 overflow-hidden">
      <div className="border-b border-white/5 bg-cyan-500/[0.04] px-5 py-4">
        <div className="flex items-start gap-3">
          <Info size={18} className="mt-0.5 shrink-0 text-cyan-400" />
          <div>
            <h2 className="font-semibold text-slate-100">{t('Cloudflare Tunnel setup')}</h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-400">
              {fill(t('Use a remotely managed {kind}. Do not choose Mesh, WARP Connector or a private CIDR route; those options are not public hostname routing to NineDeploy.'), {
                kind: <strong className="text-slate-200">{t('Cloudflare Tunnel with cloudflared')}</strong>,
              })}
            </p>
          </div>
        </div>
      </div>

      <ol className="space-y-5 p-5 text-sm text-slate-300">
        <li className="flex gap-3">
          <StepNumber value={1} />
          <div>
            <p className="font-medium text-slate-100">{t('Create a remotely managed cloudflared tunnel')}</p>
            <p className="mt-1 leading-relaxed text-slate-400">
              {fill(t('Open Cloudflare Zero Trust, go to {menu}, select {create}, then choose {kind}.'), {
                menu: hl('Networks → Tunnels'),
                create: hl('Create a tunnel'),
                kind: hl('Cloudflare Tunnel / cloudflared'),
              })}
            </p>
            <a className="mt-2 inline-flex items-center gap-1 text-xs text-cyan-400 hover:text-cyan-300" href="https://one.dash.cloudflare.com/" target="_blank" rel="noreferrer">
              {t('Open Cloudflare Zero Trust')} <ExternalLink size={12} />
            </a>
          </div>
        </li>

        <li className="flex gap-3">
          <StepNumber value={2} />
          <div>
            <p className="font-medium text-slate-100">{t('Copy only the connector token')}</p>
            <p className="mt-1 leading-relaxed text-slate-400">
              {fill(t('On the connector installation screen choose Docker or Linux. Copy the long value after {flag} (usually beginning with {prefix}). It is not a Cloudflare API token, Global API Key, Tunnel ID or certificate.'), {
                flag: code('--token'),
                prefix: code('eyJ'),
              })}
            </p>
          </div>
        </li>

        <li className="flex gap-3">
          <StepNumber value={3} />
          <div>
            <p className="font-medium text-slate-100">{t('Start the connector in NineDeploy')}</p>
            <p className="mt-1 leading-relaxed text-slate-400">
              {fill(t('Click {button}, enter a name, paste the connector token and start it. The tunnel status should become {status} and Cloudflare should report a Healthy or Connected connector.'), {
                button: hl(t('New tunnel')),
                status: <span className="text-emerald-400">running</span>,
              })}
            </p>
          </div>
        </li>

        <li className="flex gap-3">
          <StepNumber value={4} />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-slate-100">{t('Add a Published application route in Cloudflare')}</p>
            <p className="mt-1 leading-relaxed text-slate-400">
              {fill(t('Open the tunnel, add a Published application route, enter the public hostname (for example {example}), choose {scheme}, and use this exact service URL:'), {
                example: code('app.example.com'),
                scheme: hl('HTTP'),
              })}
            </p>
            <div className="mt-2 flex max-w-xl items-center justify-between gap-3 rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2">
              <code className="truncate text-xs text-cyan-300">{TRAEFIK_ORIGIN}</code>
              <button type="button" aria-label={t('Copy Traefik origin')} onClick={() => void onCopy(t('Traefik origin'), TRAEFIK_ORIGIN)} className="shrink-0 text-slate-500 transition hover:text-cyan-300">
                <Copy size={14} />
              </button>
            </div>
          </div>
        </li>

        <li className="flex gap-3">
          <StepNumber value={5} />
          <div>
            <p className="font-medium text-slate-100">{t('Add the same hostname to the NineDeploy service')}</p>
            <p className="mt-1 leading-relaxed text-slate-400">
              {fill(t("In the service's {section} section add the exact same hostname and path {path}. Keep {ssl}: Cloudflare terminates public HTTPS, while the tunnel connects to Traefik over HTTP port 80."), {
                section: hl(t('Network → Domains')),
                path: code('/'),
                ssl: <strong className="text-amber-300">{t('SSL off in NineDeploy')}</strong>,
              })}
            </p>
          </div>
        </li>
      </ol>

      <div className="border-t border-white/5 bg-emerald-500/[0.035] px-5 py-4">
        <p className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-emerald-400"><Check size={14} /> {t('Before testing')}</p>
        <p className="mt-2 text-xs leading-relaxed text-slate-400">
          {t('Confirm that the NineDeploy tunnel is running, Cloudflare shows the connector as Healthy, the service is running with the correct Container Port, and both sides use the identical hostname. Then open the public URL with HTTPS.')}
        </p>
      </div>
    </Card>
  );
}

function StepNumber({ value }: { value: number }) {
  return <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-cyan-500/20 bg-cyan-500/10 text-xs font-semibold text-cyan-300">{value}</span>;
}

/** The server gives this to operators only; a member is told so and asks for nothing. */
export function Tunnels() {
  const t = useT();
  const { user } = useAuth();
  if (user?.isOperator === false) return <PageHeader title={t('Tunnels')} subtitle={t('Cloudflare tunnels of the server — operators only.')} />;
  return <TunnelsPage />;
}

function TunnelsPage() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: number; name: string } | null>(null);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');

  const copyValue = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast(t('{label} copied', { label }), 'success');
    } catch {
      toast(t('Could not copy {label}', { label: label.toLowerCase() }), 'error');
    }
  };

  const list = useQuery({ queryKey: ['tunnels'], queryFn: () => api.tunnels.list() });
  const create = useMutation({
    mutationFn: () => api.tunnels.create({ name, token }),
    onSuccess: () => {
      setOpen(false);
      setName('');
      setToken('');
      qc.invalidateQueries({ queryKey: ['tunnels'] });
      toast(t('Tunnel started'), 'success');
    },
    onError: (err) => toast(t('Could not start the tunnel'), 'error', err),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.tunnels.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tunnels'] });
      toast(t('Tunnel deleted'), 'success');
    },
    onError: (err) => toast(t('Could not delete the tunnel'), 'error', err),
  });

  return (
    <div>
      <PageHeader
        icon={<Cloud size={18} />}
        title={t('Tunnels')}
        subtitle={isCompact ? t('Bring visitors in through Cloudflare, with no port open on this server.') : t('Cloudflare Tunnels — expose services without opening any ports.')}
        actions={isCompact && <button type="button" onClick={() => setOpen((v) => !v)} className={open ? SECOND_ACTION : PRIMARY_ACTION}>{open ? t('Close') : <><Plus size={18} aria-hidden="true" /> {t('New tunnel')}</>}</button>}
      />

      {!isCompact && <><CloudflareSetupGuide onCopy={copyValue} /><div className="mb-5 flex justify-end"><Button onClick={() => setOpen((v) => !v)}><Plus size={16} /> {t('New tunnel')}</Button></div></>}

      {open && (
        <Card className="mb-5 p-5 nd-fade">
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (name.trim() && token.trim()) create.mutate(); }} className="space-y-4">
            <Field label={t('Name')}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="production" required /></Field>
            <Field label={t('Cloudflare tunnel token (not an API token)')}>
              <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="eyJhIjoi…" required autoComplete="off" spellCheck={false} className="font-mono text-xs" />
            </Field>
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/15 bg-amber-500/[0.06] p-3 text-xs leading-relaxed text-amber-200">
              <ShieldAlert size={14} className="mt-0.5 shrink-0" /> {t("Paste only the long tunnel connector token from Cloudflare's install command. Do not paste a Global API Key, scoped API token, Tunnel ID or certificate.")}
            </div>
            <div className="flex justify-end"><Button type="submit" disabled={create.isPending}>{create.isPending ? t('Starting…') : t('Start tunnel')}</Button></div>
          </form>
        </Card>
      )}

      {list.isLoading ? (
        <Card className="p-5"><Skeleton className="h-10 w-full" /></Card>
      ) : list.isError ? (
        <ErrorCard title={t("Couldn't load tunnels")} error={list.error} onRetry={() => list.refetch()} />
      ) : isCompact ? (list.data?.length ? (
        <RowList label={t('Tunnels')}>
          {list.data.map((tun) => (
            <PlainRow
              key={tun.id}
              mark={<Lamp state={tun.status === 'running' ? 'live' : tun.status === 'error' ? 'bad' : 'off'} />}
              name={<span className="break-words">{tun.name}</span>}
              about={<><StatusBadge status={tun.status} /><span className="break-all">{tun.containerName}</span></>}
              action={<ActionMenu quiet label={t('Actions for {name}', { name: tun.name })} groups={[[{ icon: Trash2, label: t('Delete tunnel'), run: () => setPendingDelete({ id: tun.id, name: tun.name }), danger: true }]]} />}
            />
          ))}
        </RowList>
      ) : (
        <EmptyState icon={<Cloud size={26} />} title={t('No tunnels')} hint={t('Useful when this server is behind a home router or a strict firewall.')} />
      )) : !list.data || list.data.length === 0 ? (
        <Card><EmptyState icon={<Cloud size={26} />} title={t('No tunnels')} hint={t('Add a Cloudflare Tunnel token to expose services securely.')} /></Card>
      ) : (
        <Card className="overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-5 py-3 font-medium">{t('Name')}</th>
                <th className="px-5 py-3 font-medium">{t('Status')}</th>
                <th className="px-5 py-3 font-medium">{t('Container')}</th>
                <th className="px-5 py-3" />
              </tr>
            </thead>
            <tbody>
              {list.data.map((tun) => (
                <tr key={tun.id} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                  <td className="px-5 py-3 font-medium text-slate-200">{tun.name}</td>
                  <td className="px-5 py-3"><StatusBadge status={tun.status} /></td>
                  <td className="px-5 py-3 font-mono text-[11px] text-slate-500">{tun.containerName}</td>
                  <td className="px-5 py-3 text-right">
                    <button type="button" aria-label={t('Delete {name}', { name: tun.name })} onClick={() => setPendingDelete({ id: tun.id, name: tun.name })} className="text-slate-600 transition hover:text-rose-400"><Trash2 size={14} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {isCompact && (
        <div className="mt-6">
          <CardFold id="tunnel-setup" title={t('How to set one up')} hint={t('Five steps at Cloudflare and here')}>
            <CloudflareSetupGuide onCopy={copyValue} />
          </CardFold>
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete != null}
        title={t('Delete tunnel')}
        message={t('Delete "{name}"? The cloudflared container stops and its hostnames stop resolving.', { name: String(pendingDelete?.name) })}
        confirmLabel={t('Delete')}
        onConfirm={() => pendingDelete && remove.mutate(pendingDelete.id)}
        onClose={() => setPendingDelete(null)}
      />
    </div>
  );
}
