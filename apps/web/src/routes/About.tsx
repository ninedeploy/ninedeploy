import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, GitBranch, Heart, Layers, Package, RefreshCw, Shield, Sparkles, Terminal } from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { usePanelUpdate } from '../lib/usePanelUpdate.js';
import { Button, ConfirmDialog, Card, CardBody, ErrorCard, Skeleton } from '../components/ui.js';
import { fill, useT } from '../lib/i18n.js';
import { formatDateTime } from '../lib/format.js';
import { inlineMarkup } from '../lib/inlineMarkup.js';
import { usePanelLayout } from '../lib/layout.js';
import { AboutCompact } from './about/AboutCompact.js';

export function About() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  // Releases are looked up and installed by operators; for a member the server refuses.
  const { user } = useAuth();
  const member = user?.isOperator === false;
  const about = useQuery({ queryKey: ['about'], queryFn: () => api.about.get(), staleTime: 60000 });
  const queryClient = useQueryClient();
  const update = useQuery({ queryKey: ['update-check'], queryFn: () => api.system.updateCheck(), staleTime: 60000, enabled: !member });
  const upd = usePanelUpdate();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  // force=1 bypasses the server-side cache (a failure is only cached 10 min,
  // but the operator should not have to wait for that window either).
  const recheck = async () => {
    setRechecking(true);
    try {
      const fresh = await api.system.updateCheck(true);
      queryClient.setQueryData(['update-check'], fresh);
    } catch {
      /* keep the previous result on screen */
    } finally {
      setRechecking(false);
    }
  };

  if (about.isLoading) {
    return (
      <div className="max-w-3xl">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-32 w-full" />
      </div>
    );
  }

  const data = about.data;
  if (!data) return <ErrorCard title={t('Could not load this page')} error={about.error} onRetry={() => void about.refetch()} />;
  const latest = data.changelog[0];
  if (!latest) return null;

  const command = (
      <pre className="mt-2 overflow-auto rounded-lg bg-black/30 p-3 font-mono text-xs text-slate-300 ring-1 ring-inset ring-white/5">
{`curl -fsSL https://raw.githubusercontent.com/NineDeploy/NineDeploy/main/install.sh | bash
# or, on an existing install:
./install.sh --version v0.24.10   # pin   |   --channel main   # edge`}
      </pre>
  );
  // Same confirmation as the layout banner's update button
  const confirm = upd.supported && (
    <ConfirmDialog
      open={confirmOpen}
      title={t('Update NineDeploy to {version}', { version: update.data?.latest ?? '' })}
      confirmLabel={t('Update and Restart')}
      onClose={() => setConfirmOpen(false)}
      onConfirm={() => {
        if (update.data?.latest) upd.startUpdating(update.data.latest);
      }}
      message={
        <div className="space-y-2">
          <p>
            {fill(
              t('This runs the official installer against this installation: snapshot the database, fetch {version}, clear build output, rebuild everything, run database migrations and restart the panel service.'),
              { version: <span className="font-mono font-medium">{update.data?.latest}</span> },
            )}
          </p>
          <p className="text-slate-400">
            {t('The panel goes down mid-way and comes back on the new release — plan for roughly 5–15 minutes of downtime, longer on slow mirrors. Deployed services keep running throughout.')}
          </p>
        </div>
      }
    />
  );

  if (isCompact) {
    return (
      <>
        <AboutCompact member={member} data={data} check={update.data} checking={update.isLoading} rechecking={rechecking} recheck={() => void recheck()} upd={upd} askUpdate={() => setConfirmOpen(true)} command={command} />
        {confirm}
      </>
    );
  }

  return (
    <div className="max-w-3xl">
      {/* Hero */}
      <Card className="mb-5 overflow-hidden">
        <div className="relative px-6 py-8" style={{ background: 'linear-gradient(135deg, color-mix(in srgb, var(--nd-accent) 8%, transparent), color-mix(in srgb, var(--nd-accent-bright) 4%, transparent))' }}>
          <div className="flex items-center gap-4">
            <div className="grid h-14 w-14 place-items-center rounded-2xl text-2xl font-bold text-white shadow-lg shadow-indigo-500/30"
              style={{ background: 'linear-gradient(135deg, var(--nd-accent), var(--nd-accent-strong))' }}>
              9
            </div>
            <div>
              <h1 className="text-2xl font-bold tracking-tight">{data.name}</h1>
              <p className="text-sm text-slate-400">{data.description}</p>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <Badge icon={<Package size={12} />} label={`v${data.version}`} tone="indigo" />
            <Badge icon={<Shield size={12} />} label={data.license} tone="emerald" />
            {update.data?.updateAvailable && update.data.latest && (
              <a
                href={update.data.notesUrl ?? update.data.latest}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300 transition hover:bg-amber-500/25"
                title={t('Upgrade to {version}', { version: update.data.latest })}
              >
                <Sparkles size={12} /> {t('{version} available', { version: update.data.latest })}
              </a>
            )}
            {data.stats && (
              <>
                <Badge icon={<GitBranch size={12} />} label={t('{n} services', { n: data.stats.services })} />
                <Badge icon={<Terminal size={12} />} label={t('{n} deploys', { n: data.stats.deployments })} />
                <Badge label={t('{n} databases', { n: data.stats.databases })} />
                <Badge label={t('{n} users', { n: data.stats.users })} />
                <Badge icon={<Layers size={12} />} label={t('{n} plugins', { n: (data.stats as any).plugins })} />
              </>
            )}
          </div>
        </div>
      </Card>

      {/* What's New */}
      <Card className="mb-5">
        <CardBody>
          <div className="mb-4 flex items-center gap-2">
            <Sparkles size={16} className="text-indigo-400" />
            <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">{t("What's New — v{version}", { version: latest.version })}</h2>
            <span className="ml-auto text-xs text-slate-600">{latest.date}</span>
          </div>
          <p className="mb-3 text-sm font-medium text-slate-300">{inlineMarkup(latest.title)}</p>
          <ul className="space-y-1.5">
            {latest.changes.map((change, i) => (
              <li key={`chg-${i}-${change.slice(0, 12)}`} className="flex items-start gap-2 text-sm text-slate-400">
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-indigo-400" />
                <span className="min-w-0">{inlineMarkup(change)}</span>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      {/* Tech Stack */}
      <Card className="mb-5">
        <CardBody>
          <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Tech Stack')}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {data.techStack.map((group) => (
              <div key={group.category} className="rounded-lg bg-white/[0.02] p-3">
                <div className="mb-1.5 text-xs font-medium text-indigo-300">{group.category}</div>
                {group.items.map((item) => (
                  <div key={item} className="text-xs text-slate-400">{item}</div>
                ))}
              </div>
            ))}
          </div>
        </CardBody>
      </Card>

      {/* Links */}
      <Card className="mb-5">
        <CardBody>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Links')}</h2>
          <div className="flex flex-wrap gap-2">
            <a href={data.repo} target="_blank" rel="noreferrer"
              className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-2 text-sm text-slate-300 transition hover:bg-white/[0.08]">
              <GitBranch size={15} /> GitHub
            </a>
            <a href={data.docs} target="_blank" rel="noreferrer"
              className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-2 text-sm text-slate-300 transition hover:bg-white/[0.08]">
              <ExternalLink size={15} /> {t('Docs')}
            </a>
          </div>
        </CardBody>
      </Card>

      {/* Update info */}
      <Card>
        <CardBody>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Updates')}</h2>
          {member ? <p className="text-sm text-slate-400">{t('An operator of this server installs new releases.')}</p> : update.isLoading ? (
            <Skeleton className="h-5 w-40" />
          ) : update.data ? (
            update.data.updateAvailable == null ? (
              <>
                <p className="mb-3 text-sm text-slate-400">
                  {update.data.reason === 'disabled'
                    ? t('Update checks are switched off on this instance (NINEDEPLOY_UPDATE_CHECK_URL=disabled).')
                    : t('Could not reach GitHub from this server to look up the latest release.')}
                </p>
                {update.data.detail && update.data.reason !== 'disabled' && (
                  <p className="mb-3 break-words font-mono text-[11px] leading-relaxed text-slate-500">{update.data.detail}</p>
                )}
                <Button size="sm" onClick={recheck} disabled={rechecking}>
                  <RefreshCw size={14} className={rechecking ? 'animate-spin' : undefined} /> {t('Check again')}
                </Button>
              </>
            ) : (
              <>
                <p className="mb-2 text-sm text-slate-400">
                  {fill(t("You're running {version}."), { version: <span className="font-mono font-medium text-indigo-300">v{update.data.current}</span> })}{' '}
                  {update.data.updateAvailable
                    ? fill(t('A new release is out: {version}.'), { version: <span className="font-mono font-medium text-amber-300">{update.data.latest}</span> })
                    : t('This is the latest release.')}
                </p>
                <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                  <span>
                    {t('Checked {time}', { time: formatDateTime(update.data.checkedAt) })}
                    {update.data.source ? ` ${t('via {source}', { source: update.data.source })}` : ''}
                  </span>
                  <button type="button" onClick={recheck} disabled={rechecking}
                    className="inline-flex items-center gap-1 font-medium text-slate-400 transition hover:text-slate-200 disabled:opacity-50">
                    <RefreshCw size={11} className={rechecking ? 'animate-spin' : undefined} /> {t('Check now')}
                  </button>
                </div>
                {update.data.stale && (
                  <p className="mb-3 break-words text-xs text-amber-300/80">
                    {t('The latest check could not reach GitHub, so this is the last release seen.')}
                    {update.data.detail ? <span className="mt-1 block font-mono text-[11px] text-slate-500">{update.data.detail}</span> : null}
                  </p>
                )}
              </>
            )
          ) : (
            <p className="mb-3 text-sm text-slate-400">
              {fill(t("You're running {version}."), { version: <span className="font-mono font-medium text-indigo-300">v{data.version}</span> })}
            </p>
          )}
          {upd.ready && !upd.supported ? (
            upd.supportReason && <p className="mb-3 text-xs text-slate-500">{upd.supportReason}</p>
          ) : (
            <div className="mb-3 flex flex-wrap items-center gap-3">
              {update.data?.updateAvailable && update.data.latest && upd.available && (
                <Button size="sm" disabled={upd.starting || upd.phase === 'updating'} onClick={() => setConfirmOpen(true)}>
                  {t('Update & Restart')}
                </Button>
              )}
              <span className="text-xs text-slate-500">
                {upd.phase === 'updating'
                  ? t('Updating — the panel rebuilds and restarts itself; this page reconnects automatically.')
                  : upd.phase === 'done'
                    ? t('Update complete — every surface of the panel now runs the new release.')
                    : upd.phase === 'failed'
                      ? t('The last attempt failed mid-way; the previous release keeps running.')
                      : t('One click runs the installer for you: data snapshot, rebuild, migrations, restart.')}
              </span>
            </div>
          )}
          <p className="text-xs text-slate-500">{t('To upgrade, re-run the installer (defaults to the latest release tag):')}</p>
          {command}
        </CardBody>
      </Card>

      {/* Footer */}
      <div className="mt-6 flex items-center justify-center gap-1.5 text-xs text-slate-600">
        {fill(t('Built with {heart} using TypeScript, React, Fastify & Docker'), { heart: <Heart size={11} className="text-rose-500" /> })}
      </div>

      {confirm}
    </div>
  );
}

function Badge({ icon, label, tone }: { icon?: React.ReactNode; label: string; tone?: 'indigo' | 'emerald' }) {
  const tones: Record<string, string> = {
    indigo: 'bg-indigo-500/15 text-indigo-300',
    emerald: 'bg-emerald-500/15 text-emerald-300',
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${tone ? tones[tone] : 'bg-white/[0.06] text-slate-300'}`}>
      {icon} {label}
    </span>
  );
}
