import { z } from '@oxog/vld';

export const METRIC_HISTORY_MAX_DAYS = 90;
const OTLP_ENDPOINT_MAX = 2048;
export const observabilitySettings = z.object({
  retentionDays: z.number().int().min(1).max(METRIC_HISTORY_MAX_DAYS).default(1),
  prometheusEnabled: z.boolean().default(false),
  otlpEndpoint: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(OTLP_ENDPOINT_MAX).refine((v) => !/^https?:\/\/[^/?#]*@/i.test(v) && !v.includes('#'),
    'Use an HTTP(S) endpoint without credentials or a fragment').meta({ format: 'uri', maxLength: OTLP_ENDPOINT_MAX })]).default(''),
  otlpAuthorization: z.string().max(4096).regex(/^[^\r\n]*$/).default(''),
  logQueueMaxMb: z.number().int().min(1).max(256).default(16),
});
export const observabilityPatch = z.object({
  retentionDays: observabilitySettings.shape.retentionDays.removeDefault().optional(),
  prometheusEnabled: observabilitySettings.shape.prometheusEnabled.removeDefault().optional(),
  otlpEndpoint: observabilitySettings.shape.otlpEndpoint.removeDefault().optional(),
  otlpAuthorization: observabilitySettings.shape.otlpAuthorization.removeDefault().optional(),
  logQueueMaxMb: observabilitySettings.shape.logQueueMaxMb.removeDefault().optional(),
}).strict();
export type ObservabilitySettings = z.infer<typeof observabilitySettings>;
export type ObservabilityPatch = z.infer<typeof observabilityPatch>;
export type ObservabilityView = Omit<ObservabilitySettings, 'otlpAuthorization'> & {
  hasOtlpAuthorization: boolean;
};
/** One source whose capture a drain has paused (N15). `reason` is what the shipper wrote: `queue_full` or `line_too_large`. */
export interface LogDrainPausedSource {
  serviceId: number;
  /** The service's slug; a paused cursor is deleted with its service, so the name is at hand. */
  serviceName: string | null;
  /** The container name, `node:<id>:<container>` on a node, or `swarm:<task id>` for a Swarm task. */
  runtimeKey: string;
  reason: string;
}
export interface LogQueueStatus {
  pendingBatches: number;
  pendingEntries: number;
  payloadBytes: number;
  blockedBatches: number;
  pausedSources: number;
  oldestAt: string | null;
  /** N15: pending batches that failed at least one delivery. A delivery failure never pauses a drain: it is retried with a growing delay for as long as the queue has room. */
  failingBatches: number;
  /** The error written last on a pending batch — `http_<status>`, `transport_error`, `delivery_unavailable` or `key_or_payload_unavailable`; null when no batch is failing. */
  lastError: string | null;
  /** When a failing batch is next tried — the earliest among them. Null when no batch is failing; a batch captured behind a failing one has not been tried yet and does not count. */
  nextRetryAt: string | null;
  /** The sources whose capture is paused, by service and runtime, at most 200; `pausedSources` is the exact count. */
  paused: LogDrainPausedSource[];
}

export interface ObservabilityExportResult { ok: boolean; status: number; samples: number; error: string | null }
export interface ObservabilityExportStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  result: ObservabilityExportResult | null;
}
/** N15: the traces exporter's result — `spans` where the metrics result says `samples`. */
export interface ObservabilityTraceExportResult { ok: boolean; status: number; spans: number; error: string | null }
export interface ObservabilityTraceExportStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  result: ObservabilityTraceExportResult | null;
}
export interface ObservabilityResponse {
  settings: ObservabilityView;
  exportStatus: ObservabilityExportStatus;
  /** N15: the traces exporter shares the metrics' collector; its own last attempt/result. */
  traceExportStatus: ObservabilityTraceExportStatus;
}
