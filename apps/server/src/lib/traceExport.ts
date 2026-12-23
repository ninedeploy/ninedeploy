import { and, asc, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { deploymentStages, deployments, imageTransfers, services, type DB } from '@ninedeploy/db';
import type { ObservabilitySettings } from '@ninedeploy/schemas';
import { guardedFetch } from './egressGuard.js';

/**
 * N15: OTLP/HTTP JSON **traces** — the trace twin of `metricExport.ts`, reusing
 * everything the metrics exporter already has: the operator's collector URL and
 * credential (`observabilitySettings`, encrypted), the plugin's 30 s cycle, the
 * egress policy, the request rules (6 s timeout, no redirects, a 16 KiB reply
 * bound, partial rejection counts as failure) and the **no spool** contract:
 * failed exports are not queued; the next cycle sends what is finished then.
 *
 * The spans are read at export time from the tables that already store both
 * ends — no trace storage of its own: each cycle exports the **deploys finished
 * since the last attempt** as one span each, with all of their finished image
 * transfers and pipeline stages — most of them ended in an earlier cycle, while
 * the deploy still ran — as child spans sharing the deploy's trace (a span cannot
 * nest, so a transfer is a sibling span naming its deploy's span as the parent).
 * A queued deploy that never started has no span (it has no start to span from).
 * Trace and span ids are derived deterministically from the deployment id, so a
 * panel restart re-derives the same ids for work already exported rather than
 * inventing new ones.
 */

const MAX_SPANS = 200;

/** How a deploy that succeeded reads: live, or replaced by a newer one since. */
const DEPLOY_OK: readonly string[] = ['running', 'superseded', 'success'];
const TRANSFER_OK: readonly string[] = ['completed', 'success'];
const spanStatus = (ok: boolean, outcome: string) => (ok ? { code: 1 } : { code: 2, message: outcome });

interface TransferSpan {
  id: number;
  deploymentId: number | null;
  method: string;
  status: string;
  bytes: number;
  imageRef: string;
  sourceServerId: number | null;
  targetServerId: number | null;
  startedAt: number;
  finishedAt: number;
}

interface StageSpan {
  id: number;
  deploymentId: number;
  stage: string;
  outcome: string;
  startedAt: number;
  finishedAt: number;
}

interface DeploySpan {
  deploymentId: number;
  serviceId: number;
  slug: string;
  serverId: number | null;
  status: string;
  trigger: string;
  commitSha: string | null;
  buildHost: string | null;
  startedAt: number;
  finishedAt: number;
  transfers: TransferSpan[];
  stages: StageSpan[];
}

/** The deploys finished in `[since, now]`, each with its finished image transfers and pipeline stages. */
export async function finishedDeploySpans(db: DB, since: number, now: number): Promise<DeploySpan[]> {
  const deploys = await db
    .select({
      id: deployments.id,
      serviceId: deployments.serviceId,
      slug: services.slug,
      serverId: services.serverId,
      status: deployments.status,
      trigger: deployments.trigger,
      commitSha: deployments.commitSha,
      buildHost: deployments.buildHost,
      startedAt: deployments.startedAt,
      finishedAt: deployments.finishedAt,
    })
    .from(deployments)
    .innerJoin(services, eq(services.id, deployments.serviceId))
    .where(and(
      isNotNull(deployments.finishedAt),
      isNotNull(deployments.startedAt),
      gte(deployments.finishedAt, new Date(since * 1000)),
      sql`${deployments.finishedAt} <= ${new Date(now * 1000)}`,
    ))
    .orderBy(desc(deployments.finishedAt))
    .limit(MAX_SPANS);
  if (deploys.length === 0) return [];
  const ids = deploys.map((d) => d.id);
  const transfers = await db
    .select({
      id: imageTransfers.id,
      deploymentId: imageTransfers.deploymentId,
      method: imageTransfers.method,
      status: imageTransfers.status,
      bytes: imageTransfers.bytes,
      imageRef: imageTransfers.imageRef,
      sourceServerId: imageTransfers.sourceServerId,
      targetServerId: imageTransfers.targetServerId,
      startedAt: imageTransfers.startedAt,
      finishedAt: imageTransfers.finishedAt,
    })
    .from(imageTransfers)
    .where(and(isNotNull(imageTransfers.finishedAt), inArray(imageTransfers.deploymentId, ids)))
    .orderBy(desc(imageTransfers.finishedAt));
  const byDeploy = new Map<number, TransferSpan[]>();
  for (const transfer of transfers) {
    if (transfer.finishedAt === null) continue;
    const list = byDeploy.get(transfer.deploymentId ?? -1) ?? [];
    list.push({ id: transfer.id, deploymentId: transfer.deploymentId, method: transfer.method, status: transfer.status, bytes: transfer.bytes,
      imageRef: transfer.imageRef, sourceServerId: transfer.sourceServerId, targetServerId: transfer.targetServerId,
      startedAt: Math.floor(transfer.startedAt.getTime() / 1000), finishedAt: Math.floor(transfer.finishedAt.getTime() / 1000) });
    byDeploy.set(transfer.deploymentId ?? -1, list);
  }
  const stages = await db
    .select({
      id: deploymentStages.id,
      deploymentId: deploymentStages.deploymentId,
      stage: deploymentStages.stage,
      outcome: deploymentStages.outcome,
      startedAt: deploymentStages.startedAt,
      finishedAt: deploymentStages.finishedAt,
    })
    .from(deploymentStages)
    .where(inArray(deploymentStages.deploymentId, ids))
    .orderBy(asc(deploymentStages.finishedAt));
  const stagesByDeploy = new Map<number, StageSpan[]>();
  for (const stage of stages) {
    const list = stagesByDeploy.get(stage.deploymentId) ?? [];
    list.push({ id: stage.id, deploymentId: stage.deploymentId, stage: stage.stage, outcome: stage.outcome,
      startedAt: Math.floor((stage.startedAt ?? stage.finishedAt).getTime() / 1000), finishedAt: Math.floor(stage.finishedAt.getTime() / 1000) });
    stagesByDeploy.set(stage.deploymentId, list);
  }
  return deploys.map((d) => ({
    deploymentId: d.id, serviceId: d.serviceId, slug: d.slug, serverId: d.serverId, status: d.status, trigger: d.trigger,
    commitSha: d.commitSha, buildHost: d.buildHost,
    startedAt: Math.floor(d.startedAt!.getTime() / 1000), finishedAt: Math.floor(d.finishedAt!.getTime() / 1000),
    transfers: byDeploy.get(d.id) ?? [],
    stages: stagesByDeploy.get(d.id) ?? [],
  }));
}

/** 32-hex trace id derived from the deployment, stable across exports and restarts. */
const traceId = (deploymentId: number): string =>
  createHash('sha256').update(`ninedeploy-trace:${deploymentId}`).digest('hex').slice(0, 32);
/** 16-hex span id, distinct from the trace id. */
const spanId = (kind: string, id: number): string =>
  createHash('sha256').update(`ninedeploy-span:${kind}:${id}`).digest('hex').slice(0, 16);

const attr = (key: string, value: string | number): { key: string; value: Record<string, string | number> } =>
  typeof value === 'number' ? { key, value: { doubleValue: value } } : { key, value: { stringValue: String(value) } };

const unixNano = (seconds: number): string => String(BigInt(seconds) * 1000000000n);

const transferSpan = (span: DeploySpan, transfer: TransferSpan) => ({
  traceId: traceId(span.deploymentId),
  spanId: spanId('transfer', transfer.id),
  parentSpanId: spanId('deploy', span.deploymentId),
  name: 'image transfer',
  kind: 1,
  startTimeUnixNano: unixNano(transfer.startedAt),
  endTimeUnixNano: unixNano(transfer.finishedAt),
  attributes: [
    attr('service.id', span.serviceId),
    attr('service.name', span.slug),
    attr('deployment.id', span.deploymentId),
    attr('transfer.method', transfer.method),
    attr('transfer.status', transfer.status),
    attr('transfer.bytes', transfer.bytes),
    attr('transfer.image', transfer.imageRef),
    ...(transfer.sourceServerId === null ? [] : [attr('transfer.source_server', transfer.sourceServerId)]),
    ...(transfer.targetServerId === null ? [] : [attr('transfer.target_server', transfer.targetServerId)]),
  ],
  status: spanStatus(TRANSFER_OK.includes(transfer.status), transfer.status),
});

const stageSpan = (span: DeploySpan, stage: StageSpan) => ({
  traceId: traceId(span.deploymentId),
  spanId: spanId('stage', stage.id),
  parentSpanId: spanId('deploy', span.deploymentId),
  name: `stage ${stage.stage.toLowerCase()}`,
  kind: 1,
  startTimeUnixNano: unixNano(stage.startedAt),
  endTimeUnixNano: unixNano(stage.finishedAt),
  attributes: [
    attr('service.id', span.serviceId),
    attr('service.name', span.slug),
    attr('deployment.id', span.deploymentId),
    attr('stage.name', stage.stage),
    attr('stage.outcome', stage.outcome),
  ],
  status: { code: stage.outcome === 'success' ? 1 : 2, ...(stage.outcome === 'success' ? {} : { message: stage.outcome }) },
});

/** The OTLP/HTTP JSON `traces` request: one span per deploy, its transfers and pipeline stages as sibling child spans of the same trace. */
export function otlpTraces(spans: DeploySpan[]) {
  const all = spans.flatMap((span) => [
    {
      traceId: traceId(span.deploymentId),
      spanId: spanId('deploy', span.deploymentId),
      name: `deploy ${span.slug}`,
      kind: 1,
      startTimeUnixNano: unixNano(span.startedAt),
      endTimeUnixNano: unixNano(span.finishedAt),
      attributes: [
        attr('service.id', span.serviceId),
        attr('service.name', span.slug),
        attr('deployment.id', span.deploymentId),
        attr('deploy.trigger', span.trigger),
        attr('deploy.status', span.status),
        ...(span.commitSha ? [attr('deploy.commit', span.commitSha)] : []),
        ...(span.buildHost ? [attr('build.host', span.buildHost)] : []),
        ...(span.serverId === null ? [] : [attr('server.id', span.serverId)]),
      ],
      status: spanStatus(DEPLOY_OK.includes(span.status), span.status),
    },
    ...span.transfers.map((transfer) => transferSpan(span, transfer)),
    ...(span.stages ?? []).map((stage) => stageSpan(span, stage)),
  ]);
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'ninedeploy' } }] },
      scopeSpans: [{
        scope: { name: 'ninedeploy.deploys', version: '1' },
        spans: all,
      }],
    }],
  };
}

export interface ExportResult { ok: boolean; status: number; spans: number; error: string | null }
export async function exportOtlpTraces(
  settings: ObservabilitySettings, spans: DeploySpan[],
  signal?: AbortSignal, fetchImpl: typeof guardedFetch = guardedFetch,
): Promise<ExportResult> {
  if (!settings.otlpEndpoint) return { ok: false, status: 0, spans: 0, error: 'not_configured' };
  // A collector URL the operator configured for metrics reaches the traces receiver at /v1/traces.
  const tracesUrl = settings.otlpEndpoint.replace(/\/v1\/metrics\/?$/, '/v1/traces');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (settings.otlpAuthorization) headers.Authorization = settings.otlpAuthorization;
  try {
    const response = await fetchImpl(tracesUrl, {
      method: 'POST', headers, body: JSON.stringify(otlpTraces(spans)), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    });
    // OTLP/HTTP JSON replies are small; cancel rather than buffering an unbounded receiver body.
    let body = '';
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const part = await reader.read(); if (part.done) break;
          body += new TextDecoder().decode(part.value);
          if (body.length > 16384) return { ok: false, status: response.status, spans: spans.length, error: 'response_too_large' };
        }
      } finally { await reader.cancel().catch(() => undefined); }
    }
    if (!response.ok) return { ok: false, status: response.status, spans: spans.length, error: 'http_' + response.status };
    const answer = body.trim() ? JSON.parse(body) as { partialSuccess?: { rejectedSpans?: string | number } } : {};
    const rejected = Number(answer.partialSuccess?.rejectedSpans ?? 0);
    if (!Number.isFinite(rejected) || rejected > 0) return { ok: false, status: response.status, spans: spans.length, error: 'partial_rejection' };
    return { ok: true, status: response.status, spans: spans.length, error: null };
  } catch { return { ok: false, status: 0, spans: spans.length, error: 'transport_or_protocol_error' }; }
}
