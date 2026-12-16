import fp from 'fastify-plugin';
import { readObservabilitySettings } from '../lib/observabilitySettings.js';
import { exportOtlpMetrics, resourceMetrics, type ExportResult as MetricExportResult } from '../lib/metricExport.js';
import { exportOtlpTraces, finishedDeploySpans, type ExportResult as TraceExportResult } from '../lib/traceExport.js';

export interface MetricExportStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  result: MetricExportResult | null;
}

export interface TraceExportStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  result: TraceExportResult | null;
}

declare module 'fastify' {
  interface FastifyInstance {
    observability: { status: () => MetricExportStatus; exportNow: () => Promise<MetricExportResult>; traceStatus: () => TraceExportStatus; exportTracesNow: () => Promise<TraceExportResult> };
  }
}
export default fp(async (app) => {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined, cycle: Promise<MetricExportResult> | undefined, traceCycle: Promise<TraceExportResult> | undefined;
  let running = true;
  let status: MetricExportStatus = { lastAttemptAt: null, lastSuccessAt: null, result: null };
  let traceStatus: TraceExportStatus = { lastAttemptAt: null, lastSuccessAt: null, result: null };
  // N15: the traces cycle exports the deploys finished since the last attempt
  // (successful or not — a failed export's rows are retried next cycle, the
  // no-spool contract the metrics exporter also keeps). At boot the window
  // starts at the process start, so a restart does not re-export history.
  let tracesSince = Math.floor(Date.now() / 1000);
  const record = <T extends { ok: boolean }>(current: { lastAttemptAt: string | null; lastSuccessAt: string | null; result: T | null }, result: T) =>
    ({ lastAttemptAt: new Date().toISOString(), lastSuccessAt: result.ok ? new Date().toISOString() : current.lastSuccessAt, result });
  const exportNow = () => {
    if (cycle) return cycle;
    cycle = (async () => {
      try {
        const cfg = await readObservabilitySettings(app.db);
        if (!cfg.otlpEndpoint) return { ok: false, status: 0, samples: 0, error: 'not_configured' };
        const result = await exportOtlpMetrics(cfg, await resourceMetrics(app.db), abort.signal);
        status = record(status, result);
        return result;
      } catch {
        const result = { ok: false, status: 0, samples: 0, error: 'settings_or_samples_unavailable' };
        status = record(status, result);
        return result;
      }
    })().finally(() => { cycle = undefined; });
    return cycle;
  };
  const exportTracesNow = () => {
    if (traceCycle) return traceCycle;
    traceCycle = (async () => {
      const now = Math.floor(Date.now() / 1000);
      try {
        const cfg = await readObservabilitySettings(app.db);
        if (!cfg.otlpEndpoint) return { ok: false, status: 0, spans: 0, error: 'not_configured' };
        const spans = await finishedDeploySpans(app.db, tracesSince, now);
        const result = await exportOtlpTraces(cfg, spans, abort.signal);
        // The window advances on every attempt, so a receiver that is down does
        // not grow one ever-growing export: the missed deploys are gone, as the
        // metrics' no-spool contract says.
        tracesSince = now;
        traceStatus = record(traceStatus, result);
        return result;
      } catch {
        tracesSince = now;
        const result = { ok: false, status: 0, spans: 0, error: 'settings_or_spans_unavailable' };
        traceStatus = record(traceStatus, result);
        return result;
      }
    })().finally(() => { traceCycle = undefined; });
    return traceCycle;
  };
  const tick = async () => {
    await exportNow();
    await exportTracesNow();
    if (running) { timer = setTimeout(() => void tick(), 30000); timer.unref(); }
  };
  app.decorate('observability', { status: () => status, exportNow, traceStatus: () => traceStatus, exportTracesNow });
  app.addHook('onClose', async () => { running = false; clearTimeout(timer); abort.abort(); await Promise.allSettled([cycle, traceCycle]); });
  timer = setTimeout(() => void tick(), 15000); timer.unref();
}, { name: 'ninedeploy-observability' });
