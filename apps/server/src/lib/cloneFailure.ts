import type { CloneCreds } from './git.js';
import { HttpError } from './errors.js';
import { EgressBlockedError } from './egressGuard.js';
import { GIT_HOST_OF_REGISTRY } from './registryGitHosts.js';

/**
 * F1012: the clone-failure classifier, shared by the analysis routes
 * (modules/insights.ts, F1006/F1009) and the deploy pipeline. It lives apart
 * from lib/git.ts on purpose: tests that mock git.ts wholesale would
 * otherwise lose it.
 */

/** A repository URL safe to repeat to the client: userinfo removed. */
export function displayRepoUrl(repoUrl: string): string {
  try {
    const url = new URL(repoUrl);
    url.username = '';
    url.password = '';
    return url.toString().slice(0, 200);
  } catch {
    // The URL parser refused it; the userinfo, to its last `@`, still goes (F389).
    return repoUrl.replace(/\/\/[^/\s'"]+@/, '//').slice(0, 200);
  }
}

/**
 * A repository URL as an address: without its credential. The user of an SSH
 * remote (`ssh://git@host/…`) is part of the address and stays; its password,
 * and all of an http(s) URL's userinfo (a token may be the user), go.
 */
export function repoAddress(repoUrl: string): string {
  return repoUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/\s]*)@/i, (_all, scheme: string, userinfo: string) => {
    const user = /^ssh:/i.test(scheme) ? userinfo.split(':')[0] : '';
    return user ? `${scheme}${user}@` : scheme;
  });
}

/** git's stderr for a log, with any credential this checkout used removed. */
export function redactGitOutput(text: string, creds: CloneCreds | undefined): string {
  // The userinfo runs to the LAST `@` before the path, as git/curl and URL parsing read it
  // (F389): a password holding a raw `@` is one secret, and stopping at the first `@`
  // left its tail (`//***@ss@host`) in the deploy log.
  let out = text.replace(/\/\/[^/\s'"]+@/g, '//***@');
  const token = creds?.token;
  if (token) {
    for (const piece of [encodeURIComponent(token), token]) out = out.split(piece).join('[redacted]');
  }
  return out.slice(0, 2000);
}

/** The other way out for a registry source, where its provider also hosts the repository (lib/sourceCreds.ts `registryServesRepo`). */
function bindRegistryAdvice(repoUrl: string): string {
  const pair = Object.entries(GIT_HOST_OF_REGISTRY).find(([, host]) => {
    try {
      const url = new URL(repoUrl);
      return url.protocol === 'https:' && url.hostname === host;
    } catch {
      return false;
    }
  });
  return pair ? ` If this credential is also valid for ${pair[1]}, you can instead add ${pair[0]} to the source's registry hosts (System → Sources).` : '';
}

export interface ClassifiedCloneFailure {
  code: 'branch_not_found' | 'repo_unreachable';
  /** A fixed reason class — never git's own text. */
  reason: string;
  /** What to do. Built from constants and the branch name only. */
  advice: string;
  /** The failing clone was a submodule of the repository. */
  submodule: boolean;
}

/** Classes the analysis message has always printed without a "(reason: …)" part. */
export const UNNAMED_IN_ANALYSIS = new Set(['branch not found', 'HTTP redirect']);

/**
 * F1006/F1009: classify a failed clone from git's own stderr (simple-git puts
 * it in the error message) into a reason class and advice. Nothing git printed
 * is repeated. Anything unrecognised is returned as null and keeps its
 * previous handling.
 */
export function classifyCloneFailure(err: unknown, branch: string, creds: CloneCreds | undefined, repoUrl: string): ClassifiedCloneFailure | null {
  if (!(err instanceof Error) || err instanceof HttpError || err instanceof EgressBlockedError) return null;
  const text = err.message;
  const submodule = /into submodule path/i.test(text);
  // F1012: a deploy (no --branch clone) fails on the checkout instead: "pathspec '<branch>' did not match".
  if (/Remote branch .+ not found in upstream|Could not find remote branch/i.test(text) || text.includes(`pathspec '${branch}' did not match`)) {
    return {
      code: 'branch_not_found',
      reason: 'branch not found',
      advice: `branch "${branch}" does not exist in the repository. Pick an existing branch.`,
      submodule,
    };
  }
  // 0.15.8: a source that pins its git host's SSH keys refused a key that
  // differs from the pinned one. That is a decision for the operator (the host
  // rotated its key, or someone is in the way), not a network problem.
  if (creds?.pinHostKeys && /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) {
    return {
      code: 'repo_unreachable',
      reason: 'pinned host key changed',
      advice:
        'the Git host presented an SSH key that differs from the one this source pinned. If the host really rotated its key, reset the pinned host keys on the source (System → Sources) and deploy again; if you did not expect a change, do not deploy: something may be intercepting the connection.',
      submodule,
    };
  }
  if (/returned error: 30[1278]\b/i.test(text)) {
    return {
      code: 'repo_unreachable',
      reason: 'HTTP redirect',
      advice: 'the Git host answered with a redirect, which NineDeploy does not follow. If the repository was renamed or moved, use its current URL.',
      submodule,
    };
  }
  if (
    /repository '[^']*' not found|Repository not found|Authentication failed|could not read (Username|Password)|terminal prompts disabled|Invalid username or (password|token)|HTTP Basic: Access denied|returned error: 40[134]\b|Permission denied \(publickey|Could not read from remote repository|could not be found or you don't have permission/i.test(
      text,
    )
  ) {
    // F1009: a fixed reason class (never git's own text) so the user can tell
    // "the credential was refused" from "the repository is invisible to it".
    const reason = /returned error: 403\b/i.test(text)
      ? 'HTTP 403 (permission denied)'
      : /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Invalid username or (password|token)|HTTP Basic: Access denied|returned error: 401\b|Permission denied \(publickey/i.test(text)
        ? 'authentication failed'
        : 'repository not found or no access';
    if (!creds?.token && !creds?.deployKey) {
      return {
        code: 'repo_unreachable',
        reason,
        advice:
          creds?.type === 'registry'
            ? `the repository was not found, or it is private. The selected source is a registry credential: it is used for image pulls and was not sent to this Git host — select a Git source (access token, deploy key or GitHub App) that has access to the repository.${bindRegistryAdvice(repoUrl)}`
            : 'the repository was not found, or it is private — select a Git credential that has access to it.',
        submodule,
      };
    }
    const detail =
      reason === 'authentication failed'
        ? 'the Git host refused the selected credential (an expired, revoked or mistyped token, or a deploy key it does not accept).'
        : reason === 'HTTP 403 (permission denied)'
          ? 'the selected credential was accepted but denied access to this repository.'
          : 'the repository was not found or the selected credential has no access to it.';
    // 0.13: a GitHub App installation token is not a PAT — its fix is the
    // installation's repository selection, not a token's scopes.
    const githubApp = creds.type === 'github_app' && !!creds.token && reason !== 'authentication failed';
    const github =
      !githubApp &&
      !!creds.token &&
      reason !== 'authentication failed' &&
      (creds.type === 'github' || /^https?:\/\/(www\.)?github\.com\//i.test(displayRepoUrl(repoUrl)));
    return {
      code: 'repo_unreachable',
      reason,
      advice: `${detail}${
        github
          ? " For a fine-grained GitHub token, add this repository to the token's repository access; fine-grained tokens also need Contents: Read-only (organization repositories may also need the token approved or SSO-authorized). A classic token needs the repo scope."
          : githubApp
            ? " For a GitHub App source, add this repository to the installation's repository access (Installed GitHub Apps → Configure) and check that the installation is not suspended."
            : ''
      }`,
      submodule,
    };
  }
  // Not a bare "unable to access": git also says that for an HTTP 5xx, where the host WAS reached.
  if (/Could not resolve host|Failed to connect|Could not connect to server|Connection (timed out|refused|reset)|SSL certificate problem|certificate verif|\bSSL\b.*(connect|handshake)|schannel|Host key verification failed|Could not resolve hostname|Network is unreachable/i.test(text)) {
    const reason = /SSL certificate problem|certificate verif|\bSSL\b.*(connect|handshake)|schannel|Host key verification failed/i.test(text)
      ? 'TLS or host-key verification failed'
      : 'could not resolve/connect';
    return { code: 'repo_unreachable', reason, advice: 'the Git host could not be reached from the panel (DNS, network or TLS failure).', submodule };
  }
  return null;
}

/**
 * For the readers that report git's own text (CI, polling): with a registry
 * source attached, git's "authentication failed" does not say that no
 * credential was sent. Any other error is returned as it is.
 */
export function explainRegistrySourceClone(err: unknown, branch: string, creds: CloneCreds | undefined, repoUrl: string): unknown {
  if (creds?.type !== 'registry') return err;
  const failure = classifyCloneFailure(err, branch, creds, repoUrl);
  return failure ? new Error(`Could not read ${displayRepoUrl(repoUrl)} (${failure.reason}): ${failure.advice}`) : err;
}
