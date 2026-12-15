import { describe, expect, it, vi } from 'vitest';

// The egress gate resolves DNS; tests never touch the network (r099).
const egressMocks = vi.hoisted(() => ({ assertCloneTargetAllowed: vi.fn(async (_url: string) => undefined) }));
vi.mock('../../src/lib/gitEgress.js', () => egressMocks);

import { createRemoteComposeBuilder } from '../../src/engine/builders/remoteCompose.js';
import { RemoteDeployUnsupportedError } from '../../src/engine/builders/remoteDocker.js';
import type { BuildContext } from '../../src/engine/types.js';

/**
 * Remote Compose builder — brings a compose stack up on a registered node.
 *
 * r037. Most of the one-click template catalogue is compose-shaped, so until
 * this existed multi-node worked for hand-rolled docker services and nothing
 * else: the entire template library was unavailable on a node.
 *
 * The ORDER is the part worth pinning. Preflight (`config`, then `pull`) runs
 * while the previous revision is still serving, so a broken `${VAR}` reference
 * or a bad tag fails the deployment without ever having torn the live stack
 * down — the same ordering the local builder uses and for the same reason.
 */

type AgentCall = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
) => Promise<{ exitCode: number; lines: string[] }>;

function fakeAgent(overrides: Record<string, { exitCode: number; lines: string[] }> = {}) {
  const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
  const agent: AgentCall = async (op, params, sink) => {
    calls.push({ op, params });
    sink(`${op} ok`);
    if (overrides[op]) return overrides[op]!;
    // r660: a current agent names its capabilities in the sealed ping.
    if (op === 'agent.ping') return { exitCode: 0, lines: ['ND-AGENT {"version":"0.10.42","caps":["build-path-guard","workspace.remove"]}'] };
    if (op === 'docker.inspect') return { exitCode: 0, lines: ['running|healthy|0|0'] };
    return { exitCode: 0, lines: [] };
  };
  return { agent, calls, ops: () => calls.map((c) => c.op) };
}

const svc = (over: Record<string, unknown> = {}) =>
  ({
    id: 1,
    name: 'ghost',
    slug: 'ghost',
    type: 'compose',
    composeService: 'ghost',
    composeContent: 'services:\n  ghost:\n    image: ghost:5\n',
    repoUrl: null,
    branch: null,
    port: 2368,
    healthPath: '/',
    serverId: 4,
    ...over,
  }) as never;

const ctx = (over: Partial<BuildContext> = {}): BuildContext =>
  ({
    deploymentId: 7,
    service: svc(),
    workDir: '/tmp/x',
    commitSha: '',
    env: {},
    log: () => undefined,
    ...over,
  }) as BuildContext;

describe('remote compose builder — inline stacks', () => {
  it('ships the YAML to the node and brings the project up', async () => {
    const { agent, calls, ops } = fakeAgent();
    const runtime = await createRemoteComposeBuilder(agent).buildAndRun(ctx());

    const write = calls.find((c) => c.op === 'file.writeWorkspace')!;
    expect(write.params).toMatchObject({
      workspace: 'ghost',
      // `kind` is an enum, never a filename, so no caller can steer the write.
      kind: 'compose',
      content: 'services:\n  ghost:\n    image: ghost:5\n',
    });
    expect(ops()).toContain('docker.composeUp');
    expect(calls.find((c) => c.op === 'docker.composeUp')!.params).toMatchObject({
      project: 'ndcmp-ghost',
      file: 'docker-compose.yml',
    });
    expect(runtime.runtimeId).toBe('ndcmp-ghost-ghost-1');
  });

  it('runs both preflight gates before touching the live stack', async () => {
    const { agent, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx());

    const order = ops();
    expect(order.indexOf('docker.composeConfig')).toBeLessThan(order.indexOf('docker.composeUp'));
    expect(order.indexOf('docker.composePull')).toBeLessThan(order.indexOf('docker.composeUp'));
  });

  it('N15: the revision `up` replaces keeps its last lines in the moment before it — after every gate — and a history that fails fails no deploy', async () => {
    const { agent, ops } = fakeAgent();
    let opsWhenKept: string[] = [];
    const keepReplacedLogs = vi.fn(async () => {
      opsWhenKept = ops();
    });
    await createRemoteComposeBuilder(agent).buildAndRun(ctx({ keepReplacedLogs }));
    expect(keepReplacedLogs).toHaveBeenCalledTimes(1);
    // The pull is done (the revision printed through it) and `up` is the very next call the node sees.
    expect(opsWhenKept).toContain('docker.composePull');
    expect(ops().indexOf('docker.composeUp')).toBe(opsWhenKept.length);
    // A gate that refuses stops before it, so nothing is kept: the revision still runs.
    keepReplacedLogs.mockClear();
    const refusing = fakeAgent();
    const refusingAgent: AgentCall = async (op, params, sink) => {
      if (op === 'docker.composeConfig') throw new Error('services.ghost Additional property foo is not allowed');
      return refusing.agent(op, params, sink);
    };
    await expect(createRemoteComposeBuilder(refusingAgent).buildAndRun(ctx({ keepReplacedLogs }))).rejects.toThrow(/foo is not allowed/);
    expect(keepReplacedLogs).not.toHaveBeenCalled();
    expect(refusing.ops()).not.toContain('docker.composeUp');
    // A keeper that throws is a bug in the history, not in the deploy: the stack still goes up.
    const up = fakeAgent();
    const runtime = await createRemoteComposeBuilder(up.agent).buildAndRun(
      ctx({
        keepReplacedLogs: async () => {
          throw new Error('EACCES: permission denied');
        },
      }),
    );
    expect(runtime.runtimeId).toBe('ndcmp-ghost-ghost-1');
    expect(up.ops()).toContain('docker.composeUp');
  });

  it('r590: never tears the live stack down during a deploy — up --build builds before it recreates', async () => {
    // The local builder used to `down` BEFORE `up --build`, making build time
    // downtime. The remote one never runs `down` on a deploy: compose's own
    // `up --build` builds every image before it recreates a single container,
    // so a failed build leaves the previous revision serving.
    const { agent, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx());
    expect(ops()).not.toContain('docker.composeDown');

    const failing: AgentCall = async (op, params, sink) => {
      if (op === 'docker.composeUp') throw new Error('failed to solve: Dockerfile:3');
      return agent(op, params, sink);
    };
    const second = fakeAgent();
    const wrapped: AgentCall = async (op, params, sink) => {
      await second.agent(op, params, sink);
      return failing(op, params, sink);
    };
    await expect(createRemoteComposeBuilder(wrapped).buildAndRun(ctx())).rejects.toThrow(/failed to solve/);
    expect(second.ops()).not.toContain('docker.composeDown');
  });

  it('continues to up --build when the pre-pull is unavailable', async () => {
    const { agent, ops } = fakeAgent();
    const noPull: AgentCall = async (op, params, sink) => {
      // Older compose CLIs lack --ignore-buildable, and a build-only stack has
      // nothing to pull. Neither is a reason to fail before `up` has tried.
      if (op === 'docker.composePull') throw new Error('unknown flag: --ignore-buildable');
      return agent(op, params, sink);
    };
    const lines: string[] = [];
    await createRemoteComposeBuilder(noPull).buildAndRun(ctx({ log: (l) => lines.push(l) }));
    expect(ops()).toContain('docker.composeUp');
    expect(lines.join(String.fromCharCode(10))).toMatch(/pre-pull skipped/);
  });

  it('attaches the node proxy to the compose project network', async () => {
    const { agent, calls, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx());

    // The node's Traefik is on the shared `ninedeploy` network, but a compose
    // project creates its OWN default network — without this every domain on
    // the stack answers 502.
    const connect = calls.find((c) => c.op === 'docker.networkConnect')!;
    expect(connect.params).toMatchObject({
      network: 'ndcmp-ghost_default',
      container: 'ninedeploy-proxy',
    });
    expect(ops().indexOf('docker.networkConnect')).toBeGreaterThan(ops().indexOf('docker.composeUp'));
  });

  it('does not fail a healthy deploy because the proxy was already attached', async () => {
    const { agent } = fakeAgent();
    const already: AgentCall = async (op, params, sink) => {
      // docker reports an existing attachment as an error on every redeploy.
      if (op === 'docker.networkConnect') throw new Error('endpoint already exists in network');
      return agent(op, params, sink);
    };
    const lines: string[] = [];
    await expect(
      createRemoteComposeBuilder(already).buildAndRun(ctx({ log: (l) => lines.push(l) })),
    ).resolves.toMatchObject({ runtimeId: 'ndcmp-ghost-ghost-1' });
    expect(lines.join(String.fromCharCode(10))).toMatch(/already attached is normal/);
  });

  it('applies the platform restart policy after a successful up', async () => {
    const { agent, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx());
    // Compose offers no restart override, and a file without `restart:` leaves
    // every container dead after a reboot — on a node nobody is watching.
    expect(ops().indexOf('docker.composeRestartPolicy')).toBeGreaterThan(ops().indexOf('docker.composeUp'));
  });

  it('does not fail a deployed stack because the restart policy could not be set', async () => {
    const { agent } = fakeAgent();
    const flaky: AgentCall = async (op, params, sink) => {
      if (op === 'docker.composeRestartPolicy') throw new Error('docker update refused');
      return agent(op, params, sink);
    };
    const lines: string[] = [];
    await expect(
      createRemoteComposeBuilder(flaky).buildAndRun(ctx({ log: (l) => lines.push(l) })),
    ).resolves.toMatchObject({ runtimeId: 'ndcmp-ghost-ghost-1' });
    expect(lines.join(String.fromCharCode(10))).toMatch(/restart policy not applied/);
  });
});

describe('remote compose builder — secrets and attachments', () => {
  it('writes a dotenv the node can read, then deletes it', async () => {
    const { agent, calls, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx({ env: { TOKEN: 'abc' } }));

    const dotenv = calls.find((c) => c.op === 'file.writeWorkspace' && c.params['kind'] === 'dotenv')!;
    expect(dotenv.params['content']).toBe('TOKEN="abc"\n');
    // The stack has read it; leaving decrypted secrets on the node is exposure.
    expect(ops()).toContain('file.deleteWorkspace');
  });

  it('quotes and escapes dotenv values the way compose parses them', async () => {
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(
      // Unquoted values are truncated at the first " #", and double-quoted ones
      // undergo $VAR expansion from the CLI's own environment.
      ctx({ env: { A: 'abc #def', B: 'x$HOME', C: 'line1\nline2' } }),
    );
    const content = calls.find((c) => c.params['kind'] === 'dotenv')!.params['content'] as string;
    expect(content).toContain('A="abc #def"');
    expect(content).toContain('B="x\\$HOME"');
    expect(content).toContain('C="line1\\nline2"');
  });

  it('writes no dotenv at all when the service has no environment', async () => {
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx({ env: {} }));
    expect(calls.some((c) => c.params['kind'] === 'dotenv')).toBe(false);
  });

  it('adds volume attachments through a compose override that wins on merge', async () => {
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(
      ctx({
        volumeAttachments: [
          { volumeName: 'nd-data', containerPath: '/var/lib/data', readOnly: false },
          { volumeName: 'nd-ro', containerPath: '/ref', readOnly: true },
        ] as never,
      }),
    );

    const override = calls.find((c) => c.params['kind'] === 'compose-override')!;
    const body = override.params['content'] as string;
    expect(body).toContain('- "nd-data:/var/lib/data"');
    expect(body).toContain('- "nd-ro:/ref:ro"');
    // Externally-managed volumes: compose must not try to create them.
    expect(body).toContain('external: true');
    // Compose merges -f left to right, so the override has to be passed too —
    // writing the file and not naming it would silently drop the attachments.
    expect(calls.find((c) => c.op === 'docker.composeUp')!.params).toMatchObject({
      override: '.ninedeploy.compose.override.yml',
    });
  });

  it('passes no override when the service has no attachments', async () => {
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx());
    expect(calls.find((c) => c.op === 'docker.composeUp')!.params['override']).toBeUndefined();
  });

  it('r471: escapes a literal $ in the override mounts — remotely compose runs with the service .env in scope', async () => {
    // The .env carries the service's secrets; compose interpolates $VAR
    // inside every scalar, so a $ in containerPath must not read a secret
    // into the mount target.
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(
      ctx({
        volumeAttachments: [
          { volumeName: 'nd-data', containerPath: '/data/$CONFIG', readOnly: false },
        ] as never,
      }),
    );
    const body = calls.find((c) => c.params['kind'] === 'compose-override')!.params['content'] as string;
    expect(body).toContain('- "nd-data:/data/$$CONFIG"');
    // The single-$ form (what compose would interpolate) must not appear.
    expect(body).not.toContain('/data/$CONFIG"');
  });

  it('still removes the secret files when the up fails', async () => {
    const { agent, calls } = fakeAgent();
    const failing: AgentCall = async (op, params, sink) => {
      if (op === 'docker.composeUp') throw new Error('port is already allocated');
      return agent(op, params, sink);
    };
    await expect(
      createRemoteComposeBuilder(failing).buildAndRun(ctx({ env: { TOKEN: 'abc' } })),
    ).rejects.toThrow(/already allocated/);
    expect(calls.some((c) => c.op === 'file.deleteWorkspace')).toBe(true);
  });
});

describe('remote compose builder — repository stacks', () => {
  it('checks the repository out on the node and honours its compose path', async () => {
    const { agent, calls, ops } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(
      ctx({
        service: svc({ composeContent: null, repoUrl: 'https://github.com/acme/stack.git', branch: 'main' }),
        commitSha: 'abc1234',
        buildConfig: { dockerfilePath: '/deploy/compose.yml' } as never,
      }),
    );
    // r660: the agent is asked whether it can build safely BEFORE anything is cloned.
    expect(ops().slice(1, 6)).toEqual(['agent.ping', 'git.ensure', 'git.fetch', 'git.checkout', 'git.reset']);
    // A leading slash means "repo root" in the panel's field; on the node it
    // would be the filesystem root.
    expect(calls.find((c) => c.op === 'docker.composeUp')!.params).toMatchObject({
      file: 'deploy/compose.yml',
    });
  });

  it('runs the egress gate before the node clones, and stops when it refuses (r099)', async () => {
    const { agent, ops } = fakeAgent();
    egressMocks.assertCloneTargetAllowed.mockRejectedValueOnce(new Error('Refusing to send an outbound request'));
    await expect(
      createRemoteComposeBuilder(agent).buildAndRun(
        ctx({ service: svc({ composeContent: null, repoUrl: 'https://metadata.evil.example/s.git' }), commitSha: 'abc1234' }),
      ),
    ).rejects.toThrow(/Refusing to send an outbound request/);
    expect(egressMocks.assertCloneTargetAllowed).toHaveBeenCalledWith('https://metadata.evil.example/s.git');
    expect(ops()).not.toContain('git.ensure');
  });

  it('refuses a compose service with neither inline YAML nor a repository', async () => {
    const { agent } = fakeAgent();
    await expect(
      createRemoteComposeBuilder(agent).buildAndRun(
        ctx({ service: svc({ composeContent: null, repoUrl: null }) }),
      ),
    ).rejects.toThrow(RemoteDeployUnsupportedError);
  });
});

describe('remote compose builder — health and teardown', () => {
  const runtime = { runtimeId: 'ndcmp-ghost-ghost-1', port: 2368, healthPath: '/' };

  it('accepts a running container that declares no healthcheck', async () => {
    const { agent } = fakeAgent({ 'docker.inspect': { exitCode: 0, lines: ['running|none|0|0'] } });
    await expect(createRemoteComposeBuilder(agent).isHealthy(runtime, 5000)).resolves.toBe(true);
  });

  it('waits for a declared healthcheck instead of trusting `running`', async () => {
    vi.useFakeTimers();
    try {
      // An app that boots, stays `running` and never goes healthy is not green.
      const { agent } = fakeAgent({ 'docker.inspect': { exitCode: 0, lines: ['running|starting|0|0'] } });
      const promise = createRemoteComposeBuilder(agent).isHealthy(runtime, 4000);
      await vi.advanceTimersByTimeAsync(6000);
      await expect(promise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails fast on a crash-looping stack rather than burning the window', async () => {
    let restarts = 0;
    const agent: AgentCall = async (op) => {
      if (op !== 'docker.inspect') return { exitCode: 0, lines: [] };
      restarts += 2;
      return { exitCode: 0, lines: [`running|starting|0|${restarts}`] };
    };
    const lines: string[] = [];
    await expect(
      createRemoteComposeBuilder(agent).isHealthy(runtime, 30_000, 0, (l) => lines.push(l)),
    ).resolves.toBe(false);
    expect(lines.join(String.fromCharCode(10))).toMatch(/crash-looping/);
  });

  it('fails fast on a healthcheck that keeps failing', async () => {
    const { agent } = fakeAgent({ 'docker.inspect': { exitCode: 0, lines: ['running|unhealthy|20|0'] } });
    const lines: string[] = [];
    await expect(
      createRemoteComposeBuilder(agent).isHealthy(runtime, 30_000, 0, (l) => lines.push(l)),
    ).resolves.toBe(false);
    expect(lines.join(String.fromCharCode(10))).toMatch(/healthcheck keeps failing/);
  });

  it('pulls the container logs when the stack exited', async () => {
    const { agent, ops } = fakeAgent({ 'docker.inspect': { exitCode: 0, lines: ['exited|none|0|0'] } });
    await expect(createRemoteComposeBuilder(agent).isHealthy(runtime, 5000)).resolves.toBe(false);
    // The failure has to be diagnosable from the deploy log, not only the node.
    expect(ops()).toContain('docker.logs');
  });

  it('brings the project down by the name it minted', async () => {
    const { agent, calls } = fakeAgent();
    // The builder records the project→runtimeId mapping at buildAndRun time
    // (r008), so stop() can tear down the right project without string
    // surgery. Drive buildAndRun first to populate that map.
    const builder = createRemoteComposeBuilder(agent);
    const runtime = await builder.buildAndRun(ctx());
    await builder.stop(runtime.runtimeId);
    expect(calls.find((c) => c.op === 'docker.composeDown')!.params).toMatchObject({
      project: 'ndcmp-ghost',
    });
  });

  /**
   * r008 — the previous stop() recovered the project via
   * `runtimeId.replace(/-[^-]+-\d+$/, '')`, which strips exactly ONE
   * trailing `-[^-]+-\d+` block. The compose service key is a user-
   * controlled YAML map name and can itself contain hyphens
   * (`services.frontend-api:`), in which case the regex stops inside
   * the service name and leaves partial residue. `ndcmp-web-frontend-api-1`
   * extracted `ndcmp-web-frontend` instead of `ndcmp-web`, so the
   * production path called `docker compose down -p ndcmp-web-frontend`
   * on the node — tearing down the WRONG project. The fix records the
   * project at buildAndRun return and looks it up at stop() time, so
   * no string surgery can drift.
   */
  it('tears down the right project when the compose service key contains a hyphen (r008)', async () => {
    const { agent, calls } = fakeAgent();
    const builder = createRemoteComposeBuilder(agent);
    const runtime = await builder.buildAndRun(
      ctx({ service: svc({ slug: 'web', composeService: 'frontend-api' }) }),
    );
    expect(runtime.runtimeId).toBe('ndcmp-web-frontend-api-1');
    await builder.stop(runtime.runtimeId);
    expect(calls.find((c) => c.op === 'docker.composeDown')!.params).toMatchObject({
      project: 'ndcmp-web',
    });
  });

  it('tears down the right project when both slug and service key contain hyphens (r008)', async () => {
    const { agent, calls } = fakeAgent();
    const builder = createRemoteComposeBuilder(agent);
    const runtime = await builder.buildAndRun(
      ctx({ service: svc({ slug: 'web-app', composeService: 'frontend-api' }) }),
    );
    expect(runtime.runtimeId).toBe('ndcmp-web-app-frontend-api-1');
    await builder.stop(runtime.runtimeId);
    expect(calls.find((c) => c.op === 'docker.composeDown')!.params).toMatchObject({
      project: 'ndcmp-web-app',
    });
  });

  it('refuses to bring anything down for a container it did not name', async () => {
    const { agent, ops } = fakeAgent();
    // `docker compose down -p` on a guessed project would tear down whatever
    // happened to match — never guess from a foreign container name.
    await createRemoteComposeBuilder(agent).stop('some-other-container-1');
    expect(ops()).not.toContain('docker.composeDown');
  });

  it('tolerates a node that is unreachable during teardown', async () => {
    const boom: AgentCall = async () => {
      throw new Error('node unreachable');
    };
    await expect(
      createRemoteComposeBuilder(boom).stop('ndcmp-ghost-ghost-1'),
    ).resolves.toBeUndefined();
  });
});

// ── r464: resolve the ACTUAL main container on the node ────────────────
describe('remote compose builder — main container resolution (r464)', () => {
  it('uses the name the stack actually runs when it pins container_name', async () => {
    const { agent, calls } = fakeAgent({
      'docker.composePs': { exitCode: 0, lines: ['{"Name":"my-pinned-app","State":"running"}'] },
    });
    const builder = createRemoteComposeBuilder(agent);
    const runtime = await builder.buildAndRun(ctx());
    expect(runtime.runtimeId).toBe('my-pinned-app');
    expect(calls.find((c) => c.op === 'docker.composePs')!.params).toMatchObject({
      project: 'ndcmp-ghost',
      file: 'docker-compose.yml',
      service: 'ghost',
    });
    // stop() tears the project down through the RESOLVED id's mapping.
    await builder.stop('my-pinned-app');
    expect(calls.filter((c) => c.op === 'docker.composeDown')).toHaveLength(1);
  });

  it('keeps the deterministic name when ps is unparseable or the service is not running', async () => {
    for (const lines of [[], ['not json'], ['{"Name":"x","State":"exited"}']]) {
      const { agent } = fakeAgent({ 'docker.composePs': { exitCode: 0, lines } });
      const runtime = await createRemoteComposeBuilder(agent).buildAndRun(ctx());
      expect(runtime.runtimeId).toBe('ndcmp-ghost-ghost-1');
    }
  });

  it('falls back to the deterministic name when the op itself fails', async () => {
    const failing: AgentCall = async (op, params, sink) => {
      if (op === 'docker.composePs') throw new Error('agent blinked');
      sink(`${op} ok`);
      return { exitCode: 0, lines: [] };
    };
    const logs: string[] = [];
    const runtime = await createRemoteComposeBuilder(failing).buildAndRun({
      ...ctx(),
      log: (l: string) => logs.push(l),
    });
    expect(runtime.runtimeId).toBe('ndcmp-ghost-ghost-1');
    expect(logs.some((l) => l.includes('could not resolve main container'))).toBe(true);
  });

  it('resolves BEFORE the override file is deleted from the node', async () => {
    const { agent, ops } = fakeAgent({
      'docker.composePs': { exitCode: 0, lines: ['{"Name":"pinned","State":"running"}'] },
    });
    await createRemoteComposeBuilder(agent).buildAndRun({
      ...ctx(),
      volumeAttachments: [{ volumeName: 'nd-svc-ghost-data', containerPath: '/var/lib/ghost' }],
    } as never);
    const order = ops();
    expect(order.indexOf('docker.composePs')).toBeGreaterThan(order.indexOf('docker.composeUp'));
    expect(order.indexOf('file.deleteWorkspace')).toBeGreaterThan(order.indexOf('docker.composePs'));
  });
});

/** r660: a repository compose stack is a repo path like a Dockerfile — same agent requirement. */
describe('r660: repository compose stacks need an agent that guards build paths', () => {
  it('refuses the repo stack on an old agent but still ships an inline stack', async () => {
    const old = fakeAgent({ 'agent.ping': { exitCode: 0, lines: [] } });
    await expect(
      createRemoteComposeBuilder(old.agent, { nodeLabel: '"edge-1" (#4)' }).buildAndRun(
        ctx({ service: svc({ repoUrl: 'https://github.com/acme/stack.git', composeContent: null }) }),
      ),
    ).rejects.toThrow(/"edge-1" \(#4\).*v0\.10\.42/s);
    expect(old.ops()).not.toContain('git.ensure');
    expect(old.ops()).not.toContain('docker.composeUp');

    const inline = fakeAgent({ 'agent.ping': { exitCode: 0, lines: [] } });
    await createRemoteComposeBuilder(inline.agent).buildAndRun(ctx());
    expect(inline.ops()).not.toContain('agent.ping');
    expect(inline.ops()).toContain('docker.composeUp');
  });
});

// ── 0.16 T5 volume pre-create (D9) ──
/**
 * D9 (design §0.2, §4.2): a node compose stack with volume attachments
 * renders them `external: true`, and compose refuses to start a project whose
 * external volume does not exist — so the stack failed at `compose up` unless
 * someone had run `docker volume create` on the node by hand. The fake node
 * below behaves like Docker: `compose up` fails for a missing external volume,
 * `docker.volumeInspect` exits 1 for an unknown volume, `docker.volumeCreate`
 * adds one.
 */
function nodeWithVolumes(opts: { caps: string[]; existing?: string[] }) {
  const volumes = new Set(opts.existing ?? []);
  const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
  const lines: string[] = [];
  const agent: AgentCall = async (op, params) => {
    calls.push({ op, params });
    if (op === 'agent.ping') return { exitCode: 0, lines: [`ND-AGENT ${JSON.stringify({ version: '0.15.2', caps: opts.caps })}`] };
    if (op === 'docker.volumeInspect') {
      if (volumes.has(params['name'] as string)) return { exitCode: 0, lines: [] };
      throw new Error(`agent docker.volumeInspect exited with 1: Error: No such volume: ${String(params['name'])}`);
    }
    if (op === 'docker.volumeCreate') {
      volumes.add(params['name'] as string);
      return { exitCode: 0, lines: [String(params['name'])] };
    }
    if (op === 'docker.composeUp') {
      for (const c of calls) {
        if (c.params['kind'] !== 'compose-override') continue;
        for (const m of (c.params['content'] as string).matchAll(/^ {2}(nd-[a-z0-9_.-]+):\n {4}external: true$/gm)) {
          if (!volumes.has(m[1]!)) throw new Error(`agent docker.composeUp exited with 1: external volume "${m[1]}" not found`);
        }
      }
    }
    if (op === 'docker.inspect') return { exitCode: 0, lines: ['running|healthy|0|0'] };
    return { exitCode: 0, lines: [] };
  };
  return { agent, calls, volumes, lines, ops: () => calls.map((c) => c.op) };
}

const CURRENT_CAPS = ['build-path-guard', 'workspace.remove', 'git.credential', 'terminal', 'stream', 'docker.runSpec', 'volume.manage'];
const attached = [
  { volumeName: 'nd-svc-ghost-data', containerPath: '/var/lib/ghost/content', readOnly: false },
  { volumeName: 'nd-svc-shared-cfg', containerPath: '/cfg', readOnly: true },
];

describe('D9: node compose stacks with volume attachments', () => {
  it('a missing managed volume is created on the node before compose up (current agent)', async () => {
    const node = nodeWithVolumes({ caps: CURRENT_CAPS, existing: ['nd-svc-shared-cfg'] });
    const log: string[] = [];
    await createRemoteComposeBuilder(node.agent, { nodeLabel: '"edge-1" (#4)' }).buildAndRun(
      ctx({ volumeAttachments: attached as never, log: (l) => log.push(l) }),
    );
    const ops = node.ops();
    const create = node.calls.filter((c) => c.op === 'docker.volumeCreate');
    // Only the missing one is created; the existing one is left alone.
    expect(create.map((c) => c.params['name'])).toEqual(['nd-svc-ghost-data']);
    expect(create[0]!.params['labels']).toEqual({ 'ninedeploy.managed': 'volume', 'ninedeploy.service': '1' });
    expect(ops.indexOf('docker.volumeCreate')).toBeLessThan(ops.indexOf('docker.composeConfig'));
    expect(ops.indexOf('docker.volumeCreate')).toBeLessThan(ops.indexOf('docker.composeUp'));
    expect(node.volumes.has('nd-svc-ghost-data')).toBe(true);
    expect(log.join('\n')).toMatch(/Created volume nd-svc-ghost-data on the node/);
  });

  it('a 0.15 agent keeps the 0.15 behaviour: nothing created, the volumes must exist, one log line', async () => {
    const node = nodeWithVolumes({ caps: ['build-path-guard', 'workspace.remove', 'git.credential', 'terminal'], existing: ['nd-svc-ghost-data', 'nd-svc-shared-cfg'] });
    const log: string[] = [];
    await createRemoteComposeBuilder(node.agent).buildAndRun(ctx({ volumeAttachments: attached as never, log: (l) => log.push(l) }));
    expect(node.ops()).not.toContain('docker.volumeCreate');
    expect(node.ops()).not.toContain('docker.volumeInspect');
    expect(node.ops()).toContain('docker.composeUp');
    expect(log.join('\n')).toMatch(/Volumes are not pre-created on node #4: .*Update the node agent to v0\.15\.2 or newer/);
  });

  it('a stack without attachments asks the node nothing new (no ping, no volume op)', async () => {
    const node = nodeWithVolumes({ caps: CURRENT_CAPS });
    await createRemoteComposeBuilder(node.agent).buildAndRun(ctx());
    expect(node.ops().filter((op) => op === 'agent.ping' || op.startsWith('docker.volume'))).toEqual([]);
  });
});
// ── end 0.16 T5 ──

describe('0.16: the shared ninedeploy network on the node', () => {
  it('an existing network is a silent no-op; any other failure reaches the deploy log', async () => {
    const run = async (reason: string) => {
      const base = fakeAgent();
      const agent: AgentCall = async (op, params, sink) => {
        if (op !== 'docker.networkCreate') return base.agent(op, params, sink);
        sink(`Error response from daemon: ${reason}`);
        throw new Error('agent docker.networkCreate exited with 1');
      };
      const lines: string[] = [];
      await createRemoteComposeBuilder(agent).buildAndRun(ctx({ log: (l) => lines.push(l) }));
      expect(base.ops()).toContain('docker.composeUp');
      return lines.join('\n');
    };
    expect(await run('network with name ninedeploy already exists')).not.toMatch(/Error response from daemon|already exists/);
    expect(await run('permission denied')).toMatch(/Error response from daemon: permission denied[\s\S]*Could not create the "ninedeploy" network on the node/);
  });
});

describe('remote compose builder — G2.4 build skip on a node', () => {
  it('reuses the built images when the commit and resolved model are unchanged, and never logs the model', async () => {
    const sha = 'c'.repeat(40);
    const slug = `skip${Date.now()}`;
    const run = async (model: string) => {
      const logged: string[] = [];
      const { agent, calls } = fakeAgent();
      const printing: typeof agent = async (op, params, sink) => {
        if (op === 'docker.composeConfig' && params['print'] === true) {
          calls.push({ op, params });
          return { exitCode: 0, lines: model.split('\n') };
        }
        return agent(op, params, sink);
      };
      await createRemoteComposeBuilder(printing).buildAndRun(ctx({ commitSha: sha, service: svc({ slug, composeService: slug }), log: (l) => logged.push(l) }));
      return { up: calls.find((c) => c.op === 'docker.composeUp')!.params, logged };
    };
    const first = await run('services:\n  app:\n    environment:\n      SECRET: s3cret');
    expect(first.up['build']).toBeUndefined();
    const second = await run('services:\n  app:\n    environment:\n      SECRET: s3cret');
    expect(second.up['build']).toBe(false);
    expect(second.logged.join('\n')).toMatch(/reusing the built images/);
    expect([...first.logged, ...second.logged].join('\n')).not.toContain('s3cret');
    // A changed model builds again.
    expect((await run('services:\n  app:\n    environment:\n      SECRET: other')).up['build']).toBeUndefined();
  });

  it('builds when the agent cannot print the model or there is no exact commit', async () => {
    const { agent, calls } = fakeAgent();
    await createRemoteComposeBuilder(agent).buildAndRun(ctx({ commitSha: 'd'.repeat(40) }));
    await createRemoteComposeBuilder(agent).buildAndRun(ctx({ commitSha: 'd'.repeat(40) }));
    expect(calls.filter((c) => c.op === 'docker.composeUp').every((c) => c.params['build'] === undefined)).toBe(true);
  });
});
