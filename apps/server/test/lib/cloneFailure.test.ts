import { describe, expect, it } from 'vitest';
import { classifyCloneFailure, redactGitOutput } from '../../src/lib/cloneFailure.js';

const CHANGED = [
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
  '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
  'Host key verification failed.',
  'fatal: Could not read from remote repository.',
].join('\n');

describe('classifyCloneFailure: a pinned SSH host key', () => {
  it('names the pinned key and says how to recover, instead of calling it a network failure', () => {
    const failure = classifyCloneFailure(new Error(CHANGED), 'main', { deployKey: 'k', pinHostKeys: true }, 'git@github.com:o/r.git');
    expect(failure).toMatchObject({ code: 'repo_unreachable', reason: 'pinned host key changed', submodule: false });
    expect(failure?.advice).toContain('reset the pinned host keys');
    expect(failure?.advice).toContain('System → Sources');
  });

  it('keeps the old classification when the source does not pin', () => {
    const failure = classifyCloneFailure(new Error(CHANGED), 'main', { deployKey: 'k' }, 'git@github.com:o/r.git');
    expect(failure?.reason).not.toBe('pinned host key changed');
  });

  it('does not mistake an authentication failure on a pinning source for a key change', () => {
    const failure = classifyCloneFailure(new Error('git@github.com: Permission denied (publickey).'), 'main', { deployKey: 'k', pinHostKeys: true }, 'git@github.com:o/r.git');
    expect(failure?.reason).toBe('authentication failed');
  });
});

describe('redactGitOutput: a password holding a raw @', () => {
  const stderr = (url: string): string => `fatal: unable to access '${url}': Could not resolve host: example.invalid`;

  it('is masked whole, to the last @ before the path, with or without a matching credential object', () => {
    for (const creds of [undefined, { token: 'other' }]) {
      const out = redactGitOutput(stderr('https://user:p@ss@example.invalid/org/repo/'), creds);
      expect(out).toBe(stderr('https://***@example.invalid/org/repo/'));
      expect(out).not.toContain('ss@');
    }
  });

  it('control: a password without an @ is still masked whole, and the known token wherever it appears', () => {
    expect(redactGitOutput(stderr('https://user:secret@example.invalid/org/repo/'), undefined)).toBe(stderr('https://***@example.invalid/org/repo/'));
    expect(redactGitOutput(stderr('https://x:p%40ss@example.invalid/org/repo/'), { token: 'p@ss' })).not.toContain('p%40ss');
  });
});
