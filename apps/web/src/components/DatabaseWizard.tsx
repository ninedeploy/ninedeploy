import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Database, HardDrive, Server, Sparkles, Terminal, X, Zap } from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatBytes, parseLimit, truncated } from '../lib/format.js';
import { fill, msg, useT } from '../lib/i18n.js';
import { useExperienceMode } from '../lib/mode.js';
import { registeredNodes } from '../lib/multiNode.js';
import { Button, Input, cn, useDialogFocus } from './ui.js';
import { useToast } from './Toast.js';

export const ENGINES = [
  { id: 'postgres', label: 'PostgreSQL', emoji: '🐘', hint: msg('Relational · SQL · pgvector') },
  { id: 'mysql', label: 'MySQL', emoji: '🐬', hint: msg('Relational · SQL') },
  { id: 'mariadb', label: 'MariaDB', emoji: '🦭', hint: msg('Relational · SQL') },
  { id: 'redis', label: 'Redis', emoji: '⚡', hint: msg('Key-value · Cache') },
  { id: 'valkey', label: 'Valkey', emoji: '🚀', hint: msg('Fast KV · Redis fork') },
  { id: 'keydb', label: 'KeyDB', emoji: '🧵', hint: msg('Multithreaded · Redis fork') },
  { id: 'dragonfly', label: 'Dragonfly', emoji: '🐉', hint: msg('Multi-core · Redis-compatible') },
  { id: 'mongo', label: 'MongoDB', emoji: '🍃', hint: msg('Document · NoSQL') },
  { id: 'clickhouse', label: 'ClickHouse', emoji: '📊', hint: msg('Columnar · OLAP') },
  { id: 'meilisearch', label: 'Meilisearch', emoji: '🔍', hint: msg('Full-text search') },
  { id: 'rabbitmq', label: 'RabbitMQ', emoji: '🐇', hint: msg('Message broker · AMQP') },
] as const;

const STEPS = [msg('Engine'), msg('Details'), msg('Review')];

export type DatabaseEngineId = (typeof ENGINES)[number]['id'];

/**
 * `initialEngine` (0.16.1, from the /new resource picker) skips the engine
 * step; `onCreated` lets that page open the new database afterwards.
 */
export function DatabaseWizard({
  onClose,
  initialEngine,
  onCreated,
}: {
  onClose: () => void;
  initialEngine?: DatabaseEngineId;
  onCreated?: (created: { id: number }) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { isAdvanced } = useExperienceMode();
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const [step, setStep] = useState(initialEngine ? 1 : 0);
  const [engine, setEngine] = useState<DatabaseEngineId | null>(initialEngine ?? null);
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [selectedVolume, setSelectedVolume] = useState<string>('');
  const [pgvector, setPgvector] = useState(false);
  // N17: a budgeted workspace charges the database's declared limits, and one
  // that declares none is refused there — so the wizard offers the fields a
  // direct create is judged by.
  const [cpuLimit, setCpuLimit] = useState('');
  const [memLimit, setMemLimit] = useState('');
  // Multi-node: '' = the panel host (today's default); a node id places the
  // database there for its whole life (operator only).
  const [host, setHost] = useState('');
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  // N10: the modal hygiene every other dialog has — focus moves in, Tab stays
  // in, Escape closes, and the focus goes back to the button that opened it.
  useDialogFocus(dialogRef, true, onClose);

  const volumes = useQuery({
    queryKey: ['volumes'],
    queryFn: () => api.volumes.list(),
    // r473: the instance-wide inventory is operator-only; the reuse-retained-
    // volume option simply does not exist for members instead of firing a
    // swallowed 403 per wizard open.
    enabled: isOperator,
  });

  // Multi-node: nodes whose agent can host a managed database. An older
  // panel sends no `features`, so the host choice simply does not appear.
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.servers.list(),
    enabled: isOperator,
  });
  const dbHosts = registeredNodes(servers.data).filter((s) => s.features?.databases === true);
  const hostLabel = host === '' ? t('Panel host') : (dbHosts.find((s) => String(s.id) === host)?.name ?? t('node #{id}', { id: host }));

  // N17: a database in a project is counted in the project's workspace, and
  // where the instance requires a workspace a member has to file a new one
  // in a project (an operator is not bound). The panel asked for none before.
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects.list() });
  const defaults = useQuery({
    queryKey: ['workspace-default-limits'],
    queryFn: () => api.workspaces.defaultLimits.get(),
    retry: false,
  });
  const projectRequired = defaults.data?.requireWorkspace === true && !isOperator;
  const [projectId, setProjectId] = useState('');

  const retainedVolumes = (volumes.data || []).filter(
    (v) => v.owner === null && !v.inUse && v.name.startsWith('nd-db-'),
  );

  const submit = () => {
    if (parseLimit(cpuLimit) === undefined || parseLimit(memLimit) === undefined) {
      toast(t('A limit is a plain number, without a unit; blank means no limit'), 'error');
      return;
    }
    create.mutate();
  };
  const create = useMutation({
    mutationFn: () =>
      api.databases.create({
        // Defensive 'app' fallback: a create can only be submitted after an
        // engine has been picked, so engine is never null here.
        /* v8 ignore start */
        name: name.trim() || `${engine || 'app'}-db`,
        /* v8 ignore stop */
        engine: engine!,
        version: version || undefined,
        existingVolume: selectedVolume || undefined,
        extensions: pgvector && engine === 'postgres' ? ['pgvector'] : undefined,
        ...(parseLimit(cpuLimit) ? { cpuLimitMilli: Math.round(parseLimit(cpuLimit)! * 1000) } : {}),
        ...(truncated(parseLimit(memLimit)) ? { memLimitMb: truncated(parseLimit(memLimit))! } : {}),
        ...(host === '' ? {} : { serverId: Number(host) }),
        ...(projectId === '' ? {} : { projectId: Number(projectId) }),
      }),
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['databases'] });
      qc.invalidateQueries({ queryKey: ['volumes'] });
      if (created && typeof created.id === 'number') onCreated?.(created);
      onClose();
    },
    // r211: a taken slug or an operator-only volume re-attach was swallowed —
    // the button just went back to "Create database" with no feedback.
    onError: (err) => toast(err instanceof Error ? err.message : t('Could not create the database'), 'error'),
  });

  const canNext = step === 0 ? !!engine : step === 1 ? !!name.trim() && (!projectRequired || projectId !== '') : true;

  const next = () => setStep((s) => Math.min(s + 1, STEPS.length - 1));
  const back = () => setStep((s) => Math.max(s - 1, 0));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (step < STEPS.length - 1) next();
    else submit();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <button type="button" aria-label={t('Close dialog')} tabIndex={-1} aria-hidden="true" onClick={onClose} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="nd-fade relative w-full max-w-lg overflow-hidden rounded-t-2xl border border-white/10 bg-slate-950 shadow-2xl sm:rounded-2xl">
        {/* Header + stepper */}
        <div className="border-b border-white/5 p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Database size={18} className="text-emerald-400" />
              <span id={titleId}>{t('New database')}</span>
              <span className={cn('ml-1 rounded-full px-2 py-0.5 text-[10px] font-semibold border inline-flex items-center gap-1', isAdvanced ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300')}>
                {isAdvanced ? <><Terminal size={10} /> DevOps Pro</> : <><Sparkles size={10} /> {t('Quick Mode')}</>}
              </span>
            </h2>
            <button type="button" onClick={onClose} aria-label={t('Close')} className="rounded-lg p-1.5 text-slate-500 hover:bg-white/5 hover:text-slate-300"><X size={16} /></button>
          </div>
          <div className="flex items-center gap-2">
            {STEPS.map((label, i) => (
              <div key={label} className="flex flex-1 items-center gap-2">
                <div className={cn('grid h-6 w-6 place-items-center rounded-full text-[11px] font-semibold transition', i < step ? 'bg-emerald-500 text-white' : i === step ? 'bg-indigo-500 text-white' : 'bg-white/10 text-slate-500')}>
                  {i < step ? <Check size={12} /> : i + 1}
                </div>
                <span className={cn('text-xs', i === step ? 'text-slate-200' : 'text-slate-500')}>{t(label)}</span>
                {i < STEPS.length - 1 && <div className="h-px flex-1 bg-white/10" />}
              </div>
            ))}
          </div>
        </div>

        <form onSubmit={onSubmit} className="p-5">
          {step === 0 && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                {ENGINES.map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => setEngine(e.id)}
                    className={cn(
                      'flex items-center gap-3 rounded-xl border p-3 text-left transition',
                      engine === e.id ? 'border-emerald-500/60 bg-emerald-500/[0.06]' : 'border-white/10 bg-white/[0.02] hover:border-white/20',
                    )}
                  >
                    <span className="text-2xl">{e.emoji}</span>
                    <span>
                      <span className="block text-sm font-medium text-slate-100">{e.label}</span>
                      <span className="block text-[10px] text-slate-500">{e.hint}</span>
                    </span>
                  </button>
                ))}
              </div>

              {/* One click names no project, so it is not offered where one is required. */}
              {!isAdvanced && engine && !projectRequired && (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3 flex items-center justify-between">
                  <div>
                    <div className="text-xs font-semibold text-emerald-300 flex items-center gap-1">
                      <Zap size={13} className="text-emerald-400" />
                      {fill(t('1-Click Ready: {name}'), { name: <b>{name || `${engine}-db`}</b> })}
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {t('Standard persistent storage & credentials configured automatically.')}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={create.isPending}
                    onClick={submit}
                    className="bg-emerald-600 hover:bg-emerald-500 text-white"
                  >
                    {create.isPending ? t('Creating…') : t('Create Now')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-4">
              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">{t('Name')}</span>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-database" autoFocus />
              </div>
              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">{t('Version (optional)')}</span>
                <Input value={version} onChange={(e) => setVersion(e.target.value)} placeholder={t('e.g. 16 (default if empty)')} />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">{t('CPU limit (optional)')}</span>
                  <Input value={cpuLimit} onChange={(e) => setCpuLimit(e.target.value)} placeholder={t('e.g. 0.5 (default if empty)')} />
                </div>
                <div>
                  <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">{t('Memory limit (optional)')}</span>
                  <Input value={memLimit} onChange={(e) => setMemLimit(e.target.value)} placeholder={t('e.g. 512 (MB, default if empty)')} />
                </div>
              </div>

              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-400">{t('Project')}</span>
                <select
                  aria-label={t('Project')}
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">{projectRequired ? t('Choose a project') : t('No project')}</option>
                  {(projects.data ?? []).map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {projectRequired && (
                  <p className="mt-1.5 text-[11px] leading-relaxed text-amber-300">
                    {projects.data && projects.data.length === 0
                      ? t('This instance requires a database to belong to a project, and you can see none. Ask a workspace owner for access to one.')
                      : t('This instance requires a database to belong to a project, so that a workspace can count it.')}
                  </p>
                )}
              </div>

              {engine === 'postgres' && (
                <label className="flex items-center gap-2.5 rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3 text-xs text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pgvector}
                    onChange={(e) => setPgvector(e.target.checked)}
                    className="accent-emerald-500 rounded"
                  />
                  <span>
                    <strong className="font-semibold text-emerald-300">{t('Enable pgvector extension')}</strong>
                    <span className="block text-[11px] text-slate-400">{t('Installs vector database support for AI embeddings, similarity search, and RAG workloads.')}</span>
                  </span>
                </label>
              )}

              {dbHosts.length > 0 && (
                <div>
                  <span className="mb-1.5 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">
                    <Server size={12} /> {t('Host')}
                  </span>
                  <select
                    aria-label={t('Database host')}
                    value={host}
                    onChange={(e) => {
                      setHost(e.target.value);
                      // Re-attaching a retained volume works on the panel host only.
                      if (e.target.value !== '') setSelectedVolume('');
                    }}
                    className="w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">{t('Panel host')}</option>
                    {dbHosts.map((s) => (
                      <option key={s.id} value={String(s.id)}>
                        {s.name}
                        {s.status === 'online' ? '' : ` — ${s.status}`}
                      </option>
                    ))}
                  </select>
                  {host !== '' && (
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                      {t('The database stays on this node for its whole life. Services attach to it from the same node only; Web Studio, PgBouncer and public access are not available for node databases yet.')}
                    </p>
                  )}
                </div>
              )}

              {host === '' && retainedVolumes.length > 0 && (
                <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5 space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
                    <HardDrive size={14} className="text-indigo-400" />
                    <span>{t('Persistent Volume')}</span>
                  </div>
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="radio"
                        name="volumeChoice"
                        checked={!selectedVolume}
                        onChange={() => setSelectedVolume('')}
                        className="accent-indigo-500"
                      />
                      <span>{fill(t('Create fresh volume ({volume})'), { volume: <code className="text-slate-400 font-mono text-[11px]">nd-db-{name.trim() || '…'}-data</code> })}</span>
                    </label>
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="radio"
                        name="volumeChoice"
                        checked={!!selectedVolume}
                        onChange={() => setSelectedVolume(retainedVolumes[0]!.name)}
                        className="accent-indigo-500"
                      />
                      <span>{t('Re-attach retained volume ({n} available)', { n: retainedVolumes.length })}</span>
                    </label>
                    {!!selectedVolume && (
                      <select
                        value={selectedVolume}
                        onChange={(e) => setSelectedVolume(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                      >
                        {retainedVolumes.map((v) => (
                          <option key={v.name} value={v.name}>
                            {v.name} ({formatBytes(v.sizeBytes)})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              )}

              <p className="rounded-lg bg-white/[0.03] px-3 py-2 text-xs text-slate-500">
                {selectedVolume
                  ? t('Will re-attach to existing volume "{volume}" with its previous data.', { volume: selectedVolume })
                  : t('A fresh persistent volume, auto-generated credentials and a connection string will be created.')}
              </p>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-2 text-sm">
              <Row label={t('Engine')} value={`${ENGINES.find((e) => e.id === engine)!.emoji} ${ENGINES.find((e) => e.id === engine)!.label}`} />
              <Row label={t('Name')} value={name} />
              <Row label={t('Version')} value={version || t('default')} />
              {projectId !== '' && <Row label={t('Project')} value={projects.data?.find((p) => String(p.id) === projectId)?.name ?? ''} />}
              {dbHosts.length > 0 && <Row label={t('Host')} value={hostLabel} />}
              <Row label={t('Volume')} value={selectedVolume ? t('Re-attach ({volume})', { volume: selectedVolume }) : `nd-db-${name}-data`} />
              <Row label={t('Credentials')} value={t('auto-generated, encrypted')} />
            </div>
          )}

          <div className="mt-6 flex items-center justify-between">
            <Button type="button" variant="ghost" size="sm" onClick={back} className={cn(step === 0 && 'invisible')}>
              <ArrowLeft size={14} /> {t('Back')}
            </Button>
            <Button type="submit" disabled={!canNext || create.isPending}>
              {step === STEPS.length - 1 ? (create.isPending ? t('Creating…') : t('Create database')) : <>{t('Continue')} <ArrowRight size={14} /></>}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-lg bg-white/[0.02] px-3 py-2">
      <span className="text-xs text-slate-500">{label}</span>
      <span className="font-medium text-slate-200">{value}</span>
    </div>
  );
}
