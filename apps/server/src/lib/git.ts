import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simpleGit, type SimpleGit, type SimpleGitOptions } from 'simple-git';
import { capture } from './exec.js';
import { type CloneTargetPin, curlResolveEntry, vetCloneTarget } from './gitEgress.js';

/** Unique, non-empty known_hosts lines, in order. */
export function hostKeyLines(text: string | null | undefined): string[] {
  const seen = new Set<string>();
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line && !line.startsWith('#')) seen.add(line);
  }
  return [...seen];
}

function readFileIfExists(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export interface CloneCreds {
  type?: string; // github | gitlab | gitea | custom
  token?: string; // PAT for HTTPS
  deployKey?: string; // SSH private key
  /**
   * The source pins its git host's SSH keys (opt-in). The known_hosts lines
   * learnt so far seed the checkout's own known_hosts, so ssh refuses a host
   * whose key changed; a host it has not seen is learnt, and `onHostKeys` is
   * told after the checkout succeeded. Only meaningful with a deploy key.
   */
  pinHostKeys?: boolean;
  hostKeys?: string | null;
  onHostKeys?: (lines: string) => Promise<void> | void;
}

/**
 * A commit-ish we are willing to hand to `git checkout` as an argv element.
 *
 * The value originates in a provider webhook payload, and git reads a
 * leading-dash operand as an option. The schema layer constrains the branch
 * (see `gitBranch`) but nothing validated the SHA, so the sink defends itself
 * — same pattern as `lib/probeUrl.ts`.
 */
const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;

function isSshUrl(url: string): boolean {
  return url.startsWith('git@') || url.startsWith('ssh://') || url.startsWith('ssh+git://');
}

/**
 * Convert an HTTPS URL to its SSH form (git@host:path.git). Its userinfo goes: the key is the
 * credential, and git would read the host of `git@10.0.0.5:x@github.com:…` from the user part.
 * Pure and exported for testing.
 */
export function toSshUrl(url: string): string {
  const m = /^https?:\/\/(?:[^/]*@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  return m ? `git@${m[1]}:${m[2]}.git` : url;
}

/** The basic-auth userinfo `injectToken` puts in front of the host. */
function tokenUserinfo(token: string, type?: string): string {
  const user = type === 'gitlab' ? 'oauth2' : 'x-access-token';
  return `${user}:${encodeURIComponent(token)}@`;
}

/** Inject a token into an HTTPS URL as basic-auth userinfo. Pure and exported for testing. */
export function injectToken(url: string, token: string, type?: string): string {
  const m = /^(https?:\/\/)([^/]+)(\/.*)$/.exec(url);
  if (!m) return url;
  // The URL parser the egress gate reads the host with ends it at these, git and the regex
  // above do not: in `https://github.com\x?@other.host/y` the gate vets github.com and the
  // token would go to other.host.
  if (/[\\?#\p{Cc}]/u.test(m[2]!)) {
    throw new Error('The repository address has a "\\", "?", "#" or control character before its path. Write it percent-encoded.');
  }
  // A stored address may carry its own userinfo (F388). The configured source supplies the
  // credential — as the GitHub App path insists — so that userinfo goes, to its LAST `@`
  // (F389), before the token is put in front. Left in place, git read the whole run as one
  // userinfo and sent `tok@user:pass` as the password; the clone failed far from the cause.
  const authority = m[2]!.replace(/^[^/]*@/, '');
  return `${m[1]}${tokenUserinfo(token, type)}${authority}${m[3]}`;
}

/**
 * F576: `git submodule init` resolves a relative submodule URL against the
 * (tokenized) origin and persists the result in `.git/config` and in the
 * submodule's own `.git/modules/<name>/config` — copies the origin reset never
 * touches. Remove exactly the userinfo this checkout injected from every
 * config of the superproject and its (nested) submodule git dirs.
 */
function scrubInjectedUserinfo(dir: string, userinfo: string): void {
  const scrub = (file: string) => {
    if (!existsSync(file)) return;
    const text = readFileSync(file, 'utf8');
    if (text.includes(userinfo)) writeFileSync(file, text.split(`//${userinfo}`).join('//'));
  };
  const walk = (modulesDir: string) => {
    if (!existsSync(modulesDir)) return;
    for (const e of readdirSync(modulesDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const sub = path.join(modulesDir, e.name);
      // A submodule git dir has HEAD + config; a name with `/` is a plain
      // directory level above it.
      if (existsSync(path.join(sub, 'HEAD'))) {
        scrub(path.join(sub, 'config'));
        walk(path.join(sub, 'modules'));
      } else {
        walk(sub);
      }
    }
  };
  scrub(path.join(dir, '.git', 'config'));
  walk(path.join(dir, '.git', 'modules'));
}

/** Hide any embedded credentials before logging. Pure and exported for testing. */
export function maskUrl(url: string): string {
  // The userinfo runs to the LAST `@` before the path (F389): a password holding a raw `@`
  // is one secret, and stopping at the first `@` wrote its tail into every deploy's log line.
  return url.replace(/\/\/[^/]+@/, '//***@');
}

/** A remote URL with any userinfo removed and a trailing `.git`/slash dropped. */
function canonicalRemote(url: string): string {
  // Same rule: a scrubbed origin must still equal a configured URL whose password holds `@`.
  return url.trim().replace(/\/\/[^/]+@/, '//').replace(/\/+$/, '').replace(/\.git$/, '');
}

/** Whether the checkout's current origin is (either form of) `repoUrl`. Pure and exported for testing. */
export function sameRemote(current: string, repoUrl: string): boolean {
  const c = canonicalRemote(current);
  return c === canonicalRemote(repoUrl) || c === canonicalRemote(toSshUrl(repoUrl));
}

const MAX_SUBMODULE_DEPTH = 5;

/** No credential helper is consulted or told: the call reads and stores nothing in the host's credential store. */
const NO_CREDENTIAL_HELPER = 'credential.helper=';

/** Redirect hardening (r099) — on every git invocation. */
const NO_REDIRECTS = 'http.followRedirects=false';

/**
 * r622: never run a hook from a checkout. Clones do not copy hooks, but a
 * crafted submodule path (the CVE-2025-48384 class on an unpatched host git)
 * can write one; with hooksPath pointed at nothing, git never looks there.
 */
const NO_HOOKS = 'core.hooksPath=/dev/null';
/** simple-git refuses a core.hooksPath override unless told it is intended. */
const HOOKS_OPT_IN = { allowUnsafeHooksPath: true } as const;

/**
 * r355: `-c http.curloptResolve=<host>:<port>:<ip>` for a vetted remote, so
 * libcurl connects to the address the egress gate approved instead of
 * resolving the name again (DNS rebinding). One entry per host; git accepts
 * the key multiple times. Unknown to git < 2.37, which ignores it.
 */
function pinConfig(pin: CloneTargetPin | null): string[] {
  return pin ? [`http.curloptResolve=${curlResolveEntry(pin)}`] : [];
}

/**
 * r173: submodule URLs come from the repository's own `.gitmodules`, so they
 * are as attacker-controlled as the repo — and `git submodule update
 * --recursive` dialled them with no egress check (`url =
 * http://169.254.169.254/…` or `ssh://git@10.0.0.5/…` made the panel reach
 * internal hosts during checkout). Initialise one level at a time, gating
 * every URL first: relative URLs resolve against the already-vetted origin;
 * anything else must be a network form the egress gate understands.
 */
async function initSubmodules(
  git: SimpleGit,
  repoDir: string,
  sink: (line: string) => void,
  config: string[],
  depth = 0,
  signal?: AbortSignal,
): Promise<void> {
  if (depth >= MAX_SUBMODULE_DEPTH || !existsSync(path.join(repoDir, '.gitmodules'))) return;
  let raw = '';
  try {
    // F577: `-z` (`<key>\n<value>\0`). The plain `<key> <value>` form is
    // ambiguous — names and values may both contain spaces, so a URL holding
    // ".path " parsed as a path entry and skipped the egress gate below.
    raw = await git.raw(['config', '-z', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(url|path)$']);
  } catch {
    return; // no url/path entries at all
  }
  const paths: string[] = [];
  // r355: the pins of every level so far — relative submodule URLs resolve
  // against an already-pinned parent, absolute https ones add their own.
  const levelConfig = [...config];
  for (const entry of raw.split('\0')) {
    const nl = entry.indexOf('\n');
    const m = nl < 0 ? null : /\.(url|path)$/.exec(entry.slice(0, nl));
    if (!m) continue;
    const value = entry.slice(nl + 1).trim();
    if (m[1] === 'path') {
      paths.push(value);
      continue;
    }
    if (value.startsWith('./') || value.startsWith('../')) continue;
    if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|[\w.-]+@[\w.-]+:)/i.test(value)) {
      throw new Error(`Refusing submodule URL with an unsupported transport: ${maskUrl(value).slice(0, 120)}`);
    }
    for (const entry of pinConfig(await vetCloneTarget(value))) {
      if (!levelConfig.includes(entry)) levelConfig.push(entry);
    }
  }
  if (depth === 0) sink('Initialising git submodules …');
  // `-c` settings reach the child clones `submodule update` spawns (git keeps
  // GIT_CONFIG_PARAMETERS for submodule processes), so the pins apply there.
  // The checkout's abort signal comes too: a submodule sync/update/fetch is
  // one of "every git process of this checkout" (CheckoutLimits.signal).
  const submoduleOpts = { config: levelConfig, unsafe: HOOKS_OPT_IN, ...(signal ? { abort: signal } : {}) };
  const updater = levelConfig.length === config.length ? git : simpleGit(repoDir, submoduleOpts);
  // F576: the stored submodule URLs are scrubbed after every checkout; re-derive
  // them from the (vetted) `.gitmodules` and this run's origin before fetching.
  await updater.raw(['submodule', 'sync', '--quiet']);
  await updater.submoduleUpdate(['--init']);
  for (const rel of paths) {
    const subDir = path.resolve(repoDir, rel);
    if (!subDir.startsWith(path.resolve(repoDir) + path.sep)) continue;
    if (!existsSync(path.join(subDir, '.gitmodules'))) continue;
    await initSubmodules(simpleGit(subDir, submoduleOpts), subDir, sink, levelConfig, depth + 1, signal);
  }
}

/**
 * r657: bounds for a checkout made only to INSPECT a repository (the Deploy
 * wizard's analysis, insights refresh). A deploy needs the full history and
 * submodules; an inspection reads a handful of files at the branch tip.
 */
export interface CheckoutLimits {
  /** Fresh clone at depth 1 of `branch` only, no tags, no submodules. */
  shallow?: boolean;
  /** Aborts every git process of this checkout (timeout / size watcher). */
  signal?: AbortSignal;
}

/**
 * Ensure `dir` is a checkout of `repoUrl` at `branch` (optionally pinned to
 * `sha`). Supports private repos via an HTTPS PAT or an SSH deploy key.
 */
export async function checkoutCommit(
  repoUrl: string,
  branch: string,
  sha: string | undefined,
  dir: string,
  sink: (line: string) => void,
  creds?: CloneCreds,
  limits?: CheckoutLimits,
): Promise<string> {
  if (sha !== undefined && !COMMIT_SHA_RE.test(sha)) {
    throw new Error(`Refusing to check out an invalid commit sha: ${sha.slice(0, 40)}`);
  }
  // Egress gate (see lib/gitEgress.ts): refuse private-network remotes before
  // any git operation starts. For http(s) it also returns the addresses it
  // vetted, which every git invocation below is pinned to (r355).
  const pin = await vetCloneTarget(repoUrl);
  const useKey = !!creds?.deployKey && (isSshUrl(repoUrl) || !creds?.token);
  // simple-git refuses `core.sshCommand` unless the caller opts in, because the
  // value is normally attacker-reachable. Here it is not: `keyFile` is derived
  // from the numeric service id under the server's own repos dir, and the rest
  // of the string is a literal. Scoping the opt-in to deploy-key checkouts
  // keeps every other git invocation under the default protections.
  //
  // Without this the feature is dead code — the config call throws, and the
  // checkout silently proceeds with no credentials.
  // `http.followRedirects=false` on EVERY git command (r099): the egress gate
  // above validates the URL's host once, but git follows the first HTTP
  // redirect by default — a public repo host answering `/info/refs` with
  // `302 → http://169.254.169.254/…` turned a checkout into a request from the
  // panel's network position. Cost: a renamed GitHub repo (301) must be
  // updated to its new URL instead of being followed.
  //
  // r355: `http.curloptResolve` pins the remote's hostname to the vetted
  // addresses for this checkout's clone/fetch/submodule runs — git no longer
  // resolves the name itself, so a rebinding DNS answer between the gate and
  // git's connect cannot redirect it. TLS still validates the hostname.
  const gitConfig = [NO_REDIRECTS, NO_HOOKS, ...pinConfig(pin)];
  const gitOptions: Partial<SimpleGitOptions> = {
    config: gitConfig,
    unsafe: { ...HOOKS_OPT_IN, ...(useKey ? { allowUnsafeSshCommand: true } : {}) },
    ...(limits?.signal ? { abort: limits.signal } : {}),
  };
  const keyFile = path.join(path.dirname(dir), `${path.basename(dir)}.sshkey`);

  const pinning = useKey && creds?.pinHostKeys === true;
  const pinnedLines = hostKeyLines(creds?.hostKeys);
  const writeKey = () => {
    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, creds!.deployKey!, { mode: 0o600 });
    // A pinned source starts from the keys it already trusts. ssh's accept-new
    // then refuses a CHANGED key for any host in the file and learns a new one.
    if (pinning && pinnedLines.length > 0) writeFileSync(knownHostsFile, `${pinnedLines.join('\n')}\n`, { mode: 0o600 });
  };
  // Host keys: accept-new against this checkout's own known_hosts, removed
  // with the key below — the same policy as node clones
  // (agentOps/gitCredential.ts). It used to be `StrictHostKeyChecking=no` +
  // `/dev/null`, which accepted any key on every connection; now a key that
  // changes between the clone and its submodule fetches is refused. The file
  // does not outlive the job, so a legitimately rotated host key never blocks
  // the next deploy (there is no operator surface to reset a pinned key).
  const knownHostsFile = `${keyFile}.known_hosts`;
  const sshCommand = `ssh -i "${keyFile}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new${pinning ? ' -o HashKnownHosts=no' : ''} -o UserKnownHostsFile="${knownHostsFile}"`;

  let git: SimpleGit | undefined;
  try {
    // r172: reuse the checkout only while it still points at `repoUrl`. With
    // no credential (or a deploy key) the origin was never reset, so after a
    // repoUrl change every deploy kept fetching and building the OLD
    // repository — the one the egress gate above did not just validate.
    let reuse = existsSync(path.join(dir, '.git'));
    if (reuse) {
      const current = await simpleGit(dir, gitOptions)
        .remote(['get-url', 'origin'])
        .catch(() => undefined);
      if (typeof current !== 'string' || !sameRemote(current, repoUrl)) {
        sink('Repository URL changed — re-cloning …');
        reuse = false;
      }
    }
    if (reuse) {
      git = simpleGit(dir, gitOptions);
      // Refresh auth so rotated credentials take effect.
      if (useKey) {
        writeKey();
        // NOT swallowed: a failure here means the deploy key never took effect
        // and the fetch below would run unauthenticated, which surfaces later
        // as a confusing "repository not found".
        await git.addConfig('core.sshCommand', sshCommand);
      } else if (creds?.token) {
        // NOT swallowed (same rule as core.sshCommand above): if the origin
        // URL never updates, the fetch below runs with the STALE stored
        // credential and fails far from the real cause.
        await git.remote(['set-url', 'origin', injectToken(repoUrl, creds.token, creds.type)]);
      }
      sink('Fetching latest…');
      // F576: submodules are fetched by initSubmodules after their URLs are
      // re-synced; an on-demand recursion here would use the scrubbed ones.
      await git.fetch(['--all', '--no-recurse-submodules']);
    } else {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });

      let cloneUrl = repoUrl;
      // r657: `branch` is schema-validated (no leading dash) before it gets here.
      const opts: string[] = limits?.shallow ? ['--depth', '1', '--single-branch', '--no-tags', '--branch', branch] : [];
      if (useKey) {
        writeKey();
        cloneUrl = toSshUrl(repoUrl);
        opts.push('--config', `core.sshCommand=${sshCommand}`);
        sink(`Cloning ${maskUrl(cloneUrl)} (SSH deploy key) …`);
      } else if (creds?.token) {
        cloneUrl = injectToken(repoUrl, creds.token, creds.type);
        sink(`Cloning ${maskUrl(repoUrl)} (access token) …`);
      } else {
        sink(`Cloning ${maskUrl(repoUrl)} …`);
      }
      await simpleGit(gitOptions).clone(cloneUrl, dir, opts);
      git = simpleGit(dir, gitOptions);
    }

    // r273: move to the fetched remote tip deterministically. This used to be
    // `checkout <branch>` + `pull origin <branch>` with the pull's failure
    // swallowed as "detached/empty remote" — so after a force-push (divergent
    // history) or a merge conflict, every deploy without a pinned sha built
    // the OLD local HEAD and reported success. Only a genuinely missing
    // remote ref falls back to the local branch; any other failure throws.
    const remoteRef = `refs/remotes/origin/${branch}`;
    const hasRemoteRef = await git
      .raw(['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`])
      .then(
        (out) => out.trim() !== '',
        () => false,
      );
    if (hasRemoteRef) {
      // `-f` discards leftovers of earlier builds in this reused working
      // tree, so they can neither block nor survive the switch.
      await git.raw(['checkout', '-f', '-B', branch, remoteRef, '--']);
    } else {
      sink(`origin has no branch ${branch} — using the local checkout`);
      await git.checkout(branch);
    }
    if (sha) await git.checkout(sha);

    // Submodules: if the repo ships a `.gitmodules`, init + fetch them so
    // builds that reference submodule paths don't fail on empty directories.
    // r657: an inspection never recurses into submodules (each is another clone).
    if (!limits?.shallow) await initSubmodules(git, dir, sink, gitConfig, 0, limits?.signal);

    const resolved = (await git.raw(['log', '-1', '--format=%H'])).trim() || sha || '';
    sink(`Checked out ${resolved.slice(0, 7)} on ${branch}`);
    // Trust on first use, after a clone only the holder of the deploy key could finish.
    if (pinning && creds?.onHostKeys) {
      const merged = hostKeyLines([...pinnedLines, ...hostKeyLines(readFileIfExists(knownHostsFile))].join('\n'));
      if (merged.length > pinnedLines.length) {
        try {
          await creds.onHostKeys(`${merged.join('\n')}\n`);
        } catch {
          sink('warning: could not remember the git host key; it will be learnt again on the next deploy');
        }
      }
    }
    return resolved;
  } finally {
    // Security cleanup — never leave credentials on disk or in .git/config
    // after the checkout completes (or throws). Re-open the working copy
    // directly (git may be unset if the clone itself failed midway and left a
    // partially-initialized repo with the tokenized origin URL on disk).
    if (creds?.token) {
      const cleaner = git ?? (existsSync(path.join(dir, '.git')) ? simpleGit(dir) : null);
      if (cleaner) {
        // Reset origin to the tokenless URL so the access token does not persist
        // in .git/config (nor leak into later git error output).
        await cleaner.remote(['set-url', 'origin', repoUrl]).catch(() => undefined);
      }
      scrubInjectedUserinfo(dir, tokenUserinfo(creds.token, creds.type));
    }
    if (creds?.deployKey) {
      rmSync(keyFile, { force: true });
      rmSync(knownHostsFile, { force: true });
    }
  }
}

/** A branch as `git ls-remote` may take it as a pattern: no option, no wildcard, no space or control character. */
const REMOTE_BRANCH_RE = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/+_-]*$/;
/** The object id `ls-remote` prints: SHA-1, or SHA-256 where the remote uses it. */
const REMOTE_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * What one call of {@link remoteBranchHead} runs: for its tests, and for
 * nothing else. The credential is in the URL or in a key file, as for a
 * checkout, never in the environment.
 */
export interface RemoteHeadCommand {
  cwd: string;
  args: string[];
  env: Record<string, string>;
  /** The key file the command names, when it names one. */
  keyFile?: string;
  knownHostsFile: string;
}

/** The host's settings a git network call needs, and no other variable of the panel's. */
const GIT_NETWORK_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE'];

/**
 * Assembles the `git ls-remote` call: the egress gate first, then the
 * checkout's settings as `-c` options, the credential, and a directory of
 * the call's own for git to run in and the key to live in.
 */
export async function prepareRemoteHeadCommand(repoUrl: string, branch: string, creds: CloneCreds | undefined): Promise<RemoteHeadCommand> {
  if (!REMOTE_BRANCH_RE.test(branch)) {
    throw new Error(`Refusing to read a branch of that shape: ${JSON.stringify(branch.slice(0, 80))}`);
  }
  // Egress gate (see lib/gitEgress.ts): refuse private-network remotes before
  // any git starts. For http(s) it also returns the addresses it vetted,
  // which the call below is pinned to (r355).
  const pin = await vetCloneTarget(repoUrl);
  const useKey = !!creds?.deployKey && (isSshUrl(repoUrl) || !creds?.token);
  const pinning = useKey && creds?.pinHostKeys === true;
  const dir = mkdtempSync(path.join(tmpdir(), 'ninedeploy-ls-remote-'));
  const keyFile = path.join(dir, 'key');
  const knownHostsFile = path.join(dir, 'known_hosts');
  // The helper list is reset first: without this, a host with a storing
  // credential helper (Git for Windows ships one) keeps the token after the
  // first authenticated call, and a call made without a credential reads
  // whatever the helper holds for that host. Measured on such a host.
  const config = [NO_CREDENTIAL_HELPER, NO_REDIRECTS, NO_HOOKS, ...pinConfig(pin)];
  let url = repoUrl;
  if (useKey) {
    writeFileSync(keyFile, creds!.deployKey!, { mode: 0o600 });
    // A pinned source starts from the keys it already trusts; ssh then refuses a CHANGED key.
    if (pinning && hostKeyLines(creds?.hostKeys).length > 0) writeFileSync(knownHostsFile, `${hostKeyLines(creds!.hostKeys).join('\n')}\n`, { mode: 0o600 });
    url = toSshUrl(repoUrl);
    config.push(`core.sshCommand=${sshCommandFor(keyFile, knownHostsFile, pinning)}`);
  } else if (creds?.token && /^https?:\/\//.test(repoUrl)) {
    url = injectToken(repoUrl, creds.token, creds.type);
  }
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  for (const name of GIT_NETWORK_ENV) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return {
    cwd: dir,
    args: [...config.flatMap((setting) => ['-c', setting]), 'ls-remote', '--', url, `refs/heads/${branch}`],
    env,
    ...(useKey ? { keyFile } : {}),
    knownHostsFile,
  };
}

function sshCommandFor(keyFile: string, knownHostsFile: string, pinning: boolean): string {
  return `ssh -i "${keyFile}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new${pinning ? ' -o HashKnownHosts=no' : ''} -o UserKnownHostsFile="${knownHostsFile}"`;
}

/**
 * X2: the commit the `branch`'s head is at on `repoUrl`, read with
 * `git ls-remote` and nothing else: no checkout, no fetch. Null when the
 * remote has no such branch.
 *
 * It runs under the checkout's rules (see checkoutCommit): the egress gate
 * before any git starts, the vetted addresses pinned, redirects never
 * followed, hooks never run, and the source's credential in the URL or in a
 * deploy key written for the call and removed after it. It runs in a
 * directory of its own, so a deploy's checkout is never touched, through
 * lib/exec.ts: a time limit that stops git and its children, a ceiling on
 * what it may print, and none of the panel's own variables in its
 * environment. An error never carries the token: git repeats the URL it was
 * given.
 */
export async function remoteBranchHead(
  repoUrl: string,
  branch: string,
  creds: CloneCreds | undefined,
  limits: { timeoutMs?: number } = {},
): Promise<string | null> {
  const command = await prepareRemoteHeadCommand(repoUrl, branch, creds);
  try {
    let out: string;
    try {
      // `--` ends the options: the repository can never be read as one.
      out = await capture('git', command.args, { cwd: command.cwd, env: command.env, timeoutMs: limits.timeoutMs ?? 20_000, maxOutputBytes: 1024 * 1024 });
    } catch (err) {
      const text = err instanceof Error ? `${err.message}` : String(err);
      const hidden = creds?.token ? text.split(creds.token).join('***').split(encodeURIComponent(creds.token)).join('***') : text;
      throw new Error(`git ls-remote failed for ${maskUrl(repoUrl)}: ${hidden.slice(0, 500)}`);
    }
    let head: string | null = null;
    for (const line of out.split('\n')) {
      const [id, ref] = line.trim().split(/\s+/);
      if (ref === `refs/heads/${branch}` && id && REMOTE_OBJECT_ID_RE.test(id)) head = id;
    }
    // Trust on first use, after a call only the holder of the deploy key could finish.
    const pinned = hostKeyLines(creds?.hostKeys);
    if (head && creds?.pinHostKeys === true && creds.onHostKeys) {
      const merged = hostKeyLines([...pinned, ...hostKeyLines(readFileIfExists(command.knownHostsFile))].join('\n'));
      if (merged.length > pinned.length) {
        try {
          await creds.onHostKeys(`${merged.join('\n')}\n`);
        } catch {
          /* the key is learnt again on the next call */
        }
      }
    }
    return head;
  } finally {
    await removeCallDirectory(command.cwd, command.keyFile, command.knownHostsFile);
  }
}

/**
 * Removes a call's directory once git has let go of it: an aborted git may
 * still be exiting in it, and Windows refuses to remove a process's working
 * directory. The key goes first, and a key that cannot be removed is thrown:
 * a deploy key must never outlive its call.
 */
async function removeCallDirectory(dir: string, keyFile: string | undefined, knownHostsFile: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (keyFile) rmSync(keyFile, { force: true });
      rmSync(knownHostsFile, { force: true });
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 50) {
        if (keyFile && existsSync(keyFile)) throw new Error(`the deploy key could not be removed after the call: ${keyFile}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
