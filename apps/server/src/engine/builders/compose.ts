import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Builder, DeployRuntime } from '../types.js';
import { config } from '../../config.js';
import { capture, run, sleep } from '../../lib/exec.js';
import { repoRelative } from '../../lib/repoPath.js';
import { isTransientRegistryFailure } from '../../lib/dockerPull.js';
import { INLINE_COMPOSE_FILE } from '../../lib/composeWorkspace.js';
import { connectTraefikToComposeNetwork } from '../../lib/serviceBridge.js';
import {
  ComposeReleaseFileTooLarge,
  ComposeReleaseRefused,
  carriedFilesOf,
  composeFileSources,
  composeImageDigests,
  createComposeRelease,
  IMAGE_ID,
  MAX_COMPOSE_RELEASE_FILE_BYTES,
  tarOfCarriedFiles,
  type CarriedFilesOf,
  type ComposeRelease,
} from '../../lib/composeRelease.js';
import { ensureHostFileHelper, HOST_FILE_TIMEOUT_MS, HostFileTooLarge, probeHostFile, readHostFile } from '../../lib/hostFile.js';

const DEPLOY_HEARTBEAT_MS = 20_000;

const isMapping = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Refuse, while the previous revision still serves, a stack whose file secret
 * or config is not a file where the daemon looks. Measured on Docker 29.10.1:
 * `up` succeeds then, mounts an empty folder in the file's place and makes one
 * on the host. Each file is looked at through the daemon (`probeHostFile`):
 * the panel may be in a container with no path of its own to the host. One
 * that could not be looked at is not judged — the deploy goes on as it did,
 * and the log says so. The model is read back with `config --format json`; if
 * that fails the check is skipped the same way. The refusal names the services
 * and the secrets or configs, never a path or a value.
 */
export async function assertComposeFilesAreFiles(stackArgs: string[], opts: { cwd: string; env: Record<string, string> }, log: (line: string) => void): Promise<void> {
  let sources: ReturnType<typeof composeFileSources>;
  try {
    const model: unknown = JSON.parse(await capture('docker', [...stackArgs, 'config', '--format', 'json'], { ...opts, timeoutMs: 120_000 }));
    sources = isMapping(model) ? composeFileSources(model) : [];
  } catch {
    log('warning: the resolved Compose model could not be read back; its file secrets and configs were not checked');
    return;
  }
  if (sources.length === 0) return;
  try {
    await ensureHostFileHelper(log);
  } catch (err) {
    log(`warning: the helper that looks at the files a stack reads is not there (${err instanceof Error ? err.message : err}); they were not checked`);
    return;
  }
  const notFiles: typeof sources = [];
  let unchecked: string | null = null;
  for (const source of sources) {
    try {
      if ((await probeHostFile(source.file)) !== 'file') notFiles.push(source);
    } catch (err) {
      unchecked ??= err instanceof Error ? err.message : String(err);
    }
  }
  if (unchecked !== null) log(`warning: a file the stack reads could not be looked at (${unchecked}); it was not judged`);
  if (notFiles.length === 0) return;
  const said = notFiles.map((s) => `${s.readers.length ? `service ${s.readers.join(', ')}` : 'no service'} reads the ${s.kind === 'secrets' ? 'secret' : 'config'} ${s.name}`);
  throw new Error(
    `Deploy refused before the running stack was touched: ${said.slice(0, 8).join('; ')}${said.length > 8 ? `; and ${said.length - 8} more` : ''}. Each is read from a path that is not a file where the Docker daemon looks: it is missing, a folder was made in its place on an earlier start, or it cannot be read. A stack pasted in the panel has no file next to its Compose file, so the path must be an absolute one on the host.`,
  );
}

/**
 * Put the files a record carries into the containers a restore just made and
 * has not started (`compose up -d --no-start`): one `docker cp -` per service
 * that reads one, an archive at the root of its container. The names come from
 * `compose ps -a`, so a pinned `container_name:` is followed. Nothing is
 * written on the host.
 */
async function putCarriedFiles(stackArgs: string[], carried: CarriedFilesOf[], opts: { cwd: string; env: Record<string, string> }): Promise<number> {
  const listed = await capture('docker', [...stackArgs, 'ps', '-a', '--format', 'json'], { ...opts, timeoutMs: 60_000 });
  const entries: Array<{ Name?: string; Service?: string }> = [];
  for (const line of listed.trim().split('\n').filter(Boolean)) {
    try {
      const whole: unknown = JSON.parse(line);
      if (Array.isArray(whole)) entries.push(...(whole as Array<{ Name?: string; Service?: string }>));
      else if (isMapping(whole)) entries.push(whole as { Name?: string; Service?: string });
    } catch {
      /* a line that is not JSON names no container */
    }
  }
  let put = 0;
  for (const { service, files } of carried) {
    const container = entries.find((entry) => entry.Service === service && entry.Name)?.Name;
    if (!container) throw new Error(`Restore stopped: the container of service ${service} was not made, so its recorded files could not be put into it. Nothing was started.`);
    await run('docker', ['cp', '-', `${container}:/`], { timeoutMs: HOST_FILE_TIMEOUT_MS }, () => undefined, tarOfCarriedFiles(files));
    put += files.length;
  }
  return put;
}

/**
 * Render one .env VALUE for compose's dotenv parser, verified against
 * docker compose v5 (compose-go). Unquoted values are truncated at the
 * first ` #` (inline-comment strip), so a secret like `abc #def` would
 * reach the container as `abc` while the panel stores the full value.
 * Double-quoting fixes that, but double-quoted values then undergo
 * `$VAR` expansion from the panel's own environment (a secret containing
 * `$HOME` would leak host state), so `$` is escaped as `\$`. Escapes
 * verified byte-exact with `docker compose config --format json`:
 * `\\`, `\"`, `\$`, `\n`, `\r`, `\t`.
 */
export function dotenvValue(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, () => '\\$')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`;
}

/**
 * Render one scalar for a COMPOSE FILE body (r470/471). Compose interpolates
 * `$VAR`/`${VAR}` inside EVERY scalar value, quoted or not — a literal `$` in
 * a template-controlled string (a command item, a volume path) would be
 * substituted from whatever environment compose runs under: locally the
 * panel's own env, remotely the service's `.env` carrying its secrets. `$$`
 * is compose's escape for a literal dollar and is not special to YAML.
 * Lives here (not in docker.ts) because docker.ts already imports from this
 * module — the reverse edge would be a cycle. Applied after JSON.stringify so
 * the YAML double-quoted quoting (`"`, `\`, newlines) stays intact.
 */
export function composeScalar(value: string): string {
  return JSON.stringify(value).replace(/\$/g, '$$$$');
}

/**
 * Docker Compose builder for multi-container apps: `config`, `pull` and
 * `build` while the previous revision serves, then `down` + `up -d` (r590).
 * Unlike the docker builder there is NO blue-green — compose replaces the
 * project in place (brief gap, like PM2). Rollback re-checks out the old
 * commit and re-ups. The compose file is `dockerfilePath` from the build
 * config (default docker-compose.yml) — except for an inline stack
 * (`service.composeContent`), which always runs the file the pipeline wrote.
 * `composeService` names the main service for routing/healthchecks.
 */

const PROJECT_PREFIX = 'ndcmp';

function composeProject(slug: string): string {
  return `${PROJECT_PREFIX}-${slug}`;
}

/** The default container name docker compose assigns: <project>-<service>-1. */
function mainContainer(slug: string, composeService: string): string {
  return `${composeProject(slug)}-${composeService}-1`;
}

/**
 * Compose files without an explicit `restart:` policy leave every container
 * unrestartable — they stay dead across daemon restarts and host reboots.
 * Compose `up` offers no policy override, so apply the platform default
 * (unless-stopped, same as the docker builder) to the project's containers
 * after each `up`. `docker update` persists the policy on the container.
 *
 * F561: only services WITHOUT their own policy get the default — a service
 * that declares `restart:` (a one-shot `"no"` migration job, `on-failure`)
 * or `deploy.restart_policy` keeps it; unless-stopped would re-run a job
 * that exited 0 forever. When the resolved config cannot be read, fall back
 * to every container (the previous behaviour).
 *
 * F560: runs while the deploy's .env / override file still exist and with
 * the resolved env — compose re-loads (and interpolates) the project for `ps`.
 */
async function applyBootRestartPolicy(
  stackArgs: string[],
  opts: { cwd: string; env: Record<string, string> },
  log: (line: string) => void,
): Promise<void> {
  try {
    let services: string[] = [];
    try {
      const cfg = JSON.parse(await capture('docker', [...stackArgs, 'config', '--format', 'json'], opts)) as {
        services?: Record<string, { restart?: string; deploy?: { restart_policy?: unknown } } | null>;
      };
      if (cfg?.services && typeof cfg.services === 'object' && !Array.isArray(cfg.services)) {
        const all = Object.entries(cfg.services);
        const defaultable = all.filter(([, def]) => !def?.restart && !def?.deploy?.restart_policy).map(([name]) => name);
        if (defaultable.length === 0) return;
        if (defaultable.length < all.length) services = defaultable;
      }
    } catch {
      /* unreadable config: apply to every container */
    }
    const ids = (await capture('docker', [...stackArgs, 'ps', '-aq', ...services], opts))
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (ids.length === 0) return;
    await run('docker', ['update', '--restart', 'unless-stopped', ...ids], {}, log);
    log(`restart policy unless-stopped applied to ${ids.length} compose container(s)`);
  } catch (err) {
    // Best-effort: the deployment itself is up; only reboot persistence is at
    // risk. The next deploy retries this automatically.
    log(`warning: could not apply boot restart policy: ${err instanceof Error ? err.message : err}`);
  }
}

interface ComposePsEntry {
  Name?: string;
  State?: string;
}

/**
 * `docker compose ps --format json` output varies by CLI version: a JSON
 * array, or one JSON object per line. Accept both; null when unparseable.
 * Exported for the remote compose builder — both must resolve the ACTUAL
 * main container the same way (r464).
 */
export function parseComposePs(out: string): ComposePsEntry | null {
  const text = out.trim();
  if (!text) return null;
  try {
    const whole: unknown = JSON.parse(text);
    if (Array.isArray(whole)) return (whole[0] ?? null) as ComposePsEntry | null;
    if (whole && typeof whole === 'object') return whole as ComposePsEntry;
  } catch {
    /* fall through to line mode */
  }
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line) as ComposePsEntry;
      if (entry && typeof entry === 'object') return entry;
    } catch {
      /* skip non-JSON line */
    }
  }
  return null;
}

// ── G2.4 compose build fingerprints ────────────────────────────────────────

const fingerprintFile = (slug: string) => path.join(config.paths.dataDir, 'compose-build', `${slug}.sha256`);

/** `NINEDEPLOY_COMPOSE_BUILD_SKIP=off` always builds (stacks that want fresh base images each deploy). */
export const composeBuildSkipDisabled = (): boolean =>
  /^(off|false|0|no|disabled)$/i.test((process.env['NINEDEPLOY_COMPOSE_BUILD_SKIP'] ?? '').trim());

/**
 * The build inputs' fingerprint: the commit and the resolved compose model
 * (`docker compose config`: build contexts, Dockerfiles, args and the
 * interpolated environment). Null when no skip is possible: no exact commit,
 * the switch is off, or the model cannot be read.
 */
export async function composeBuildFingerprint(
  stackArgs: string[],
  opts: { cwd: string; env: Record<string, string> },
  commitSha: string,
): Promise<string | null> {
  if (composeBuildSkipDisabled() || !/^[0-9a-f]{40}$/i.test(commitSha)) return null;
  try {
    const model = await capture('docker', [...stackArgs, 'config'], { ...opts, timeoutMs: 120_000 });
    return createHash('sha256').update(`${commitSha}\n${model}`).digest('hex');
  } catch {
    return null;
  }
}

/**
 * G5.1: the local images `up` is about to run, with the compose services of
 * each: the service's `image`, or `<project>-<service>` for a build-only one
 * (Compose's own name for it). Images that are not present are left out and
 * named in `missing`.
 */
export async function composeUpImages(
  stackArgs: string[],
  project: string,
  opts: { cwd: string; env: Record<string, string> },
): Promise<{ images: Array<{ imageId: string; services: string[] }>; missing: string[] }> {
  const model = JSON.parse(await capture('docker', [...stackArgs, 'config', '--format', 'json'], { ...opts, timeoutMs: 120_000 })) as {
    services?: Record<string, { image?: string }>;
  };
  const byImage = new Map<string, Set<string>>();
  const missing: string[] = [];
  for (const [name, svc] of Object.entries(model.services ?? {})) {
    const ref = svc.image || `${project}-${name}`;
    let id = '';
    try {
      id = (await capture('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 30_000 })).trim();
    } catch {
      /* not present */
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) {
      missing.push(name);
      continue;
    }
    byImage.set(id, (byImage.get(id) ?? new Set<string>()).add(name));
  }
  const images = [...byImage.entries()].map(([imageId, services]) => ({ imageId, services: [...services].sort() })).sort((a, b) => a.imageId.localeCompare(b.imageId));
  return { images, missing: missing.sort() };
}

export function readComposeFingerprint(slug: string): string | null {
  try {
    return readFileSync(fingerprintFile(slug), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function writeComposeFingerprint(slug: string, fp: string): void {
  try {
    mkdirSync(path.dirname(fingerprintFile(slug)), { recursive: true });
    writeFileSync(fingerprintFile(slug), `${fp}\n`, { mode: 0o600 });
  } catch {
    /* without a record the next deploy simply builds */
  }
}

export const composeBuilder: Builder = {
  async buildAndRun(ctx): Promise<DeployRuntime> {
    const { service, buildConfig, workDir, env, log } = ctx;
    const composeService = service.composeService ?? service.slug;
    // An inline stack is always written to INLINE_COMPOSE_FILE by the
    // pipeline, so the build config's path is not a choice here — honouring it
    // would point `-f` at a file nothing writes the moment someone fills in
    // the (Dockerfile-shaped) Settings field.
    //
    // Otherwise: same re-anchoring as the docker builder — `-f` runs with
    // cwd=workDir, so an absolute or climbing path would read a compose file
    // off the host.
    const composeFile = service.composeContent
      ? INLINE_COMPOSE_FILE
      : repoRelative(workDir, buildConfig?.dockerfilePath || INLINE_COMPOSE_FILE);
    const project = composeProject(service.slug);

    log(`Bringing up compose project ${project} (${composeFile}) …`);

    // Materialise a per-deploy override file that adds the user-attached
    // volumes to the main service. Compose merges -f files left-to-right, so
    // the override WINS over the user's compose for any duplicate key — that
    // is the desired behaviour (operators may not have set the volume
    // themselves, and the override is the source of truth for attachments).
    // Without any attachments this is a no-op and the file is omitted.
    const overrides = ctx.volumeAttachments ?? [];
    let overrideFile: string | null = null;
    if (overrides.length > 0) {
      overrideFile = path.join(workDir, '.ninedeploy.compose.override.yml');
      const services: Record<string, { volumes: string[] }> = {
        [composeService]: { volumes: overrides.map((a) => `${a.volumeName}:${a.containerPath}${a.readOnly ? ':ro' : ''}`) },
      };
      // YAML by hand for two known keys — pulling in a YAML dep just to emit
      // this is not worth the install. Mount entries go through composeScalar:
      // compose interpolates $VAR inside every scalar, and containerPath is
      // schema-legal with `$` (r471 — the same attachment is $-safe on a
      // docker-type service via renderRuntimeCompose and must be here too).
      const volumesTopLevel: Record<string, object> = {};
      for (const a of overrides) volumesTopLevel[a.volumeName] = { external: true };
      const body =
        `services:\n` +
        Object.entries(services)
          .map(([svc, def]) => `  ${svc}:\n    volumes:\n${def.volumes.map((v) => `      - ${composeScalar(v)}`).join('\n')}\n`)
          .join('') +
        `volumes:\n` +
        Object.entries(volumesTopLevel)
          .map(([n]) => `  ${n}:\n    external: true\n`)
          .join('');
      writeFileSync(overrideFile, body, { mode: 0o600 });
      log(`Wrote ${overrides.length} volume attachment(s) into ${path.basename(overrideFile)}`);
    }

    // ── Preflight gates (BEFORE touching the running stack) ────────────────
    // Validate interpolation and pre-pull images while the previous revision
    // is still serving: a bad tag or a broken env reference must fail the
    // deployment WITHOUT ever having torn the live stack down.
    const stackArgs = ['compose', '-p', project, '-f', composeFile];
    if (overrideFile) stackArgs.push('-f', overrideFile);

    // Compose reads project env vars from the working directory's .env — we
    // write one so both interpolation below and container creation see the
    // resolved runtime secrets. Put back as it was in `finally`.
    //
    // r352: the repo may commit its own `.env` (interpolation defaults such
    // as `${PG_VERSION}` or `${APP_PORT}`). Overwriting it with panel-only
    // values — and then unlinking it unconditionally, even when the panel had
    // nothing to add — made those defaults resolve blank. Panel values are
    // appended AFTER the repo's lines (compose-go's dotenv parser is
    // last-wins per key, so a panel value overrides the repo's), and the
    // repo's exact bytes are restored afterwards; only a file this builder
    // created is removed.
    const dotEnv = path.join(workDir, '.env');
    let repoDotEnv: Buffer | null = null;
    try {
      repoDotEnv = readFileSync(dotEnv);
    } catch {
      /* no repo .env */
    }
    const wroteDotEnv = Object.keys(env).length > 0;
    if (wroteDotEnv) {
      // r423: a repo-committed `.env` SYMLINK routes the merged write — repo
      // bytes plus panel secrets in plaintext — through the link, and a
      // dangling one makes writeFileSync CREATE the target (secretFile.ts
      // documents this exact threat; repoPath.ts symlink-checks every build
      // path). Compose services are operator-gated, but the guard is cheap.
      try {
        const st = lstatSync(dotEnv);
        if (st.isSymbolicLink()) {
          throw new Error(
            'the repository commits .env as a symlink — refusing to write resolved secrets through it. Replace the symlink with a regular file.',
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const panelLines = `${Object.entries(env).map(([k, v]) => `${k}=${dotenvValue(v)}`).join('\n')}\n`;
      const repoText = repoDotEnv?.toString('utf8') ?? '';
      const merged = repoText === '' || repoText.endsWith('\n') ? repoText + panelLines : `${repoText}\n${panelLines}`;
      writeFileSync(dotEnv, merged, { mode: 0o600 });
    }

    let runtimeId: string;
    let composeRelease: ComposeRelease | undefined;
    try {
      const gateOpts = {
        cwd: workDir,
        // Export the resolved environment into the compose CLI process too:
        // value-less list entries (`- SERVICE_URL_APP_3000`) are read from the
        // parent process environment at config/up time, NOT from .env.
        env: env as unknown as Record<string, string>,
        heartbeatMs: DEPLOY_HEARTBEAT_MS,
        heartbeatLabel: `Validating compose project ${project}`,
      };
      // Every step gets a hard ceiling so ONE hung docker call can never pin
      // the worker's per-server deploy slot for the default 30-minute timeout.
      await run('docker', [...stackArgs, 'config', '--quiet'], { ...gateOpts, timeoutMs: 120_000 }, log);
      // A file secret or config that is not a file gets a folder mounted in its place: refused here, before anything is stopped.
      await assertComposeFilesAreFiles(stackArgs, gateOpts, log);
      if (ctx.restoreComposeRelease) {
        const ids = [...new Set(Object.values(ctx.restoreComposeRelease.model.services as Record<string, { image: string }>).map(s => s.image))];
        const present = (await capture('docker', ['image', 'inspect', ...ids, '--format', '{{.Id}}'], { timeoutMs: 30_000 })).trim().split(/\s+/);
        if (ids.some(id => !present.includes(id))) throw new Error('A recorded Compose image is no longer present. The running stack was not changed.');
        log('Restoring the recorded Compose model and the local image IDs it names here; no rebuild');
      } else {
      // A registry that is away for a moment is not a broken stack: the same
      // transient-failure classes the database pull retries (Docker Hub's
      // rate limit, a bad gateway, a dropped connection) are retried here —
      // the 0.22.1 record left this pull as the one image fetch with no
      // retry, and two integration chains had already been lost to it. An
      // unknown failure is not retried: auth, a missing tag and a full disk
      // fail at once, as they were.
      const pullWithRetries = async (ignoreBuildable: boolean): Promise<void> => {
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const lines: string[] = [];
          const sink = (line: string) => {
            lines.push(line);
            log(line);
          };
          try {
            const flagArgs = ignoreBuildable ? ['--ignore-buildable'] : [];
            await run('docker', [...stackArgs, 'pull', ...flagArgs, '--quiet'], { ...gateOpts, timeoutMs: 900_000, heartbeatLabel: `Pulling images for ${project} (can take minutes on slow links)` }, sink);
            return;
          } catch (err) {
            if (!isTransientRegistryFailure(lines) || attempt === maxAttempts) throw err;
            const detail = lines.find((line) => isTransientRegistryFailure([line]))?.trim() ?? (err instanceof Error ? err.message : String(err));
            log(`Pulling images for ${project} was refused for now (${detail}); retrying (${attempt + 1}/${maxAttempts})…`);
            await sleep(attempt * 2000);
          }
        }
      };
      try {
        await pullWithRetries(true);
      } catch (pullErr) {
        // Older compose CLI versions lack --ignore-buildable; retry plainly
        // before giving up (still BEFORE `down`, so the live stack survives).
        log(`retrying image pull without --ignore-buildable (${pullErr instanceof Error ? pullErr.message : pullErr})`);
        await pullWithRetries(false);
      }

      // r590: BUILD while the previous revision is still serving. `up --build`
      // after `down` made the whole image build downtime, and a failed build
      // (a broken Dockerfile, a dead base-image registry) left the stack DOWN
      // with the deploy failing — no previous revision to fall back to. Now a
      // build failure throws here, before `down`, and the live stack keeps
      // serving. Services without a `build:` section are a no-op for compose.
      // G2.4: skip the build when its inputs are unchanged since the last
      // one: the same commit and the same resolved compose model (build
      // contexts, args, env). An image that is gone is still built by `up`.
      const fingerprint = await composeBuildFingerprint(stackArgs, gateOpts, ctx.commitSha);
      if (fingerprint && readComposeFingerprint(service.slug) === fingerprint) {
        log('Build inputs are unchanged since the last build (same commit and resolved compose model): reusing the built images');
      } else {
        await run(
          'docker',
          [...stackArgs, 'build'],
          { ...gateOpts, timeoutMs: 1_200_000, heartbeatLabel: `Building images for ${project} (the previous revision keeps serving)` },
          log,
        );
        if (fingerprint) writeComposeFingerprint(service.slug, fingerprint);
      }
      }

      // G5.1: the image scan gate, while the previous revision still serves.
      // When it is on, `up` runs only the local images it scanned (below).
      let scanGated = false;
      if (ctx.scanComposeImages) {
        const list = () => composeUpImages(stackArgs, project, gateOpts).catch((err: unknown) => {
          log(`warning: the Compose images could not be listed (${err instanceof Error ? err.message : err})`);
          return null;
        });
        let found = await list();
        // A build skipped as unchanged (G2.4) whose image is gone is built now, so it can be scanned.
        if (found?.missing.length && !ctx.restoreComposeRelease) {
          log(`Building the images that are not local yet (${found.missing.join(', ')}) so they can be scanned`);
          await run('docker', [...stackArgs, 'build'], { ...gateOpts, timeoutMs: 1_200_000, heartbeatLabel: `Building images for ${project} (the previous revision keeps serving)` }, log);
          found = await list();
        }
        scanGated = await ctx.scanComposeImages(found);
      }

      // Stop the previous project revision — no blue-green for compose. Kept
      // as it always was (only its position moved): existing stacks get the
      // same teardown — containers, orphans and the project network — so `up`
      // starts from a clean project. Always pass -f: with a non-default
      // compose file, plain `down` would look at docker-compose.yml and miss
      // the real project.
      // N15: the revision that stops here keeps its last lines first. A history that could not be
      // written fails no deploy — and this is the last step before the stack is touched.
      await ctx.keepReplacedLogs?.().catch(() => undefined);
      const downArgs = [...stackArgs, 'down', '--remove-orphans'];
      await run(
        'docker',
        downArgs,
        { cwd: workDir, timeoutMs: 300_000, heartbeatMs: DEPLOY_HEARTBEAT_MS, heartbeatLabel: `Stopping previous Compose project ${project}` },
        log,
      ).catch(() => undefined);

      // r590: no `--build` — every image was built above, so the gap between
      // `down` and a serving stack is container start time only.
      const upArgs = [...stackArgs, 'up', '-d', '--remove-orphans'];
      // A restore runs its recorded images; a scanned deploy runs exactly the images it scanned
      // (no `pull_policy: always` re-pull, no rebuild at `up`).
      if (ctx.restoreComposeRelease || scanGated) upArgs.push('--pull', 'never', '--no-build');
      // A record that carries files reads nothing from the host (N14): the
      // containers are made without being started, each file is put where its
      // service reads it, and `up` then starts those same containers.
      const carried = ctx.restoreComposeRelease?.files ? carriedFilesOf(ctx.restoreComposeRelease) : [];
      if (carried.length > 0) {
        await run('docker', [...upArgs, '--no-start'], { ...gateOpts, timeoutMs: 1_200_000, heartbeatLabel: `Making the recorded Compose project ${project}` }, log);
        const put = await putCarriedFiles(stackArgs, carried, gateOpts);
        log(`Put ${put} carried file(s) of the recorded release into their containers`);
      }
      await run(
        'docker',
        upArgs,
        // `up` blocks on the stack's own service_healthy chain (compose waits
        // for dependencies before starting dependents) — hence the generous
        // but bounded ceiling.
        { ...gateOpts, timeoutMs: 1_200_000, heartbeatLabel: `Starting Compose project ${project} (waiting for service healthchecks)` },
        log,
      );

      // F560: everything below still needs the deploy inputs — compose
      // re-loads the project (every -f file, .env interpolation) for `ps`.
      // Run it BEFORE the finally deletes the override file and the .env,
      // and with the resolved env, or a stack with volume attachments or a
      // `${VAR:?}` reference silently loses both steps.
      await applyBootRestartPolicy(stackArgs, { cwd: workDir, env: gateOpts.env }, log);

      // Route-ability: Traefik must share the project's default network to reach
      // the stack's containers by DNS. Tolerant — routing failures surface as
      // the finalize PROXY_SWAP warning instead of failing a live deployment.
      try {
        await connectTraefikToComposeNetwork(service.slug, log);
      } catch (err) {
        log(`warning: could not attach traefik to ${project}_default: ${err instanceof Error ? err.message : err}`);
      }

      // Resolve the ACTUAL main container. Compose's default suffix is `-1`,
      // but templates that pin `container_name:` (or scale changes) produce a
      // different name — routing must target what really runs. Strict JSON
      // validation: anything unparseable falls back to the deterministic name.
      runtimeId = mainContainer(service.slug, composeService);
      try {
        const psOut = await capture('docker', [...stackArgs, 'ps', '--format', 'json', composeService], { cwd: workDir, env: gateOpts.env });
        const parsed = parseComposePs(psOut);
        // F562: `restarting` is the SAME container cycling through its
        // restart policy during boot — falling back to the default name
        // would point health checks at a container that does not exist.
        // `exited` (and anything else) keeps the deterministic fallback.
        if (parsed?.Name && (parsed.State === 'running' || parsed.State === 'restarting')) {
          runtimeId = parsed.Name.replace(/^\//, '');
          if (runtimeId !== mainContainer(service.slug, composeService)) {
            log(`main container resolved as ${runtimeId}`);
          }
        }
      } catch (err) {
        log(`warning: could not resolve main container name, using ${runtimeId}: ${err instanceof Error ? err.message : err}`);
      }
      if (service.composeContent && !ctx.restoreComposeRelease) {
        try {
          const resolved = await capture('docker', [...stackArgs, 'config', '--format', 'json'], { cwd: workDir, env: gateOpts.env, timeoutMs: 15_000 });
          const ids = (await capture('docker', [...stackArgs, 'ps', '-aq'], { cwd: workDir, env: gateOpts.env, timeoutMs: 15_000 })).trim().split(/\s+/).filter(Boolean);
          if (ids.length === 0 || ids.length > 512 || ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Invalid Compose container list');
          const inspected = await capture('docker', ['inspect', ...ids, '--format', '{{index .Config.Labels "com.docker.compose.service"}}|{{.Image}}'], { timeoutMs: 15_000 });
          const images: Record<string, string> = Object.create(null);
          for (const line of inspected.trim().split('\n')) {
            const [name, image] = line.trim().split('|');
            if (!name || !image || !IMAGE_ID.test(image) || (images[name] && images[name] !== image)) throw new Error('Inconsistent Compose container images');
            images[name] = image;
          }
          // Read where the daemon reads: the bytes carried are the ones the stack was given, with their owner and mode.
          composeRelease = await createComposeRelease(
            { serviceId: service.id, slug: service.slug, composeService, runtimeId, port: service.port ?? null, healthPath: service.healthPath || '/' },
            resolved,
            images,
            async (file) => {
              try {
                return await readHostFile(file, MAX_COMPOSE_RELEASE_FILE_BYTES);
              } catch (err) {
                if (err instanceof HostFileTooLarge) throw new ComposeReleaseFileTooLarge(err.bytes);
                throw err;
              }
            },
            // The digests of the images that came from a registry, read where the images are. A daemon that cannot
            // say is no reason for no record: the release then restores on this host only.
            async (ids) => {
              try {
                return composeImageDigests(await capture('docker', ['image', 'inspect', ...ids, '--format', '{{.Id}} {{json .RepoDigests}}'], { cwd: workDir, env: gateOpts.env, timeoutMs: 30_000 }));
              } catch {
                log("warning: the registry digests of this stack's images could not be read; its release record restores on this host only");
                return {};
              }
            },
          );
          const named = new Set(Object.values(images)).size;
          const withDigests = Object.keys(composeRelease.images ?? {}).length;
          log(
            withDigests === 0
              ? 'Recorded the resolved Compose release and container image IDs'
              : `Recorded the resolved Compose release, container image IDs and the registry digests of ${withDigests} image(s)${withDigests < named ? `; ${named - withDigests} have no registry digest and restore on this host only` : ''}`,
          );
        } catch (err) {
          // Never print the resolved model or command stderr: both can contain secrets.
          // What keeps the model from being a release names services and fields only, so it can be said.
          const reasons = err instanceof ComposeReleaseRefused ? err.blockers.map((b) => b.message) : [];
          log(
            reasons.length
              ? `Release record unavailable: ${reasons.slice(0, 8).join('; ')}${reasons.length > 8 ? `; and ${reasons.length - 8} more` : ''}`
              : 'Release record unavailable: this stack could not be captured as a self-contained model with all container images',
          );
        }
      }
    } finally {
      // r352: restore the repo's own .env byte-for-byte, or remove only the
      // file this builder created. Untouched when the panel had no values.
      try {
        if (wroteDotEnv && repoDotEnv !== null) writeFileSync(dotEnv, repoDotEnv);
        else if (wroteDotEnv) unlinkSync(dotEnv);
      } catch {
        /* best-effort cleanup */
      }
      try {
        if (overrideFile) unlinkSync(overrideFile);
      } catch {
        /* best-effort cleanup */
      }
    }
    return {
      runtimeId,
      port: service.port ?? null,
      healthPath: service.healthPath || '/',
      imageDigest: undefined, // multi-container: digest pinning is per-service
      ...(composeRelease ? { composeRelease } : {}),
    };
  },

  async isHealthy(runtime, timeoutMs = 60_000, _directGraceMs, log): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let baselineRestarts: number | undefined;
    while (Date.now() < deadline) {
      try {
        // Compose stacks author their own healthchecks; when present wait for
        // Docker's Health.Status instead of a bare `running` process state —
        // an app that boots, stays `running`, and fails its own healthcheck
        // forever must NOT deploy green. FailingStreak + RestartCount ride
        // along so a crash-looping app fails EARLY instead of burning the
        // whole window.
        const out = await capture('docker', [
          'inspect',
          runtime.runtimeId,
          '--format',
          '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}|{{.State.Health.FailingStreak}}{{else}}none|0{{end}}|{{.RestartCount}}',
        ]);
        const [status, health, failingStreak, restartCount] = out.trim().split('|');
        if (status === 'running' && health === 'none') return true; // no healthcheck defined
        if (status === 'running' && health === 'healthy') return true;
        if (status === 'healthy') return true; // defensive: alternate inspect shapes
        if (status === 'exited') {
          log?.(`${runtime.runtimeId} exited before becoming healthy`);
          return false;
        }
        // `running` with health `starting`/`unhealthy` keeps polling; the
        // failing-streak check below fails fast instead of waiting out the
        // full deadline on a healthcheck that will never pass.
        const restarts = Number(restartCount);
        if (Number.isFinite(restarts)) {
          baselineRestarts ??= restarts;
          if (restarts - baselineRestarts >= 3) {
            log?.(`${runtime.runtimeId} is crash-looping (restart count ${restarts}) — failing fast`);
            return false;
          }
        }
        if (Number(failingStreak) >= 15) {
          log?.(`${runtime.runtimeId} healthcheck keeps failing (streak ${failingStreak}) — failing fast`);
          return false;
        }
      } catch {
        /* container not up yet */
      }
      log?.(`waiting for ${runtime.runtimeId} …`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  },

  async stop(runtimeId): Promise<void> {
    // runtimeId is <project>-<service>-1, but both project (ndcmp-<slug>) and
    // service names contain hyphens, so the project cannot be recovered by
    // string surgery. Ask the container itself via compose's own labels —
    // that also yields the config file so `down` targets the right project.
    try {
      const labels = await capture('docker', [
        'inspect',
        runtimeId,
        '--format',
        '{{ index .Config.Labels "com.docker.compose.project" }}\t{{ index .Config.Labels "com.docker.compose.project.config_files" }}',
      ]);
      const [project, configFiles] = labels.trim().split('\t');
      if (!project) throw new Error('no compose project label');
      const args = ['compose', '-p', project];
      // Only pass config files that still exist: the deploy path deletes its
      // per-deploy override in `finally`, and a `down` referencing the dead
      // path exits nonzero without stopping anything — the stack would keep
      // running while stop() reports success.
      if (configFiles) {
        for (const f of configFiles.split(',')) {
          const candidate = f.trim();
          if (candidate && existsSync(candidate)) args.push('-f', candidate);
        }
      }
      args.push('down', '--remove-orphans');
      await run('docker', args, {}, () => {});
    } catch {
      // Container already gone — nothing to stop.
    }
  },
};
