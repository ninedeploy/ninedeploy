import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Loader2 } from 'lucide-react';
import { type Dispatch, type FormEvent, type ReactNode, type Ref, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from 'react-router';
import type { CreateServiceInput } from '@ninedeploy/schemas';
import type { ComposePreviewResponse, RepoInsights, Template } from '@ninedeploy/sdk';
import { type DatabaseEngineId, DatabaseWizard, ENGINES } from '../components/DatabaseWizard.js';
import { type DeployPreset, DeployWizard } from '../components/DeployWizard.js';
import { parseEnvText } from '../components/EnvCard.js';
import { ImportPlanReview } from '../components/ImportPlanReview.js';
import { LaunchView } from '../components/LaunchView.js';
import { Fold } from '../components/Shell.js';
import { useToast } from '../components/Toast.js';
import { UploadSourceModal } from '../components/UploadSource.js';
import { cn, Input, Select, Textarea } from '../components/ui.js';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useOpenDeploy } from '../lib/deployLauncher.js';
import { type DeployProgress, type EnvRow, runServiceDeploy } from '../lib/deployRun.js';
import { type DeployTarget, knownPort, looksSecret, readAs, readTarget } from '../lib/deployTarget.js';
import { toInt } from '../lib/format.js';
import { useT } from '../lib/i18n.js';
import { APP_SOURCES, matches } from './NewResource.js';

/** What the person filled in. Kept by the page, so a failed deploy comes back to it. */
interface Answers {
  name: string;
  /** The name was typed, not taken from the address. */
  named: boolean;
  port: string;
  branch: string;
  sourceId: string;
  domain: string;
  envText: string;
  envOpen: boolean;
  composeService: string;
}
const BLANK: Answers = { name: '', named: false, port: '', branch: '', sourceId: '', domain: '', envText: '', envOpen: false, composeService: '' };

/** Waits until `value` has been still for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * The compact layout's `/new`: one box that takes a repository, an image, a
 * Compose file or the name of an app. The page says what it found, asks only
 * for what it cannot know, and turns into the deploy itself when it starts.
 */
export function NewStart() {
  const location = useLocation();
  const how = useNavigationType();
  // Someone who comes here again (the New button, a link) starts from nothing. Without this the page would still
  // hold the service of the last deploy and change it into the next app. Its own steps replace the entry instead.
  const [visit, setVisit] = useState(location.key);
  if (how === 'PUSH' && location.search === '' && visit !== location.key) setVisit(location.key);
  return <Start key={visit} />;
}

function Start() {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [text, setText] = useState(() => (location.state as { from?: string } | null)?.from ?? '');
  const [reading, setReading] = useState<DeployTarget['kind'] | null>(null);
  const progress = useRef<DeployProgress | null>(null);
  const [answers, setAnswers] = useState(BLANK);
  const planRef = useRef<HTMLFormElement>(null);
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => api.templates.list() });

  const read = useMemo(() => readTarget(text), [text]);
  const target = useMemo(() => (read && reading ? readAs(read, reading) : read), [read, reading]);

  // `ghost` is an app in the catalogue before it is a bare image of that name.
  const word = target?.kind === 'image' && /^[a-z0-9-]+$/.test(target.value) ? target.value : null;
  const known = word !== null && ([...(templates.data ?? []).map((item) => item.name), ...ENGINES.map((e) => e.label)].some((label) => label.toLowerCase().startsWith(word)));

  // The running deploy is in the address, so a reload comes back to it.
  const serviceId = toInt(params.get('service') ?? '');
  const deploymentId = toInt(params.get('deployment') ?? '');
  if (serviceId && deploymentId) {
    return (
      <LaunchView
        key={deploymentId}
        serviceId={serviceId}
        deploymentId={deploymentId}
        name={params.get('name') ?? t('Your app')}
        onLive={() => { progress.current = null; }}
        onRetry={() => (progress.current ? setParams({}, { replace: true }) : navigate(`/services/${serviceId}?tab=settings`))}
      />
    );
  }

  const plan = target && (
    <Plan
      key={`plan-${target.kind}`}
      ref={planRef}
      target={target}
      answers={answers}
      onAnswers={setAnswers}
      onRead={setReading}
      progress={progress}
      onStarted={(run) => setParams({ service: String(run.serviceId), deployment: String(run.deploymentId), name: run.name }, { replace: true })}
    />
  );
  const pasted = target?.kind === 'repo' || target?.kind === 'compose';
  const catalog = <Catalog key="catalog" query={pasted ? '' : text} quiet={pasted} />;

  return (
    <div className="mx-auto max-w-3xl space-y-8 pt-4 md:pt-10">
      <div>
        <h1 className="text-balance font-display text-3xl font-bold tracking-tight md:text-[2.75rem] md:leading-[1.1]">{t('What do you want to deploy?')}</h1>
        <p className="mt-2 text-dim">{t('Paste a repository address, an image name or a Compose file. Or type the name of an app.')}</p>
      </div>
      <SourceBox
        value={text}
        onChange={(next) => {
          // A credential is for the address it was chosen for, never for the next one typed.
          // Another kind of thing asks for other answers; the port of an image means nothing to a repository.
          if (readTarget(next)?.kind !== read?.kind) setAnswers((now) => ({ ...BLANK, name: now.named ? now.name : '', named: now.named, domain: now.domain }));
          else if (readTarget(next)?.value !== read?.value) setAnswers((now) => ({ ...now, sourceId: '' }));
          setText(next);
          setReading(null);
        }}
        onEnter={() => planRef.current?.querySelector<HTMLButtonElement>('button[type=submit]')?.focus()}
      />
      {known ? [catalog, plan] : [plan, catalog]}
    </div>
  );
}

/** One line until something longer is pasted, then as tall as a file needs. */
function SourceBox({ value, onChange, onEnter }: { value: string; onChange: (text: string) => void; onEnter: () => void }) {
  const t = useT();
  const lines = value.split('\n').length;
  return (
    <textarea
      // biome-ignore lint/a11y/noAutofocus: the page is this box; the person just asked for it.
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        // One line behaves like a one-line field; a file is edited like a file.
        if (e.key !== 'Enter' || e.shiftKey || lines > 1) return;
        e.preventDefault();
        onEnter();
      }}
      rows={Math.min(14, lines)}
      aria-label={t('What do you want to deploy?')}
      placeholder="github.com/you/your-app"
      autoComplete="off"
      spellCheck={false}
      className={cn(
        'block w-full resize-none rounded-2xl bg-surface! px-5 py-4 text-ink outline-none ring-1 ring-line transition-shadow placeholder:text-faint focus:ring-2 focus:ring-accent',
        lines > 1 ? 'font-mono text-sm leading-relaxed' : 'text-lg md:text-xl',
      )}
    />
  );
}

function Plan({ ref: formRef, target, answers, onAnswers, onRead, progress, onStarted }: {
  ref: Ref<HTMLFormElement>;
  target: DeployTarget;
  answers: Answers;
  onAnswers: Dispatch<SetStateAction<Answers>>;
  onRead: (kind: DeployTarget['kind']) => void;
  progress: { current: DeployProgress | null };
  onStarted: (run: { serviceId: number; deploymentId: number; name: string }) => void;
}) {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const { name, named, port, branch, sourceId, domain, envText, envOpen, composeService } = answers;
  const answer = useCallback((patch: Partial<Answers>) => onAnswers((now) => ({ ...now, ...patch })), [onAnswers]);
  const [all, setAll] = useState<DeployPreset | null>(null);
  /** The service an earlier try of this form made; the next try changes it. */
  const [made, setMade] = useState(progress.current);

  useEffect(() => { if (!named) answer({ name: target.name }); }, [target.name, named, answer]);

  // ── What the server sees in it ─────────────────────────────────────────
  const asked = useSettled(target.value, 700);
  const settled = asked === target.value;
  const credential = toInt(sourceId);
  const ref = branch.trim() || target.branch || 'main';
  const askedRef = useSettled(ref, 700);
  const insights = useQuery<RepoInsights>({
    queryKey: ['new-insights', asked, askedRef, credential ?? null],
    queryFn: () => api.insights.analyze({ repoUrl: asked, branch: askedRef, ...(credential ? { sourceId: credential } : {}) }),
    enabled: target.kind === 'repo' && settled && /^https?:\/\/[^/]+\/.+/i.test(asked),
    retry: false,
    staleTime: 60_000,
  });
  const preview = useQuery<ComposePreviewResponse>({
    queryKey: ['new-compose', asked],
    queryFn: () => api.services.composePreview({ content: asked }),
    enabled: target.kind === 'compose' && settled && isOperator,
    retry: false,
    staleTime: 60_000,
  });
  const sources = useQuery({ queryKey: ['sources'], queryFn: () => api.sources.list(), enabled: isOperator && target.kind === 'repo' });
  const credentials = (sources.data ?? []).filter((s) => s.type !== 'registry');
  const chosen = credentials.find((s) => s.id === credential);
  const appRepos = useQuery({
    queryKey: ['source-repos', sourceId],
    queryFn: () => api.sources.reposWithDiagnostics(credential!),
    enabled: chosen?.type === 'github_app',
  });

  const framework = target.kind === 'repo' ? insights.data?.framework : undefined;
  const builds = insights.data?.hasDockerfile === true;
  const guess = target.kind === 'repo' ? ((builds ? insights.data?.preflight?.exposedTcpPort : null) ?? framework?.port ?? null) : knownPort(target);
  const portShown = port || String(guess ?? 3000);
  const portUnsure = target.kind === 'image' && guess === null;

  // The project's own example file says which values it needs: they are laid out, the person fills them in.
  const wantedKeys = target.kind === 'repo' ? insights.data?.preflight?.envTemplate?.keys : undefined;
  const offered = useRef('');
  useEffect(() => {
    const offer = wantedKeys?.length ? wantedKeys.map((key) => `${key}=`).join('\n') : (preview.data?.configurableEnv ?? []).map((e) => `${e.key}=${e.value}`).join('\n');
    if (!offer) return;
    // Never over something the person typed.
    const last = offered.current;
    onAnswers((now) => ({ ...now, envOpen: true, envText: now.envText === '' || now.envText === last ? offer : now.envText }));
    offered.current = offer;
  }, [wantedKeys, preview.data, onAnswers]);

  const parsed = useMemo(() => parseEnvText(envText), [envText]);
  const env = useMemo<EnvRow[]>(() => {
    const own = parsed.entries.filter((e) => e.value !== '').map((e) => ({ ...e, secret: looksSecret(e.key, e.value) }));
    const extra = builds ? [] : (framework?.env ?? []).filter((e) => !parsed.entries.some((o) => o.key === e.key)).map((e) => ({ key: e.key, value: e.value, secret: false }));
    return [...extra, ...own];
  }, [parsed, framework, builds]);

  const secrets = env.filter((row) => row.secret).map((row) => row.key);
  const composeTarget = composeService || preview.data?.suggestedService || '';
  const blocked = target.kind === 'compose' && !isOperator;
  const canDeploy = name.trim() !== '' && toInt(portShown) != null && parsed.errors.length === 0 && !blocked
    && (target.kind !== 'compose' || (preview.data?.ok === true && composeTarget !== ''));

  const deploy = useMutation({
    mutationFn: async () => {
      const common = { name: name.trim(), branch: ref, port: toInt(portShown), healthPath: '/' };
      const build = framework && !builds
        ? { ...(framework.installCmd ? { installCmd: framework.installCmd } : {}), ...(framework.buildCmd ? { buildCmd: framework.buildCmd } : {}), ...(framework.startCmd ? { startCmd: framework.startCmd } : {}) }
        : {};
      const wanted: CreateServiceInput = target.kind === 'repo'
        ? { ...common, type: 'docker', repoUrl: target.value, ...(credential ? { sourceId: credential } : {}), ...(Object.keys(build).length > 0 ? { build } : {}) }
        : target.kind === 'image'
          ? { ...common, type: 'docker', image: target.value }
          : { ...common, type: 'compose', composeContent: target.value, composeService: composeTarget };
      const repoId = appRepos.data?.repos.find((r) => r.url === target.value)?.repoId;
      return runServiceDeploy(progress, {
        wanted, env, domain,
        githubApp: chosen?.type === 'github_app' ? { sourceId: chosen.id, ...(repoId ? { repoId } : {}) } : null,
      }, { t, toast });
    },
    onError: () => setMade(progress.current),
    onSuccess: (run) => {
      for (const key of ['services', 'dashboard', 'topology']) qc.invalidateQueries({ queryKey: [key] });
      onStarted({ ...run, name: name.trim() });
    },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); if (canDeploy && !deploy.isPending) deploy.mutate(); };

  const allSettings = () => setAll({
    type: target.kind === 'compose' ? 'compose' : 'docker',
    mode: target.kind === 'repo' ? 'repo' : target.kind === 'image' ? 'image' : 'paste',
    start: {
      name, port: portShown, domain, env, branch: ref, sourceId,
      ...(target.kind === 'repo' ? { repoUrl: target.value } : target.kind === 'image' ? { image: target.value } : { composeContent: target.value }),
    },
  });

  return (
    <>
    <form ref={formRef} onSubmit={submit} className="nd-rise space-y-6" aria-label={t('Deploy settings')}>
      <div className="flex items-start gap-3" aria-live="polite">
        <Finding target={target} insights={insights.data} analyzing={insights.isFetching || (target.kind === 'repo' && !settled)} preview={preview.data} blocked={blocked} />
        {target.either && (
          <button type="button" onClick={() => onRead(target.kind === 'repo' ? 'image' : 'repo')} className="ml-auto shrink-0 text-sm text-accent-ink hover:underline">
            {target.kind === 'repo' ? t('It is a Docker image') : t('It is a GitHub repository')}
          </button>
        )}
      </div>

      {insights.isError && (
        <p role="status" className="max-w-[70ch] text-sm text-busy">
          {insights.error instanceof Error ? insights.error.message : t('Could not analyze the repository')}{' '}
          {isOperator && credentials.length === 0
            ? <>{t('If it is private, add a credential first:')} <Link to="/sources" className="underline">{t('Sources')}</Link></>
            : t('If it is private, choose a credential below.')}
        </p>
      )}

      <div className={cn('grid gap-5', target.kind === 'image' ? 'sm:grid-cols-[1fr_8rem]' : 'sm:grid-cols-[1fr_12rem_8rem]')}>
        <Labelled label={t('Name')}>
          <Input value={name} onChange={(e) => answer({ name: e.target.value, named: true })} className="h-11" />
        </Labelled>
        {target.kind === 'repo' && (
          <Labelled label={t('Branch')}><Input value={branch} onChange={(e) => answer({ branch: e.target.value })} placeholder={target.branch ?? 'main'} className="h-11" /></Labelled>
        )}
        {target.kind === 'compose' && (
          <Labelled label={t('Service visitors reach')}>
            <Select value={composeTarget} onChange={(e) => answer({ composeService: e.target.value })} disabled={!preview.data?.services.length} className="h-11">{(preview.data?.services ?? []).map((s) => <option key={s} value={s}>{s}</option>)}</Select>
          </Labelled>
        )}
        <Labelled label={t('Port')} note={portUnsure && !port ? t('Check it: the port the app listens on') : undefined}>
          <Input value={portShown} onChange={(e) => answer({ port: e.target.value.replace(/\D/g, '') })} inputMode="numeric" className="h-11" />
        </Labelled>
      </div>
      {target.kind === 'repo' && credentials.length > 0 && (
        <Labelled label={t('Credential, for a private repository')}>
          <Select value={sourceId} onChange={(e) => answer({ sourceId: e.target.value })} className="h-11">
            <option value="">{t('None, it is public')}</option>
            {credentials.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Labelled>
      )}
      <Labelled label={t('Your own domain (optional)')}>
        <Input value={domain} onChange={(e) => answer({ domain: e.target.value })} placeholder="app.example.com" className="h-11" />
      </Labelled>

      <div>
        <button type="button" aria-expanded={envOpen} onClick={() => answer({ envOpen: !envOpen })} className="text-sm font-medium text-accent-ink hover:underline">
          {envOpen ? t('Environment variables') : t('Add environment variables')}
        </button>
        <Fold open={envOpen}>
          <div className="pt-2">
            <Textarea
              value={envText}
              onChange={(e) => answer({ envText: e.target.value })}
              rows={Math.min(12, Math.max(4, envText.split('\n').length))}
              aria-label={t('Environment variables')}
              placeholder={'API_URL=https://api.example.com\nSECRET_KEY=…'}
              className="font-mono text-sm"
            />
            {secrets.length > 0 && <p className="mt-1.5 text-sm text-dim">{t('Stored as secrets: {names}. The others stay readable in the panel.', { names: secrets.join(', ') })}</p>}
            <p className={cn('mt-1.5 text-sm', parsed.errors.length > 0 ? 'text-bad' : 'text-faint')}>
              {parsed.errors[0] ?? (wantedKeys?.length ? t('Your project asks for these. Lines left empty are not sent; passwords and keys are stored as secrets.') : t('Paste your .env file. Passwords and keys are stored as secrets.'))}
            </p>
          </div>
        </Fold>
      </div>

      {deploy.isError && (
        <p role="alert" className="text-bad">
          {deploy.error instanceof Error ? deploy.error.message : t('Deploy failed')}{' '}
          {made && t('The service was created but setup did not finish — retrying resumes where it stopped.')}
        </p>
      )}
      {made && (
        <p className="text-sm text-dim">
          {t('This changes the service {name} that the first try made.', { name: made.sent.name })}{' '}
          <button type="button" onClick={() => { progress.current = null; setMade(null); }} className="text-accent-ink hover:underline">{t('Make a new one instead')}</button>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <button type="submit" disabled={!canDeploy || deploy.isPending} className="inline-flex h-13 items-center gap-2.5 rounded-xl bg-accent px-7 text-lg font-semibold text-on-accent transition hover:brightness-110 active:scale-[.98] disabled:opacity-45">
          {deploy.isPending ? <><Loader2 size={19} className="animate-spin" /> {t('Starting…')}</> : <>{t('Deploy')} <ArrowRight size={19} /></>}
        </button>
        {/* Once a try has made the service, its own Settings has everything; the wizard would make another. */}
        {made
          ? <Link to={`/services/${made.serviceId}?tab=settings`} className="text-sm text-dim hover:text-ink hover:underline">{t('Show every setting')}</Link>
          : <button type="button" onClick={allSettings} className="text-sm text-dim hover:text-ink hover:underline">{t('Show every setting')}</button>}
      </div>
    </form>
    {/* Outside the form: the wizard has a form of its own. */}
    {all && <DeployWizard preset={all} onClose={() => setAll(null)} />}
    </>
  );
}

/** One sentence: what this is and what will be done with it. */
function Finding({ target, insights, analyzing, preview, blocked }: { target: DeployTarget; insights?: RepoInsights; analyzing: boolean; preview?: ComposePreviewResponse; blocked: boolean }) {
  const t = useT();
  if (blocked) return <p className="text-busy">{t('A Compose file can reach the server itself, so only an operator can deploy one.')}</p>;
  if (target.kind === 'compose') {
    if (!preview) return <p className="text-dim">{t('Reading the Compose file…')}</p>;
    if (!preview.ok) return <ul className="space-y-1 text-bad">{preview.reasons.map((why) => <li key={why}>{why}</li>)}</ul>;
    return <p><strong className="font-semibold">{t('Compose file')}</strong> <span className="text-dim">{t('with {n} services: {names}', { n: preview.services.length, names: preview.services.join(', ') })}</span></p>;
  }
  if (target.kind === 'image') return <p><strong className="font-semibold">{t('Docker image')}</strong> <span className="text-dim">{t('It is downloaded and started as it is.')}</span></p>;
  if (analyzing && !insights) return <p className="flex items-center gap-2.5 text-dim"><Loader2 size={16} className="animate-spin" /> {t('Looking inside the repository…')}</p>;
  if (!insights) return <p><strong className="font-semibold">{t('Git repository')}</strong></p>;
  return (
    <p>
      <strong className="font-semibold">{insights.hasDockerfile ? 'Dockerfile' : `${insights.framework.emoji} ${insights.framework.name}`}</strong>{' '}
      <span className="text-dim">{insights.hasDockerfile ? t('found; the app is built with it.') : t('found; the build is set up for it.')}</span>
    </p>
  );
}

function Labelled({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1.5 block text-sm font-medium text-dim">{label}</span>
      {children}
      {note && <span className="mt-1 block text-sm text-busy">{note}</span>}
    </label>
  );
}

/** Everything that is not a paste: ready-made apps, databases and the special ways in. */
function Catalog({ query, quiet }: { query: string; quiet: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const openDeploy = useOpenDeploy();
  const [engine, setEngine] = useState<DatabaseEngineId | null>(null);
  const [template, setTemplate] = useState<Template | null>(null);
  const [uploading, setUploading] = useState(false);
  const [plan, setPlan] = useState(false);
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => api.templates.list() });
  const sources = useQuery({ queryKey: ['sources'], queryFn: () => api.sources.list(), enabled: isOperator });
  const hasGithubApp = (sources.data ?? []).some((s) => s.type === 'github_app');
  const open = useMutation({
    mutationFn: (id: string) => api.templates.get(id),
    onSuccess: setTemplate,
    onError: (err: Error) => toast(t('Could not load the template: {error}', { error: err.message }), 'error'),
  });

  const q = query.trim().toLowerCase();
  const engines = ENGINES.filter((e) => matches(q, e.label, e.hint, e.id, 'database db'));
  const apps = (templates.data ?? [])
    .filter((item) => matches(q, item.name, item.tagline, item.category, item.id))
    .sort((a, b) => (a.featured ? 0 : a.runtimeVerified ? 1 : 2) - (b.featured ? 0 : b.runtimeVerified ? 1 : 2))
    .slice(0, q ? 24 : 9);
  const ways = APP_SOURCES.filter((a) => !a.operatorOnly || isOperator);
  const tile = 'flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-surface disabled:opacity-60';

  return (
    <div className={cn('space-y-8 border-t border-line pt-8', quiet && 'opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100')}>
      {apps.length > 0 && (
        <section aria-labelledby="start-apps">
          <div className="mb-2 flex items-baseline justify-between">
            <h2 id="start-apps" className="font-display text-xl font-semibold">{t('Ready-made apps')}</h2>
            <Link to="/hub" className="text-sm text-accent-ink hover:underline">{t('Browse all {n}', { n: templates.data?.length ?? 0 })}</Link>
          </div>
          <div className="-mx-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
            {apps.map((item) => (
              <button key={item.id} type="button" className={tile} disabled={open.isPending} onClick={() => open.mutate(item.id)} aria-label={t('Deploy {name}', { name: item.name })}>
                <span aria-hidden="true" className="text-2xl leading-none">{item.emoji}</span>
                <span className="min-w-0"><span className="block truncate font-medium">{item.name}</span><span className="block truncate text-sm text-faint">{item.tagline}</span></span>
              </button>
            ))}
          </div>
        </section>
      )}
      {engines.length > 0 && (
        <section aria-labelledby="start-dbs">
          <h2 id="start-dbs" className="mb-3 font-display text-xl font-semibold">{t('Databases')}</h2>
          <div className="flex flex-wrap gap-2">
            {engines.map((e) => (
              <button key={e.id} type="button" onClick={() => setEngine(e.id)} aria-label={t('{engine} database', { engine: e.label })} className="inline-flex h-10 items-center gap-2 rounded-lg bg-surface px-3.5 text-sm font-medium transition-colors hover:bg-raised">
                <span aria-hidden="true">{e.emoji}</span> {e.label}
              </button>
            ))}
          </div>
        </section>
      )}
      <section aria-label={t('Applications')}>
        <h2 className="mb-3 font-display text-xl font-semibold">{t('Other ways to start')}</h2>
        <div className="flex flex-wrap gap-2">
          {ways.map((way) => {
            const Icon = way.icon;
            const look = 'inline-flex h-10 items-center gap-2 rounded-lg px-3.5 text-sm text-dim ring-1 ring-line transition-colors hover:bg-surface hover:text-ink';
            // A GitHub App that is not connected yet leads to its one-click setup.
            return way.kind === 'github-app' && sources.isSuccess && !hasGithubApp
              ? <Link key={way.kind} to="/sources" title={t(way.hint)} className={look} aria-label={t('{source}: connect one first', { source: t(way.title) })}><Icon size={16} /> {t(way.title)}</Link>
              : <button key={way.kind} type="button" title={t(way.hint)} aria-label={t(way.title)} className={look} onClick={() => (way.kind === 'upload' ? setUploading(true) : openDeploy(way.kind))}><Icon size={16} /> {t(way.title)}</button>;
          })}
          <button type="button" onClick={() => setPlan(true)} className="inline-flex h-10 items-center px-2 text-sm text-dim hover:text-ink hover:underline">{t('Review migration plan')}</button>
        </div>
      </section>
      {engine && <DatabaseWizard initialEngine={engine} onClose={() => setEngine(null)} onCreated={(created) => navigate(`/databases/${created.id}`)} />}
      {template && <DeployWizard template={template} onClose={() => setTemplate(null)} />}
      {uploading && <UploadSourceModal onClose={() => setUploading(false)} />}
      {plan && <ImportPlanReview onClose={() => setPlan(false)} operator={isOperator ? user : null} />}
    </div>
  );
}
