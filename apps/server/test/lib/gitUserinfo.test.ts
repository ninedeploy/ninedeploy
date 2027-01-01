/** A repository URL's userinfo runs to the last `@` before the path (F389): every mask and comparison honours it. */
import { describe, expect, it } from 'vitest';
import { injectToken, maskUrl, sameRemote, toSshUrl } from '../../src/lib/git.js';
import { displayRepoUrl } from '../../src/lib/cloneFailure.js';
import { vetCloneTarget } from '../../src/lib/gitEgress.js';
import { deployKeyCloneUrl } from '../../src/lib/remoteDeploy.js';

const RAW = 'https://user:p@ss@example.invalid/org/repo';

describe('a repository password holding a raw @', () => {
  it('control: a password without an @ is masked, compared and displayed as before', () => {
    expect(maskUrl('https://user:secret@example.invalid/org/repo')).toBe('https://***@example.invalid/org/repo');
    expect(sameRemote('https://example.invalid/org/repo', 'https://user:secret@example.invalid/org/repo.git/')).toBe(true);
    expect(sameRemote('https://example.invalid/org/repo', 'git@example.invalid:org/other-repo.git')).toBe(false);
    expect(displayRepoUrl('https://user:secret@example.invalid/org/repo')).toBe('https://example.invalid/org/repo');
  });

  it('the deploy log line hides the whole password', () => {
    expect(maskUrl(RAW)).toBe('https://***@example.invalid/org/repo');
    expect(maskUrl(RAW)).not.toContain('ss@');
    expect(maskUrl('https://user:it\'s "a" pass@example.invalid/org/repo')).toBe('https://***@example.invalid/org/repo');
  });

  it('a scrubbed origin still matches the configured URL, so a deploy does not re-clone every time', () => {
    expect(sameRemote('https://example.invalid/org/repo', RAW)).toBe(true);
    expect(sameRemote('https://example.invalid/org/repo', `${RAW}.git/`)).toBe(true);
    expect(sameRemote('https://example.invalid/org/other-repo', RAW)).toBe(false);
  });

  it('a displayed URL that the URL parser refuses hides the whole password too', () => {
    expect(displayRepoUrl('https://user:p@ss@exa mple.invalid/org/repo')).toBe('https://exa mple.invalid/org/repo');
  });
});

describe.each([['on the panel', toSshUrl], ['on a node', deployKeyCloneUrl]])('a deploy key %s dials the host that was vetted', (_where, sshForm) => {
  it('drops the userinfo, which git would read the host from', () => {
    expect(sshForm('https://github.com/org/repo.git')).toBe('git@github.com:org/repo.git');
    for (const user of ['me:pass', '10.0.0.5:x', '[10.0.0.5]', 'a@b']) expect(sshForm(`https://${user}@github.com/org/repo`), user).toBe('git@github.com:org/repo.git');
  });
});

describe('injectToken: the credential git sends is the configured one', () => {
  /** What git/curl will send: the userinfo as a URL parser reads it (to the last `@`). */
  const sent = (cloneUrl: string) => {
    const u = new URL(cloneUrl);
    return { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password), host: u.host, path: u.pathname };
  };

  it('control: a URL without userinfo gets the token, percent-encoded, with the source type\'s user', () => {
    expect(sent(injectToken('https://github.com/org/repo.git', 'tok'))).toEqual({ user: 'x-access-token', pass: 'tok', host: 'github.com', path: '/org/repo.git' });
    expect(sent(injectToken('https://gitlab.com/org/repo.git', 'p@ss:w', 'gitlab'))).toEqual({ user: 'oauth2', pass: 'p@ss:w', host: 'gitlab.com', path: '/org/repo.git' });
  });

  it('refuses an address whose host the egress gate reads differently, so the token cannot go to a host nobody vetted', async () => {
    for (const url of ['https://github.com\\owner\\repo?@evil.example/x', 'https://github.com#@evil.example/x', 'https://github.com?@evil.example/x']) {
      expect(new URL(url).host, url).toBe('github.com');
      expect(() => injectToken(url, 'tok'), url).toThrow(/percent-encoded/);
      // The gate itself refuses it, so a clone without a token and a submodule are covered.
      await expect(vetCloneTarget(url), url).rejects.toThrow(/before its path/);
    }
  });

  it('a URL that already carries credentials sends the configured token instead', () => {
    expect(sent(injectToken('https://user:pass@github.com/org/repo.git', 'tok'))).toEqual({ user: 'x-access-token', pass: 'tok', host: 'github.com', path: '/org/repo.git' });
    expect(sent(injectToken('https://user:p@ss@github.com/org/repo.git', 'tok'))).toEqual({ user: 'x-access-token', pass: 'tok', host: 'github.com', path: '/org/repo.git' });
  });
});
