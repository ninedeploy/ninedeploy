/**
 * N15: OTLP/HTTP JSON traces — the trace twin of the metrics exporter. Spans
 * are read from the tables that already store both ends (deployments finished
 * in the window; image transfers as child spans), the payload is hand-built
 * OTLP/HTTP JSON, the request keeps the metrics exporter's rules, and the ids
 * are deterministic. On a migrated SQLite, like the metrics tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployments } from '@ninedeploy/db';
import { observabilityDb } from './fixtures/observability.js';
import { exportOtlpTraces, finishedDeploySpans, otlpTraces } from '../src/lib/traceExport.js';
import { statsRoutes } from '../src/modules/stats.js';
import observabilityPlugin from '../src/plugins/observability.js';
import { asUser, buildTestApp } from './helpers.js';

const fixtures: Awaited<ReturnType<typeof observabilityDb>>[] = [];
afterEach(() => { fixtures.splice(0).forEach((f) => { f.close(); }); vi.restoreAllMocks(); });
async function setup() { const f = await observabilityDb(); fixtures.push(f); return f; }

/** A finished deploy of service 1 (web), 60 s ago, plus optional image transfer. */
const seedDeploy = async (f: Awaited<ReturnType<typeof observabilityDb>>, over: {
  id?: number; status?: string; minutesAgo?: number; seconds?: number;
  transfer?: { method?: string; status?: string; bytes?: number; minutesAgo?: number };
} = {}) => {
  const minutesAgo = over.minutesAgo ?? 1;
  const started = new Date(Date.now() - minutesAgo * 60000 - (over.seconds ?? 120) * 1000);
  const finished = new Date(Date.now() - minutesAgo * 60000);
  await f.db.insert(deployments).values({
    id: over.id, serviceId: 1, status: over.status ?? 'success', trigger: 'user',
    startedAt: started, finishedAt: finished,
  });
  if (over.transfer) {
    await f.db.insert((await import('@ninedeploy/db')).imageTransfers).values({
      deploymentId: over.id, serviceId: 1, method: over.transfer.method ?? 'stream', status: over.transfer.status ?? 'success',
      bytes: over.transfer.bytes ?? 1024, imageRef: 'ninedeploy/web:sha-1',
      startedAt: new Date(finished.getTime() - 8000), finishedAt: new Date(finished.getTime() - 1000),
    });
  }
};

describe('finished deploy spans', () => {
  it('reads the deploys finished in the window with their transfers, and skips deploys without both ends', async () => {
    const f = await setup();
    await seedDeploy(f, { id: 41 });
    await seedDeploy(f, { id: 42, status: 'failed', minutesAgo: 3, transfer: { bytes: 4096 } });
    // No finishedAt (a queued deploy cancelled before start) — no span.
    await f.db.insert(deployments).values({ id: 43, serviceId: 1, status: 'cancelled', trigger: 'user' });
    const now = Math.floor(Date.now() / 1000);
    const spans = await finishedDeploySpans(f.db, now - 600, now);
    expect(spans.map((s) => s.deploymentId).sort()).toEqual([41, 42]);
    const failed = spans.find((s) => s.deploymentId === 42)!;
    expect(failed.status).toBe('failed');
    expect(failed.transfers).toHaveLength(1);
    expect(failed.transfers[0]).toMatchObject({ method: 'stream', bytes: 4096, status: 'success' });
    expect(spans.find((s) => s.deploymentId === 41)!.transfers).toEqual([]);
  });

  it('N15: reads the finished pipeline stages of the window as child span rows, and the OTLP payload names the deploy span as their parent', async () => {
    const f = await setup();
    await seedDeploy(f, { id: 45 });
    const finished = new Date(Date.now() - 60000);
    await f.db.insert((await import('@ninedeploy/db')).deploymentStages).values([
      { deploymentId: 45, stage: 'BUILD', outcome: 'success', startedAt: new Date(finished.getTime() - 40000), finishedAt: new Date(finished.getTime() - 10000) },
      { deploymentId: 45, stage: 'HEALTHCHECK', outcome: 'failed', startedAt: new Date(finished.getTime() - 9000), finishedAt: new Date(finished.getTime() - 1000) },
    ]);
    const now = Math.floor(Date.now() / 1000);
    const spans = await finishedDeploySpans(f.db, now - 600, now);
    const deploy = spans.find((s) => s.deploymentId === 45)!;
    expect(deploy.stages.map((st) => [st.stage, st.outcome])).toEqual([['BUILD', 'success'], ['HEALTHCHECK', 'failed']]);
    const payload = otlpTraces(spans) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ spanId: string; name: string; parentSpanId?: string }> }> }> };
    const flat = payload.resourceSpans[0].scopeSpans[0].spans;
    const deploySpan = flat.find((sp) => sp.name === 'deploy web')!;
    const stageSpans = flat.filter((sp) => sp.name.startsWith('stage '));
    expect(stageSpans.map((sp) => sp.name)).toEqual(['stage build', 'stage healthcheck']);
    expect(stageSpans.every((sp) => sp.parentSpanId === deploySpan.spanId)).toBe(true);
  });

  it('a window in the past answers nothing — the window advances per attempt', async () => {
    const f = await setup();
    await seedDeploy(f, { id: 44, minutesAgo: 30 });
    const now = Math.floor(Date.now() / 1000);
    expect(await finishedDeploySpans(f.db, now - 120, now)).toEqual([]);
  });
});

describe('the OTLP traces payload', () => {
  const span = {
    deploymentId: 7, serviceId: 1, slug: 'web', serverId: null, status: 'success', trigger: 'user', commitSha: 'a'.repeat(40),
    buildHost: null, startedAt: 1792681200, finishedAt: 1792681260,
    transfers: [{ id: 9, deploymentId: 7, method: 'stream', status: 'success', bytes: 512, imageRef: 'ninedeploy/web:sha-1', sourceServerId: null, targetServerId: 4, startedAt: 1792681252, finishedAt: 1792681259 }],
  };

  it('builds one span per deploy, its transfer as a sibling child span of the same trace', () => {
    const payload = otlpTraces([span]);
    const spans = payload.resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({ name: 'deploy web', kind: 1, status: { code: 1 } });
    expect(spans[0]!.attributes.map((a) => a.key)).toContain('deployment.id');
    expect(spans[1]).toMatchObject({ name: 'image transfer', parentSpanId: spans[0]!.spanId, traceId: spans[0]!.traceId, status: { code: 1 } });
    expect(spans[0]!.traceId).toHaveLength(32);
    expect(spans[0]!.spanId).toHaveLength(16);
    expect(spans[0]!.traceId).not.toBe(spans[0]!.spanId);
  });

  it('ids are deterministic; a failed deploy is an ERROR-status span; a failed transfer too', () => {
    expect(otlpTraces([span]).resourceSpans[0].scopeSpans[0].spans[0]!.traceId).toBe(otlpTraces([span]).resourceSpans[0].scopeSpans[0].spans[0]!.traceId);
    const failed = otlpTraces([{ ...span, status: 'failed', transfers: [{ ...span.transfers[0]!, status: 'failed' }] }]).resourceSpans[0].scopeSpans[0].spans;
    expect(failed[0]!.status).toMatchObject({ code: 2, message: 'failed' });
    expect(failed[1]!.status).toMatchObject({ code: 2 });
  });

  it('the collector URL configured for metrics reaches /v1/traces; the request keeps the metrics rules', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ partialSuccess: {} }), { status: 200 }));
    const result = await exportOtlpTraces(
      { retentionDays: 1, prometheusEnabled: false, otlpEndpoint: 'https://collector.example.com/v1/metrics', otlpAuthorization: 'Bearer tok', logQueueMaxMb: 16 } as never,
      [span], undefined, fetchImpl as never,
    );
    expect(result).toMatchObject({ ok: true, status: 200, spans: 1 });
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://collector.example.com/v1/traces');
    expect((fetchImpl.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it.each([
    ['partial rejection', async () => new Response(JSON.stringify({ partialSuccess: { rejectedSpans: '2' } }), { status: 200 }), 'partial_rejection'],
    ['an http error', async () => new Response('', { status: 503 }), 'http_503'],
    ['an oversized reply', async () => new Response('x'.repeat(20000), { status: 200 }), 'response_too_large'],
    ['no endpoint', async () => new Response('', { status: 200 }), 'not_configured'],
  ])('fails honestly on %s', async (_what, reply, error) => {
    const fetchImpl = vi.fn(reply) as never;
    const result = await exportOtlpTraces(
      error === 'not_configured'
        ? { retentionDays: 1, prometheusEnabled: false, otlpEndpoint: '', otlpAuthorization: '', logQueueMaxMb: 16 } as never
        : { retentionDays: 1, prometheusEnabled: false, otlpEndpoint: 'https://collector.example.com/v1/traces', otlpAuthorization: '', logQueueMaxMb: 16 } as never,
      [span], undefined, fetchImpl,
    );
    expect(result).toMatchObject({ ok: false, error });
  });
});

describe('the observability route and plugin carry the traces exporter', () => {
  it('the status view answers traceExportStatus, and the test button exercises both exporters', async () => {
    const f = await setup();
    await f.configure({ otlpEndpoint: 'https://collector.example.com/v1/metrics' });
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.spyOn(await import('../src/lib/egressGuard.js'), 'guardedFetch').mockImplementation(fetchImpl as never);
    const app = await buildTestApp({ db: f.db });
    await app.register(observabilityPlugin);
    await app.register(statsRoutes, { prefix: '/stats' });
    // A deploy finished AFTER the plugin's window opened, so the first cycle exports it.
    await seedDeploy(f, { id: 45, minutesAgo: 0 });
    const view = await app.inject({ method: 'GET', url: '/stats/observability', headers: asUser(1) });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toHaveProperty('traceExportStatus');
    const test = await app.inject({ method: 'POST', url: '/stats/observability/test', headers: asUser(1) });
    expect(test.statusCode).toBe(200);
    const body = test.json() as { ok: boolean; traces?: { ok: boolean; spans: number } };
    expect(body.ok).toBe(true);
    expect(body.traces).toMatchObject({ ok: true, spans: 1 });
    const audited = await f.db.select().from((await import('@ninedeploy/db')).auditLog);
    expect(audited.find((row) => row.action === 'observability.export_tested')?.meta).toMatchObject({ tracesOk: true, spans: 1 });
  });
});

describe('what a real deploy leaves in the tables', () => {
  it('F2011: a deploy that succeeded is an OK span — it is `running`, then `superseded` — and so is a completed transfer', async () => {
    const f = await setup();
    await seedDeploy(f, { id: 51, status: 'running', transfer: { status: 'completed' } });
    await seedDeploy(f, { id: 52, status: 'superseded' });
    await seedDeploy(f, { id: 53, status: 'cancelled' });
    const now = Math.floor(Date.now() / 1000);
    const spans = otlpTraces(await finishedDeploySpans(f.db, now - 600, now)).resourceSpans[0]!.scopeSpans[0]!.spans;
    const codes = spans.map((s) => [s.name, s.attributes.find((a) => a.key === 'deployment.id')!.value['doubleValue'], s.status.code]).sort((a, b) => Number(a[1]) - Number(b[1]));
    expect(codes).toEqual([['deploy web', 51, 1], ['image transfer', 51, 1], ['deploy web', 52, 1], ['deploy web', 53, 2]]);
  });

  it('F2012: the stages and transfers that ended cycles before their deploy did are exported with it', async () => {
    const f = await setup();
    await seedDeploy(f, { id: 54, status: 'running', minutesAgo: 0, seconds: 600 });
    const ago = (s: number) => new Date(Date.now() - s * 1000);
    const { deploymentStages, imageTransfers } = await import('@ninedeploy/db');
    await f.db.insert(deploymentStages).values({ deploymentId: 54, stage: 'BUILD', outcome: 'success', startedAt: ago(500), finishedAt: ago(300) });
    await f.db.insert(imageTransfers).values({ deploymentId: 54, serviceId: 1, method: 'stream', status: 'completed', bytes: 1, imageRef: 'x', startedAt: ago(280), finishedAt: ago(200) });
    const now = Math.floor(Date.now() / 1000);
    const [deploy] = await finishedDeploySpans(f.db, now - 30, now);
    expect(deploy!.stages.map((s) => s.stage)).toEqual(['BUILD']);
    expect(deploy!.transfers).toHaveLength(1);
  });
});
