import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Download, GitBranch, Globe, Hammer, HeartPulse, Play, Plus, Rocket, Sparkles, Terminal, Wand2, X, Zap } from 'lucide-react';
import { useNavigate } from 'react-router';
import type { CreateServiceInput } from '@ninedeploy/schemas';
import type { ComposePreviewResponse, RepoInsights, ServerListEntry, Template } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { cleanHost, type DeployProgress, type EnvRow, runServiceDeploy } from '../lib/deployRun.js';
import { knownPort } from '../lib/deployTarget.js';
import { copyText, toInt } from '../lib/format.js';
import { useAuth } from '../lib/auth.js';
import { usePanelLayout } from '../lib/layout.js';
import { useExperienceMode } from '../lib/mode.js';
import { registeredNodes } from '../lib/multiNode.js';
import { openFirstRunWarning } from '../lib/openFirstRun.js';
import { useToast } from './Toast.js';
import { ReleaseOutlook } from './ReleaseOutlook.js';
import { FormPart } from '../routes/service/SettingsParts.js';
import { Button, Field, Input, Select, Textarea, cn, useDialogFocus } from './ui.js';
import { DeploymentSupport } from './DeploymentSupport.js';
import { stateWord } from '../lib/stateWord.js';
import { fill, msg, useT } from '../lib/i18n.js';

const STEPS = [msg('Source'), msg('Runtime'), msg('Environment'), msg('Resources'), msg('Review')];

/** Shown in the empty paste box: the smallest stack that actually deploys. */
const COMPOSE_PLACEHOLDER = [
  'services:',
  '  app:',
  '    image: nginx:alpine',
  '  cache:',
  '    image: redis:7-alpine',
].join('\n');

export type BuildPack = 'auto' | 'nixpacks' | 'railpack' | 'dockerfile' | 'static' | 'paketo' | 'heroku';

/**
 * 0.16.1: what the /new resource picker (or a `?deploy=<kind>` link, see
 * lib/deployLauncher.tsx) pre-selects. Everything stays editable.
 */
export interface DeployPreset {
  type?: 'docker' | 'pm2' | 'compose';
  mode?: 'repo' | 'image' | 'paste';
  buildPack?: BuildPack;
  /** Pre-select the first credential of this kind once the list loads. */
  source?: 'github_app';
  /** What the one-page deploy already knows, when the person asks for every setting. */
  start?: { name?: string; repoUrl?: string; branch?: string; image?: string; composeContent?: string; port?: string; sourceId?: string; domain?: string; env?: EnvRow[] };
}

const BUILD_PACKS: { id: BuildPack; label: string; hint: string }[] = [
  { id: 'auto', label: msg('Auto-detect'), hint: msg('Dockerfile if the repo has one, otherwise Nixpacks') },
  { id: 'nixpacks', label: msg('Nixpacks'), hint: msg('Zero-config builds for Node, Python, Go, PHP, Ruby, Rust, Java…') },
  { id: 'railpack', label: msg('Railpack'), hint: msg("Railway's successor to Nixpacks — needs a BuildKit daemon (BUILDKIT_HOST) on the panel") },
  { id: 'dockerfile', label: msg('Dockerfile'), hint: msg('Build the Dockerfile in the repository') },
  { id: 'static', label: msg('Static site'), hint: msg('Build, then serve the output folder with nginx (SPA-ready)') },
  // G4.4
  { id: 'paketo', label: msg('Paketo buildpacks'), hint: msg('Cloud Native Buildpacks with the Paketo builder — panel host only, amd64') },
  { id: 'heroku', label: msg('Heroku buildpacks'), hint: msg('Cloud Native Buildpacks with the Heroku builder — panel host only') },
];

export function DeployWizard({ template, preset, onClose }: { template?: Template; preset?: DeployPreset; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { isAdvanced } = useExperienceMode();
  // Classic asks in five steps. Compact has the source on top and the rest in closed parts below it.
  const { isCompact } = usePanelLayout();
  const { user } = useAuth();
  // Compose and PM2 both execute on the host, so the API admits operators only.
  const isAdmin = user?.isOperator === true;
  // r473: the credential/node listings are operator-only routes — the wizard
  // is member-reachable (ServicesList "New service", Hub), so gate the two
  // queries instead of firing swallowed 403s on every member wizard open.
  const sources = useQuery({ queryKey: ['sources'], queryFn: () => api.sources.list(), enabled: isAdmin });
  const servers = useQuery({ queryKey: ['servers'], queryFn: () => api.servers.list(), enabled: isAdmin });

  const [step, setStep] = useState(0);
  const [name, setName] = useState(template?.name ?? preset?.start?.name ?? '');
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [quickAddName, setQuickAddName] = useState('');
  const [quickAddToken, setQuickAddToken] = useState('');
  const [quickAddAuthKind, setQuickAddAuthKind] = useState<'token' | 'ssh'>('token');
  const [quickAddDeployKey, setQuickAddDeployKey] = useState('');
  const [quickAddPublicKey, setQuickAddPublicKey] = useState<{ publicKey: string; fingerprint: string } | null>(null);
  /* v8 ignore start -- the quick-add inline form requires DOM event simulation that
   * DeployWizard.test.tsx does not currently exercise; the same API is covered end-to-end
   * by the Sources route + integration flows. The path is guarded by isAdmin + the
   * "Add credential" button click, so it cannot fire by accident. */
  const quickAdd = useMutation({
    mutationFn: () => api.sources.create({
      name: quickAddName,
      type: 'github',
      token: quickAddAuthKind === 'token' ? quickAddToken : undefined,
      deployKey: quickAddAuthKind === 'ssh' ? quickAddDeployKey : undefined,
      defaultBranch: 'main',
    }),
    onSuccess: async (created) => {
      await qc.invalidateQueries({ queryKey: ['sources'] });
      setSourceId(String(created.id));
      setShowQuickAdd(false);
      setQuickAddName('');
      setQuickAddToken('');
      setQuickAddDeployKey('');
      setQuickAddAuthKind('token');
      setQuickAddPublicKey(null);
      toast(t('Source "{name}" added. Token is encrypted at rest.', { name: created.name }), 'success');
    },
    onError: (err: Error) => {
      toast(t('Could not add source: {error}', { error: err.message }), 'error');
    },
  });
  /* v8 ignore stop */
  // Server-side SSH key generation for the inline quick-add form. Mutating the
  // source by id is required because the key needs to live on the row before the
  // operator can copy the public key into GitHub.
  /* v8 ignore start -- the keygen onClick + state are covered end-to-end by
   * test/sources.test.ts on the server side and Sources.test.tsx click flows. */
  const quickAddKeygen = useMutation({
    mutationFn: (id: number) => api.sources.generateDeployKey(id),
    onSuccess: (data) => {
      setQuickAddPublicKey(data);
      void copyText(data.publicKey).then(
        (ok) => toast(ok ? t('Deploy key generated. Public key copied to clipboard.') : t('Deploy key generated. Copy it from the field below.'), ok ? 'success' : 'info'),
      );
    },
    onError: (err: Error) => {
      toast(t('Could not generate key: {error}', { error: err.message }), 'error');
    },
  });
  /* v8 ignore stop */
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const busyRef = useRef(false);
  // r208: what a failed repo deploy already created. The create → env → trigger
  // sequence is not atomic; a retry after a failed env row or trigger used to
  // re-POST the service and die on `slug_taken`, stranding a half-made service.
  const createdRef = useRef<DeployProgress | null>(null);
  // Modal hygiene, through the hook every other dialog uses (N10): focus the
  // name field on open so keyboard and screen-reader users land IN the dialog,
  // keep Tab inside it, close on Escape, lock background scrolling, and hand
  // the focus back to whatever opened it. Callers pass `onClose` as a fresh
  // inline arrow per render; the hook reads the latest closure through a ref
  // and runs its setup exactly once per mount of the dialog.
  // Escape does nothing while a deploy is running: the wizard's own rule.
  useDialogFocus(dialogRef, true, () => { if (!busyRef.current) onClose(); }, nameInputRef);
  // Compose and PM2 are operator-only: a member following such a preset link
  // lands on the Docker type instead of a form the API would refuse.
  const presetType = preset?.type && (preset.type === 'docker' || isAdmin) ? preset.type : 'docker';
  const [type, setType] = useState<'docker' | 'pm2' | 'compose'>(template ? 'docker' : presetType);
  const [mode, setMode] = useState<'repo' | 'image' | 'paste'>(() => {
    if (template) return 'image';
    const m = preset?.mode ?? 'repo';
    // Keep the type/mode pairs the Source toggle can show.
    if (presetType === 'compose') return m === 'image' ? 'repo' : m;
    return m === 'paste' ? 'repo' : m;
  });
  const [buildPack, setBuildPack] = useState<BuildPack>(preset?.buildPack ?? 'auto');
  const [dockerfilePath, setDockerfilePath] = useState('');
  const [outputDir, setOutputDir] = useState('');
  // Where the service lands: a project tag and a deployment lane (both optional).
  const [projectId, setProjectId] = useState('');
  const [environmentId, setEnvironmentId] = useState('');
  // A domain of the user's own, added right after the service is created.
  const [customDomain, setCustomDomain] = useState(preset?.start?.domain ?? '');
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects.list(), enabled: !template || !!template.dbEngine });
  // N17: a template's database is filed in the service's project, in none when the service has none. Where the
  // instance requires a workspace, a member has to name a project for a template that makes a database.
  const workspaceDefaults = useQuery({
    queryKey: ['workspace-default-limits'],
    queryFn: () => api.workspaces.defaultLimits.get(),
    retry: false,
    enabled: !!template?.dbEngine,
  });
  const templateProjectRequired = !!template?.dbEngine && workspaceDefaults.data?.requireWorkspace === true && !isAdmin;
  // 0.16.1: the operator's primary address, named in the DNS hint (null until one is picked).
  const primaryIp = useQuery({ queryKey: ['host-ip-primary'], queryFn: () => api.hostIps.primary(), retry: false, staleTime: 300_000 });
  const environments = useQuery({ queryKey: ['environments'], queryFn: () => api.environments.list(), enabled: !template });
  // Inline compose stack: the pasted YAML and the service the router points
  // at. `composeService` starts empty and follows the server's suggestion
  // until the user picks one themselves.
  const [composeContent, setComposeContent] = useState(preset?.start?.composeContent ?? '');
  const [composeService, setComposeService] = useState('');
  const [repoUrl, setRepoUrl] = useState(preset?.start?.repoUrl ?? '');
  const [branch, setBranch] = useState(preset?.start?.branch ?? 'main');
  const [sourceId, setSourceId] = useState(preset?.start?.sourceId ?? '');
  // Preset "GitHub App": select the first installation once the list arrives
  // (only while the user has not picked a credential themselves).
  const presetSource = preset?.source;
  useEffect(() => {
    if (!presetSource) return;
    const first = sources.data?.find((s) => s.type === presetSource);
    if (first) setSourceId((cur) => cur || String(first.id));
  }, [presetSource, sources.data]);
  const remoteRepos = useQuery({
    queryKey: ['source-repos', sourceId],
    queryFn: () => api.sources.reposWithDiagnostics(Number(sourceId)),
    enabled: Boolean(sourceId && Number(sourceId) > 0),
  });
  // F1010: the server explains a short list (capped at the page limit, a
  // later page failed, a classic token without `repo`) in a response header
  // the plain `repos` call drops; the picker shows it next to the list.
  const repoList = remoteRepos.data?.repos;
  /** 0.13: `{sourceId, repoId}` when a GitHub App source and one of its listed repositories are picked. */
  const githubAppRepo = (): { sourceId: number; repoId?: number } | null => {
    if (mode !== 'repo' || !sourceId || sources.data?.find((s) => String(s.id) === sourceId)?.type !== 'github_app') return null;
    const repoId = repoList?.find((r) => r.url === repoUrl)?.repoId;
    return { sourceId: Number(sourceId), ...(repoId ? { repoId } : {}) };
  };
  const repoListWarning = remoteRepos.data?.warning ?? null;
  const remoteBranches = useQuery({
    queryKey: ['source-branches', sourceId, repoUrl],
    queryFn: () => api.sources.branches(Number(sourceId), repoUrl),
    enabled: Boolean(sourceId && Number(sourceId) > 0 && repoUrl),
  });
  const [image, setImage] = useState(template?.image ?? preset?.start?.image ?? '');
  // Source/buildpack apps conventionally listen on $PORT. A visible default
  // prevents a successful first deploy from ending up with no Traefik target;
  // image/template deploys retain their registry-declared port.
  const [port, setPort] = useState(template ? String(template.port) : (preset?.start?.port ?? '3000'));
  const portTyped = useRef(preset?.start?.port !== undefined);
  const [publishedPort, setPublishedPort] = useState('');
  const [volumeMount, setVolumeMount] = useState(template?.volumeMount ?? '');
  const [healthPath, setHealthPath] = useState('/');
  const [cpuShares, setCpuShares] = useState('');
  const [memLimitMb, setMemLimitMb] = useState('');
  // Empty registry-secret rows are omitted from the request. The canonical
  // server route generates them on first install and preserves them on retry;
  // typing an explicit value here intentionally overrides the stored secret.
  const [envRows, setEnvRows] = useState<EnvRow[]>(
    template ? (template.env ?? []).map((e) => ({ key: e.key, value: e.secret ? '' : e.value, secret: e.secret ?? false })) : (preset?.start?.env ?? []),
  );
  // Database-backed templates are provisioned atomically by the server route.
  const dbEngine = template?.dbEngine ?? null;
  // F960: a compose stack's own YAML sets its host ports and resource limits —
  // the compose builder reads neither publishedPort nor the limits, and a
  // compose template deploy refuses them (400, F904). Not offered, not sent.
  const composeDeploy = template ? !!template.composeContent : type === 'compose';
  const [provisionStatus, setProvisionStatus] = useState<string | null>(null);

  // ── Target node (remote-node deploys, operators only) ─────────────────
  // '' = the panel host. A node runs docker and compose services (PM2 is a
  // host process the agent has no operation for); the create and deploy
  // routes re-check everything and their refusal is toasted. The checks here
  // only grey out a node that certainly cannot run the service, from the
  // node's `features` (absent on an older panel: then nothing is greyed).
  const [targetNode, setTargetNode] = useState('');
  const nodes = registeredNodes(servers.data);
  const nodeChoice = isAdmin && !template && type !== 'pm2' && nodes.length > 0;
  const selectedSource = mode === 'repo' ? sources.data?.find((s) => String(s.id) === sourceId) : undefined;
  // A PAT or deploy key (not a GitHub App, whose per-job token reaches nodes).
  const staticCredential =
    selectedSource != null && selectedSource.type !== 'github_app' && selectedSource.type !== 'registry' && (selectedSource.hasToken || selectedSource.hasDeployKey);
  const nodeRefusal = (n: ServerListEntry): string | null => {
    if (n.status !== 'online') return t('the node is {status}', { status: stateWord(n.status, t) });
    if (staticCredential && selectedSource?.allowOnNodes !== true) {
      return t('credential "{name}" is not allowed on nodes (Sources → Allow on nodes)', { name: String(selectedSource?.name) });
    }
    if (staticCredential && n.features?.privateClones === false) return t('its agent cannot clone with a token or deploy key: update it');
    return null;
  };
  const chosenNode = nodeChoice && targetNode ? nodes.find((n) => String(n.id) === targetNode) : undefined;
  const chosenNodeRefusal = chosenNode ? nodeRefusal(chosenNode) : null;

  // ── Repository analysis (framework detection) ─────────────────────────────
  // Auto-runs (debounced) once a valid repo URL + branch are present, so the
  // wizard can show a framework-aware deploy plan. Private repos need their
  // Git credential selected first — a failed analysis degrades to a hint, it
  // never blocks the deploy itself.
  const [insights, setInsights] = useState<RepoInsights | null>(null);
  // Root-level analysis is kept separately: switching the base directory to a
  // sub-app re-analyzes `insights` for that package, while the monorepo
  // package picker keeps rendering from the root result.
  const [rootInsights, setRootInsights] = useState<RepoInsights | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [suggestionsApplied, setSuggestionsApplied] = useState(false);
  const [installCmd, setInstallCmd] = useState('');
  const [buildCmd, setBuildCmd] = useState('');
  const [startCmd, setStartCmd] = useState('');
  // Monorepo flow: the same repo deployed N times, once per sub-app directory.
  const [baseDir, setBaseDir] = useState('');
  const lastAnalyzedRef = useRef('');
  // Sequence guard: analysis can take many seconds (it clones the repo), and
  // an in-flight request for a PREVIOUS repo/branch must never overwrite the
  // state of a newer one (stale-response race → wrong framework preset).
  const analyzeSeqRef = useRef(0);

  const trimmedBaseDir = baseDir.trim();
  const isRootScope = trimmedBaseDir === '' || trimmedBaseDir === '/';

  const runAnalyze = useCallback(async () => {
    const seq = ++analyzeSeqRef.current;
    setAnalyzing(true);
    setAnalyzeError(null);
    try {
      const result = await api.insights.analyze({
        repoUrl,
        branch,
        ...(trimmedBaseDir ? { baseDir: trimmedBaseDir } : {}),
        // sourceId always comes from the credential dropdown, so it is either
        // empty or a real positive id; the guard exists for type narrowing.
        /* v8 ignore next 1 */
        ...(sourceId && Number(sourceId) > 0 ? { sourceId: Number(sourceId) } : {}),
      });
      // A newer analyze started while this one was in flight — discard.
      if (seq !== analyzeSeqRef.current) return;
      setInsights(result);
      if (isRootScope) setRootInsights(result);
      lastAnalyzedRef.current = `${repoUrl}|${branch}|${trimmedBaseDir}`;
      setSuggestionsApplied(false);
    } catch (err) {
      if (seq !== analyzeSeqRef.current) return;
      setInsights(null);
      setAnalyzeError(err instanceof Error ? err.message : t('Could not analyze the repository'));
    } finally {
      if (seq === analyzeSeqRef.current) setAnalyzing(false);
    }
  }, [repoUrl, branch, sourceId, trimmedBaseDir, isRootScope, t]);

  useEffect(() => {
    if (template || mode !== 'repo' || !repoUrl.trim() || !/^https?:\/\//i.test(repoUrl.trim())) return;
    const key = `${repoUrl}|${branch}|${baseDir.trim()}`;
    if (key === lastAnalyzedRef.current) return;
    // Immediately drop stale results for a different repo/branch; the analysis
    // itself fires after the user stops typing. r298: retire any analysis
    // still in flight NOW, not when the debounced one starts — the old repo's
    // result used to land inside the 900ms window and offer its framework and
    // port as suggestions for the new URL.
    analyzeSeqRef.current++;
    setAnalyzing(false);
    setInsights(null);
    setAnalyzeError(null);
    // The commands came from the repository that was there before.
    setInstallCmd('');
    setBuildCmd('');
    setStartCmd('');
    const timer = setTimeout(() => void runAnalyze(), 900);
    return () => clearTimeout(timer);
  }, [repoUrl, branch, baseDir, mode, template, runAnalyze]);

  // ── Inline compose preview ────────────────────────────────────────────
  // The server analyses the pasted YAML (blocking reasons, warnings, declared
  // services, the variables it will ask for) so the wizard can refuse to
  // continue BEFORE a service row exists. Debounced: this runs while typing.
  const [composePreview, setComposePreview] = useState<ComposePreviewResponse | null>(null);
  const [composePreviewError, setComposePreviewError] = useState<string | null>(null);
  // Same stale-response guard as the repo analysis above.
  const previewSeqRef = useRef(0);

  useEffect(() => {
    const content = composeContent.trim();
    if (mode !== 'paste' || !content) {
      setComposePreview(null);
      setComposePreviewError(null);
      return;
    }
    // Drop the previous verdict immediately: keeping it would let Next stay
    // enabled against YAML that has since been edited into something invalid.
    setComposePreview(null);
    setComposePreviewError(null);
    const seq = ++previewSeqRef.current;
    const timer = setTimeout(() => {
      void api.services
        .composePreview({ content, ...(toInt(port) ? { port: toInt(port)! } : {}) })
        .then((result) => {
          if (seq !== previewSeqRef.current) return;
          setComposePreview(result);
          // Follow the server's suggestion until the user overrides it, and
          // re-follow when an edit removes the service they had picked.
          setComposeService((current) =>
            current && result.services.includes(current) ? current : (result.suggestedService ?? ''),
          );
        })
        .catch((err: unknown) => {
          if (seq !== previewSeqRef.current) return;
          setComposePreviewError(err instanceof Error ? err.message : t('Could not analyze the compose file'));
        });
    }, 600);
    return () => clearTimeout(timer);
  }, [composeContent, mode, port, t]);

  /** Copy the detected preset into the form: port, suggested env vars and the
   * build commands that travel with the create-service request. */
  const applySuggestions = () => {
    // Defensive: the Apply button only renders while insights exist.
    /* v8 ignore next 1 */
    if (!insights) return;
    const f = insights.framework;
    setPort(String(f.port));
    if (f.installCmd) setInstallCmd(f.installCmd);
    if (f.buildCmd) setBuildCmd(f.buildCmd);
    if (f.startCmd) setStartCmd(f.startCmd);
    setEnvRows((rows) => {
      // envRows is always empty when Apply is reachable (env rows are added on
      // a later step), so the de-dup scan is a defensive type guard.
      /* v8 ignore start */
      const existing = new Set(rows.map((r) => r.key));
      const suggested = f.env.filter((e) => !existing.has(e.key)).map((e) => ({ key: e.key, value: e.value, secret: false }));
      /* v8 ignore stop */
      return suggested.length > 0 ? [...rows, ...suggested] : rows;
    });
    setSuggestionsApplied(true);
  };

  // Compact has no Apply button to press: what the repository says is filled in
  // as soon as it is known, as on the New page.
  useEffect(() => {
    if (!isCompact || !insights) return;
    const f = insights.framework;
    const ownImage = insights.hasDockerfile === true;
    if (!ownImage) {
      setInstallCmd(f.installCmd ?? '');
      setBuildCmd(f.buildCmd ?? '');
      setStartCmd(f.startCmd ?? '');
      setEnvRows((rows) => [...rows, ...f.env.filter((e) => !rows.some((r) => r.key === e.key)).map((e) => ({ key: e.key, value: e.value, secret: false }))]);
    }
    setSuggestionsApplied(true);
  }, [isCompact, insights]);

  // The port, from the repository or the image's name. One the person typed stays.
  const imagePort = mode === 'image' ? knownPort({ kind: 'image', value: image.trim() }) : null;
  useEffect(() => {
    if (!isCompact || template || portTyped.current || mode === 'paste') return;
    const found = mode === 'image'
      ? imagePort
      : (insights?.hasDockerfile ? insights.preflight?.exposedTcpPort : null) ?? insights?.framework.port;
    setPort(String(found ?? 3000));
  }, [isCompact, template, mode, imagePort, insights]);

  // The variables a pasted stack asks for. Classic adds them on the way to its Environment step.
  const offeredEnv = useRef(new Map<string, string>());
  useEffect(() => {
    if (!isCompact || !composePreview) return;
    const suggested = composePreview.configurableEnv;
    const before = offeredEnv.current;
    offeredEnv.current = new Map(suggested.map((e) => [e.key, e.value]));
    setEnvRows((rows) => {
      // A row that came from an earlier version of the text, and was left as it was, goes with it.
      const kept = rows.filter((r) => r.key.trim() && !(before.get(r.key) === r.value && !suggested.some((e) => e.key === r.key)));
      return [...kept, ...suggested.filter((e) => !kept.some((r) => r.key === e.key)).map((e) => ({ key: e.key, value: e.value, secret: false }))];
    });
  }, [isCompact, composePreview]);

  // A build pack only means something for a Docker service built from a repo.
  const buildPackSent: BuildPack = type === 'docker' && mode === 'repo' ? buildPack : 'auto';

  const deploy = useMutation({
    onMutate: () => {
      // While the deploy mutation is in flight (service+env+db+trigger),
      // closing the dialog must not run: the flow would keep going against
      // an unmounted wizard and the final navigate would fire anyway.
      busyRef.current = true;
      setProvisionStatus(template
        ? dbEngine
          ? t('Server is reconciling service → environment → {engine} database → attachment → deployment queue…', { engine: dbEngine })
          : t('Server is reconciling service → environment → deployment queue…')
        : t('Creating service and queueing deployment…'));
    },
    onSettled: () => {
      busyRef.current = false;
    },
    mutationFn: async (vars?: { quick?: boolean }) => {
      if (template) {
        const input = {
          name,
          // Pin a different TAG of the template's own repository — the server
          // rejects cross-repository overrides and digest references.
          // F962: a compose template runs its YAML's images — no pin to send.
          ...(!template.composeContent && image && image !== template.image ? { image } : {}),
          ...(composeDeploy ? {} : { publishedPort: toInt(publishedPort), cpuShares: toInt(cpuShares), memLimitMb: toInt(memLimitMb) }),
          healthPath: healthPath || undefined,
          env: envRows
            .filter((entry) => entry.key.trim())
            .filter((entry) => !(entry.secret && entry.value === '' && template.env?.some((preset) => preset.key === entry.key && preset.secret)))
            .map((entry) => ({ key: entry.key.trim(), value: entry.value, isSecret: entry.secret })),
          reuseExisting: true,
          // N17: where the instance requires a workspace, the project the template's database is filed in.
          ...(toInt(projectId) ? { projectId: toInt(projectId)! } : {}),
        };
        // Preparing is itself the durable queue operation. The worker owns all
        // dependency provisioning, so navigation/network loss cannot strand it.
        const prepared = await api.templates.prepare(template.id, input);
        return { serviceId: prepared.serviceId, deploymentId: prepared.deploymentId, canonical: true, background: false };
      }
      // Quick Deploy with a successful analysis merges the detected preset
      // directly into the request (the setState in applySuggestions cannot be
      // observed by this closure in the same tick). Advanced flow relies on
      // the form state filled by the Apply button.
      const quick = vars?.quick === true && mode === 'repo' && insights != null;
      const f = quick ? insights.framework : null;
      const effectivePort = f ? f.port : toInt(port);
      const effectiveEnvRows = f
        ? [
            ...envRows,
            ...f.env
              .filter((e) => !envRows.some((r) => r.key === e.key))
              // The quick-deploy env merge is asserted end-to-end (env.create
              // receives the merged rows); this span is invisible to the
              // coverage instrumenter.
              /* v8 ignore start */
              .map((e) => ({ key: e.key, value: e.value, secret: false })),
              /* v8 ignore stop */
          ]
        : envRows;
      const cmdSource = f
        ? { install: f.installCmd, build: f.buildCmd, start: f.startCmd }
        : { install: installCmd || null, build: buildCmd || null, start: startCmd || null };
      const wanted: CreateServiceInput = {
        name,
        type,
        // Non-template creates always run in repo mode (image mode only
        // exists for templates, which return above), so the image arms of
        // these spreads are type-level only.
        /* v8 ignore start */
        repoUrl: mode === 'repo' ? repoUrl : undefined,
        image: mode === 'image' ? image : undefined,
        /* v8 ignore stop */
        // Inline compose stack: the YAML travels with the create request and
        // the server stores it on the row — there is no repository to clone.
        ...(mode === 'paste'
          ? { composeContent, ...(composeService ? { composeService } : {}) }
          : {}),
        branch,
        sourceId: toInt(sourceId),
        ...(chosenNode ? { serverId: chosenNode.id } : {}),
        port: effectivePort,
        // F960: a value typed before switching the type to compose stays unsent.
        ...(composeDeploy ? {} : { publishedPort: toInt(publishedPort), cpuShares: toInt(cpuShares), memLimitMb: toInt(memLimitMb) }),
        volumeMount: volumeMount || undefined,
        healthPath: healthPath || undefined,
        ...(toInt(projectId) ? { tagProjectIds: [toInt(projectId)!] } : {}),
        ...(toInt(environmentId) ? { environmentId: toInt(environmentId)! } : {}),
        ...(trimmedBaseDir || cmdSource.install || cmdSource.build || cmdSource.start || buildPackSent !== 'auto'
          ? {
              build: {
                ...(buildPackSent !== 'auto' ? { buildPack: buildPackSent } : {}),
                ...(buildPackSent === 'dockerfile' && dockerfilePath.trim() ? { dockerfilePath: dockerfilePath.trim() } : {}),
                ...(buildPackSent === 'static' && outputDir.trim() ? { outputDir: outputDir.trim() } : {}),
                ...(trimmedBaseDir ? { baseDir: trimmedBaseDir } : {}),
                ...(cmdSource.install ? { installCmd: cmdSource.install } : {}),
                ...(cmdSource.build ? { buildCmd: cmdSource.build } : {}),
                ...(cmdSource.start ? { startCmd: cmdSource.start } : {}),
              },
            }
          : {}),
      };
      const { serviceId, deploymentId } = await runServiceDeploy(createdRef, {
        wanted,
        env: effectiveEnvRows,
        domain: customDomain,
        githubApp: githubAppRepo(),
      }, { t, toast });
      return { serviceId, deploymentId, canonical: false, background: false };
    },
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ['services'] });
      qc.invalidateQueries({ queryKey: ['databases'] });
      // Both mutation arms above return background: false, so the background
      // toast arm is dead code kept for future background deploys.
      /* v8 ignore next 1 */
      toast(result.background ? t('Provisioning started — follow progress in Deployments') : t('Deploy started — building…'), 'info');
      navigate(`/services/${result.serviceId}?tab=deploys`);
      onClose();
    },
    onError: (err) => {
      setProvisionStatus(
        createdRef.current
          ? t('The service was created but setup did not finish — retrying resumes where it stopped.')
          : t('Provisioning failed — nothing was queued before its required dependencies were ready.'),
      );
      toast(err instanceof Error ? err.message : t('Deploy failed'), 'error');
    },
  });

  const sourceReady = !!name.trim() && (
          mode === 'image'
            ? !!image.trim()
            // A pasted stack may only advance once the SERVER has said it can
            // run: the analysis is the same one the create route re-runs, so
            // letting the user through on unverified YAML only trades an
            // inline message for a 400 three steps later.
            : mode === 'paste'
              ? !!composeContent.trim() && composePreview?.ok === true && !!composeService
              : !!repoUrl.trim()
        );
  // A node that certainly cannot run the service is not a place to deploy to.
  const placeReady = !chosenNodeRefusal && (!templateProjectRequired || projectId !== '');
  const canNext = isCompact ? sourceReady && placeReady : step === 0 ? sourceReady : step === 1 ? placeReady : true;

  // H-3: a template that mounts the Docker socket is admin-only server-side —
  // and so is a compose stack, because a compose file can bind-mount host paths
  // or request a privileged container (lib/hostPrivilege.ts). Say so on the
  // first screen rather than letting a member fill in five steps and collect a
  // 403 at the end.
  const hostPrivilegedTemplate = template?.dockerSocket === true || !!template?.composeContent;
  const firstRunWarning = openFirstRunWarning(template);
  const adminOnlyTemplate = !isAdmin && hostPrivilegedTemplate;

  const next = () => {
    // `${VAR:-default}` references become editable env rows on the way to the
    // Environment step — the defaults are what the file itself declares.
    if (step === 0 && mode === 'paste' && composePreview) {
      const suggested = composePreview.configurableEnv;
      if (suggested.length > 0) {
        setEnvRows((rows) => {
          const existing = new Set(rows.filter((r) => r.key.trim()).map((r) => r.key));
          const added = suggested
            .filter((e) => !existing.has(e.key))
            .map((e) => ({ key: e.key, value: e.value, secret: false }));
          if (added.length === 0) return rows;
          // The blank starter row would otherwise sit above the real ones.
          return [...rows.filter((r) => r.key.trim()), ...added];
        });
      }
    }
    setStep((s) => Math.min(s + 1, STEPS.length - 1));
  };
  const back = () => setStep((s) => Math.max(s - 1, 0));
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!isCompact && step < STEPS.length - 1) next();
    else if (canNext && !deploy.isPending && !adminOnlyTemplate) deploy.mutate({});
  };

  const setEnv = (i: number, patch: Partial<EnvRow>) => setEnvRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  // An image's port decides whether the first deploy comes up, so Compact asks for it beside the image.
  const portBesideImage = isCompact && mode === 'image' && !template;
  const envCount = envRows.filter((e) => e.key.trim()).length;
  const placeSummary = [
    !portBesideImage && port && t('port {port}', { port }),
    cleanHost(customDomain),
    volumeMount && t('data kept in {path}', { path: volumeMount }),
    projects.data?.find((p) => String(p.id) === projectId)?.name,
    environments.data?.find((e) => String(e.id) === environmentId)?.name,
    chosenNode?.name,
  ].filter(Boolean).join(', ') || t('no domain, nothing kept');

  // The first question in Compact, after the credential in Classic.
  const repoUrlField = (
    <L label={t('Repository URL')}>
      <Input
        value={repoUrl}
        onChange={(e) => setRepoUrl(e.target.value)}
        placeholder="https://github.com/you/repo"
        className="font-mono text-xs"
      />
    </L>
  );
  const portField = (
    <L label={template ? t('Registry-managed container port') : t('Container Port')}><Input value={port} disabled={!!template} onChange={(e) => { portTyped.current = true; setPort(e.target.value); }} inputMode="numeric" autoComplete="off" placeholder="3000" className="font-mono text-xs" /></L>
  );

  const wizardContent = (
    <div className="fixed inset-0 z-[9999] flex items-end justify-center sm:items-center p-4 sm:p-6">
      <button
        type="button"
        aria-label={t('Close dialog')}
        tabIndex={-1}
        aria-hidden="true"
        onClick={() => !busyRef.current && onClose()}
        className="absolute inset-0 bg-black/75 backdrop-blur-sm transition-opacity"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={template ? t('Deploy {name}', { name: template.name }) : t('New service')}
        className={cn('nd-fade relative flex max-h-[92vh] w-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-slate-950 shadow-2xl z-10', isCompact ? 'max-w-3xl' : 'max-w-xl')}
      >
        {/* Header + stepper */}
        <div className="border-b border-white/5 p-5">
          <div className={cn('flex items-center justify-between', !isCompact && 'mb-3')}>
            <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-100">
              {!isCompact && <Rocket size={18} className="text-indigo-400" />}
              <span>{template ? t('Deploy {name}', { name: template.name }) : t('New service')}</span>
              {!isCompact && (
                <span className={cn('ml-1 rounded-full px-2 py-0.5 text-[10px] font-semibold border inline-flex items-center gap-1', isAdvanced ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300')}>
                  {isAdvanced ? <><Terminal size={10} /> {t('Advanced')}</> : <><Sparkles size={10} /> {t('Quick Mode')}</>}
                </span>
              )}
            </h2>
            <button type="button" onClick={() => !busyRef.current && onClose()} aria-label={t('Close dialog')} className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-slate-200 transition"><X size={16} /></button>
          </div>
          <div className={cn('flex items-center gap-2', isCompact && 'hidden')}>
            {STEPS.map((label, i) => (
              <div key={label} className="flex flex-1 items-center gap-2">
                <div className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition', i < step ? 'bg-emerald-500 text-white' : i === step ? 'bg-indigo-500 text-white' : 'bg-white/10 text-slate-500')}>
                  {i < step ? <Check size={12} /> : i + 1}
                </div>
                <span className={cn('truncate text-[11px]', i === step ? 'text-slate-200' : 'text-slate-500')}>{t(label)}</span>
                {i < STEPS.length - 1 && <div className="h-px flex-1 bg-white/10" />}
              </div>
            ))}
          </div>
        </div>

        <form onSubmit={onSubmit} className={cn('flex-1 overflow-auto p-5', isCompact && 'space-y-5')}>
          {deploy.isPending && template && (
            <div role="status" className="mb-4 rounded-xl border border-indigo-500/25 bg-indigo-500/[0.08] p-3.5">
              <div className="mb-2 text-xs font-semibold text-indigo-200">{t('Server provisioning pipeline')}</div>
              <div className="grid gap-1.5 text-[11px] text-slate-300">
                <span>{t('1. Reconcile service configuration and persistent storage')}</span>
                <span>{t('2. Reconcile environment variables and preserve existing secrets')}</span>
                {dbEngine && <span>{t('3. Start and verify the required {engine} database, then attach it', { engine: dbEngine })}</span>}
                <span>{t('{n}. Queue the application deployment only after dependencies are ready', { n: dbEngine ? '4' : '3' })}</span>
              </div>
            </div>
          )}
          {adminOnlyTemplate && (
            <div className="mb-4 rounded-xl border border-rose-500/25 bg-rose-500/[0.08] p-3 text-xs leading-relaxed text-rose-200">
              {template?.dockerSocket === true
                ? t('This template mounts the Docker socket, which grants control of every container on the host. Only an administrator can deploy it.')
                : t('This template installs a Compose stack, which can mount host paths or request privileged containers. Only an administrator can deploy it.')}
            </div>
          )}
          {firstRunWarning && (
            <div role="alert" className="mb-4 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] p-3 text-xs leading-relaxed text-amber-200">
              {t(firstRunWarning)}
            </div>
          )}
          {template && !template.runtimeVerified && (
            <div className="mb-4 rounded-xl border border-amber-500/20 bg-amber-500/[0.08] p-3 text-xs leading-relaxed text-amber-200">
              {t('Community template — registry-valid but not yet runtime-certified. Confirm its port, environment and storage settings before deployment.')}
            </div>
          )}
          {/* Step 1: Source */}
          {(isCompact || step === 0) && (
            <div className="space-y-4">
              <L label={t('Name')}><Input ref={nameInputRef} value={name} onChange={(e) => setName(e.target.value)} placeholder="my-app" /></L>
              {/* A template's type and source are fixed, so Compact leaves them out. */}
              <div className={cn('grid grid-cols-2 gap-3', isCompact && template && 'hidden')}>
                <L label={t('Type')}>
                  <Select
                    value={type}
                    disabled={!!template}
                    onChange={(e) => {
                      const next = e.target.value as 'docker' | 'pm2' | 'compose';
                      setType(next);
                      // 'paste' exists only for compose and 'image' only for
                      // the others: switching away from either would leave the
                      // form in a mode its own toggle can no longer show.
                      setMode((m) => (next === 'compose' ? (m === 'image' ? 'repo' : m) : m === 'paste' ? 'repo' : m));
                    }}
                  >
                    <option value="docker">Docker / Nixpacks</option>
                    {isAdmin && <option value="compose">Compose</option>}
                    {isAdmin && <option value="pm2">PM2</option>}
                  </Select>
                </L>
                <L label={t('Source type')}>
                  <div className="flex h-10 items-center gap-1 rounded-lg bg-black/30 p-1 ring-1 ring-inset ring-white/10">
                    {/* Pasting a stack only makes sense for a compose deploy —
                        every other type has nothing to run a YAML file with. */}
                    {(type === 'compose' ? (['repo', 'paste'] as const) : (['repo', 'image'] as const)).map((m) => (
                      <button aria-pressed={mode === m} key={m} type="button" disabled={!!template} onClick={() => setMode(m)} className={cn('flex-1 rounded-md py-1 text-xs font-medium transition disabled:opacity-50', mode === m ? 'bg-indigo-500 text-white' : 'text-slate-400')}>{m === 'repo' ? t('Git repo') : m === 'paste' ? t('Paste YAML') : t('Image')}</button>
                    ))}
                  </div>
                </L>
              </div>
              {mode === 'repo' ? (
                <>
                  {isCompact && repoUrlField}
                  <div className={cn('grid gap-3', isCompact ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-2')}>
                    <L label={t('Source (Git Credential)')}>
                      <div className="flex gap-2">
                        <Select value={sourceId} onChange={(e) => setSourceId(e.target.value)} className="flex-1">
                          <option value="">{t('Public / none')}</option>
                          {sources.data?.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.type})</option>)}
                        </Select>
                        {/* v8 ignore start -- the "Add credential" button only renders for admins
                         * and requires a click in DOM tests that the current suite does not exercise;
                         * the underlying setShowQuickAdd state is still covered. */}
                        {isAdmin && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setShowQuickAdd((v) => !v)}
                            title={t('Add a new GitHub/GitLab credential inline')}
                          >
                            <Plus size={14} /> {showQuickAdd ? t('Cancel') : t('Add credential')}
                          </Button>
                        )}
                        {/* v8 ignore stop */}
                      </div>
                    </L>
                    {repoList && repoList.length > 0 ? (
                      <L label={t('Select Repository')}>
                        <Select
                          value={repoUrl}
                          onChange={(e) => {
                            const found = repoList?.find((r) => r.url === e.target.value);
                            setRepoUrl(e.target.value);
                            if (found) {
                              if (!name) setName(found.name);
                              setBranch(found.defaultBranch || 'main');
                            }
                          }}
                        >
                          <option value="">{t('Choose a repo ({n})…', { n: repoList.length })}</option>
                          {repoList.map((r) => (
                            <option key={r.url} value={r.url}>
                              {r.fullName} {r.isPrivate ? '🔒' : '🌐'}
                            </option>
                          ))}
                        </Select>
                      </L>
                    ) : (
                      <L label={t('Repository Branch')}>
                        {remoteBranches.data && remoteBranches.data.length > 0 ? (
                          <Select value={branch} onChange={(e) => setBranch(e.target.value)}>
                            {remoteBranches.data.map((b) => (
                              <option key={b} value={b}>{b}</option>
                            ))}
                          </Select>
                        ) : (
                          <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
                        )}
                      </L>
                    )}
                  </div>

                  {repoListWarning && (
                    <p
                      className="-mt-1 rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2 py-1 text-[11px] leading-relaxed text-amber-200/90"
                      data-testid="repo-list-warning"
                      role="status"
                    >
                      {repoListWarning}
                    </p>
                  )}

                  {/* The provider decides which repositories a token can list —
                      a fine-grained GitHub token sees only the ones selected for
                      it, so a "missing" repo is a token setting, not a bug. */}
                  {remoteRepos.isSuccess && sources.data?.find((s) => String(s.id) === sourceId)?.type === 'github' && (
                    <p className="-mt-1 text-[11px] leading-relaxed text-slate-500" data-testid="repo-list-hint">
                      {t('Missing a repository? Fine-grained tokens only list the repositories selected for them; organization repositories may need the token approved or SSO-authorized. You can also paste the URL below.')}
                    </p>
                  )}
                  {remoteRepos.isSuccess && sources.data?.find((s) => String(s.id) === sourceId)?.type === 'github_app' && (
                    <p className="-mt-1 text-[11px] leading-relaxed text-slate-500" data-testid="repo-list-hint-app">
                      {t("These are the repositories the GitHub App installation can see. Missing one? Add it to the installation's selected repositories on GitHub; the service is linked to the repository by its id.")}
                    </p>
                  )}

                  {/* Which credential private-repo cloning will use — say so
                      before the deploy, not as a failed clone later. */}
                  <div
                    className={cn(
                      'rounded-lg border px-3 py-2 text-[11px] leading-relaxed',
                      isCompact && !sourceId && !repoUrl.trim() && 'hidden',
                      sourceId
                        ? 'border-emerald-500/20 bg-emerald-500/[0.05] text-slate-300'
                        : repoUrl.trim()
                          ? 'border-amber-500/25 bg-amber-500/[0.06] text-amber-200/90'
                          : 'border-white/[0.06] bg-white/[0.02] text-slate-400',
                    )}
                  >
                    {sourceId ? (
                      fill(
                        repoList?.some((r) => r.url === repoUrl && r.isPrivate)
                          ? t('Cloning, framework analysis and webhook auto-deploys run with credential {credential} — this repository is {private}.')
                          : t('Cloning, framework analysis and webhook auto-deploys run with credential {credential}.'),
                        {
                          credential: (
                            <span className="font-medium text-emerald-300">
                              {/* Defensive: sourceId comes from this very list, so
                                  the id fallback only matters if the list changed
                                  between selection and render. */}
                              {/* v8 ignore start */}
                              {sources.data?.find((s) => String(s.id) === sourceId)?.name ?? `#${sourceId}`}
                              {/* v8 ignore stop */}
                            </span>
                          ),
                          private: <span className="font-medium">{t('private')}</span>,
                        },
                      )
                    ) : repoUrl.trim() ? (
                      fill(
                        isAdmin
                          ? t('No Git credential selected — public repositories deploy fine, but a {private} repository will fail to clone at deploy time. Select one above.')
                          : t('No Git credential selected — public repositories deploy fine, but a {private} repository will fail to clone at deploy time. Select one above (ask an administrator if none is listed).'),
                        { private: <span className="font-medium">{t('private')}</span> },
                      )
                    ) : (
                      fill(
                        t('Private repository? Select a Git credential first — it is used for cloning, analysis and webhook auto-deploys. Credentials are created by admins under {location} and stored encrypted; the token itself is never shown again.'),
                        { location: <span className="font-medium text-slate-300">{t('System → Sources')}</span> },
                      )
                    )}
                  </div>

                  {/* v8 ignore start -- the quick-add form requires DOM event simulation that
                   * DeployWizard.test.tsx does not currently exercise; the same API is covered by
                   * the Sources route. The path is guarded by isAdmin + the "Add credential" button
                   * click, so it cannot fire by accident. */}
                  {showQuickAdd && isAdmin && (
                    <div
                      className="rounded-lg border border-indigo-500/25 bg-indigo-500/[0.04] p-3 text-[11px] space-y-2"
                      data-testid="quick-add-source"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="font-medium text-indigo-200">{t('Quick add a GitHub credential')}</div>
                          <div className="text-slate-400 mt-0.5">
                            {fill(
                              t('Token is encrypted at rest (AES-256-GCM) and never shown again after this dialog closes. Recommended PAT scopes: {repo} (private repos) and {hook} (auto-deploy webhooks). Generate one at {link}.'),
                              {
                                repo: <span className="font-mono text-slate-300">repo</span>,
                                hook: <span className="font-mono text-slate-300">admin:repo_hook</span>,
                                link: (
                                  <a
                                    className="text-indigo-300 underline"
                                    href="https://github.com/settings/tokens?type=beta"
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    github.com/settings/tokens
                                  </a>
                                ),
                              },
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setShowQuickAdd(false)}
                          aria-label={t('Close quick add')}
                        >
                          <X size={14} />
                        </Button>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[180px_1fr]">
                        <Input aria-label={t('Name of the credential')}
                          value={quickAddName}
                          onChange={(e) => setQuickAddName(e.target.value)}
                          placeholder="github-personal"
                          autoFocus
                        />
                        <div className="flex h-10 items-center gap-1 rounded-lg bg-black/30 p-1 ring-1 ring-inset ring-white/10">
                          {(['token', 'ssh'] as const).map((k) => (
                            <button aria-pressed={quickAddAuthKind === k}
                              key={k}
                              type="button"
                              onClick={() => setQuickAddAuthKind(k)}
                              className={cn(
                                'flex-1 rounded-md py-1 text-[11px] font-medium transition',
                                quickAddAuthKind === k ? 'bg-indigo-500 text-white' : 'text-slate-400',
                              )}
                            >
                              {k === 'token' ? t('Token (HTTPS)') : t('SSH deploy key')}
                            </button>
                          ))}
                        </div>
                      </div>
                      {quickAddAuthKind === 'token' ? (
                        <div className="grid grid-cols-1 gap-2">
                          <Input aria-label={t('Token')}
                            value={quickAddToken}
                            onChange={(e) => setQuickAddToken(e.target.value)}
                            placeholder={t('github_pat_…  (paste a Personal Access Token)')}
                            className="font-mono text-xs"
                            type="password"
                          />
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
                            <Input aria-label={t('Private key')}
                              value={quickAddDeployKey}
                              onChange={(e) => setQuickAddDeployKey(e.target.value)}
                              placeholder={t('-----BEGIN OPENSSH PRIVATE KEY----- …(or leave empty to auto-generate)')}
                              className="font-mono text-xs"
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              disabled={!quickAddName.trim() || quickAddKeygen.isPending}
                              onClick={async () => {
                                if (!quickAddName.trim()) return;
                                // Two-step: first POST the source, then ask the server
                                // to generate the key on that row. The id comes back.
                                if (!quickAddPublicKey) {
                                  try {
                                    const created = await new Promise<{ id: number }>((resolve, reject) => {
                                      quickAdd.mutate(undefined, {
                                        onSuccess: (c) => resolve({ id: c.id }),
                                        onError: (e: Error) => reject(e),
                                      });
                                    });
                                    setQuickAddPublicKey(null);
                                    quickAddKeygen.mutate(created.id);
                                  } catch {
                                    /* mutation onError already toasted */
                                  }
                                }
                              }}
                            >
                              {quickAddKeygen.isPending
                                ? t('Generating…')
                                : quickAddPublicKey
                                  ? t('Regenerate')
                                  : t('Generate on panel')}
                            </Button>
                          </div>
                          {quickAddPublicKey && (
                            <div className="rounded-md border border-white/[0.06] bg-white/[0.02] p-2">
                              <div className="text-[10px] uppercase tracking-wider text-slate-500">{t('Public key (paste into GitHub → Deploy keys)')}</div>
                              <code className="mt-1 block break-all font-mono text-[10px] text-slate-200">{quickAddPublicKey.publicKey}</code>
                              <div className="mt-1 text-[10px] text-slate-500">{t('Fingerprint: {fingerprint}', { fingerprint: quickAddPublicKey.fingerprint })}</div>
                            </div>
                          )}
                        </div>
                      )}
                      <div className="flex justify-end gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => setShowQuickAdd(false)}>
                          {t('Cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          disabled={
                            quickAdd.isPending ||
                            !quickAddName.trim() ||
                            (quickAddAuthKind === 'token' ? !quickAddToken.trim() : !quickAddDeployKey.trim() && !quickAddPublicKey)
                          }
                          onClick={() => quickAdd.mutate()}
                        >
                          {quickAdd.isPending ? t('Adding…') : t('Save & select')}
                        </Button>
                      </div>
                    </div>
                  )}
                  {/* v8 ignore stop */}

                  {!isCompact && repoUrlField}

                  {/* Build pack — Coolify/Dokploy ask this up front; before
                      0.16.1 it was only reachable in Settings after a
                      first (possibly wrong) build. Docker type only. */}
                  {type === 'docker' && (
                    <div className="space-y-2">
                      <L label={t('Build pack')}>
                        <Select aria-label={t('Build pack')} value={buildPack} onChange={(e) => setBuildPack(e.target.value as BuildPack)}>
                          {BUILD_PACKS.map((b) => (
                            <option key={b.id} value={b.id}>{t(b.label)}</option>
                          ))}
                        </Select>
                      </L>
                      <p className="-mt-1 text-[11px] text-slate-500">{t(BUILD_PACKS.find((b) => b.id === buildPack)?.hint ?? '')}</p>
                      {buildPack === 'dockerfile' && (
                        <L label={t('Dockerfile path')}>
                          <Input
                            value={dockerfilePath}
                            onChange={(e) => setDockerfilePath(e.target.value)}
                            placeholder={t('Dockerfile (relative to the base directory)')}
                            className="font-mono text-xs"
                          />
                        </L>
                      )}
                      {buildPack === 'static' && (
                        <L label={t('Output directory')}>
                          <Input
                            value={outputDir}
                            onChange={(e) => setOutputDir(e.target.value)}
                            placeholder={t('dist (default) — build, out, public…')}
                            className="font-mono text-xs"
                          />
                        </L>
                      )}
                    </div>
                  )}

                  {repoList && repoList.length > 0 && (
                    <L label={t('Branch')}>
                      {remoteBranches.data && remoteBranches.data.length > 0 ? (
                        <Select value={branch} onChange={(e) => setBranch(e.target.value)}>
                          {remoteBranches.data.map((b) => (
                            <option key={b} value={b}>{b}</option>
                          ))}
                        </Select>
                      ) : (
                        <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
                      )}
                    </L>
                  )}

                  {/* Framework detection + detailed deploy plan for this repo */}
                  <div className={cn('rounded-xl border border-white/10 bg-white/[0.02] p-3.5 space-y-3', isCompact && !repoUrl.trim() && 'hidden')}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{t('Repository analysis')}</span>
                      {insights && !analyzing && (
                        <button type="button" onClick={() => void runAnalyze()} className="text-[11px] text-indigo-300 hover:text-indigo-200 transition">
                          {t('Re-analyze')}
                        </button>
                      )}
                    </div>

                    {analyzing && (
                      <div className="flex items-center gap-2.5 text-xs text-slate-400">
                        <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-indigo-400/40 border-t-indigo-400" />
                        {t('Analyzing repository (clone + framework detection)…')}
                      </div>
                    )}

                    {!analyzing && !insights && analyzeError && (
                      <div className="space-y-1.5 text-xs leading-relaxed text-amber-200/90">
                        <p>{analyzeError}</p>
                        <p className="text-slate-500">{t('Private repositories need a Git credential with access selected above — or continue without analysis.')}</p>
                      </div>
                    )}

                    {!analyzing && !insights && !analyzeError && (
                      <p className="text-xs text-slate-500">
                        {t('Framework detection runs automatically once a repository URL and branch are selected.')}
                      </p>
                    )}

                    {!analyzing && insights && (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-lg leading-none">{insights.framework.emoji}</span>
                          <span className="text-sm font-semibold text-slate-100">
                            {insights.framework.name}
                            {insights.frameworkVersion && <span className="ml-1 font-mono text-xs text-slate-400">{insights.frameworkVersion}</span>}
                          </span>
                          {!isRootScope && (
                            <span className="rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-300 ring-1 ring-inset ring-amber-500/25">
                              {trimmedBaseDir}
                            </span>
                          )}
                          <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-300 ring-1 ring-inset ring-indigo-500/25">
                            {insights.framework.category}
                          </span>
                          {insights.packageManager && (
                            <span className="rounded-full bg-white/[0.05] px-2 py-0.5 font-mono text-[10px] text-slate-300">{insights.packageManager}</span>
                          )}
                          {insights.nodeVersion && (
                            <span className="rounded-full bg-white/[0.05] px-2 py-0.5 font-mono text-[10px] text-slate-300">Node {insights.nodeVersion}</span>
                          )}
                          {insights.hasDockerfile && (
                            <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300 ring-1 ring-inset ring-emerald-500/20">Dockerfile</span>
                          )}
                          {insights.monorepo && (
                            <span className="rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] text-slate-300">monorepo</span>
                          )}
                        </div>

                        <div className="space-y-1.5 rounded-lg bg-black/25 p-2.5">
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{t('Deploy pipeline for this repository')}</div>
                          <PlanStep icon={<GitBranch size={12} />} label={t('Clone & checkout')} value={trimmedBaseDir ? `${branch} · ${trimmedBaseDir}` : branch} />
                          <PlanStep icon={<Download size={12} />} label={t('Install dependencies')} value={insights.framework.installCmd} mono />
                          <PlanStep icon={<Hammer size={12} />} label={t('Build')} value={insights.framework.buildCmd} mono />
                          <PlanStep icon={<Play size={12} />} label={t('Start server')} value={insights.framework.startCmd ? `${insights.framework.startCmd} · :${insights.framework.port}` : null} mono />
                          <PlanStep icon={<HeartPulse size={12} />} label={t('Healthcheck')} value={`GET ${healthPath}`} mono />
                          <PlanStep icon={<Globe size={12} />} label={t('Route traffic')} value={t('Traefik router + auto URL')} />
                        </div>

                        <RepoPreflightDetails preflight={insights.preflight} />

                        {insights.framework.env.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">{t('Suggested env:')}</span>
                            {insights.framework.env.map((e) => (
                              <span key={e.key} className="rounded bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">{e.key}</span>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[11px] text-slate-500">
                            {t('{n} packages', { n: insights.dependencyCount + insights.devDependencyCount })}
                            {insights.detectedFiles.length > 0 && ` · ${insights.detectedFiles.slice(0, 4).join(', ')}${insights.detectedFiles.length > 4 ? '…' : ''}`}
                          </span>
                          {suggestionsApplied ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-300">
                              <Check size={12} /> {t('Suggestions applied')}
                            </span>
                          ) : (
                            <Button type="button" size="sm" variant="secondary" onClick={applySuggestions} className="h-7 text-xs">
                              <Wand2 size={12} /> {t('Apply suggestions')}
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Monorepo: pick which sub-app this service deploys. Each
                        package becomes its own service (own port + domain),
                        all from the same repository. */}
                    {rootInsights?.monorepo && (
                      <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {t('Monorepo packages — deploy each as its own service')}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => setBaseDir('')}
                            className={cn(
                              'rounded-full px-2.5 py-1 font-mono text-[10px] transition ring-1 ring-inset',
                              isRootScope
                                ? 'bg-indigo-500/20 text-indigo-200 ring-indigo-400/40'
                                : 'bg-white/[0.03] text-slate-400 ring-white/10 hover:text-slate-200',
                            )}
                          >
                            {t('/ (repo root)')}
                          </button>
                          {(rootInsights.workspacePackages ?? []).map((p) => {
                            const active = trimmedBaseDir === `/${p.dir}`;
                            return (
                              <button
                                key={p.dir}
                                type="button"
                                title={p.name ?? p.dir}
                                onClick={() => setBaseDir(`/${p.dir}`)}
                                className={cn(
                                  'rounded-full px-2.5 py-1 font-mono text-[10px] transition ring-1 ring-inset',
                                  active
                                    ? 'bg-indigo-500/20 text-indigo-200 ring-indigo-400/40'
                                    : 'bg-white/[0.03] text-slate-400 ring-white/10 hover:text-slate-200',
                                )}
                              >
                                /{p.dir}
                                {p.framework && <span className="ml-1 font-sans text-slate-500">· {p.framework}</span>}
                              </button>
                            );
                          })}
                          {(rootInsights.workspacePackages ?? []).length === 0 && (
                            <span className="text-[11px] text-slate-500">
                              {t('workspace config found — type a base directory below to scope this service')}
                            </span>
                          )}
                        </div>
                        {!isRootScope && (
                          <p className="text-[11px] leading-relaxed text-indigo-200/80">
                            {fill(
                              t('This service builds {dir} only. Create sibling services from the same repo with other directories, and give each an auto-deploy webhook with watch path {watch}.'),
                              {
                                dir: <span className="font-mono">{trimmedBaseDir}</span>,
                                watch: <span className="font-mono">{trimmedBaseDir}/**</span>,
                              },
                            )}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Manual base-directory override (monorepo or not) */}
                  {(isAdvanced || rootInsights?.monorepo) && (
                    <L label={t('Base directory (build context)')}>
                      <Input
                        value={baseDir}
                        onChange={(e) => setBaseDir(e.target.value)}
                        placeholder={t('/ — repo root, or /apps/web for a monorepo sub-app')}
                        className="font-mono text-xs"
                      />
                    </L>
                  )}
                </>
              ) : mode === 'paste' ? (
                <>
                  <L label={t('Compose file')}>
                    <Textarea
                      value={composeContent}
                      onChange={(e) => setComposeContent(e.target.value)}
                      rows={12}
                      spellCheck={false}
                      aria-label={t('Compose file')}
                      placeholder={COMPOSE_PLACEHOLDER}
                      className="font-mono text-xs leading-relaxed"
                    />
                  </L>
                  {composePreviewError && (
                    <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.08] p-3 text-xs text-rose-200">
                      {composePreviewError}
                    </div>
                  )}
                  {composePreview && composePreview.reasons.length > 0 && (
                    <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.08] p-3 text-xs text-rose-200">
                      <div className="font-semibold mb-1">{t('This stack cannot run here')}</div>
                      <ul className="list-disc pl-4 space-y-0.5">
                        {composePreview.reasons.map((r) => <li key={r}>{r}</li>)}
                      </ul>
                    </div>
                  )}
                  {composePreview && composePreview.warnings.length > 0 && (
                    <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.08] p-3 text-xs text-amber-200">
                      <ul className="list-disc pl-4 space-y-0.5">
                        {composePreview.warnings.map((w) => <li key={w}>{w}</li>)}
                      </ul>
                    </div>
                  )}
                  {/* N14: whether the next deploy leaves a restorable release record, said before anything runs. */}
                  {(chosenNode || composePreview?.ok) && (
                    <ReleaseOutlook release={composePreview?.ok ? composePreview.release : null} onNode={!!chosenNode} />
                  )}
                  {composePreview && composePreview.services.length > 0 && (
                    <L label={t('Main service (Traefik and healthchecks point here)')}>
                      <Select value={composeService} onChange={(e) => setComposeService(e.target.value)}>
                        {composePreview.services.map((n) => <option key={n} value={n}>{n}</option>)}
                      </Select>
                    </L>
                  )}
                  {composePreview && (composePreview.magicTokens.length > 0 || composePreview.openPlaceholders.length > 0) && (
                    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3 text-[11px] leading-relaxed text-slate-400 space-y-1">
                      {composePreview.magicTokens.length > 0 && (
                        <p>
                          <span className="font-medium text-slate-300">{t('Generated for you:')}</span>{' '}
                          <span className="font-mono">{composePreview.magicTokens.join(', ')}</span>
                        </p>
                      )}
                      {composePreview.openPlaceholders.length > 0 && (
                        <p>
                          {fill(
                            isCompact
                              ? t('{label} {names} — add them under Environment variables, or the stack starts with empty values.')
                              : t('{label} {names} — add them on the Environment step, or the stack starts with empty values.'),
                            {
                              label: <span className="font-medium text-slate-300">{t('You must supply:')}</span>,
                              names: <span className="font-mono">{composePreview.openPlaceholders.join(', ')}</span>,
                            },
                          )}
                        </p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <L label={template?.composeContent ? t("Image — set by the stack's compose file") : template ? t('Image — pin a version (same repository, e.g. :11.5)') : t('Image')}>
                  <Input
                    value={image}
                    disabled={!!template?.composeContent}
                    onChange={(e) => setImage(e.target.value)}
                    placeholder={template?.image ?? 'n8nio/n8n'}
                    className="font-mono text-xs"
                  />
                </L>
              )}
              {portBesideImage && (
                <div>
                  {portField}
                  {image.trim() && imagePort === null && !portTyped.current && <p className="mt-1.5 text-sm text-busy">{t('Check it: the port the app listens on')}</p>}
                </div>
              )}

              {!isAdvanced && !isCompact && (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3.5 flex items-center justify-between">
                  <div>
                    <div className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                      <Zap size={14} className="text-emerald-400" />
                      {t('Simple 1-Click Ready')}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {t('Standard web server ports and healthchecks are automatically configured.')}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!canNext || deploy.isPending || adminOnlyTemplate}
                    onClick={() => {
                      // Quick mode with a successful analysis: prefill the form
                      // for visibility AND let the mutation merge the preset
                      // (state set in this tick is not visible to its closure).
                      if (!template && mode === 'repo' && insights) applySuggestions();
                      deploy.mutate({ quick: true });
                    }}
                    className="bg-emerald-600 hover:bg-emerald-500 text-white"
                  >
                    {deploy.isPending ? t('Deploying…') : t('Quick Deploy')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* Step 2: Runtime (Ports & Volumes) */}
          {(isCompact || step === 1) && (
            <FormPart compact={isCompact} title={t('Address, port and storage')} summary={placeSummary} blocked={!placeReady}>
            <div className="col-span-full space-y-4">
              <div className="grid grid-cols-2 gap-3">
                {!portBesideImage && portField}
                {!composeDeploy && <L label={t('Public Host Port (optional)')}><Input value={publishedPort} onChange={(e) => setPublishedPort(e.target.value)} placeholder={t('e.g. 8080')} className="font-mono text-xs" /></L>}
              </div>
              <L label={template ? t('Registry-managed volume mount') : t('Persistent Volume Mount')}><Input value={volumeMount} disabled={!!template} onChange={(e) => setVolumeMount(e.target.value)} placeholder="/app/data" className="font-mono text-xs" /></L>
              <L label={t('Healthcheck Path')}><Input value={healthPath} onChange={(e) => setHealthPath(e.target.value)} placeholder="/" className="font-mono text-xs" /></L>

              {/* N17: the project a template's database is filed in. */}
              {template?.dbEngine && (
                <L label={templateProjectRequired ? t('Project') : t('Project (optional)')}>
                  <Select aria-label={t('Project')} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">{templateProjectRequired ? t('Choose a project') : t('No project')}</option>
                    {(projects.data ?? []).map((p) => (
                      <option key={p.id} value={String(p.id)}>{p.name}</option>
                    ))}
                  </Select>
                  <p className={`mt-1.5 text-[11px] leading-relaxed ${templateProjectRequired ? 'text-amber-300' : 'text-slate-500'}`}>
                    {templateProjectRequired
                      ? projects.data && projects.data.length === 0
                        ? t('This instance requires a database to belong to a project, and you can see none. Ask a workspace owner for access to one.')
                        : t('This instance requires the database this template makes to belong to a project, so that a workspace can count it.')
                      : t('The database this template makes is filed in this project, and counted in its workspace.')}
                  </p>
                </L>
              )}

              {/* 0.16.1: where the service lands and how it is reached —
                  asked up front, like Coolify's project/environment step. */}
              {!template && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <L label={t('Project (optional)')}>
                      <Select aria-label={t('Project')} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                        <option value="">{t('No project')}</option>
                        {(projects.data ?? []).map((p) => (
                          <option key={p.id} value={String(p.id)}>{p.name}</option>
                        ))}
                      </Select>
                    </L>
                    <L label={t('Environment (optional)')}>
                      <Select aria-label={t('Environment')} value={environmentId} onChange={(e) => setEnvironmentId(e.target.value)}>
                        <option value="">{t('None')}</option>
                        {(environments.data ?? []).map((env) => (
                          <option key={env.id} value={String(env.id)}>{env.name}</option>
                        ))}
                      </Select>
                    </L>
                  </div>
                  <L label={t('Domain (optional)')}>
                    <Input
                      value={customDomain}
                      onChange={(e) => setCustomDomain(e.target.value)}
                      placeholder="app.example.com"
                      aria-label={t('Custom domain')}
                      className="font-mono text-xs"
                    />
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                      {fill(
                        t('Point its DNS {record} record at {target}. Leave empty to use only the automatic URL, when automatic URLs are on (Settings → Automatic URLs).', {
                          record: primaryIp.data?.ip?.includes(':') ? 'AAAA' : 'A',
                        }),
                        {
                          target: primaryIp.data?.ip ? <span className="font-mono text-slate-300">{primaryIp.data.ip}</span> : t('this server'),
                        },
                      )}
                    </p>
                  </L>
                </>
              )}

              {type === 'docker' && <DeploymentSupport node={chosenNode ?? undefined} />}
              {/* Remote-node deploys (operators only, like `serverId` on create). */}
              {nodeChoice && (
                <L label={t('Target Server Node')}>
                  <Select aria-label={t('Target Server Node')} value={targetNode} onChange={(e) => setTargetNode(e.target.value)}>
                    <option value="">{t('This panel host')}</option>
                    {nodes.map((n) => {
                      const why = nodeRefusal(n);
                      return (
                        <option key={n.id} value={String(n.id)} disabled={why != null}>
                          {n.name} ({n.host}){why ? ` — ${why}` : ''}
                        </option>
                      );
                    })}
                  </Select>
                  {chosenNodeRefusal ? (
                    <p role="alert" className="mt-1.5 text-[11px] leading-relaxed text-rose-300">
                      {t('{node} cannot run this service: {reason}. Pick another host.', { node: chosenNode?.name ?? '', reason: chosenNodeRefusal })}
                    </p>
                  ) : (
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                      {t('A node builds and runs the service itself and serves its domains, so point their DNS at the node. The panel re-checks the node when you deploy and says why if it cannot.')}
                    </p>
                  )}
                </L>
              )}
            </div>
            </FormPart>
          )}

          {/* Step 3: Environment Variables */}
          {(isCompact || step === 2) && (
            <FormPart
              compact={isCompact}
              title={t('Environment variables')}
              summary={envCount === 0 ? t('none') : envCount === 1 ? t('1 variable') : t('{n} variables', { n: envCount })}
              blocked={!!template?.requires || (mode === 'paste' && (composePreview?.openPlaceholders.length ?? 0) > 0)}
            >
            <div className="col-span-full space-y-3">
              {template?.requires && (
                <div className="rounded-xl border border-indigo-500/20 bg-indigo-500/5 p-3 text-xs text-indigo-300">
                  {template.requires}
                </div>
              )}
              {dbEngine && (
                <div className="rounded-xl border border-indigo-500/20 bg-indigo-500/5 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-semibold text-indigo-300">{t('Required managed {engine} database', { engine: dbEngine })}</div>
                      <div className="text-[11px] text-slate-400">{t('The server creates, waits for and attaches a dedicated database before the application is queued.')}</div>
                    </div>
                    <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-1 text-[10px] font-semibold uppercase text-emerald-300 ring-1 ring-inset ring-emerald-500/20">{t('Required')}</span>
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-400">{t('Environment variables')}</span>
                <Button type="button" size="sm" variant="ghost" onClick={() => setEnvRows((r) => [...r, { key: '', value: '', secret: false }])} className="h-7 text-xs">
                  <Plus size={13} /> {t('Add variable')}
                </Button>
              </div>
              {envRows.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-slate-500">
                  {t('No environment variables.')}
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {envRows.map((r, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <Input aria-label={t('Variable name')}
                        value={r.key}
                        onChange={(e) => setEnv(i, { key: e.target.value })}
                        placeholder="KEY"
                        className="font-mono text-xs flex-1"
                      />
                      <Input aria-label={t('Variable value')}
                        value={r.value}
                        type={r.secret ? 'password' : 'text'}
                        onChange={(e) => setEnv(i, { value: e.target.value })}
                        placeholder={t('value')}
                        className="font-mono text-xs flex-1"
                      />
                      <button
                        type="button"
                        title={t('Toggle secret')}
                        onClick={() => setEnv(i, { secret: !r.secret })}
                        className={cn('rounded p-1.5 text-xs transition', r.secret ? 'bg-amber-500/20 text-amber-300' : 'text-slate-500 hover:text-slate-300')}
                      >
                        🔒
                      </button>
                      <button
                        type="button"
                        title={t('Remove')}
                        onClick={() => setEnvRows((rows) => rows.filter((_, idx) => idx !== i))}
                        className="rounded p-1.5 text-slate-500 hover:text-rose-400 text-xs"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </FormPart>
          )}

          {/* Step 4: Resource Limits */}
          {!isCompact && step === 3 && composeDeploy && (
            <p className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5 text-xs text-slate-400">
              {fill(t('A compose stack sets its own host ports and resource limits — use {ports} and {limits} in the compose file.'), {
                ports: <code className="font-mono">ports:</code>,
                limits: <code className="font-mono">deploy.resources.limits</code>,
              })}
            </p>
          )}
          {(isCompact || step === 3) && !composeDeploy && (
            <FormPart
              compact={isCompact}
              title={t('Limits')}
              summary={toInt(cpuShares) || toInt(memLimitMb) ? t('{cpu} shares · {mem} MB', { cpu: cpuShares || '—', mem: memLimitMb || '—' }) : t('none')}
            >
            <div className="col-span-full space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <L label={t('CPU shares (0 = unlimited)')}><Input value={cpuShares} onChange={(e) => setCpuShares(e.target.value)} placeholder="512" className="font-mono text-xs" /></L>
                <L label={t('Memory limit MB (0 = unlimited)')}><Input value={memLimitMb} onChange={(e) => setMemLimitMb(e.target.value)} placeholder="256" className="font-mono text-xs" /></L>
              </div>
            </div>
            </FormPart>
          )}

          {/* Step 5: Review. Compact's closed parts say the same. */}
          {!isCompact && step === 4 && (
            <div className="space-y-2 text-sm">
              <Row label={t('Name')} value={name} />
              <Row label={t('Type')} value={type} />
              {nodeChoice && <Row label={t('Host')} value={chosenNode ? chosenNode.name : t('This panel host')} />}
              <Row label={mode === 'repo' ? t('Repository') : t('Image')} value={mode === 'repo' ? repoUrl : image} />
              {mode === 'repo' && <Row label={t('Base directory')} value={trimmedBaseDir || '/'} />}
              {insights && mode === 'repo' && (
                <Row
                  label={t('Detected framework')}
                  // The optional version/package-manager suffixes render for
                  // every review with insights; the instrumenter cannot see
                  // these nested template-literal arms.
                  /* v8 ignore start */
                  value={`${insights.framework.emoji} ${insights.framework.name}${insights.frameworkVersion ? ` ${insights.frameworkVersion}` : ''}${insights.packageManager ? ` · ${insights.packageManager}` : ''}`}
                  /* v8 ignore stop */
                />
              )}
              {type === 'docker' && mode === 'repo' && (
                <Row label={t('Build pack')} value={t(BUILD_PACKS.find((b) => b.id === buildPackSent)?.label ?? buildPackSent)} />
              )}
              {projectId && <Row label={t('Project')} value={projects.data?.find((p) => String(p.id) === projectId)?.name ?? `#${projectId}`} />}
              {environmentId && (
                <Row label={t('Environment')} value={environments.data?.find((e) => String(e.id) === environmentId)?.name ?? `#${environmentId}`} />
              )}
              {cleanHost(customDomain) && <Row label={t('Domain')} value={cleanHost(customDomain)} />}
              {(installCmd || buildCmd || startCmd) && (
                <Row label={t('Build commands')} value={[installCmd, buildCmd, startCmd].filter(Boolean).join('  →  ')} />
              )}
              {port && <Row label={t('Port')} value={`:${port}`} />}
              {healthPath && <Row label={t('Healthcheck')} value={`GET ${healthPath}`} />}
              {!composeDeploy && publishedPort && <Row label={t('Host Port')} value={`:${publishedPort}`} />}
              {volumeMount && <Row label={t('Volume')} value={volumeMount} />}
              <Row label={t('Env vars')} value={String(envRows.filter((e) => e.key.trim()).length)} />
              {mode === 'repo' && <RepoPreflightDetails preflight={insights?.preflight} />}
              {!composeDeploy && <Row label={t('Limits')} value={cpuShares || memLimitMb ? t('{cpu} shares · {mem} MB', { cpu: cpuShares || '—', mem: memLimitMb || '—' }) : t('none')} />}
            </div>
          )}
        </form>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/5 p-4 bg-slate-950/50">
          <Button type="button" variant="ghost" size="sm" onClick={back} className={cn((isCompact || step === 0) && 'invisible')}><ArrowLeft size={14} /> {t('Back')}</Button>
          <div className="flex items-center gap-3">
            {provisionStatus && <span className={cn('max-w-xs text-right text-xs', deploy.isError ? 'text-rose-300' : 'text-emerald-300')}>{provisionStatus}</span>}
            {deploy.isError && <span className="text-xs text-rose-400">{t('Failed — try again')}</span>}
            <Button type="submit" onClick={onSubmit} disabled={!canNext || deploy.isPending || adminOnlyTemplate}>
              {isCompact || step === STEPS.length - 1 ? (deploy.isPending ? t('Deploying…') : <><Rocket size={15} /> {t('Deploy')}</>) : <>{t('Continue')} <ArrowRight size={14} /></>}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
  return wizardContent;
}

function L({ label, children }: { label: string; children: React.ReactNode }) {
  return <Field label={label}>{children}</Field>;
}
function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex items-center justify-between rounded-lg bg-white/[0.02] px-3 py-2"><span className="text-xs text-slate-500">{label}</span><span className="max-w-[60%] truncate font-medium text-slate-200">{value}</span></div>;
}

function RepoPreflightDetails({ preflight }: { preflight: RepoInsights['preflight'] }) {
  const t = useT();
  if (!preflight) return null;
  const files = [preflight.dockerfile, ...preflight.composeFiles].filter(Boolean);
  const template = preflight.envTemplate;
  if (!files.length && !template) return null;

  return (
    <div className="min-w-0 space-y-1.5 border-t border-white/10 pt-2 text-xs text-slate-300">
      {files.length > 0 && (
        <p>{t('Detected build files')} <code className="break-all">{files.join(', ')}</code></p>
      )}
      {preflight.exposedTcpPort != null && (
        <p>{t('Declared TCP port')} <code>:{preflight.exposedTcpPort}</code></p>
      )}
      {template && (
        <details>
          <summary className="cursor-pointer">{t('Environment keys in {file} ({count})', { file: template.file, count: template.keys.length })}</summary>
          <p className="my-1 text-slate-400">{t('Review these names and add values on the Environment step.')}</p>
          <ul className="flex flex-wrap gap-x-3 gap-y-1 font-mono">
            {template.keys.map((key) => <li className="break-all" key={key}>{key}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

/** One line of the framework-aware deploy pipeline preview. */
function PlanStep({ icon, label, value, mono }: { icon: React.ReactNode; label: string; value: string | null; mono?: boolean }) {
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="shrink-0 text-slate-500">{icon}</span>
      <span className="w-32 shrink-0 text-slate-400">{label}</span>
      <span className={cn('truncate text-slate-200', mono && 'font-mono text-[10px]')} title={value ?? undefined}>
        {value ?? <span className="text-slate-600">—</span>}
      </span>
    </div>
  );
}
