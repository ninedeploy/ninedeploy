// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Assertions compare literal shell and GitHub Actions expressions.
import { readFileSync, existsSync, statSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, rmdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script, run by the release workflow.
import { desktopVerdict } from '../../../scripts/desktop-verdict.mjs';

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };
const readWorkflow = (name: string) => load(readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf8')) as Workflow;

describe('N08 release browser gate', () => {
  it('tests the signed build digest from the exact source and blocks promotion on a failed or skipped job', () => {
    const { jobs } = readWorkflow('release-publish.yml') as unknown as { jobs: Record<string, {
      needs?: string | string[];
      if?: string;
      'continue-on-error'?: boolean;
      outputs?: Record<string, string>;
      permissions?: Record<string, string>;
      steps: Step[];
    }> };
    const publish = jobs['publish-image']!;
    const gate = jobs['browser-release-gate']!;
    const promotion = jobs['promote-release']!;
    expect(publish.outputs?.digest).toBe('${{ steps.push.outputs.digest }}');
    expect(gate.needs).toBe('publish-image');
    expect(gate.if).toBeUndefined();
    expect(gate['continue-on-error']).toBeUndefined();
    expect(gate.permissions).toEqual({ contents: 'read' });
    expect(gate.steps[0]?.with).toMatchObject({
      ref: '${{ needs.publish-image.outputs.commit }}', 'persist-credentials': false,
    });
    const run = gate.steps.find(step => step.run?.includes('smoke-browser-e2e.mjs'));
    expect(run?.env).toMatchObject({ CANDIDATE_DIGEST: '${{ needs.publish-image.outputs.digest }}' });
    expect(run?.run).toContain('ghcr.io/ninedeploy/ninedeploy@${CANDIDATE_DIGEST}');
    expect(run?.run).toContain('test "$revision" = "$SOURCE_COMMIT"');
    for (const project of ['setup', 'desktop', 'phone', 'desktop-compact', 'phone-compact']) {
      expect(run?.run).toContain(`--project=${project}`);
    }
    expect(run?.run).not.toContain('--project=screens');
    expect(promotion.needs).toContain('browser-release-gate');
    // `desktop` alone may have failed (no Mac to build on); the promotion's own step decides about it.
    expect(promotion.if).toBe("!cancelled() && needs.publish-image.result == 'success' && needs.smoke-published-image.result == 'success' && needs.browser-release-gate.result == 'success'");
    expect(promotion['continue-on-error']).toBeUndefined();
  });

  it('runs the workflow report validator and rejects absent, skipped, failed and retried coverage', () => {
    const gate = readWorkflow('release-publish.yml').jobs['browser-release-gate']!;
    const run = gate.steps.find(step => step.run?.includes('smoke-browser-e2e.mjs'))?.run;
    const validator = run?.match(/node --input-type=module <<'JS'\n([\s\S]*?)\nJS(?:\n|$)/)?.[1];
    expect(validator).toBeTruthy();
    const directory = mkdtempSync(join(tmpdir(), 'nd-browser-receipt-'));
    const file = join(directory, 'report.json');
    const report = () => ({
      stats: { expected: 5, flaky: 0, unexpected: 0, skipped: 0 },
      suites: [{ suites: [{ specs: [{
        tests: ['setup', 'desktop', 'phone', 'desktop-compact', 'phone-compact'].map(projectName =>
          ({ projectName, status: 'expected', results: [{ status: 'passed' }] })),
      }] }] }],
    });
    function check(data: ReturnType<typeof report>, valid: boolean) {
      writeFileSync(file, JSON.stringify(data));
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', validator!], {
        encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: file }, timeout: 5_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(valid ? 0 : 1);
    }
    try {
      check(report(), true);
      const omitted = report();
      omitted.suites[0]!.suites[0]!.specs[0]!.tests.pop();
      omitted.stats.expected--;
      check(omitted, false);
      const skipped = report();
      skipped.stats.skipped++;
      check(skipped, false);
      const failed = report();
      failed.suites[0]!.suites[0]!.specs[0]!.tests[0]!.results[0]!.status = 'failed';
      check(failed, false);
      const retried = report();
      retried.suites[0]!.suites[0]!.specs[0]!.tests[0]!.results.unshift({ status: 'failed' });
      check(retried, false);
    } finally {
      rmSync(file, { force: true });
      rmdirSync(directory);
    }
  });
});

describe('release delivery invariants', () => {
  it('requires the October 2026 Node security baseline for the release and Docker runtime', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    expect(pkg.engines.node).toBe('^22.23.4 || ^24.22.1 || ^26.12.1');
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain('ENV NODE_VERSION=26.12.1');
    expect(dockerfile).toContain('FROM secure-node AS build');
    expect(dockerfile).toContain('FROM secure-node AS runtime');
    expect(dockerfile).toContain('echo "$NODE_SHA256  /tmp/node-security.tar.xz" | sha256sum -c -');
    expect(dockerfile).toContain('test "$(node --version)" = "v${NODE_VERSION}"');
  });

  it('never deletes historical registry versions during publication', () => {
    const workflow = readWorkflow('release-publish.yml');
    for (const job of Object.values(workflow.jobs)) {
      // A reusable-workflow job (`uses:`) has no steps of its own.
      for (const step of job.steps ?? []) expect(step.run ?? '').not.toMatch(/gh api --method DELETE/);
    }
  });

  it('runs real database integration checks before publishing a release image', () => {
    // Skipped only when main CI's integration job passed on the tagged commit
    // (the reuse step reads it by name); it runs the same command.
    type StepIf = Step & { if?: string };
    const steps = readWorkflow('release-publish.yml').jobs['publish-image']!.steps as StepIf[];
    const integration = steps.findIndex((step) => step.run?.includes('vitest.integration.config.ts'));
    const push = steps.findIndex((step) => step.with?.['push'] === true);
    expect(integration).toBeGreaterThan(-1);
    expect(steps[integration]!.env?.['RUN_INTEGRATION']).toBe('1');
    expect(push).toBeGreaterThan(integration);
    expect(steps[integration]!.if).toBe("steps.mainci.outputs.reuse != 'true'");
  });

  it('builds the workspace before the release checks, and skips both when main CI passed', () => {
    // Server tests resolve the built web dashboard layout; turbo has no edge
    // forcing web#build ahead of server#test, so the checks alone can run
    // them in either order (this raced a v0.10.3 release attempt). The image
    // is built from the source tree in the Dockerfile's own stage, and
    // .dockerignore keeps the built workspace out of its context, so the
    // build serves the checks alone.
    type StepIf = Step & { if?: string };
    const steps = readWorkflow('release-publish.yml').jobs['publish-image']!.steps as StepIf[];
    const build = steps.findIndex((step) => step.run === 'pnpm build');
    const checks = steps.findIndex((step) => step.run === 'pnpm release:check');
    expect(build).toBeGreaterThan(-1);
    expect(checks).toBeGreaterThan(build);
    expect(steps[build]!.if).toBe("steps.mainci.outputs.reuse != 'true'");
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toMatch(/^RUN node scripts\/check-node-version\.mjs && pnpm build$/m);
    expect(readFileSync(new URL('../../../.dockerignore', import.meta.url), 'utf8')).toContain('**/dist');
  });

  it('reuses main CI only when its full-suite job passed on the exact tagged commit', () => {
    // The release used to re-run main CI's whole suite on the tagged commit
    // (~39 min). It may skip that only on a completed, successful push run of
    // ci.yml on main for the commit it checked out, judged by the job that
    // runs the suite, and must fall back to the full checks otherwise.
    type JobDef = { name?: string; permissions?: Record<string, string>; steps: (Step & { id?: string; if?: string })[] };
    const job = readWorkflow('release-publish.yml').jobs['publish-image'] as unknown as JobDef;
    expect(job.permissions?.['actions']).toBe('read');
    const reuseAt = job.steps.findIndex((step) => step.id === 'mainci');
    const checksAt = job.steps.findIndex((step) => step.run === 'pnpm release:check');
    expect(reuseAt).toBeGreaterThan(-1);
    expect(checksAt).toBeGreaterThan(reuseAt);
    expect(job.steps[checksAt]!.if).toBe("steps.mainci.outputs.reuse != 'true'");
    const script = job.steps[reuseAt]!.run!;
    // A manual run's GITHUB_SHA is the dispatching branch, not the tag.
    expect(script).toContain('sha="$(git rev-parse HEAD)"');
    expect(script).not.toContain('GITHUB_SHA');
    expect(script).toContain('actions/workflows/ci.yml/runs?head_sha=$sha&branch=main&event=push');
    for (const guard of ['.head_sha == \\"$sha\\"', '.head_branch == \\"main\\"', '.event == \\"push\\"', '.status == \\"completed\\"', '.conclusion == \\"success\\"']) {
      expect(script).toContain(guard);
    }
    expect(script).toContain('reuse=false');
    expect(script).toMatch(/if \[ "\$suite_verdict" = success \] && \[ "\$integration_verdict" = success \]; then\s+reuse=true/);

    // The job it trusts must exist under that name and run what release:check
    // runs, in the same order, on the same Node; otherwise the skip would
    // publish on a weaker gate.
    const ci = readWorkflow('ci.yml').jobs as unknown as Record<string, JobDef>;
    const verify = Object.values(ci).find((candidate) => candidate.name === 'Typecheck · Lint · Build · Test');
    expect(verify).toBeDefined();
    expect(script).toContain("suite='Typecheck · Lint · Build · Test'");
    // The integration checks are skipped on the same terms: a CI job under
    // the name the script reads, running the release's own command.
    expect(script).toContain("integration='Integration tests (real Docker + PostgreSQL)'");
    const integrationJob = Object.values(ci).find((candidate) => candidate.name === 'Integration tests (real Docker + PostgreSQL)');
    expect(integrationJob).toBeDefined();
    const integrationStep = integrationJob!.steps.find((step) => step.run?.includes('vitest.integration.config.ts'));
    expect(integrationStep).toBeDefined();
    expect(integrationStep!.env?.['RUN_INTEGRATION']).toBe('1');
    expect(integrationJob!.steps.indexOf(integrationStep!)).toBeGreaterThan(
      integrationJob!.steps.map((step) => step.run).indexOf('pnpm build'),
    );
    const release = readWorkflow('release-publish.yml').jobs['publish-image'] as unknown as JobDef;
    const releaseIntegration = release.steps.find((step) => step.run?.includes('vitest.integration.config.ts'));
    expect(releaseIntegration!.run).toBe(integrationStep!.run);
    const runs = verify!.steps.map((step) => step.run);
        const order = ['pnpm install --frozen-lockfile', 'pnpm typecheck', 'pnpm lint', 'pnpm build', 'pnpm test:server'].map((cmd) => runs.indexOf(cmd));
    // The other packages' suites and the contract preflight are that run's too, in jobs of their
    // own; a run succeeds only when every job in it did.
    expect(Object.values(ci).find((candidate) => candidate.name === "Other packages' suites")?.steps.map((step) => step.run)).toContain('pnpm test:packages');
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The contract preflight left the verify job on November 26, 2026: install, build, then the
    // guards, on the release's Node, with the daemon port closed as it was there.
    expect(runs).not.toContain('pnpm check:contracts');
    const preflightJob = Object.values(ci).find((candidate) => candidate.name === 'Contract preflight')!;
    expect(preflightJob).toBeDefined();
    const preflightRuns = preflightJob.steps.map((step) => step.run);
    const guardedAt = preflightRuns.indexOf('pnpm check:contracts');
    expect(guardedAt).toBeGreaterThan(preflightRuns.indexOf('pnpm build'));
    expect(preflightRuns.indexOf('pnpm build')).toBeGreaterThan(preflightRuns.indexOf('pnpm install --frozen-lockfile'));
    const preflight = preflightJob.steps[guardedAt]!;
    expect(preflight.env?.['DOCKER_HOST']).toBe('tcp://127.0.0.1:9');
    const launcher = readFileSync(new URL('../../../scripts/check-contracts.mjs', import.meta.url), 'utf8');
    expect(launcher).toContain("'test/swarmRuntime.test.ts'");
    const node = verify!.steps.find((step) => String(step.uses ?? '').startsWith('actions/setup-node'));
    const releaseNode = job.steps.find((step) => String(step.uses ?? '').startsWith('actions/setup-node'));
    expect(node?.with?.['node-version']).toBe(releaseNode?.with?.['node-version']);
    expect(preflightJob.steps.find((step) => String(step.uses ?? '').startsWith('actions/setup-node'))?.with?.['node-version']).toBe(releaseNode?.with?.['node-version']);
  });

  it('builds the main image on a runner of each architecture, and names the tags only once both exist', () => {
    // One amd64 runner built both architectures until November 26, 2026, the arm64 one under
    // emulation: on November 25 its build steps took 63 seconds for amd64 and 383 for arm64.
    type JobDef = {
      name?: string; 'runs-on'?: string; needs?: string | string[]; if?: string;
      permissions?: Record<string, string>; strategy?: Record<string, unknown>;
      steps: (Step & { id?: string; 'working-directory'?: string })[];
    };
    const jobs = readWorkflow('ci.yml').jobs as unknown as Record<string, JobDef>;
    const builds = jobs['publish-image']!;
    const merge = jobs['merge-image']!;
    const include = ((builds.strategy?.matrix ?? {}) as { include?: Record<string, string>[] }).include ?? [];
    expect(include.map((entry) => [entry.slug, entry.platform, entry.runner])).toEqual([
      ['amd64', 'linux/amd64', 'ubuntu-latest'],
      ['arm64', 'linux/arm64', 'ubuntu-24.04-arm'],
    ]);
    expect(builds['runs-on']).toBe('${{ matrix.runner }}');
    expect(builds.strategy?.['fail-fast']).toBe(false);
    // Only after the server suite, the other packages' suites, the integration tests and every smoke group;
    // the merge needs both builds.
    expect([builds.needs ?? []].flat()).toEqual(['verify', 'contract-preflight', 'package-tests', 'integration', 'docker-image']);
    expect([merge.needs ?? []].flat()).toEqual(['publish-image']);
    expect(builds.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    // No condition of its own: on a pull request the merge is skipped with its build.
    expect(merge.if).toBeUndefined();
    expect(builds.permissions).toEqual({ contents: 'read', 'packages': 'write' });
    expect(merge.permissions).toEqual({ packages: 'write' });

    // Each build pushes one architecture by digest, and names no tag. push-by-digest is an option
    // of buildx's image exporter; the action has no such input, and on November 25, 2026 a build
    // step that gave it one pushed with no tag at all.
    const push = builds.steps.find((step) => String(step.uses ?? '').startsWith('docker/build-push-action'))!;
    expect(push.with?.['outputs']).toBe('type=image,name=ghcr.io/ninedeploy/ninedeploy,push-by-digest=true,name-canonical=true,push=true');
    expect(push.with?.['platforms']).toBe('${{ matrix.platform }}');
    for (const key of ['tags', 'push', 'push-by-digest']) expect(push.with).not.toHaveProperty(key);
    const write = builds.steps.find((step) => step.env?.['DIGEST'] === '${{ steps.push.outputs.digest }}')!;
    expect(write.run).toContain('^sha256:[0-9a-f]{64}$');
    const upload = builds.steps.find((step) => step.name === 'Keep the digest for merge-image')!;
    expect(upload.with).toMatchObject({ name: 'image-digest-${{ github.run_id }}-${{ matrix.slug }}', 'if-no-files-found': 'error' });

    // The tags are named here alone, lowercase, and only with two digests in hand.
    const download = merge.steps.findIndex((step) => String(step.uses ?? '').startsWith('actions/download-artifact'));
    expect(merge.steps[download]!.with).toMatchObject({ pattern: 'image-digest-${{ github.run_id }}-*', path: '/tmp/image-digests', 'merge-multiple': true });
    const create = merge.steps.findIndex((step) => step.run?.includes('imagetools create'));
    expect(create).toBeGreaterThan(download);
    expect(merge.steps[create]!.run).toContain('[ "$count" -ne 2 ]');
    // Each digest is named on its own: one printf for the repository and two digests reuses its
    // format, and on November 25, 2026 the second source came out as "<digest>@sha256:".
    expect(merge.steps[create]!.run).toContain('for digest in *; do sources+=("$repo@sha256:$digest"); done');
    expect(merge.steps[create]!.run).toContain('"${sources[@]}"');
    expect(merge.steps[create]!.run).not.toContain('$(printf');
    expect(merge.steps[create]!.run).toContain('-t "$repo:edge" -t "$repo:main-${{ github.sha }}"');
    expect(merge.steps[create]!.run).not.toContain('github.repository');
    expect(merge.steps[create]!['working-directory']).toBe('/tmp/image-digests');
    const check = merge.steps.findIndex((step) => step.name === 'Check that the published image has both architectures');
    expect(check).toBeGreaterThan(create);
    expect(merge.steps[check]!.run).toContain('for platform in linux/amd64 linux/arm64; do');
    expect(merge.steps[check]!.run).toContain('grep -qx "$platform" <<<"$platforms"');
    for (const [id, job] of Object.entries(jobs)) {
      if (id === 'merge-image') continue;
      for (const step of job.steps ?? []) expect(step.run ?? '', `${id}: ${step.name ?? ''}`).not.toMatch(/imagetools create|--tag |-t "/);
    }
  });
  it('r475: verifies version provenance before anything is built or pushed', () => {
    // Tags are typed by hand; a stale or mistyped tag would pass every check
    // (it IS a green commit) and publish a mislabeled image that also
    // clobbers :latest. The provenance step must sit before install/build.
    const steps = readWorkflow('release-publish.yml').jobs['publish-image']!.steps;
    const provenance = steps.findIndex((step) => step.name?.includes('provenance'));
    expect(provenance).toBeGreaterThan(-1);
    const step = steps[provenance]!;
    expect(step.run).toContain("require('./package.json').version");
    expect(step.run).toContain('apps/server/src/version.ts');
    const install = steps.findIndex((step2) => step2.run === 'pnpm install --frozen-lockfile');
    expect(install).toBeGreaterThan(provenance);
  });

  it('r475: checks out the requested tag, not the dispatching branch', () => {
    // A manual workflow_dispatch run from a BRANCH must build the TAG; the
    // ref pin is the only thing standing between the two.
    const workflow = readWorkflow('release-publish.yml');
    const checkout = workflow.jobs['publish-image']!.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout'));
    expect(checkout?.with?.['ref']).toBe('${{ env.RELEASE_TAG }}');
    // The registry drift guard needs the preceding release tag and its tree.
    // A shallow tag checkout otherwise turns that guard into a skipped test.
    expect(checkout?.with?.['fetch-depth']).toBe(0);
  });

  it('r475: the local gate runs the phases in CI order (typecheck, lint, build, then tests)', () => {
    // A single `turbo run typecheck lint build test` is NOT phase-ordered —
    // turbo has no edges between those tasks, so local green could diverge
    // from CI's sequential invocations (the 0.10.30 escape class).
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts['check:contracts']).toBe('node scripts/check-contracts.mjs');
    expect(pkg.scripts['release:check']).toBe('node scripts/check-node-version.mjs && pnpm typecheck && pnpm lint && pnpm build && pnpm check:contracts && pnpm test:workspace');
    expect(pkg.scripts['test:workspace']).toBe('pnpm test:packages && pnpm test:server');
  });

  it('r475: the pnpm pins in the Dockerfile and installer track packageManager', () => {
    // Three hardcoded copies must not drift from package.json — a pnpm major
    // bump without touching them fails only inside a full CI round trip.
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    const expected = /^pnpm@([\d.]+)/.exec(pkg.packageManager)?.[1];
    expect(expected).toBeDefined();
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    const args = dockerfile.match(/ARG PNPM_VERSION=([\d.]+)/g) ?? [];
    expect(args.length).toBe(2); // builder + runner stage
    for (const arg of args) expect(arg).toBe(`ARG PNPM_VERSION=${expected}`);
    const installer = readFileSync(new URL('../../../install.sh', import.meta.url), 'utf8');
    expect(installer).toContain(`PNPM_VERSION="${expected}"`);
  });

  it('r582: the Dockerfile ships the same checksum-verified Railpack as install.sh', () => {
    // The image used to ship no Railpack CLI, so a container install could only
    // refuse the railpack build pack (r520). The two pins must not drift: an
    // install-mode-dependent railpack version is a support trap.
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    const installer = readFileSync(new URL('../../../install.sh', import.meta.url), 'utf8');
    const version = /RAILPACK_VERSION="\$\{NINEDEPLOY_RAILPACK_VERSION:-([\d.]+)\}"/.exec(installer)?.[1];
    const amd64 = /RAILPACK_SHA_AMD64_x86_64="([0-9a-f]{64})"/.exec(installer)?.[1];
    const arm64 = /RAILPACK_SHA_ARM64_aarch64="([0-9a-f]{64})"/.exec(installer)?.[1];
    expect(version && amd64 && arm64).toBeTruthy();
    expect(dockerfile).toContain(`ARG RAILPACK_VERSION=${version}`);
    expect(dockerfile).toContain(`amd64) RAILPACK_TARGET="x86_64-unknown-linux-musl"; RAILPACK_SHA256="${amd64}"`);
    expect(dockerfile).toContain(`arm64) RAILPACK_TARGET="arm64-unknown-linux-musl"; RAILPACK_SHA256="${arm64}"`);
    // Verified before it is unpacked, and proven runnable at build time.
    expect(dockerfile).toMatch(/RAILPACK_SHA256\} {2}\/tmp\/\$\{RAILPACK_ASSET\}" \| sha256sum -c -[\s\S]*tar -xzf "\/tmp\/\$\{RAILPACK_ASSET\}" -C \/usr\/local\/bin railpack/);
    expect(dockerfile).toContain('&& railpack --version');
    // In the runtime stage (after the second FROM), not the build stage.
    expect(dockerfile.indexOf('ARG RAILPACK_VERSION')).toBeGreaterThan(dockerfile.indexOf('AS runtime'));
  });

  it('G4.4: the pack CLI is pinned to the same version and checksums in the Dockerfile and install.sh', () => {
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    const installer = readFileSync(new URL('../../../install.sh', import.meta.url), 'utf8');
    const version = /PACK_VERSION="\$\{NINEDEPLOY_PACK_VERSION:-([\d.]+)\}"/.exec(installer)?.[1];
    const amd64 = /PACK_SHA_AMD64="([0-9a-f]{64})"/.exec(installer)?.[1];
    const arm64 = /PACK_SHA_ARM64="([0-9a-f]{64})"/.exec(installer)?.[1];
    expect(version && amd64 && arm64).toBeTruthy();
    expect(dockerfile).toContain(`ARG PACK_VERSION=${version}`);
    expect(dockerfile).toContain(`amd64) PACK_ASSET="pack-v\${PACK_VERSION}-linux.tgz"; PACK_SHA256="${amd64}"`);
    expect(dockerfile).toContain(`arm64) PACK_ASSET="pack-v\${PACK_VERSION}-linux-arm64.tgz"; PACK_SHA256="${arm64}"`);
    // Verified before it is unpacked, proven runnable, and in the runtime stage.
    expect(dockerfile).toMatch(/PACK_SHA256\} {2}\/tmp\/\$\{PACK_ASSET\}" \| sha256sum -c -[\s\S]*tar -xzf "\/tmp\/\$\{PACK_ASSET\}" -C \/usr\/local\/bin pack/);
    expect(dockerfile).toContain('&& pack version');
    expect(dockerfile.indexOf('ARG PACK_VERSION')).toBeGreaterThan(dockerfile.indexOf('AS runtime'));
    // The install.sh check compares before it installs.
    expect(installer).toMatch(/if \[ "\$PACK_ACTUAL_SHA" != "\$PACK_SHA256" \]; then\s+rm -rf "\$PACK_STAGE"\s+return 1/);
  });

  it('r476: no documented createClient example uses the nonexistent token option', () => {
    // The r472 audit found AI_MCP_CLI.md teaching an unauthenticated client;
    // r476 found the SAME bug family copied in README.md and website docs.
    // The SDK takes getToken (a provider); a static token: key is silently
    // ignored at runtime and every call 401s. Sweep every doc-bearing
    // surface so a new copy cannot ship.
    const surfaces = ['../../../README.md', '../../../docs', '../../../apps/web/src', '../../../packages/mcp', '../../../packages/plugin-sdk'];
    const offenders: string[] = [];
    for (const surface of surfaces) {
      const url = new URL(surface, import.meta.url);
      if (!existsSync(url)) continue;
      const files = statSync(url).isFile()
        ? [url]
        : readdirSync(url, { recursive: true }).map((f) => new URL(`${surface}/${f}`, import.meta.url));
      for (const file of files) {
        const fp = file.pathname.replace(/^\/([A-Za-z]:)/, '$1');
        if (!/\.(md|ts|tsx|js|mjs)$/.test(fp) || /node_modules|dist/.test(fp)) continue;
        if (/createClient\(\{[^}]*token\s*:/s.test(readFileSync(file, 'utf8'))) offenders.push(fp);
      }
    }
    expect(offenders, `docs teaching the nonexistent token: option: ${offenders.join(', ')}`).toEqual([]);
  });

  it('r477: the release scripts shared package list covers every workspace package.json', () => {
    // bump-version and tag-release rewrite/verify this list; an 11th package
    // missing from it would ship at a stale version with every gate green.
    // The list lives in scripts/lib/package-list.mjs (one home, imported by
    // both scripts); this test pins it against the real workspace globs.
    const listUrl = new URL('../../../scripts/lib/package-list.mjs', import.meta.url);
    const list = readFileSync(listUrl, 'utf8');
    const listed = [...list.matchAll(/'([^']*package\.json)'/g)].map((m) => m[1]);
    expect(listed.length).toBeGreaterThanOrEqual(9);
    // R6: desktop/ is outside the pnpm workspace but its installers are versioned with the release.
    const workspaces = ['.', 'apps/cli', 'apps/server', 'apps/web', 'packages/db', 'packages/mcp', 'packages/plugin-sdk', 'packages/schemas', 'packages/sdk', 'desktop'];
    const expected = workspaces.map((w) => (w === '.' ? 'package.json' : `${w}/package.json`));
    for (const rel of expected) expect(listed, `missing ${rel}`).toContain(rel);
    // And both scripts import the shared module instead of a private copy.
    const bump = readFileSync(new URL('../../../scripts/bump-version.js', import.meta.url), 'utf8');
    const tag = readFileSync(new URL('../../../scripts/tag-release.js', import.meta.url), 'utf8');
    expect(bump).toContain("from './lib/package-list.mjs'");
    expect(tag).toContain("from './lib/package-list.mjs'");
  });

  it('release:tag makes a lightweight tag whatever tag.gpgsign says: the stable channel refuses an annotated one', () => {
    const tag = readFileSync(new URL('../../../scripts/tag-release.js', import.meta.url), 'utf8');
    expect(tag).toContain("sh('git', ['tag', '--no-sign', tag, commitish]");
    const stable = readFileSync(new URL('../../../.github/workflows/stable-channel.yml', import.meta.url), 'utf8');
    expect(stable).toContain('is not a lightweight tag on a commit');
  });
});

// ── r573: release tooling must never leave a half-done release behind ──
describe('r573: release publishing and version bumping', () => {
  it('moves :latest only when the tag is the highest release, one run per tag at a time', () => {
    const raw = readFileSync(new URL('../../../.github/workflows/release-publish.yml', import.meta.url), 'utf8');
    const workflow = load(raw) as Workflow & { concurrency?: { group?: string; 'cancel-in-progress'?: boolean } };
    // Serialized per tag (a push and a manual re-run of the same tag), never cancelled mid-push.
    expect(workflow.concurrency?.group).toContain('inputs.tag || github.ref_name');
    expect(workflow.concurrency?.['cancel-in-progress']).toBe(false);
    // r581: the decision lives in the promotion job, made after the smokes.
    const steps = workflow.jobs['promote-release']!.steps;
    const decide = steps.findIndex((s) => s.name?.includes('moves :latest'));
    expect(decide).toBeGreaterThan(-1);
    const decideStep = steps[decide] as Step & { id?: string };
    expect(decideStep.id).toBe('latest');
    expect(decideStep.run).toContain('git ls-remote --tags --refs origin');
    expect(decideStep.run).toContain('"$highest" = "$RELEASE_TAG"');
    // The retag is gated on that decision and comes after it.
    const retag = steps.findIndex((s) => s.run?.includes('imagetools create'));
    expect(retag).toBeGreaterThan(decide);
    expect((steps[retag] as Step & { if?: string }).if).toBe("steps.latest.outputs.move == 'true'");
    // The dispatch hint names the real workflow file.
    expect(raw).not.toContain('gh workflow run release.yml');
    expect(raw).toContain('gh workflow run release-publish.yml');
  });

  describe('bump-version.js validates every rewrite before writing any', () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const dirs: string[] = [];
    afterAll(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });

    const PACKAGES = [
      'package.json', 'apps/cli/package.json', 'apps/server/package.json', 'apps/web/package.json',
      'packages/db/package.json', 'packages/mcp/package.json', 'packages/plugin-sdk/package.json',
      'packages/schemas/package.json', 'packages/sdk/package.json', 'desktop/package.json',
    ];

    /** A miniature repo carrying every file the script rewrites, at 0.0.1. */
    function fixtureRepo(opts: { versionLiteral: boolean }): string {
      const root = mkdtempSync(join(tmpdir(), 'nd-bump-'));
      dirs.push(root);
      const put = (rel: string, body: string) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), body);
      };
      mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
      copyFileSync(join(repoRoot, 'scripts', 'bump-version.js'), join(root, 'scripts', 'bump-version.js'));
      copyFileSync(join(repoRoot, 'scripts', 'lib', 'package-list.mjs'), join(root, 'scripts', 'lib', 'package-list.mjs'));
      for (const rel of PACKAGES) put(rel, `${JSON.stringify({ name: rel, version: '0.0.1' }, null, 2)}\n`);
      put(
        'apps/server/src/version.ts',
        opts.versionLiteral ? "export const VERSION = '0.0.1';\n" : '// VERSION literal missing\n',
      );
      put(
        'apps/server/src/changelog.json',
        `${JSON.stringify([{ version: '0.0.1', date: '2026-01-01', title: 'x', changes: ['y'] }], null, 2)}\n`,
      );
      put('apps/web/src/routes/About.tsx', 'install.sh --version v0.0.1\n');
      put('docs/QUICKSTART.md', 'install.sh --version v0.0.1\n');
      put('README.md', 'Release-0.0.1-blue --version v0.0.1 newest release tag (**0.0.1**)\n');
      return root;
    }
    const versions = (root: string) => PACKAGES.map((rel) => JSON.parse(readFileSync(join(root, rel), 'utf8')).version as string);
    const bump = (root: string) =>
      spawnSync(process.execPath, [join(root, 'scripts', 'bump-version.js'), '0.10.99'], { cwd: root, encoding: 'utf8' });

    it('a critical pattern miss exits 1 and leaves EVERY file untouched (no half-bumped tree)', () => {
      const root = fixtureRepo({ versionLiteral: false });
      const res = bump(root);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('nothing was written');
      expect(versions(root)).toEqual(PACKAGES.map(() => '0.0.1'));
      expect(readFileSync(join(root, 'docs/QUICKSTART.md'), 'utf8')).toContain('--version v0.0.1');
    });

    it('a clean tree is bumped everywhere (including /g patterns checked twice)', () => {
      const root = fixtureRepo({ versionLiteral: true });
      const res = bump(root);
      expect(res.status, res.stderr).toBe(0);
      expect(versions(root)).toEqual(PACKAGES.map(() => '0.10.99'));
      const ts = readFileSync(join(root, 'apps/server/src/version.ts'), 'utf8');
      expect(ts).toContain("export const VERSION = '0.10.99';");
      const changelog = JSON.parse(readFileSync(join(root, 'apps/server/src/changelog.json'), 'utf8')) as Array<{ version: string }>;
      expect(changelog.map((e) => e.version)).toEqual(['0.10.99', '0.0.1']);
      // Idempotent: a second bump to the same version stacks no second stub.
      expect(bump(root).status).toBe(0);
      const again = JSON.parse(readFileSync(join(root, 'apps/server/src/changelog.json'), 'utf8')) as Array<{ version: string }>;
      expect(again.map((e) => e.version)).toEqual(['0.10.99', '0.0.1']);
      expect(readFileSync(join(root, 'apps/web/src/routes/About.tsx'), 'utf8')).toContain('--version v0.10.99');
      expect(readFileSync(join(root, 'docs/QUICKSTART.md'), 'utf8')).toContain('--version v0.10.99');
      expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('Release-0.10.99-blue --version v0.10.99 newest release tag (**0.10.99**)\n');
    });
  });
});

// ── r581: installed servers are only offered a release that upgraded green ──
describe('r581: publication is gated on the end-to-end smokes', () => {
  type Job = {
    needs?: string | string[];
    permissions?: Record<string, string>;
    steps?: Array<Step & { id?: string; if?: string; 'timeout-minutes'?: number }>;
  };
  const jobs = () => readWorkflow('release-publish.yml').jobs as unknown as Record<string, Job>;
  const needsOf = (job: Job) => [job.needs ?? []].flat();
  const uses = (step: Step, action: string) => String(step.uses ?? '').startsWith(`${action}@`);

  it('the build job pushes ONLY :vX.Y.Z and verifies its manifest — no :latest, no Release', () => {
    const build = jobs()['publish-image']!;
    // r700: + the OIDC token for keyless signing and the attestation store.
    // 0.18.24: + actions: read, to find main CI's verdict on the tagged commit.
    expect(build.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write', actions: 'read' });
    const meta = build.steps.find((s) => uses(s, 'docker/metadata-action'))!;
    const tags = String(meta.with?.['tags']).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(tags).toEqual(['type=raw,value=${{ env.RELEASE_TAG }}']);
    expect(String(meta.with?.['flavor'])).toContain('latest=false');
    const push = build.steps.findIndex((s) => s.with?.['push'] === true);
    const manifest = build.steps.findIndex((s) => s.name?.includes('multi-arch manifest'));
    expect(push).toBeGreaterThan(-1);
    expect(manifest).toBeGreaterThan(push);
    expect(build.steps.some((s) => s.run?.includes('gh release'))).toBe(false);
    expect(build.steps.some((s) => s.run?.includes('imagetools create'))).toBe(false);
  });

  it('the smoke job needs the build and runs upgrade, journey and node operations on the pushed tag', () => {
    const smoke = jobs()['smoke-published-image']!;
    expect(needsOf(smoke)).toEqual(['publish-image']);
    expect(smoke.permissions).toEqual({ contents: 'read', packages: 'read' });
    const steps = smoke.steps;
    expect(steps.find((s) => uses(s, 'actions/checkout'))?.with?.['ref']).toBe('${{ env.RELEASE_TAG }}');
    // smoke-upgrade loads @libsql/client from packages/db.
    const install = steps.findIndex((s) => s.run === 'pnpm install --frozen-lockfile');
    expect(install).toBeGreaterThan(-1);

    // The FROM side is the previous PUBLISHED release (releases API), never a bare tag.
    const previous = steps.findIndex((s) => s.id === 'previous');
    expect(steps[previous]!.run).toContain('/releases');
    expect(steps[previous]!.run).toContain('select(.draft == false and .prerelease == false)');
    expect(steps[previous]!.run).not.toContain('ls-remote');
    expect(steps[previous]!.run).toContain('skipping the upgrade smoke');

    const upgrade = steps.findIndex((s) => s.run?.includes('scripts/smoke-upgrade.mjs'));
    expect(upgrade).toBeGreaterThan(Math.max(install, previous));
    expect(steps[upgrade]!.run).toBe('node scripts/smoke-upgrade.mjs --from="$FROM_TAG" --to="$RELEASE_TAG"');
    expect(steps[upgrade]!.env?.['FROM_TAG']).toBe('${{ steps.previous.outputs.from }}');
    expect(steps[upgrade]!.if).toBe("matrix.suite == 'upgrade' && steps.previous.outputs.from != ''");
    expect(steps[upgrade]!['timeout-minutes']).toBeGreaterThan(0);

    const journey = steps.findIndex((s) => s.run?.includes('scripts/smoke-user-journey.mjs'));
    expect(journey).toBeGreaterThan(install);
    expect(steps[journey]!.run).toBe('node scripts/smoke-user-journey.mjs --image="ghcr.io/ninedeploy/ninedeploy:${RELEASE_TAG}"');
    expect(steps[journey]!.if).toBe("matrix.suite == 'user-journey'");
    expect(steps[journey]!['timeout-minutes']).toBeGreaterThan(0);
    const nodeOps = steps.findIndex((s) => s.run?.includes('scripts/smoke-multinode.mjs'));
    expect(nodeOps).toBeGreaterThan(journey);
    expect(steps[nodeOps]!.run).toBe('node scripts/smoke-multinode.mjs --image="ghcr.io/ninedeploy/ninedeploy:${RELEASE_TAG}" --node-operations-only --no-swarm');
    expect(steps[nodeOps]!.if).toBe("matrix.suite == 'agent-runtime'");
    expect(steps[nodeOps]!['timeout-minutes']).toBeGreaterThan(0);
    const composeRestore = steps.findIndex((s) => s.run?.includes('--compose-release-only'));
    const nodeCanary = steps.findIndex((s) => s.run?.includes('scripts/smoke-node-canary.mjs'));
    expect(nodeCanary).toBeGreaterThan(nodeOps);
    expect(steps[nodeCanary]!.run).toBe('node scripts/smoke-node-canary.mjs --image="ghcr.io/ninedeploy/ninedeploy:${RELEASE_TAG}" --proof=.temp_files/release-node-smoke');
    expect(steps[nodeCanary]!.if).toBe("matrix.suite == 'node-canary'");
    expect(steps[nodeCanary]!['timeout-minutes']).toBeGreaterThan(0);
    expect((steps[nodeCanary] as Record<string, unknown>)['continue-on-error']).not.toBe(true);
    const initialStop = steps.findIndex((s) => s.run?.includes('--initial-stop-only'));
    expect(initialStop).toBeGreaterThan(nodeCanary);
    expect(steps[initialStop]!.if).toBe("matrix.suite == 'public-lifecycle'");
    expect(steps[initialStop]!['timeout-minutes']).toBeGreaterThan(0);
    expect((steps[initialStop] as Record<string, unknown>)['continue-on-error']).not.toBe(true);
    const mixedAgent = steps.findIndex((s) => s.run?.includes('--mixed-agent-only'));
    expect(mixedAgent).toBeGreaterThan(initialStop);
    expect(steps[mixedAgent]!.if).toBe("matrix.suite == 'public-lifecycle'");
    expect(steps[mixedAgent]!['timeout-minutes']).toBeGreaterThan(0);
    expect((steps[mixedAgent] as Record<string, unknown>)['continue-on-error']).not.toBe(true);
    expect(composeRestore).toBeGreaterThan(nodeOps);
    expect(steps[composeRestore]!.run).toBe('node scripts/smoke-user-journey.mjs --image="ghcr.io/ninedeploy/ninedeploy:${RELEASE_TAG}" --compose-release-only');
    expect(steps[composeRestore]!.if).toBe("matrix.suite == 'user-journey'");
    expect(steps[composeRestore]!['timeout-minutes']).toBeGreaterThan(0);
  });

  it(':latest and the GitHub Release come only after the smokes, as a retag of the smoked manifest', () => {
    const all = jobs();
    const promote = all['promote-release']!;
    expect(needsOf(promote)).toEqual(expect.arrayContaining(['publish-image', 'smoke-published-image', 'browser-release-gate']));
    // r701: + the OIDC token for the keyless SHA256SUMS signature.
    expect(promote.permissions).toEqual({ contents: 'write', packages: 'write', 'id-token': 'write', actions: 'read' });
    const steps = promote.steps;
    // No rebuild on the way to :latest.
    expect(steps.some((s) => uses(s, 'docker/build-push-action'))).toBe(false);
    const retag = steps.findIndex((s) => s.run?.includes('imagetools create'));
    expect(steps[retag]!.run).toContain('want="$CANDIDATE_DIGEST"');
    expect(steps[retag]!.run).toContain('test "$tagged" = "$want"');
    expect(steps[retag]!.run).toContain('imagetools create --tag "${repo}:latest" "${repo}@${want}"');
    expect(steps[retag]!.run).toContain('"$want" != "$got"');
    // The Release is what servers discover — publishing it is the last step.
    const release = steps.findIndex((s) => s.run?.includes('gh release edit "$RELEASE_TAG"'));
    expect(release).toBe(steps.length - 1);
    expect(release).toBeGreaterThan(retag);
    expect(steps[release]!.run).toContain('--draft=false');
    expect(steps[release]!.run).toContain('test "$tagged" = "$CANDIDATE_DIGEST"');

    // Nowhere else: only promote-release may write contents or create the Release.
    for (const [name, job] of Object.entries(all)) {
      if (name === 'promote-release') continue;
      expect(job.permissions?.['contents'], name).toBe('read');
      expect((job.steps ?? []).some((s) => s.run?.includes('gh release')), name).toBe(false);
      expect((job.steps ?? []).some((s) => s.run?.includes('imagetools create')), name).toBe(false);
    }
  });

  it('every action stays pinned to a full commit SHA', () => {
    for (const job of Object.values(jobs())) {
      for (const step of job.steps ?? []) {
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it('0.16: npm packages publish only after promotion, through the retryable publish-npm.yml', () => {
    const job = jobs()['publish-npm'] as unknown as { needs: string[]; uses: string; with: Record<string, string>; secrets: string; permissions: Record<string, string> };
    expect(needsOf(job as never)).toEqual(['promote-release']);
    expect(job.uses).toBe('./.github/workflows/publish-npm.yml');
    expect(job.with['move_latest']).toContain('needs.promote-release.outputs.move_latest');
    expect(job.secrets).toBe('inherit');
    expect(job.permissions['id-token']).toBe('write');
    const npm = readWorkflow('publish-npm.yml') as unknown as { on: Record<string, unknown>; jobs: Record<string, Job> };
    expect(Object.keys(npm.on)).toEqual(expect.arrayContaining(['workflow_call', 'workflow_dispatch']));
    const publish = npm.jobs['publish']!.steps!.find((step) => step.run?.includes('npm publish'))!;
    // npm's provenance check compares repository.url case-sensitively with the
    // repository the run belongs to; v0.16.0's first publish died on it (E422).
    expect(publish.run).toContain('git+https://github.com/${GITHUB_REPOSITORY}.git');
    expect(publish.run).toContain('--provenance');
    expect(publish.run).toMatch(/npm view "\$name@\$version"/);
  });

  it('the upgrade smoke pulls both images up front and fails loudly on a missing FROM release', () => {
    const script = readFileSync(new URL('../../../scripts/smoke-upgrade.mjs', import.meta.url), 'utf8');
    const pulls = script.indexOf("pullOrFail(FROM, 'from')");
    expect(pulls).toBeGreaterThan(-1);
    expect(script.indexOf("pullOrFail(TO, 'to')")).toBeGreaterThan(pulls);
    // Before anything is created.
    expect(pulls).toBeLessThan(script.indexOf("docker(['network', 'create', '--label'"));
    expect(script).toContain('is a published release, so installed servers pin this image');
    // A FROM that already carries r541 cannot orphan a secret; the precondition
    // applies only to older releases, the post-upgrade check to all.
    expect(script).toContain('if (olderThan(FROM, R541_FIXED_IN))');
    expect(script).toContain('post.orphanProjectEnv !== 0');
  });
});

// ── r700/r701: release integrity without a maintainer-held key ──
describe('r700/r701: the release is signed (Sigstore keyless) and published with its checksums', () => {
  type Job = {
    permissions?: Record<string, string>;
    steps: Array<Step & { id?: string; if?: string }>;
  };
  const jobs = () => readWorkflow('release-publish.yml').jobs as unknown as Record<string, Job>;
  const uses = (step: Step, action: string) => String(step.uses ?? '').startsWith(`${action}@`);
  const installer = readFileSync(new URL('../../../install.sh', import.meta.url), 'utf8');

  it('r700: publish-image signs and attests the pushed DIGEST, after the manifest check', () => {
    const steps = jobs()['publish-image']!.steps;
    const push = steps.findIndex((s) => s.with?.['push'] === true);
    expect(steps[push]!.id).toBe('push');
    const manifest = steps.findIndex((s) => s.name?.includes('multi-arch manifest'));
    const installCosign = steps.findIndex((s) => uses(s, 'sigstore/cosign-installer'));
    const sign = steps.findIndex((s) => s.run?.includes('cosign sign --yes'));
    const attest = steps.findIndex((s) => uses(s, 'actions/attest-build-provenance'));
    expect(installCosign).toBeGreaterThan(manifest);
    expect(sign).toBeGreaterThan(installCosign);
    expect(attest).toBeGreaterThan(sign);
    // The digest build-push-action reported, never a tag — and the tag must
    // still resolve to it.
    expect(steps[sign]!.env?.['DIGEST']).toBe('${{ steps.push.outputs.digest }}');
    expect(steps[sign]!.run).toContain('cosign sign --yes "${repo}@${DIGEST}"');
    expect(steps[sign]!.run).toContain("grep -Eq '^sha256:[0-9a-f]{64}$'");
    expect(steps[sign]!.run).toContain('"$tagged" != "$DIGEST"');
    expect(steps[sign]!.run).not.toMatch(/cosign sign[^\n]*:\$\{RELEASE_TAG\}/);
    // Proven verifiable with the identity install.sh trusts, right away.
    expect(steps[sign]!.run).toContain('NINEDEPLOY_INSTALL_SOURCE_ONLY=1 . ./install.sh');
    expect(steps[sign]!.run).toContain('--certificate-identity-regexp "$RELEASE_SIGNER_IDENTITY_RE"');
    expect(steps[sign]!.run).toContain('--certificate-oidc-issuer "$RELEASE_SIGNER_ISSUER"');
    expect(steps[attest]!.with).toMatchObject({
      'subject-name': 'ghcr.io/ninedeploy/ninedeploy',
      'subject-digest': '${{ steps.push.outputs.digest }}',
      'push-to-registry': true,
    });
  });

  it('takes the layers main CI built for the commit, and builds without them when it published none', () => {
    // The two-platform build took 7.5 of publish-image's 10.4 minutes in 0.20.0. Main CI builds
    // the image of the commit from the same context, and a build from its layers took 30 seconds
    // on a runner (November 26, 2026).
    const steps = jobs()['publish-image']!.steps!;
    const login = steps.findIndex((s) => uses(s, 'docker/login-action'));
    const layers = steps.findIndex((s) => s.id === 'layers');
    const push = steps.findIndex((s) => s.with?.['push'] === true);
    expect(layers).toBeGreaterThan(login);
    expect(push).toBeGreaterThan(layers);
    expect(steps[layers]!.env?.['COMMIT']).toBe('${{ steps.source.outputs.commit }}');
    const run = steps[layers]!.run!;
    // Nothing is taken until the image is seen, and the commit is the one checked out.
    expect(run.indexOf('cache=""')).toBeLessThan(run.indexOf('if docker buildx imagetools inspect "$image" > /dev/null 2>&1; then'));
    expect(run).toContain('image="ghcr.io/ninedeploy/ninedeploy:main-${COMMIT}"');
    expect(run).toContain('echo "cache-from=${cache}" >> "$GITHUB_OUTPUT"');
    expect(steps[push]!.with?.['cache-from']).toBe('${{ steps.layers.outputs.cache-from }}');
    // The image is still this job's own, pushed here under its tag with its label.
    expect(steps[push]!.with?.['tags']).toBe('${{ steps.meta.outputs.tags }}');
    expect(steps[push]!.with?.['labels']).toBe('${{ steps.meta.outputs.labels }}');
  });

  it('r700/r701: only the two jobs that sign hold an OIDC token', () => {
    const all = jobs();
    expect(all['publish-image']!.permissions?.['id-token']).toBe('write');
    expect(all['promote-release']!.permissions?.['id-token']).toBe('write');
    expect(all['smoke-published-image']!.permissions?.['id-token']).toBeUndefined();
    const raw = readFileSync(new URL('../../../.github/workflows/release-publish.yml', import.meta.url), 'utf8');
    // Not at the workflow level.
    const top = (load(raw) as { permissions?: Record<string, string> }).permissions;
    expect(top).toEqual({ contents: 'read' });
  });

  it('r701: promote-release builds the archive from the TAG and signs SHA256SUMS before any release exists', () => {
    const steps = jobs()['promote-release']!.steps;
    const build = steps.findIndex((s) => s.run?.includes('git archive'));
    const run = steps[build]!.run!;
    expect(run).toContain('test "$(git rev-parse "refs/tags/${RELEASE_TAG}^{commit}")" = "$SOURCE_COMMIT"');
    expect(run).toContain('git archive --format=tar.gz --prefix="${top}/" -o "${out}/${archive}" "refs/tags/${RELEASE_TAG}"');
    expect(run).toContain('archive="ninedeploy-${RELEASE_TAG}.tar.gz"');
    // install.sh's asset IS the archive's install.sh (same bytes).
    expect(run).toContain('tar -xzf "${out}/${archive}" -O "${top}/install.sh" > "${out}/install.sh"');
    // R6: and the desktop installers, so one signature covers every asset.
    expect(run).toContain('sha256sum "$archive" install.sh "${nd_installers[@]}" > SHA256SUMS');
    expect(run).toContain('cosign sign-blob --yes --bundle "${out}/SHA256SUMS.sigstore.json" "${out}/SHA256SUMS"');
    // Verified with install.sh's OWN helpers before publication: if the
    // identity, bundle format or parsing were wrong, no release goes out.
    expect(run).toContain('NINEDEPLOY_INSTALL_SOURCE_ONLY=1 . ./install.sh');
    expect(run).toContain('test "$(release_archive_name "$RELEASE_TAG")" = "$archive"');
    expect(run).toContain('verify_checksums_signature "${out}/SHA256SUMS" "${out}/SHA256SUMS.sigstore.json"');
    expect(run).toContain('sha256sums_lookup "$archive"');
    expect(run).toContain('sha256sums_lookup install.sh');
    // The archive passes the content checks install.sh will apply.
    expect(run).toContain('"v${version}" != "$RELEASE_TAG"');
    expect(run).not.toMatch(/grep -q[x]? /); // SIGPIPE + pipefail would turn a match into a failure
    expect(steps.findIndex((s) => uses(s, 'sigstore/cosign-installer'))).toBeLessThan(build);
    expect(build).toBeLessThan(steps.findIndex((s) => s.run?.includes('gh release create')));
  });

  it('r701: assets go onto a DRAFT, are checked, and only then is the release published (last step)', () => {
    const steps = jobs()['promote-release']!.steps;
    const draft = steps.findIndex((s) => s.run?.includes('gh release create'));
    const retag = steps.findIndex((s) => s.run?.includes('imagetools create'));
    const publish = steps.findIndex((s) => s.run?.includes('--draft=false'));
    expect(draft).toBeGreaterThan(-1);
    expect(retag).toBeGreaterThan(draft);
    expect(publish).toBe(steps.length - 1);
    const attach = steps[draft]!.run!;
    expect(attach).toContain('gh release create "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --draft --verify-tag');
    for (const asset of ['"$a/ninedeploy-${RELEASE_TAG}.tar.gz"', '"$a/install.sh"', '"$a/SHA256SUMS.sigstore.json"', '"$a/SHA256SUMS"', 'CHANGELOG.md']) {
      expect(attach, asset).toContain(asset);
    }
    // Every asset present, or nothing is published.
    expect(attach).toContain('for want in "ninedeploy-${RELEASE_TAG}.tar.gz" install.sh "${desktop[@]}" SHA256SUMS SHA256SUMS.sigstore.json CHANGELOG.md; do');
    expect(attach).toContain('not publishing it');
    // A published pre-r701 release gets SHA256SUMS LAST (never checksums
    // whose archive is not there yet); one that has them is left alone.
    const published = attach.slice(attach.indexOf('published)'));
    expect(published.indexOf('"$a/SHA256SUMS"')).toBeGreaterThan(published.indexOf('"$a/ninedeploy-${RELEASE_TAG}.tar.gz"'));
    expect(published).toContain('its assets are left as they are');
    // Publication marks "Latest" only for the highest tag (the r573 decision).
    const pub = steps[publish]!;
    expect(pub.env?.['MOVE_LATEST']).toBe('${{ steps.latest.outputs.move }}');
    expect(pub.run).toContain('gh release edit "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --draft=false --latest="$MOVE_LATEST"');
    expect(pub.if).toBeUndefined();
  });

  it('r701: the archive name and layout are what install.sh downloads and unpacks', () => {
    expect(installer).toContain("printf 'ninedeploy-%s.tar.gz' \"$1\"");
    expect(installer).toContain("printf 'https://github.com/%s/releases/download/%s/%s' \"$REPO_SLUG\" \"$1\" \"$2\"");
    // One top-level directory, stripped on extraction.
    expect(installer).toContain('tar -xzf "$_archive" -C "$_dest" --strip-components=1');
  });

  it('r700: the README documents how to verify the image, its provenance and the release checksums', () => {
    const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('### Verifying a release');
    expect(readme).toContain('cosign verify ghcr.io/ninedeploy/ninedeploy:');
    expect(readme).toContain('--certificate-oidc-issuer https://token.actions.githubusercontent.com');
    expect(readme).toContain('gh attestation verify oci://ghcr.io/ninedeploy/ninedeploy:');
    expect(readme).toContain('cosign verify-blob --bundle SHA256SUMS.sigstore.json');
    expect(readme).toContain('sha256sum -c --ignore-missing SHA256SUMS');
    // The documented identity is the one the installer enforces.
    const re = /RELEASE_SIGNER_IDENTITY_RE='([^']+)'/.exec(installer)?.[1];
    expect(re).toBeDefined();
    expect(readme).toContain(`--certificate-identity-regexp '${re}'`);
  });
});

describe('R6: the desktop installers ship with the release, under its signed checksums', () => {
  type CallJob = { needs?: string | string[]; uses?: string; with?: Record<string, string>; secrets?: unknown; permissions?: Record<string, string>; steps?: Array<Step & { if?: string }> };
  const release = () => readWorkflow('release-publish.yml').jobs as unknown as Record<string, CallJob>;
  const desktopWorkflow = () => load(readFileSync(new URL('../../../.github/workflows/desktop.yml', import.meta.url), 'utf8')) as {
    on: { workflow_call?: { inputs?: Record<string, { required?: boolean; type?: string }>; secrets?: Record<string, unknown> } };
    jobs: Record<string, { steps: Array<Step & { if?: string; shell?: string }> }>;
  };
  const SIGNING = ['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'MAC_CSC_LINK', 'MAC_CSC_KEY_PASSWORD', 'APPLE_API_KEY_P8', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
  const INSTALLERS = ['NineDeploy-Setup-${nd_v}.exe', 'NineDeploy-${nd_v}.dmg', 'NineDeploy-${nd_v}-arm64.dmg', 'NineDeploy-${nd_v}.AppImage', 'ninedeploy-desktop_${nd_v}_amd64.deb'];

  it('builds them from the release tag through desktop.yml, with only the signing secrets', () => {
    const job = release()['desktop']!;
    expect(job.uses).toBe('./.github/workflows/desktop.yml');
    expect([job.needs ?? []].flat()).toEqual(['publish-image']);
    expect(job.permissions).toEqual({ contents: 'read' });
    // The same tag resolution as RELEASE_TAG (env is not available to a reusable call).
    expect(job.with?.['ref']).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}");
    // Named, never `inherit` (that would hand NPM_TOKEN and the rest to Electron's toolchain).
    expect(job.secrets).not.toBe('inherit');
    expect(Object.keys(job.secrets as Record<string, string>).sort()).toEqual([...SIGNING].sort());

    const call = desktopWorkflow().on.workflow_call!;
    expect(call.inputs?.['ref']).toMatchObject({ required: true, type: 'string' });
    expect(Object.keys(call.secrets ?? {}).sort()).toEqual([...SIGNING].sort());
    const checkout = desktopWorkflow().jobs['package']!.steps.find((s) => String(s.uses ?? '').startsWith('actions/checkout@'));
    expect(checkout?.with?.['ref']).toBe('${{ inputs.ref }}');
  });

  it('holds the release on them, checks each by name and puts them under SHA256SUMS', () => {
    const promote = release()['promote-release']!;
    expect([promote.needs ?? []].flat()).toContain('desktop');
    const steps = promote.steps!;
    const download = steps.findIndex((s) => String(s.uses ?? '').startsWith('actions/download-artifact@'));
    expect(steps[download]!.with).toMatchObject({ pattern: 'ninedeploy-desktop-*', path: 'desktop-installers', 'merge-multiple': true });
    const build = steps.findIndex((s) => s.run?.includes('git archive'));
    expect(download).toBeLessThan(build);
    const run = steps[build]!.run!;
    for (const name of INSTALLERS) expect(run).toContain(`"${name}"`);
    // A missing installer fails the promotion before anything is signed or uploaded.
    expect(run).toMatch(/if \[ ! -s "desktop-installers\/\$\{nd_f\}" \]; then[\s\S]*?exit 1/);
    expect(run.indexOf('exit 1\n            fi\n            cp')).toBeLessThan(run.indexOf('cosign sign-blob'));
    // Each one verified through install.sh's own lookup after signing.
    expect(run).toContain('sha256sums_lookup "$nd_f"');
    // install.sh is sourced into this shell: the step's own variables stay out of its namespace.
    expect(run).not.toMatch(/^\s+(v|installers|f)=/m);

    const attach = steps.find((s) => s.run?.includes('gh release create'))!.run!;
    expect(attach).toContain('mapfile -t desktop < desktop-installers.txt');
    expect(attach.match(/"\$\{desktop_paths\[@\]\}"/g)?.length).toBe(3); // create, draft upload, pre-r701 upload
    expect(attach).toContain('for want in "ninedeploy-${RELEASE_TAG}.tar.gz" install.sh "${desktop[@]}" SHA256SUMS');
    // A release published before R6 is left as it is, and not failed for lacking them.
    expect(attach).toMatch(/assets are left as they are\."\n\s+# [^\n]*\n\s+desktop=\(\)/);
    expect(attach).toContain('The installers are not code-signed yet');
  });

  it('goes out without the disk images only when GitHub had no Mac to build them', () => {
    const steps = release()['promote-release']!.steps!;
    const check = steps.findIndex((s) => s.name === 'Check the desktop builds');
    const build = steps.findIndex((s) => s.run?.includes('git archive'));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(build);
    expect(steps[check]!.env?.['DESKTOP_RESULT']).toBe('${{ needs.desktop.result }}');
    expect(steps[check]!.run).toMatch(/if ! node scripts\/desktop-verdict\.mjs < jobs\.ndjson; then[\s\S]*?exit 1/);
    expect(steps[build]!.env?.['ND_MACOS']).toBe('${{ steps.desktop.outputs.macos }}');
    expect(steps[build]!.run).toMatch(/if \[ "\$ND_MACOS" != no-runner \]; then\s+nd_installers\+=\("NineDeploy-\$\{nd_v\}\.dmg" "NineDeploy-\$\{nd_v\}-arm64\.dmg"\)/);
    // What follows the promotion must not be skipped for the Mac either.
    for (const name of ['publish-npm', 'refresh-site']) expect((release()[name] as { if?: string }).if, name).toContain("!cancelled() && needs.promote-release.result == 'success'");

    // The macOS job of run 51482862425, attempt 1 (v0.24.3), as GitHub reported it.
    const job = (os: string, over: object = {}) => ({ name: `desktop / Test · package · launch (${os})`, conclusion: 'success', runner_id: 7, steps: [{}], ...over });
    const noRunner = { conclusion: 'cancelled', runner_id: 0, steps: [] };
    const others = [job('ubuntu-latest'), job('windows-latest')];
    expect(desktopVerdict([...others, job('macos-latest', noRunner), { name: 'publish-image', conclusion: 'success' }])).toEqual({ macos: 'no-runner' });
    for (const held of [
      [...others, job('macos-latest', { conclusion: 'failure' })],
      [...others, job('macos-latest', { conclusion: 'cancelled' })],
      [job('ubuntu-latest', noRunner), job('windows-latest'), job('macos-latest')],
      [job('ubuntu-latest', { conclusion: 'failure' }), job('windows-latest'), job('macos-latest', noRunner)],
      others,
      [],
    ]) expect(desktopVerdict(held)).toHaveProperty('failed');
  });

  it('adds the disk images afterwards under a signed list of their own, never rewriting SHA256SUMS', () => {
    const later = readWorkflow('release-macos.yml').jobs as unknown as Record<string, CallJob>;
    expect(later['build']).toMatchObject({ uses: './.github/workflows/desktop.yml', permissions: { contents: 'read' } });
    expect(JSON.parse(later['build']!.with!['platforms']!)).toEqual(['macos-latest']);
    expect(Object.keys(later['build']!.secrets as object).every((name) => /^(MAC_|APPLE_)/.test(name))).toBe(true);
    const attach = later['attach']!.steps!.find((s) => s.run?.includes('gh release upload'))!.run!;
    expect(attach.match(/SHA256SUMS(?!-macos)/g)).toBeNull();
    // The list goes up last, so it never names a file that is not there.
    expect(attach.lastIndexOf('gh release upload')).toBe(attach.indexOf('gh release upload "$TAG" --repo "$GITHUB_REPOSITORY" --clobber SHA256SUMS-macos\n'));
    expect(later['find']!.steps![0]!.run).toContain('is not published yet');
  });

  it('names the Windows installer without spaces, as the workflow and the release expect', () => {
    const builder = readFileSync(new URL('../../../desktop/electron-builder.yml', import.meta.url), 'utf8');
    const name = /^ {2}artifactName: (.+)$/m.exec(builder.slice(builder.indexOf('\nnsis:')))?.[1];
    expect(name).toBe('${productName}-Setup-${version}.${ext}');
    expect(name).not.toMatch(/\s/);
    const windows = desktopWorkflow().jobs['package']!.steps.find((s) => s.name === 'Install and launch the installer (Windows)')!;
    expect(windows.run).toContain("Get-ChildItem 'release/NineDeploy-Setup-*.exe'");
    expect(windows.run).not.toContain('NineDeploy Setup');
  });
});
