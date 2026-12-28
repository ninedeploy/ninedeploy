import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import type { RepoInsights, Service } from '@ninedeploy/sdk';
import { PRIMARY_ACTION, SECOND_ACTION } from '../../components/PageActions.js';
import { useToast } from '../../components/Toast.js';
import { cn, ErrorCard } from '../../components/ui.js';
import { api } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { CardGroup } from './SettingsParts.js';

type Command = 'installCmd' | 'buildCmd' | 'startCmd';
interface Choice {
  id: string;
  label: string;
  /** What the service has now; null when it has nothing of its own. */
  now: string | null;
  next: string;
  about?: string;
}

/**
 * The Framework tab in the Compact layout: what the repository is, and only the
 * settings that differ from what suits it. A setting somebody chose is offered
 * but not ticked, so one press never takes it away.
 */
export function FrameworkCompact({ serviceId, svc, insights, onRefresh, refreshing }: {
  serviceId: number; svc: Service; insights: RepoInsights; onRefresh: () => void; refreshing: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const f = insights.framework;
  const env = useQuery({ queryKey: ['env', serviceId], queryFn: () => api.env.list(serviceId) });
  const [ticked, setTicked] = useState<Record<string, boolean>>({});

  const settings: Choice[] = [
    ...([['installCmd', t('Install command')], ['buildCmd', t('Build command')], ['startCmd', t('Start command')]] as Array<[Command, string]>)
      .flatMap(([id, label]) => (f[id] ? [{ id, label, now: svc.build?.[id] || null, next: f[id] }] : [])),
    { id: 'port', label: t('Port'), now: svc.port ? String(svc.port) : null, next: String(f.port) },
  ].filter((c) => c.now !== c.next);
  const known = new Set(env.data?.map((v) => v.key));
  const variables: Choice[] = env.data
    ? f.env.filter((e) => !known.has(e.key)).map((e) => ({ id: `env:${e.key}`, label: e.key, now: null, next: e.value, about: e.description }))
    : [];
  const choices = [...settings, ...variables];
  const isOn = (c: Choice) => ticked[c.id] ?? c.now === null;
  const chosen = choices.filter(isOn);

  const apply = useMutation({
    mutationFn: async () => {
      const commands = chosen.filter((c) => c.id.endsWith('Cmd'));
      const port = chosen.find((c) => c.id === 'port');
      if (commands.length > 0 || port) {
        await api.services.update(serviceId, {
          ...(port ? { port: f.port } : {}),
          ...(commands.length > 0 ? { build: Object.fromEntries(commands.map((c) => [c.id, c.next])) } : {}),
        });
      }
      for (const c of chosen) if (c.id.startsWith('env:')) await api.env.create(serviceId, { key: c.label, value: c.next, isSecret: false });
    },
    onSuccess: () => {
      setTicked({});
      toast(t('Framework settings applied — redeploy to take effect'), 'success');
    },
    onError: (err) => toast(err instanceof Error && err.message ? err.message : t('Could not apply framework settings'), 'error'),
    // Also after a failure: some of it may be in.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['service', serviceId] });
      qc.invalidateQueries({ queryKey: ['services'] });
      qc.invalidateQueries({ queryKey: ['env', serviceId] });
    },
  });

  const scripts = Object.entries(insights.scripts);
  const packages = insights.workspacePackages ?? [];
  const facts: Array<[string, string | null | undefined]> = [
    [t('Language'), insights.language],
    [t('Package manager'), insights.packageManager],
    [t('Node engine'), insights.nodeVersion],
    [t('Packages'), t('{prod} prod · {dev} dev', { prod: insights.dependencyCount, dev: insights.devDependencyCount })],
    [t('Base directory'), insights.baseDir],
    [t('Files'), insights.detectedFiles.join(', ')],
  ];

  return (
    <div className="mt-5 space-y-8">
      <div className="flex flex-wrap items-center gap-4">
        <span aria-hidden="true" className="grid h-14 w-14 place-items-center rounded-2xl bg-raised text-3xl leading-none">{f.emoji}</span>
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-xl font-semibold text-ink">{t('This looks like {name}', { name: [f.name, insights.frameworkVersion].filter(Boolean).join(' ') })}</h2>
          <p className="text-dim">{insights.commitSha
            ? t('Read from {branch} at {commit}, {date}', { branch: svc.branch, commit: insights.commitSha.slice(0, 7), date: formatDateTime(insights.analyzedAt) })
            : t('Read from {branch}, {date}', { branch: svc.branch, date: formatDateTime(insights.analyzedAt) })}</p>
        </div>
        <button type="button" onClick={onRefresh} disabled={refreshing} className={SECOND_ACTION}>
          <RefreshCw size={16} aria-hidden="true" className={cn(refreshing && 'animate-spin')} /> {t('Read it again')}
        </button>
      </div>

      {env.isError && !env.data && <ErrorCard title={t('Could not load the variables of this service')} error={env.error} onRetry={() => void env.refetch()} />}

      {choices.length > 0 ? (
        <section aria-labelledby="framework-choices">
          <h3 id="framework-choices" className="font-display text-lg font-semibold text-ink">{t('What suits it')}</h3>
          <p className="mb-3 text-sm text-dim">{t('Only what differs from this service. What you set yourself is not ticked.')}</p>
          <ul className="divide-y divide-line border-y border-line">
            {choices.map((c) => (
              <li key={c.id}>
                <label className="flex cursor-pointer items-start gap-3 px-2 py-3 hover:bg-surface">
                  <input type="checkbox" checked={isOn(c)} onChange={(e) => setTicked((s) => ({ ...s, [c.id]: e.target.checked }))} className="mt-1 h-4 w-4 shrink-0 accent-[var(--nd-accent)]" />
                  <span className="min-w-0 flex-1 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:gap-4">
                    <span className={cn('block font-medium text-ink', c.id.startsWith('env:') && 'font-mono text-sm')}>{c.label}</span>
                    <span className="block min-w-0 text-sm">
                      <span className="block font-mono text-ink wrap-anywhere">{c.next}</span>
                      {c.now !== null && <span className="block text-dim">{t('now {value}', { value: c.now })}</span>}
                      {c.about && <span className="block text-dim">{c.about}</span>}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <button type="button" onClick={() => apply.mutate()} disabled={apply.isPending || chosen.length === 0} className={PRIMARY_ACTION}>{apply.isPending ? t('Applying…') : t('Apply {n}', { n: chosen.length })}</button>
            <span className="text-sm text-dim">{t('The next deploy uses it.')}</span>
          </div>
        </section>
      ) : env.data && <p className="text-ink">{t('The settings of this service already suit it.')}</p>}

      {f.notes.length > 0 && (
        <section>
          <h3 className="mb-2 font-display text-lg font-semibold text-ink">{t('Good to know')}</h3>
          <ul className="list-disc space-y-1 pl-5 text-dim">{f.notes.map((note) => <li key={note}>{note}</li>)}</ul>
        </section>
      )}

      <div>
        <CardGroup title={t('What is in it')} summary={[insights.language, insights.packageManager, scripts.length > 0 && t('{n} scripts', { n: scripts.length })].filter(Boolean).join(', ')}>
          <dl className="grid gap-3 px-2 text-sm sm:grid-cols-2">
            {facts.filter(([, v]) => v).map(([k, v]) => <div key={k} className="min-w-0"><dt className="text-dim">{k}</dt><dd className="font-mono text-ink wrap-anywhere">{v}</dd></div>)}
          </dl>
          {scripts.length > 0 && (
            <dl className="space-y-1 px-2 font-mono text-sm">
              {scripts.map(([name, cmd]) => <div key={name} className="flex gap-3"><dt className="w-28 shrink-0 text-accent-ink wrap-anywhere">{name}</dt><dd className="min-w-0 text-dim wrap-anywhere">{cmd}</dd></div>)}
            </dl>
          )}
        </CardGroup>
        {packages.length > 0 && (
          <CardGroup title={t('Other apps in it')} summary={packages.map((p) => p.dir).join(', ')}>
            <div className="space-y-3 px-2 text-sm">
              <p className="text-dim">{t('Each one becomes its own service: the same repository, its own base directory, port and domain. A webhook with a watch path then deploys only the one that changed.')}</p>
              <ul className="space-y-1">{packages.map((p) => <li key={p.dir}><span className="font-mono text-ink">/{p.dir}</span> {p.framework && <span className="text-dim">{[p.framework, p.frameworkVersion].filter(Boolean).join(' ')}</span>}</li>)}</ul>
            </div>
          </CardGroup>
        )}
      </div>
    </div>
  );
}
