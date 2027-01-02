import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { EgressBlockedError } from '../../src/lib/egressGuard.js';
import { assertCloneTargetAllowed, curlResolveEntry, vetCloneTarget } from '../../src/lib/gitEgress.js';

const h = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: h.lookup }));

afterEach(() => {
  delete process.env['NINEDEPLOY_ALLOW_PRIVATE_EGRESS'];
  vi.clearAllMocks();
});

describe('assertCloneTargetAllowed (git SSRF gate)', () => {
  it('blocks https remotes aimed at the metadata service / loopback', async () => {
    await expect(assertCloneTargetAllowed('https://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
    await expect(assertCloneTargetAllowed('http://127.0.0.1:3000/admin')).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('blocks ssh remotes whose host is a private literal', async () => {
    await expect(
      assertCloneTargetAllowed('ssh://deploy@10.1.2.3:2222/srv/repo.git'),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('blocks scp-style git remotes on private hosts', async () => {
    await expect(assertCloneTargetAllowed('git@192.168.1.10:nine/app.git')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('allows https remotes whose DNS answers are public', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }, { address: '2606:50c0:8000::153' }]);
    await expect(assertCloneTargetAllowed('https://github.com/acme/app.git')).resolves.toBeUndefined();
    expect(h.lookup).toHaveBeenCalledWith('github.com', { all: true });
  });

  it('blocks ssh remotes when ANY DNS answer is private (mixed answers)', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }, { address: '172.16.0.9' }]);
    await expect(assertCloneTargetAllowed('ssh://git@git.corp.example/team/app.git')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('lets unknown-scheme shapes pass untouched (the URL schema owns them)', async () => {
    await expect(assertCloneTargetAllowed('not a url at all')).resolves.toBeUndefined();
  });

  it('blocks git:// remotes aimed at the cloud metadata service (SSRF guard)', async () => {
    // git:// (Git protocol, port 9418) to 169.254.169.254 reaches the instance
    // metadata service and can leak IAM credentials and instance metadata.
    await expect(assertCloneTargetAllowed('git://169.254.169.254/team/repo')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('blocks git:// remotes on private LAN addresses (SSRF guard)', async () => {
    await expect(assertCloneTargetAllowed('git://10.0.0.5/team/repo.git')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
    await expect(assertCloneTargetAllowed('git://192.168.1.100/repo.git')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('blocks git:// remotes on localhost (SSRF guard)', async () => {
    await expect(assertCloneTargetAllowed('git://localhost/team/repo.git')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('allows git:// remotes when the host resolves to a public address', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }, { address: '2606:50c0:8000::153' }]);
    await expect(assertCloneTargetAllowed('git://github.com/owner/repo.git')).resolves.toBeUndefined();
  });

  it('is disabled by NINEDEPLOY_ALLOW_PRIVATE_EGRESS=1 (self-hosted LAN remotes)', async () => {
    process.env['NINEDEPLOY_ALLOW_PRIVATE_EGRESS'] = '1';
    // No DNS lookup needed — the escape hatch short-circuits before parsing.
    await expect(assertCloneTargetAllowed('http://169.254.169.254/latest/meta-data/')).resolves.toBeUndefined();
    expect(h.lookup).not.toHaveBeenCalled();
  });
});

describe('vetCloneTarget (r355 — the gate returns what it vetted)', () => {
  it('returns the vetted addresses of an https remote for git to be pinned to', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }, { address: '2606:50c0:8000::153' }]);
    await expect(vetCloneTarget('https://user:tok@GitHub.com/acme/app.git')).resolves.toEqual({
      host: 'github.com',
      port: 443,
      addresses: ['140.82.121.4', '2606:50c0:8000::153'],
    });
    expect(h.lookup).toHaveBeenCalledTimes(1);
  });

  it('uses the default http port and an explicit one', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }]);
    await expect(vetCloneTarget('http://git.example.com/a.git')).resolves.toMatchObject({ port: 80 });
    await expect(vetCloneTarget('https://git.example.com:8443/a.git')).resolves.toMatchObject({ port: 8443 });
  });

  it('still refuses when any answer is private — nothing is pinned to a private address', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }, { address: '169.254.169.254' }]);
    await expect(vetCloneTarget('https://rebind.example/a.git')).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('returns no pin for IP literals, ssh/scp/git:// remotes, and when private egress is allowed', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }]);
    await expect(vetCloneTarget('https://140.82.121.4/a.git')).resolves.toBeNull();
    await expect(vetCloneTarget('ssh://git@github.com/a.git')).resolves.toBeNull();
    await expect(vetCloneTarget('git@github.com:a/b.git')).resolves.toBeNull();
    await expect(vetCloneTarget('git://github.com/a/b.git')).resolves.toBeNull();
    process.env['NINEDEPLOY_ALLOW_PRIVATE_EGRESS'] = '1';
    await expect(vetCloneTarget('https://github.com/a.git')).resolves.toBeNull();
  });

  it('formats a CURLOPT_RESOLVE entry, bracketing IPv6', () => {
    expect(curlResolveEntry({ host: 'github.com', port: 443, addresses: ['140.82.121.4', '2606:50c0:8000::153'] })).toBe(
      'github.com:443:140.82.121.4,[2606:50c0:8000::153]',
    );
  });
});

describe('gate parses remotes the way git dials them (F352/F353)', () => {
  it.each(['ssh://10.0.0.5%2F@github.com/x', 'git://169.254.169.254%2f@github.com/x', 'ssh://github.com%4010.0.0.5/x', 'ssh://git@%5B::1%5D@github.com/x', 'ssh://[10.0.0.5]@github.com/x', 'ssh://git@[10.0.0.5]@github.com/x', 'git://[169.254.169.254]@github.com/x'])(
    'refuses %s: git would read another host from it',
    async (remote) => {
      await expect(vetCloneTarget(remote)).rejects.toThrow(/before its host/);
    },
  );

  it.each(['ssh://github.com/x@[10.0.0.5]/y', 'ssh://git@github.com/x%40%5B10.0.0.5%5D/y', 'git://github.com/x@[169.254.169.254]/y', 'https://github.com/x@[10.0.0.5]/y'])(
    'refuses %s: git takes a "@[" in the path as the start of the host',
    async (remote) => {
      await expect(vetCloneTarget(remote)).rejects.toThrow(/not before its host/);
    },
  );

  it('still takes an IPv6 host behind a user name', async () => {
    await expect(vetCloneTarget('ssh://git@[2606:4700:4700::1111]/a/b.git')).resolves.toBeNull();
    await expect(vetCloneTarget('ssh://git@[::1]/a/b.git')).rejects.toThrow(/loopback|private|internal/i);
  });

  it.each(['ssh+git://git@10.0.0.5/x', 'git+ssh://git@10.0.0.5/x', 'ftp://10.0.0.5/x'])('vets %s, which a submodule may name', async (remote) => {
    await expect(vetCloneTarget(remote)).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('still takes an encoded @ in an ssh user name, and encoded credentials over https', async () => {
    await expect(vetCloneTarget('ssh://me%40corp@github.com/a/b.git')).resolves.toBeNull();
    await expect(vetCloneTarget('https://me:p%2Fw%3A@github.com/a/b.git')).resolves.toMatchObject({ host: 'github.com' });
  });

  it('F352: blocks scp-style remotes with any user or a bracketed host', async () => {
    // git dials `deploy@10.0.0.5`, `git@::1`, `10.0.0.5` for these — the gate
    // used to recognise only `git@<host>:` and judged `git@[::1]` on host `[`.
    for (const url of [
      'deploy@10.0.0.5:team/app.git',
      'git@[::1]:repo',
      'git@[169.254.169.254]:repo',
      'a@b@10.0.0.5:repo',
      '10.0.0.5:repo',
      '[127.0.0.1]:repo',
    ]) {
      await expect(assertCloneTargetAllowed(url), url).rejects.toBeInstanceOf(EgressBlockedError);
    }
    expect(h.lookup).not.toHaveBeenCalled();
  });

  it('F352: public scp-style remotes still pass, whatever the user or brackets', async () => {
    h.lookup.mockResolvedValue([{ address: '140.82.121.4' }]);
    await expect(assertCloneTargetAllowed('deploy@github.com:acme/app.git')).resolves.toBeUndefined();
    await expect(assertCloneTargetAllowed('git@[github.com]:acme/app.git')).resolves.toBeUndefined();
    expect(h.lookup.mock.calls.map((c) => c[0])).toEqual(['github.com', 'github.com']);
    await expect(assertCloneTargetAllowed('/srv/repos/app.git')).resolves.toBeUndefined();
  });

  it('F353: refuses ssh:// and git:// URLs the URL parser rejects (git dials the bracketed host)', async () => {
    for (const url of ['ssh://git@[10.0.0.5]/team/app.git', 'git://[127.0.0.1]:9418/repo', 'ssh://git@[localhost]/x']) {
      await expect(assertCloneTargetAllowed(url), url).rejects.toBeInstanceOf(EgressBlockedError);
    }
    const err = await assertCloneTargetAllowed('ssh://user:s3cret@[10.0.0.5]/x').catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain('s3cret');
  });

  it('F2517: blocks mixed/uppercase git:// schemes targeting private addresses', async () => {
    for (const url of ['GIT://169.254.169.254/org/repo.git', 'GiT://10.0.0.5/org/repo.git', 'Git://127.0.0.1/org/repo.git', 'GIT://[10.0.0.5]/r']) {
      await expect(assertCloneTargetAllowed(url), url).rejects.toBeInstanceOf(EgressBlockedError);
    }
    await expect(assertCloneTargetAllowed('GIT://1.1.1.1/org/repo.git')).resolves.toBeUndefined();
  });
});

// Silence unused-import lint on node:test-less environments.
afterAll(() => undefined);
