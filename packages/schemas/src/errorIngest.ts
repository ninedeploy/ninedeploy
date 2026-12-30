import { z } from '@oxog/vld';

// ── Sentry-compatible error ingest (G5.4) ────────────────────────────────────

/** `PATCH /v1/services/:id/errors/:issueId`. */
export const errorIssuePatch = z.object({ status: z.enum(['unresolved', 'resolved', 'ignored']) }).strict();
export type ErrorIssuePatch = z.infer<typeof errorIssuePatch>;

export interface ErrorIssueView {
  id: number;
  title: string;
  culprit: string | null;
  level: string;
  status: 'unresolved' | 'resolved' | 'ignored';
  count: number;
  firstSeen: string;
  lastSeen: string;
  firstRelease: string | null;
  /** The deploy the issue first appeared under. */
  firstDeploymentId: number | null;
  lastDeploymentId: number | null;
}

export interface ErrorEventView {
  id: number;
  eventId: string | null;
  release: string | null;
  environment: string | null;
  deploymentId: number | null;
  receivedAt: string;
  /** The event as the SDK sent it (truncated past 64 KiB). */
  payload: unknown;
  /**
   * N15: the event's in-app frames rewritten against the release's source
   * maps, when they are uploaded and the event's release matches one.
   * `payload` always stays as sent.
   */
  mappedFrames?: string[];
}

export interface ErrorIngestView {
  enabled: boolean;
  createdAt: string | null;
  /** Only in the answer that created the key. */
  dsn?: string;
}

// ── N15: the release's source maps, for readable stack frames ───────────────

/** `POST /v1/services/:id/source-maps` — one entry per minified file. */
export const sourceMapEntry = z.object({
  /** The file the stack frames name, exactly as the map's own `file` names it. */
  url: z.string().min(1).max(500),
  /** The whole `.map` JSON (its `mappings`, `sources` and optional `sourcesContent`). */
  map: z.string().min(1).max(1024 * 1024),
});

export const sourceMapUpload = z.object({ entries: z.array(sourceMapEntry).min(1).max(40) }).strict();
export type SourceMapUpload = z.infer<typeof sourceMapUpload>;

export interface SourceMapEntryView {
  url: string;
  size: number;
}

export interface SourceMapListView {
  /** The releases that have maps, newest first. */
  releases: Array<{ release: string; files: number; totalSize: number; createdAt: string }>;
}
