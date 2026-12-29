import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DB } from '@ninedeploy/db';
import { forgetReplayKeys, forgetReplayKind, rememberReplayKeys } from './replayWindow.js';

export type Provider = 'github' | 'gitlab' | 'gitea' | 'bitbucket';

/** At this many listed commits a push's list may be incomplete (GitHub and GitLab stop near 20). */
export const COMMIT_LIST_CAP = 20;

export interface PushEvent {
  branch: string;
  sha: string;
  message: string;
  author: string;
  repoUrl?: string;
  /** Paths added/modified/removed across the push (drives watch-path filtering). */
  changedFiles: string[];
  /** How many commits the payload listed. GitHub caps this at ~20 for big
   *  pushes, so `>= COMMIT_LIST_CAP` means the file list may be INCOMPLETE —
   *  watch-path filtering must fail open rather than silently skip. */
  commitsListed: number;
}

// A signed payload is the provider's, not a promise about its shape: a field of
// another kind reads as absent, it never throws and never becomes "[object Object]".
type Json = Record<string, unknown>;
const rec = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const recs = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((i) => i && typeof i === 'object' && !Array.isArray(i)) as Json[] : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const url = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const count = (v: unknown): number => (Number.isSafeInteger(Number(text(v))) && Number(text(v)) > 0 ? Number(text(v)) : 0);

/** Constant-time comparison of two hex/base64 strings. */
function safeEqual(a: string, b: string): boolean {
  // Hash both sides first so even raw-token providers (GitLab) always compare
  // equal-length buffers. Returning early on length exposed the secret's
  // length through a measurable timing difference.
  const ab = createHash('sha256').update(a).digest();
  const bb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ab, bb);
}

function hmac(secret: string, body: string, digest: 'hex' | 'base64'): string {
  return createHmac('sha256', secret).update(body).digest(digest);
}

/**
 * Detect the provider from request headers and verify the signature/token.
 * Returns the provider when valid, otherwise null.
 */
export function verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string, secret: string): Provider | null {
  const h = (k: string) => {
    const v = headers[k];
    return typeof v === 'string' ? v : undefined;
  };

  // GitHub
  if (h('x-github-event')) {
    const sig = h('x-hub-signature-256');
    if (!sig?.startsWith('sha256=')) return null;
    const expected = `sha256=${hmac(secret, rawBody, 'hex')}`;
    return safeEqual(sig, expected) ? 'github' : null;
  }

  // Gitea (GitHub-compatible payload, hex HMAC)
  if (h('x-gitea-event') || h('x-gitea-signature')) {
    const sig = h('x-gitea-signature');
    if (!sig) return null;
    return safeEqual(sig, hmac(secret, rawBody, 'hex')) ? 'gitea' : null;
  }

  // GitLab (token sent directly in a header)
  if (h('x-gitlab-event') || h('x-gitlab-token')) {
    const token = h('x-gitlab-token');
    if (!token) return null;
    return safeEqual(token, secret) ? 'gitlab' : null;
  }

  // Bitbucket Cloud (X-Event-Key + X-Hub-Signature: sha256=<hex hmac>)
  if (h('x-event-key')) {
    const sig = h('x-hub-signature');
    if (!sig?.startsWith('sha256=')) return null;
    const expected = `sha256=${hmac(secret, rawBody, 'hex')}`;
    return safeEqual(sig, expected) ? 'bitbucket' : null;
  }

  return null;
}

/** Whether this request is a provider "ping" (no deploy action needed). */
export function isPing(headers: Record<string, string | string[] | undefined>, provider: Provider): boolean {
  const h = (k: string) => {
    const v = headers[k];
    return typeof v === 'string' ? v : undefined;
  };
  if (provider === 'github' || provider === 'gitea') return h('x-github-event') === 'ping' || h('x-gitea-event') === 'ping';
  if (provider === 'bitbucket') return h('x-event-key') === 'diagnostics:ping';
  return h('x-gitlab-event') === 'Ping Hook';
}

// ── Delivery replay window ─────────────────────────────────────────────────
// The HMAC covers only the body — providers sign no timestamp, so a captured
// (still-valid) payload can be replayed much later to redeploy an old commit;
// the deployment-status dedup only covers SHAs currently queued/building.
// Providers stamp every delivery with a unique id; remembering those ids for
// a window closes most of the replay surface. Since N07 (lib/replayWindow.ts)
// they are remembered in the `replay_window` table: a panel restart no longer
// clears them, and the hourly sweep forgets them once the window has passed.
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

function deliveryId(headers: Record<string, string | string[] | undefined>, provider: Provider): string | null {
  const h = (k: string) => {
    const v = headers[k];
    return typeof v === 'string' ? v : undefined;
  };
  if (provider === 'github') return h('x-github-delivery') ?? null;
  if (provider === 'gitea') return h('x-gitea-delivery') ?? null;
  if (provider === 'bitbucket') return h('x-request-uuid') ?? null;
  return h('x-gitlab-uuid') ?? null;
}

/**
 * What makes this delivery recognisable when it is sent again: its id, and
 * the digest of its body scoped to the service that received it. Nothing,
 * for a delivery that carries neither.
 */
export function deliveryReplayKeys(
  headers: Record<string, string | string[] | undefined>,
  provider: Provider,
  body?: { rawBody: string; scope: string | number },
): string[] {
  const keys: string[] = [];
  const id = deliveryId(headers, provider);
  if (id) keys.push(`id:${JSON.stringify([provider, body?.scope ?? null, id])}`);
  if (body?.rawBody) {
    keys.push(`body:${provider}:${body.scope}:${createHash('sha256').update(body.rawBody).digest('hex')}`);
  }
  return keys;
}

/**
 * True when this delivery was already accepted inside the replay window.
 *
 * r313: the delivery-id header is NOT covered by the signature — the HMAC
 * signs the body only. Keying on the id alone let a captured signed payload
 * be replayed with a fresh `X-GitHub-Delivery` (any string) and redeploy an
 * old commit as often as the attacker liked. The signed thing is the body,
 * so the body is also remembered: sha256(rawBody), scoped per service (one
 * repository legitimately feeds several services with the same payload).
 * A provider's own redelivery of the same body inside the window is deduped
 * too — that is intended; a manual redeploy is a panel action, not a replay.
 *
 * Absent ids (older providers, hand-rolled senders) fail OPEN on the id
 * check — the HMAC remains the primary authentication — but the body check
 * still applies whenever `rawBody` is given.
 *
 * Every key is remembered by the call, so a replay caught by one key still
 * pins the other (a fresh id on an old body must not become reusable).
 */
export async function isReplayedDelivery(
  db: DB,
  headers: Record<string, string | string[] | undefined>,
  provider: Provider,
  body?: { rawBody: string; scope: string | number },
): Promise<boolean> {
  const now = Date.now();
  const replayed = await rememberReplayKeys(db, 'webhook', deliveryReplayKeys(headers, provider, body), now, now + REPLAY_WINDOW_MS);
  return replayed.length > 0;
}

/**
 * A delivery that was accepted and then failed inside the panel never took
 * effect. Forget it, or the provider's "Redeliver" is answered as a replay
 * for a day and the push is lost.
 */
export async function forgetDelivery(
  db: DB,
  headers: Record<string, string | string[] | undefined>,
  provider: Provider,
  body: { rawBody: string; scope: string | number },
): Promise<void> {
  await forgetReplayKeys(db, 'webhook', deliveryReplayKeys(headers, provider, body));
}

/** Test hook: forget every remembered delivery. */
export function resetReplayWindowForTests(db: DB): Promise<number> {
  return forgetReplayKind(db, 'webhook');
}

/** Collect added/modified/removed paths from a commits array. */
function changedFilesFrom(commits: Json[]): string[] {
  const out: string[] = [];
  for (const c of commits) {
    for (const key of ['added', 'modified', 'removed'] as const) {
      const list = c[key];
      if (Array.isArray(list)) {
        for (const f of list) if (typeof f === 'string') out.push(f);
      }
    }
  }
  return out;
}

/**
 * Whether this event is a push. Others name a branch too (`create`,
 * `delete`, `workflow_dispatch`, GitLab's jobs) and must not deploy it.
 * A sender that names no event is judged by its payload alone.
 */
export function isPushEvent(headers: Record<string, string | string[] | undefined>, provider: Provider, body: unknown): boolean {
  const h = (k: string) => (typeof headers[k] === 'string' ? headers[k] : undefined);
  if (provider === 'bitbucket') return h('x-event-key') === 'repo:push';
  if (provider === 'gitlab') {
    const event = h('x-gitlab-event');
    if (event === 'System Hook') return rec(body)['event_name'] === 'push' || rec(body)['object_kind'] === 'push';
    return event === undefined || event === 'Push Hook';
  }
  const event = provider === 'gitea' ? h('x-gitea-event') : h('x-github-event');
  return event === undefined || event === 'push';
}

/**
 * Parse a push payload into the fields the deploy pipeline needs. `branch` is
 * the one the caller deploys: Bitbucket reports several branches in one event.
 */
export function parsePush(body: unknown, provider: Provider, wanted?: string): PushEvent | null {
  const b = body as Json;
  // A JSON body of literal `null` arrives here from the public receiver
  // (Fastify parses it to null); same contract as parsePullRequest below.
  if (!b) return null;

  // Bitbucket FIRST: its repo:push payload has NO `ref`/`after` at all — the
  // common GitHub-shape checks below would null it out before its own branch.
  if (provider === 'bitbucket') {
    // Bitbucket's repo:push payload has NO `ref` and NO per-commit file
    // lists — branch/hash live under push.changes[].new.target. An empty
    // changedFiles list is the documented contract for watch-path filtering
    // to FAIL OPEN (the pipeline deploys unfiltered).
    const branches = recs(rec(b['push'])['changes'])
      .map((c) => rec(c['new']))
      .filter((n) => n['type'] === 'branch');
    const created = branches.find((n) => n['name'] === wanted) ?? branches[0] ?? {};
    const target = rec(created['target']);
    const bbBranch = text(created['name']);
    const sha = text(target['hash']);
    if (!bbBranch || !sha) return null;
    const fullName = text(rec(b['repository'])['full_name']);
    return {
      branch: bbBranch,
      sha,
      message: text(target['message']).trim(),
      author: text(rec(target['author'])['raw']),
      repoUrl: fullName ? `https://bitbucket.org/${fullName}.git` : undefined,
      changedFiles: [],
      commitsListed: 0,
    };
  }

  // Branch/tag DELETION pushes are not deployable: GitHub/Gitea send
  // `deleted: true` with an all-zero `after` and a null head_commit; GitLab
  // sends the all-zero `after` with no commits (already filtered below).
  // Unguarded, the event parsed into a deploy with a NULL commitSha, which
  // engine/pipeline.ts resolves to checkoutCommit(service.branch) — a ref
  // that no longer exists — so deleting the tracked branch always produced
  // a spurious failing deployment. A real commit SHA is never all zeros.
  const after = typeof b['after'] === 'string' ? b['after'] : '';
  if (b['deleted'] === true || /^0+$/.test(after)) return null;
  const ref = typeof b['ref'] === 'string' ? (b['ref'] as string) : '';
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  if (!branch) return null;

  if (provider === 'gitlab') {
    const commits = recs(b['commits']);
    // A branch moved to a commit GitLab already knows (a reset, a new branch)
    // lists none; `checkout_sha` says where it is now.
    const last = commits[commits.length - 1] ?? (text(b['checkout_sha']) ? { id: b['checkout_sha'] } : undefined);
    if (!last) return null;
    return {
      branch,
      sha: text(last['id']),
      message: text(rec(last)['message']),
      author: text(rec(rec(last)['author'])['name']),
      repoUrl: url(rec(b['project'])['git_http_url']),
      changedFiles: changedFilesFrom(commits),
      commitsListed: commits.length,
    };
  }

  // GitHub & Gitea share the same shape.
  const head = rec(b['head_commit']);
  const commits = recs(b['commits']);
  const withHead = [...commits, ...(Object.keys(head).length > 0 ? [head] : [])];
  // Gitea lists the first few commits and says how many there were: the file list is incomplete then.
  const truncated = Number(b['total_commits']) > commits.length;
  return {
    branch,
    sha: text(head['id']),
    message: text(head['message']),
    author: text(rec(head['author'])['username']),
    repoUrl: url(rec(b['repository'])['clone_url']),
    changedFiles: changedFilesFrom(withHead),
    commitsListed: truncated ? COMMIT_LIST_CAP : withHead.length,
  };
}

export interface PullRequestEvent {
  action: 'opened' | 'synchronize' | 'reopened' | 'closed';
  prNumber: number;
  branch: string;
  sha: string;
  title: string;
  author: string;
  repoUrl?: string;
  merged?: boolean;
}

/** Whether this request is a pull request / merge request event. */
export function isPullRequest(headers: Record<string, string | string[] | undefined>, provider: Provider): boolean {
  const h = (k: string) => (typeof headers[k] === 'string' ? headers[k] : undefined);
  if (provider === 'github' || provider === 'gitea') {
    return h('x-github-event') === 'pull_request' || h('x-gitea-event') === 'pull_request';
  }
  if (provider === 'bitbucket') return (h('x-event-key') ?? '').startsWith('pullrequest:');
  return h('x-gitlab-event') === 'Merge Request Hook';
}

/** Parse a pull request / merge request payload into structured fields. */
export function parsePullRequest(
  body: unknown,
  provider: Provider,
  headers: Record<string, string | string[] | undefined> = {},
): PullRequestEvent | null {
  const b = body as Json;
  if (!b) return null;

  if (provider === 'bitbucket') {
    const pr = rec(b['pullrequest']);
    // r187: Bitbucket sends the event key ONLY in the `X-Event-Key` header
    // (isPullRequest already reads it there). Reading `event_key` from the
    // body made every PR event "opened": a merged or declined PR redeployed
    // its preview instead of destroying it, and comment/approval events
    // redeployed too. Unknown pullrequest:* events are ignored.
    const header = headers['x-event-key'];
    const key = typeof header === 'string' ? header : text(b['event_key']);
    const actions: Record<string, PullRequestEvent['action']> = {
      'pullrequest:created': 'opened',
      'pullrequest:updated': 'synchronize',
      'pullrequest:fulfilled': 'closed',
      'pullrequest:rejected': 'closed',
    };
    const action = Object.hasOwn(actions, key) ? actions[key] : undefined;
    if (!action) return null;
    const source = rec(pr['source']);
    // 0.16.14: the SOURCE repository — a fork's PR read as the destination
    // repository and its preview cloned the wrong repository at the fork's
    // branch name. The top-level `repository` is the fallback.
    const fullName = text(rec(source['repository'])['full_name']) || text(rec(b['repository'])['full_name']);
    const prNumber = count(pr['id']);
    const branch = text(rec(source['branch'])['name']);
    if (!prNumber || !branch) return null;
    return {
      action,
      prNumber,
      branch,
      sha: text(rec(source['commit'])['hash']),
      title: text(pr['title']),
      author: text(rec(pr['author'])['display_name']),
      repoUrl: fullName ? `https://bitbucket.org/${fullName}.git` : undefined,
      merged: key === 'pullrequest:fulfilled',
    };
  }

  if (provider === 'gitlab') {
    const attrs = rec(b['object_attributes']);
    const rawAction = text(attrs['action']);
    let action: PullRequestEvent['action'] = 'opened';
    if (rawAction === 'close' || rawAction === 'merge') action = 'closed';
    else if (rawAction === 'update') {
      // A label or title edited after the end is not a new state of the branch.
      if (['closed', 'merged', 'locked'].includes(text(attrs['state']))) return null;
      action = 'synchronize';
    } else if (rawAction === 'reopen') action = 'reopened';
    else if (rawAction === 'open') action = 'opened';
    else return null;

    const prNumber = count(attrs['iid']);
    const branch = text(attrs['source_branch']);
    const lastCommit = rec(attrs['last_commit']);
    const sha = text(lastCommit['id']) || text(attrs['last_commit_id']);
    const title = text(attrs['title']);
    const author = text(rec(attrs['author'])['name']) || text(rec(lastCommit['author'])['name']);
    // 0.16.14: the SOURCE project (`object_attributes.source`), which is the
    // fork for a fork's MR; the target `project` is the fallback.
    const repoUrl = url(rec(attrs['source'])['git_http_url']) ?? url(rec(b['project'])['git_http_url']);
    if (!prNumber || !branch) return null;
    return {
      action,
      prNumber,
      branch,
      sha,
      title,
      author,
      repoUrl,
      merged: rawAction === 'merge',
    };
  }

  // GitHub & Gitea
  const rawAction = text(b['action']);
  let action: PullRequestEvent['action'] = 'opened';
  if (rawAction === 'closed') action = 'closed';
  // Gitea and Forgejo say `synchronized`.
  else if (rawAction === 'synchronize' || rawAction === 'synchronized') action = 'synchronize';
  else if (rawAction === 'reopened') action = 'reopened';
  else if (rawAction === 'opened') action = 'opened';
  else return null;

  const pr = rec(b['pull_request']);
  const prNumber = count(b['number']) || count(pr['number']);
  const head = rec(pr['head']);
  const branch = text(head['ref']);
  const sha = text(head['sha']);
  const title = text(pr['title']);
  const author = text(rec(pr['user'])['login']);
  const repoUrl = url(rec(head['repo'])['clone_url']);
  const merged = Boolean(pr['merged']);
  if (!prNumber || !branch) return null;

  return {
    action,
    prNumber,
    branch,
    sha,
    title,
    author,
    repoUrl,
    merged,
  };
}
