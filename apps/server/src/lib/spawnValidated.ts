import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { armTimeout, killTree, makeLineSplitter } from './exec.js';
import { trackDeployChild } from './deployAbort.js';

/**
 * Default cap for an op's child. The master's request to this agent dies at
 * 600s (lib/agentClient AbortSignal.timeout) — without a child-side timeout a
 * stalled op keeps running orphaned, and an orphaned `git fetch` still holds
 * the workspace's .git locks so the NEXT op fails on "cannot lock ref".
 * 595s sits just under that request window. r526: build/bring-up ops
 * (agentClient LONG_AGENT_OPS) pass a longer `timeoutMs`, and the panel waits
 * correspondingly longer for them.
 */
const OP_TIMEOUT_MS = 595_000;
/** Exit code reported when the child is killed by the timeout (GNU timeout convention). */
const TIMEOUT_EXIT = 124;

/**
 * r439: credential-bearing process env keys the child must never inherit.
 * The agent process itself holds its enrolment token (and possibly the
 * master URL / panel secrets when co-located) — the same class of leak the
 * r414 sandbox scrub closed for plugin workers. Everything else (PATH, HOME,
 * DOCKER_*, proxies, locale) passes through untouched: docker and git
 * legitimately need those, and nothing in this list does.
 */
const SCRUBBED_ENV_KEYS = [
  'NINEDEPLOY_AGENT_TOKEN',
  'NINEDEPLOY_AGENT_RAW_TOKEN',
  // r442: the enrolment secret the agent sends as x-ninedeploy-enrolment —
  // the credential the 0.10.17 notes claimed was scrubbed but wasn't (the
  // env var carries a different name than the agent token hash).
  'NINEDEPLOY_ENROLMENT_TOKEN',
  // dns-01 API tokens ride the same co-located .env via dotenv/config.
  'NINEDEPLOY_DNS_TOKEN',
  'NINEDEPLOY_MASTER_URL',
  'NINEDEPLOY_JWT_SECRET',
  'NINEDEPLOY_MASTER_KEY',
  'NINEDEPLOY_MASTER_KEYS',
] as const;

function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV_KEYS) delete env[key];
  return env;
}

/**
 * Single choke-point for spawning the agent's fixed executables. The argv
 * arrays passed here are produced exclusively by the typed operation table in
 * agent.ts (literal flags + regex-validated operands); this module exists so
 * there is exactly ONE spawn site to audit.
 */

/**
 * Multi-node (design §1.1): `nixpacks` and `railpack` join the set for node
 * builds. Their argv, like docker's and git's, is built only from validated
 * templates in an agent op module (agentOps/builds.ts) — never passed through.
 */
export type AllowedExecutable = 'docker' | 'git' | 'df' | 'nixpacks' | 'railpack';

export interface SpawnValidatedOptions {
  /**
   * Working directory for the child. MUST already be resolved and confined by
   * the caller (`agent.ts` derives it from `resolveWorkspace()`, which refuses
   * anything outside the agent's workspace root). It exists because git has no
   * per-invocation repo operand: `git fetch` / `checkout` / `reset` act on the
   * process's cwd, so without this the agent could only ever hold ONE
   * repository — every remote service would fight over the same checkout.
   */
  cwd?: string;
  /** Written to the child's stdin, then closed. Used by `docker login`. */
  stdin?: string;
  /** Hard-kill the child (tree) after this many ms. Default {@link OP_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * 0.13: variables added on top of the scrubbed environment. Used for a
   * per-job Git credential (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), which must
   * reach git without ever being an argv element or a `.git/config` line.
   */
  env?: Readonly<Record<string, string>>;
}

/**
 * The executable each AllowedExecutable resolves to. r470: this used to be a
 * two-way ternary (`docker ? docker : git`) written when the set was docker+git
 * — adding `df` to the type silently made every df op spawn GIT, so
 * agent.stats' disk probe exited 129 (`git df -k .` is not a command) and node
 * disk telemetry never worked. A table cannot grow a stale default branch.
 */
export const BINARIES: Readonly<Record<AllowedExecutable, string>> = {
  docker: 'docker',
  git: 'git',
  df: 'df',
  nixpacks: 'nixpacks',
  railpack: 'railpack',
};

/** Spawn one of the fixed executables and collect its output lines. */
export function spawnValidated(
  executable: AllowedExecutable,
  argv: string[],
  onLine: (line: string) => void,
  opts: SpawnValidatedOptions = {},
): Promise<number> {
  // detached (POSIX) makes the child a process-group leader so the timeout
  // can kill the whole tree — a `git fetch`'s remote helpers must die with
  // it. Skipped on Windows: detached spawns a visible console there, and the
  // libuv job object already tears descendants down with the child.
  const spawnOpts: SpawnOptions = {
    detached: process.platform !== 'win32',
    env: opts.env ? { ...scrubbedEnv(), ...opts.env } : scrubbedEnv(),
  };
  if (opts.cwd) spawnOpts.cwd = opts.cwd;
  const child: ChildProcess = spawn(BINARIES[executable], argv, spawnOpts);
  // An agent op whose panel request was dropped is killed (see agent.ts).
  trackDeployChild(child, killTree);
  if (opts.stdin !== undefined) {
    child.stdin?.end(opts.stdin);
  }
  return new Promise<number>((resolve) => {
    let finished = false, timedOut = false, errored = false;
    const finish = (code: number) => {
      if (!finished) {
        finished = true;
        resolve(code);
      }
    };
    child.stdin?.on('error', () => { /* child gone */ });
    const cancelTimeout = armTimeout(child, opts.timeoutMs ?? OP_TIMEOUT_MS, () => {
      timedOut = true;
      onLine(`Operation timed out after ${opts.timeoutMs ?? OP_TIMEOUT_MS}ms — stopping`);
      // Keep mutation ownership until close: SIGTERM may be ignored and the
      // existing timeout arm escalates to SIGKILL after five seconds.

    });
    const outSplitter = makeLineSplitter();
    const errSplitter = makeLineSplitter();
    child.stdout?.on('data', (d: Buffer) => {
      for (const l of outSplitter.feed(d)) onLine(l);
    });
    child.stderr?.on('data', (d: Buffer) => {
      for (const l of errSplitter.feed(d)) onLine(l);
    });
    child.on('error', () => {
      errored = true;
      if (child.pid === undefined && !timedOut) { cancelTimeout(); finish(127); }
    });
    child.on('close', (code) => {
      cancelTimeout();
      for (const tail of [outSplitter.flush(), errSplitter.flush()]) {
        if (tail) onLine(tail);
      }
      // `code` is null when the child died to a SIGNAL (supervisor stop, OOM
      // kill, external terminate) — an abnormal termination. Reporting 0 told
      // the agent's callers the op had succeeded while exec.ts's run() and
      // capture() treat the same condition as failure (r035). Numeric exit
      // codes pass through untouched.
      finish(timedOut ? TIMEOUT_EXIT : errored ? 127 : code ?? 1);
    });
  });
}

/** How much of a streaming child's stderr is kept for its error message. */
const STREAM_STDERR_TAIL = 4096;

/** A child whose stdout (and, when asked for, stdin) is a byte stream. */
export interface ValidatedStream {
  stdout: Readable;
  /** Present when spawned with `stdin: 'pipe'`. */
  stdin: Writable | null;
  /** The exit code (124 on the timeout, 127 when it never started) and the last 4 KiB of stderr. */
  exit: Promise<{ code: number; stderr: string }>;
  /** Kill the child's tree (SIGTERM). Idempotent. */
  kill(): void;
}

/**
 * Multi-node (design §1.4): the same choke point as {@link spawnValidated} —
 * one of the fixed executables, the scrubbed environment, a hard timeout that
 * kills the tree — for the stream channel's binary data (`docker save`, a
 * volume `tar`). Its stdout is handed over as bytes, never split into lines;
 * stderr is kept (bounded) for the error message.
 */
export function spawnValidatedStream(
  executable: AllowedExecutable,
  argv: string[],
  opts: { timeoutMs: number; stdin?: 'pipe' | 'ignore'; cwd?: string; env?: Readonly<Record<string, string>> },
): ValidatedStream {
  const child: ChildProcess = spawn(BINARIES[executable], argv, {
    detached: process.platform !== 'win32',
    // Variables added on top of the scrubbed environment, as the line channel takes them: a secret that must reach a tool without ever being an argv element.
    env: opts.env ? { ...scrubbedEnv(), ...opts.env } : scrubbedEnv(),
    stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'],
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString('utf8')).slice(-STREAM_STDERR_TAIL);
  });
  child.stdin?.on('error', () => { /* child gone */ });
  const exit = new Promise<{ code: number; stderr: string }>((resolve) => {
    let finished = false;
    const finish = (code: number) => {
      if (!finished) {
        finished = true;
        resolve({ code, stderr });
      }
    };
    const cancelTimeout = armTimeout(child, opts.timeoutMs, () => {
      stderr = `${stderr}
Operation timed out after ${opts.timeoutMs}ms — killed`.slice(-STREAM_STDERR_TAIL);
      finish(TIMEOUT_EXIT);
    });
    child.on('error', () => { cancelTimeout(); finish(127); });
    child.on('close', (code) => {
      cancelTimeout();
      finish(code ?? 1);
    });
  });
  return {
    stdout: child.stdout as Readable,
    stdin: child.stdin ?? null,
    exit,
    kill: () => killTree(child, 'SIGTERM'),
  };
}
