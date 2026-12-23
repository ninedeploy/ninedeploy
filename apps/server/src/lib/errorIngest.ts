import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { and, desc, eq, inArray, like, lt, ne, or, sql } from 'drizzle-orm';
import { deployments, errorEvents, errorIssues, serviceSourceMaps, settings, type DB, type ErrorIssue } from '@ninedeploy/db';
import { setSettingJson } from './settings.js';
import { readOwnedSettingJson } from './ownedSettingSchemas.js';
import { encrypt, decrypt } from './crypto.js';
import { badRequest } from './errors.js';

/**
 * G5.4 Sentry-compatible error ingest. A service gets a DSN
 * (`https://<key>@<panel>/<serviceId>`); Sentry SDKs post envelopes to
 * `/api/<serviceId>/envelope/` (or events to the legacy `/store/`). Events
 * are grouped into issues by fingerprint, and an issue remembers the deploy
 * it first appeared under: the deployment whose commit is the event's
 * `release`, else the deployment that was live.
 *
 * The key is stored hashed in the settings row `error_ingest:<serviceId>`.
 */

export const ERROR_INGEST_PREFIX = 'error_ingest:';
const keyName = (serviceId: number) => `${ERROR_INGEST_PREFIX}${serviceId}`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

interface StoredKey {
  keyHash: string;
  createdAt: string;
}

export async function ingestKeyInfo(db: DB, serviceId: number): Promise<{ createdAt: string } | null> {
  const k = await readOwnedSettingJson<StoredKey | null>(db, keyName(serviceId), null);
  return k ? { createdAt: k.createdAt } : null;
}

/** A new key (replacing any earlier one). The key itself is answered once, never stored. */
export async function rotateIngestKey(db: DB, serviceId: number): Promise<string> {
  const key = randomBytes(16).toString('hex');
  await setSettingJson<StoredKey>(db, keyName(serviceId), { keyHash: sha256(key), createdAt: new Date().toISOString() });
  return key;
}

export async function removeIngestKey(db: DB, serviceId: number): Promise<void> {
  await db.delete(settings).where(eq(settings.key, keyName(serviceId)));
}

export async function ingestKeyMatches(db: DB, serviceId: number, key: string | null): Promise<boolean> {
  if (!key || !/^[0-9a-f]{32}$/.test(key)) return false;
  const k = await readOwnedSettingJson<StoredKey | null>(db, keyName(serviceId), null);
  if (!k) return false;
  return timingSafeEqual(Buffer.from(sha256(key), 'hex'), Buffer.from(k.keyHash, 'hex'));
}

/** The `sentry_key` of an `X-Sentry-Auth` header, a `?sentry_key=` or an envelope's `dsn`. */
export function sentryKeyFrom(authHeader: string | undefined, queryKey: string | undefined, envelopeDsn?: string): string | null {
  const m = authHeader ? /sentry_key=([0-9a-f]+)/i.exec(authHeader) : null;
  if (m?.[1]) return m[1].toLowerCase();
  if (queryKey) return queryKey.toLowerCase();
  if (envelopeDsn) {
    try {
      return new URL(envelopeDsn).username.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Most an uncompressed body may hold. */
export const MAX_INGEST_BYTES = 1024 * 1024;

export function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  const opts = { maxOutputLength: MAX_INGEST_BYTES };
  switch ((encoding ?? '').trim().toLowerCase()) {
    case '':
    case 'identity':
      return body;
    case 'gzip':
      return gunzipSync(body, opts);
    case 'deflate':
      return inflateSync(body, opts);
    case 'br':
      return brotliDecompressSync(body, opts);
    default:
      throw new Error(`Unsupported content encoding ${encoding}`);
  }
}

export interface Envelope {
  dsn?: string;
  events: Array<Record<string, unknown>>;
}

/** The `event` items of an envelope (other item types — sessions, transactions, attachments — are skipped). */
export function parseEnvelope(raw: Buffer): Envelope {
  let pos = 0;
  const line = (): Buffer | null => {
    if (pos >= raw.length) return null;
    const nl = raw.indexOf(0x0a, pos);
    const end = nl === -1 ? raw.length : nl;
    const out = raw.subarray(pos, end);
    pos = end + 1;
    return out;
  };
  const head = line();
  if (!head) throw new Error('Empty envelope');
  const header = JSON.parse(head.toString('utf8')) as { dsn?: unknown };
  const events: Array<Record<string, unknown>> = [];
  for (let items = 0; items < 100; items++) {
    const itemHead = line();
    if (!itemHead) break;
    if (itemHead.length === 0) continue;
    const item = JSON.parse(itemHead.toString('utf8')) as { type?: unknown; length?: unknown };
    let payload: Buffer;
    if (typeof item.length === 'number' && Number.isInteger(item.length) && item.length >= 0) {
      payload = raw.subarray(pos, pos + item.length);
      pos += item.length;
      if (raw[pos] === 0x0a) pos++;
    } else {
      payload = line() ?? Buffer.alloc(0);
    }
    if (item.type === 'event') {
      const event = JSON.parse(payload.toString('utf8')) as unknown;
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event as Record<string, unknown>);
    }
  }
  return { ...(typeof header.dsn === 'string' ? { dsn: header.dsn } : {}), events };
}

interface Frame {
  filename?: unknown;
  module?: unknown;
  function?: unknown;
  in_app?: unknown;
  lineno?: unknown;
  colno?: unknown;
}
interface ExceptionValue {
  type?: unknown;
  value?: unknown;
  stacktrace?: { frames?: unknown };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function exceptionValues(event: Record<string, unknown>): ExceptionValue[] {
  const ex = event['exception'];
  const values = Array.isArray(ex) ? ex : ex && typeof ex === 'object' ? (ex as { values?: unknown }).values : null;
  return Array.isArray(values) ? (values.filter((v) => v && typeof v === 'object') as ExceptionValue[]) : [];
}

/** Digits, hex ids and quoted values vary between occurrences of one error. */
const normalize = (s: string) =>
  s
    .replace(/0x[0-9a-f]+/gi, '?')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '?')
    .replace(/\d+/g, '?')
    .replace(/(["'])(?:(?!\1).){0,200}\1/g, '?')
    .slice(0, 500);

export interface Grouping {
  fingerprint: string;
  title: string;
  culprit: string | null;
  level: string;
}

/** Group an event the way Sentry's defaults do, closely enough: the exception type and its in-app frames. */
export function groupEvent(event: Record<string, unknown>): Grouping {
  const values = exceptionValues(event);
  const top = values[values.length - 1];
  const message =
    str((event['logentry'] as { formatted?: unknown; message?: unknown } | undefined)?.formatted) ??
    str((event['logentry'] as { message?: unknown } | undefined)?.message) ??
    str(event['message']) ??
    (event['message'] && typeof event['message'] === 'object' ? str((event['message'] as { formatted?: unknown }).formatted) : null);
  const frames = (Array.isArray(top?.stacktrace?.frames) ? (top!.stacktrace!.frames as unknown[]) : []).filter((f): f is Frame => !!f && typeof f === 'object');
  const inApp = frames.some((f) => f.in_app === true) ? frames.filter((f) => f.in_app === true) : frames;
  const last = inApp[inApp.length - 1];
  const where = (f: Frame) => `${str(f.module) ?? str(f.filename) ?? '?'}:${str(f.function) ?? '?'}`;
  const type = str(top?.type);
  const value = str(top?.value);
  const title = (type ? `${type}${value ? `: ${value}` : ''}` : (message ?? value ?? '(no message)')).slice(0, 200);
  const culprit = last ? `${str(last.function) ?? '?'} (${str(last.module) ?? str(last.filename) ?? '?'})`.slice(0, 200) : str(event['culprit'])?.slice(0, 200) ?? null;
  const basis = type
    ? inApp.length
      ? `${type}\n${inApp.slice(-5).map(where).join('\n')}`
      : `${type}\n${normalize(value ?? '')}`
    : `message\n${normalize(message ?? title)}`;
  const defaultHash = sha256(basis);
  const custom = Array.isArray(event['fingerprint']) ? (event['fingerprint'] as unknown[]).filter((p): p is string => typeof p === 'string').slice(0, 20) : [];
  const fingerprint = custom.length ? sha256(custom.map((p) => (p === '{{ default }}' ? defaultHash : p)).join('\n')) : defaultHash;
  const level = str(event['level']);
  return { fingerprint, title, culprit, level: level && ['fatal', 'error', 'warning', 'info', 'debug'].includes(level) ? level : 'error' };
}

/** The deploy an event belongs to: its release's commit, else the live deployment. */
export async function deploymentFor(db: DB, serviceId: number, release: string | null): Promise<number | null> {
  if (release && /^[0-9a-f]{7,40}$/i.test(release)) {
    const byCommit = await db
      .select({ id: deployments.id })
      .from(deployments)
      .where(and(eq(deployments.serviceId, serviceId), or(eq(deployments.commitSha, release), like(deployments.commitSha, `${release.toLowerCase()}%`))))
      .orderBy(desc(deployments.id))
      .limit(1);
    if (byCommit[0]) return byCommit[0].id;
  }
  const live = await db
    .select({ id: deployments.id })
    .from(deployments)
    .where(and(eq(deployments.serviceId, serviceId), inArray(deployments.status, ['running'])))
    .orderBy(desc(deployments.id))
    .limit(1);
  return live[0]?.id ?? null;
}

/**
 * Storage bounds. A browser DSN is public, so anyone can send events: an
 * issue keeps its latest events only, payloads are capped, and past the
 * issue cap new fingerprints are counted under one overflow issue.
 * Only unresolved issues count toward the cap, so resolving or ignoring
 * squatted issues makes room. An issue keeps its first events and its
 * latest ones, so a flood cannot evict the original evidence.
 * A hard cap on all issues, whatever their status, keeps the storage bound.
 * Worst case per service: 1,500 issues × 20 events × 32 KiB.
 */
export const ERROR_LIMITS = { payloadChars: 32 * 1024, eventsPerIssue: 20, firstEventsKept: 5, issuesPerService: 500, totalIssuesPerService: 1500 };
export const OVERFLOW_FINGERPRINT = 'overflow';

export interface Recorded {
  issue: ErrorIssue;
  isNew: boolean;
  regressed: boolean;
}

/** Store one event under its issue (created on first sight; a resolved issue seen again reopens). */
export async function recordEvent(db: DB, serviceId: number, event: Record<string, unknown>, now = new Date()): Promise<Recorded> {
  const g = groupEvent(event);
  const release = str(event['release'])?.slice(0, 200) ?? null;
  const environment = str(event['environment'])?.slice(0, 100) ?? null;
  const deploymentId = await deploymentFor(db, serviceId, release);
  let existing = await db.query.errorIssues.findFirst({ where: and(eq(errorIssues.serviceId, serviceId), eq(errorIssues.fingerprint, g.fingerprint)) });
  if (!existing) {
    const [{ open = 0, total = 0 } = {}] = await db
      .select({
        open: sql<number>`sum(case when ${errorIssues.status} = 'unresolved' then 1 else 0 end)`,
        total: sql<number>`count(*)`,
      })
      .from(errorIssues)
      .where(and(eq(errorIssues.serviceId, serviceId), ne(errorIssues.fingerprint, OVERFLOW_FINGERPRINT)));
    if (Number(open) >= ERROR_LIMITS.issuesPerService || Number(total) >= ERROR_LIMITS.totalIssuesPerService) {
      g.fingerprint = OVERFLOW_FINGERPRINT;
      g.title = `More than ${ERROR_LIMITS.issuesPerService} distinct issues; resolve or wait for old ones to expire`;
      g.culprit = null;
      existing = await db.query.errorIssues.findFirst({ where: and(eq(errorIssues.serviceId, serviceId), eq(errorIssues.fingerprint, OVERFLOW_FINGERPRINT)) });
    }
  }
  let issue: ErrorIssue;
  let isNew = false;
  let regressed = false;
  if (!existing) {
    const inserted = await db
      .insert(errorIssues)
      .values({ serviceId, fingerprint: g.fingerprint, title: g.title, culprit: g.culprit, level: g.level, firstSeen: now, lastSeen: now, firstRelease: release, firstDeploymentId: deploymentId, lastDeploymentId: deploymentId })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) {
      issue = inserted[0];
      isNew = true;
    } else {
      // Another request created it first.
      return recordEvent(db, serviceId, event, now);
    }
  } else {
    regressed = existing.status === 'resolved';
    const [updated] = await db
      .update(errorIssues)
      // Counted in the statement: two events of one issue may both have read it before either writes.
      .set({ count: sql`${errorIssues.count} + 1`, lastSeen: now, lastDeploymentId: deploymentId, level: g.level, ...(regressed ? { status: 'unresolved' as const } : {}) })
      .where(eq(errorIssues.id, existing.id))
      .returning();
    issue = updated!;
  }
  const eventId = str(event['event_id'])?.slice(0, 64) ?? null;
  // An SDK retry sends the same event again: counted, not stored twice.
  const seen = eventId ? await db.query.errorEvents.findFirst({ where: and(eq(errorEvents.issueId, issue.id), eq(errorEvents.eventId, eventId)) }) : null;
  if (!seen) {
    const payload = JSON.stringify(event);
    const cap = ERROR_LIMITS.payloadChars;
    await db.insert(errorEvents).values({
      issueId: issue.id,
      eventId,
      release,
      environment,
      deploymentId,
      payload: payload.length > cap ? JSON.stringify({ truncated: true, head: payload.slice(0, cap - 100) }) : payload,
      receivedAt: now,
    });
    // The first events of an issue and its latest ones are kept.
    const first = ERROR_LIMITS.firstEventsKept;
    const latest = Math.max(ERROR_LIMITS.eventsPerIssue - first, 1);
    await db.run(
      sql`DELETE FROM error_events WHERE issue_id = ${issue.id}
        AND id NOT IN (SELECT id FROM error_events WHERE issue_id = ${issue.id} ORDER BY id ASC LIMIT ${first})
        AND id NOT IN (SELECT id FROM error_events WHERE issue_id = ${issue.id} ORDER BY id DESC LIMIT ${latest})`,
    );
  }
  return { issue, isNew, regressed };
}

/**
 * Alerts per service per hour. Past the budget one `alert.error_burst` says
 * so and the rest stay quiet until the hour is over; the issues are still
 * recorded. Mutable so a test can shrink it.
 */
export const ALERT_BUDGET = { perHour: 10 };
const alertWindows = new Map<number, { start: number; count: number }>();
export function alertDecision(serviceId: number, now = Date.now()): 'alert' | 'burst' | 'quiet' {
  const w = alertWindows.get(serviceId);
  if (!w || now - w.start >= 3_600_000) {
    alertWindows.set(serviceId, { start: now, count: 1 });
    return 'alert';
  }
  w.count++;
  if (w.count <= ALERT_BUDGET.perHour) return 'alert';
  return w.count === ALERT_BUDGET.perHour + 1 ? 'burst' : 'quiet';
}

/** Per-service events per minute; past it SDKs get 429 and back off. */
export const INGEST_RATE = { perMinute: 300 };
const windows = new Map<number, { start: number; count: number }>();
export function ingestAllowed(serviceId: number, now = Date.now()): boolean {
  const w = windows.get(serviceId);
  if (!w || now - w.start >= 60_000) {
    windows.set(serviceId, { start: now, count: 1 });
    return true;
  }
  w.count++;
  return w.count <= INGEST_RATE.perMinute;
}
export const resetIngestWindows = () => {
  windows.clear();
  alertWindows.clear();
};

/** Events are kept 30 days; an issue not seen for 90 days goes, with its events. */
export const ERROR_EVENT_RETENTION_DAYS = 30;
export const ERROR_ISSUE_RETENTION_DAYS = 90;

export async function pruneErrorEvents(db: DB, now: number = Date.now(), batch = 5000): Promise<{ events: number; issues: number }> {
  const cutoff = Math.floor(now / 1000) - ERROR_EVENT_RETENTION_DAYS * 86_400;
  let events = 0;
  for (;;) {
    const res = (await db.run(sql`DELETE FROM error_events WHERE id IN (SELECT id FROM error_events WHERE received_at < ${cutoff} LIMIT ${batch})`)) as unknown as {
      rowsAffected?: number;
    };
    const n = Number(res?.rowsAffected ?? 0);
    events += n;
    if (n < batch) break;
  }
  const gone = await db
    .delete(errorIssues)
    .where(lt(errorIssues.lastSeen, new Date(now - ERROR_ISSUE_RETENTION_DAYS * 86_400_000)))
    .returning({ id: errorIssues.id });
  return { events, issues: gone.length };
}

// ── N15: source maps — a minified frame rewritten at read time ──────────────

/**
 * The source maps of one release are uploaded by the CLI
 * (`ninedeploy services source-maps`) and kept encrypted at rest, like
 * `service_files` (`service_source_maps`, migration 0140). An event is stored
 * **raw**, as the SDK sent it; its frames are rewritten only when the issue is
 * read — so a map uploaded after the fact fixes old events too, and the raw
 * truth stays on disk. A browser DSN is public, so the uploads are bounded:
 * 40 files per release, 1 MiB a map, a service's maps 8 MiB in all — past it
 * the oldest release's maps are dropped.
 */
export const SOURCE_MAP_LIMITS = { filesPerRelease: 40, mapBytes: 1024 * 1024, totalBytesPerService: 8 * 1024 * 1024 };

interface SourceMapJson {
  version?: unknown;
  file?: unknown;
  sources?: unknown;
  names?: unknown;
  mappings?: unknown;
}

const isMap = (m: unknown): m is Required<Pick<SourceMapJson, 'sources' | 'mappings'>> & SourceMapJson => {
  if (!m || typeof m !== 'object') return false;
  const candidate = m as SourceMapJson;
  return Array.isArray(candidate.sources) && candidate.sources.length > 0 && typeof candidate.mappings === 'string';
};

/**
 * Decode a base64 VLQ segment list into one array of segments per generated
 * line (comma-separated segments, semicolon-separated lines). A malformed
 * segment makes the whole map unreadable — the caller keeps the raw frame then.
 */
export function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const lineStr of mappings.split(';')) {
    const groups: number[][] = [];
    if (lineStr) {
      for (const seg of lineStr.split(',')) {
        if (!seg) continue;
        const values: number[] = [];
        let shift = 0, value = 0;
        for (const ch of seg) {
          const digit = B64.indexOf(ch);
          if (digit < 0) throw new Error('bad VLQ character');
          const cont = digit & 32;
          value += (digit & 31) << shift;
          if (cont) shift += 5;
          else {
            const negative = value & 1;
            value >>= 1;
            values.push(negative ? -value : value);
            shift = 0;
            value = 0;
          }
        }
        if (shift !== 0 || values.length < 1 || values.length > 5) throw new Error('bad VLQ segment');
        groups.push(values);
      }
    }
    lines.push(groups);
  }
  return lines;
}

interface MappedPosition {
  source: string;
  line: number;
  column: number;
  name: string | null;
}

/**
 * The original position one generated position maps to: the segment with the
 * greatest generated column not past it. Every field is relative to the one
 * before it (ECMA-426): the generated column within its line, the source, the
 * position in it and the name across the whole map — so the lines before this
 * one are walked too. Only 4- and 5-field segments carry the source fields.
 */
function lookup(decoded: number[][][], sources: string[], names: string[], line1: number, column0: number): MappedPosition | null {
  const groups = decoded[line1 - 1];
  if (!groups?.length) return null;
  let sourceIndex = 0, sourceLine = 0, sourceColumn = 0, nameIndex = 0;
  let best: number[] | null = null;
  for (let line = 0; line < line1; line++) {
    let column = 0;
    for (const seg of decoded[line]!) {
      column += seg[0]!;
      const mapped = seg.length >= 4;
      if (mapped) {
        sourceIndex += seg[1]!;
        sourceLine += seg[2]!;
        sourceColumn += seg[3]!;
        if (seg.length >= 5) nameIndex += seg[4]!;
      }
      if (line !== line1 - 1 || column > column0 || (best && column < best[0]!)) continue;
      best = mapped ? [column, sourceIndex, sourceLine, sourceColumn, seg.length >= 5 ? nameIndex : -1] : [column, -1, -1, -1, -1];
    }
  }
  if (!best || best[1]! < 0) return null;
  const source = sources[best[1]!];
  if (source === undefined) return null;
  return { source, line: best[2]! + 1, column: best[3]!, name: best[4]! >= 0 ? (names[best[4]!] ?? null) : null };
}

/** `webpack://app/./src/app.ts` → `src/app.ts`; `/app/src/app.js` and `src/app.ts` kept as they are. */
const sourceDisplay = (source: string): string => source.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\.\//, '').replace(/^\/+/, '');

/** One stack frame the way the panel renders it: `fn — file:line`. */
const frameText = (f: Frame): string =>
  `${typeof f['function'] === 'string' && f['function'] ? f['function'] : '?'} — ${typeof f.module === 'string' && f.module ? f.module : typeof f.filename === 'string' && f.filename ? f.filename : '?'}${typeof f.lineno === 'number' ? `:${f.lineno}` : ''}`;

/**
 * Rewrite an event's frames against the release's maps (`releaseMaps`: the
 * file the frames name → the parsed `.map`). A frame whose file has no map,
 * or a position the map does not cover, stays as it was sent. One line per
 * frame, newest call first — what the web shows. Never throws.
 */
export function applySourceMaps(event: Record<string, unknown>, releaseMaps: ReadonlyMap<string, unknown>): string[] {
  const values = exceptionValues(event);
  const top = values[values.length - 1];
  const frames = (Array.isArray(top?.stacktrace?.frames) ? (top!.stacktrace!.frames as unknown[]) : []).filter((f): f is Frame => !!f && typeof f === 'object');
  const decoded = new Map<string, { decoded: number[][][]; sources: string[]; names: string[] }>();
  const out: string[] = [];
  for (const frame of frames.slice(-8).reverse()) {
    const url = str(frame.filename) ?? str(frame.module);
    const map = url ? releaseMaps.get(url) : undefined;
    if (!map || !isMap(map) || typeof frame.lineno !== 'number' || frame.lineno < 1) {
      out.push(frameText(frame));
      continue;
    }
    try {
      let entry = decoded.get(url!);
      if (!entry) {
        entry = {
          decoded: decodeMappings(String(map.mappings)),
          sources: (map.sources as string[]).map(String),
          names: Array.isArray(map.names) ? (map.names as string[]).map(String) : [],
        };
        decoded.set(url!, entry);
      }
      // A frame's column counts from 1, as V8 and the browsers report it; a map's from 0.
      const hit = lookup(entry.decoded, entry.sources, entry.names, frame.lineno, typeof frame.colno === 'number' ? Math.max(0, frame.colno - 1) : 0);
      if (!hit) {
        out.push(frameText(frame));
        continue;
      }
      out.push(`${hit.name ?? str(frame['function']) ?? '?'} — ${sourceDisplay(hit.source)}:${hit.line}${hit.column ? `:${hit.column}` : ''}`);
    } catch {
      out.push(frameText(frame));
    }
  }
  return out;
}

/** One release's maps as `file → the parsed map JSON`, decrypted once per read. An event's release may name the commit by its prefix, as the deploy lookup does. */
export async function releaseMapsFor(db: DB, serviceId: number, release: string | null): Promise<Map<string, unknown>> {
  const maps = new Map<string, unknown>();
  if (!release) return maps;
  // The release is the sender's text (a browser DSN is public): only a commit SHA is matched by its prefix, as in deploymentFor.
  const byPrefix = /^[0-9a-f]{7,40}$/i.test(release) ? like(serviceSourceMaps.release, `${release.toLowerCase()}%`) : undefined;
  const rows = await db
    .select({ url: serviceSourceMaps.url, mapEncrypted: serviceSourceMaps.mapEncrypted })
    .from(serviceSourceMaps)
    .where(and(eq(serviceSourceMaps.serviceId, serviceId), or(eq(serviceSourceMaps.release, release), byPrefix)));
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(decrypt(row.mapEncrypted));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) maps.set(row.url, parsed);
    } catch {
      // A map that no longer decrypts or parses keeps its frames raw.
    }
  }
  return maps;
}

/**
 * Replace a release's maps wholesale: every entry upserted by
 * `(serviceId, release, url)`, entries the upload no longer names deleted.
 * Past the total budget the oldest releases of the service are dropped until
 * it fits; a release that is past it alone is refused, or it would be dropped
 * itself. Answers what was kept, in the upload's order.
 */
export async function storeSourceMaps(
  db: DB,
  serviceId: number,
  release: string,
  entries: ReadonlyArray<{ url: string; map: string }>,
): Promise<Array<{ url: string; size: number }>> {
  const bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.map, 'utf8'), 0);
  if (bytes > SOURCE_MAP_LIMITS.totalBytesPerService) {
    throw badRequest(`These source maps are ${Math.ceil(bytes / 1024 / 1024)} MiB together; a service keeps ${SOURCE_MAP_LIMITS.totalBytesPerService / 1024 / 1024} MiB in all. Upload fewer files, or build them without sourcesContent.`);
  }
  const kept: Array<{ url: string; size: number }> = [];
  await db.transaction(async (tx) => {
    const existing = await tx.select({ url: serviceSourceMaps.url }).from(serviceSourceMaps).where(and(eq(serviceSourceMaps.serviceId, serviceId), eq(serviceSourceMaps.release, release)));
    const wanted = new Set(entries.map((entry) => entry.url));
    const stale = existing.map((row) => row.url).filter((url) => !wanted.has(url));
    for (const url of stale) {
      await tx.delete(serviceSourceMaps).where(and(eq(serviceSourceMaps.serviceId, serviceId), eq(serviceSourceMaps.release, release), eq(serviceSourceMaps.url, url)));
    }
    for (const entry of entries) {
      const values = { mapEncrypted: encrypt(entry.map), size: Buffer.byteLength(entry.map, 'utf8') };
      const [row] = await tx
        .insert(serviceSourceMaps)
        .values({ serviceId, release, url: entry.url, ...values })
        .onConflictDoUpdate({ target: [serviceSourceMaps.serviceId, serviceSourceMaps.release, serviceSourceMaps.url], set: { ...values, createdAt: new Date() } })
        .returning({ url: serviceSourceMaps.url, size: serviceSourceMaps.size });
      kept.push({ url: row!.url, size: row!.size });
    }
  });
  // A browser DSN is public: the uploads are bounded, oldest release first.
  for (;;) {
    const [{ total = 0 } = {}] = await db
      .select({ total: sql<number>`coalesce(sum(${serviceSourceMaps.size}), 0)` })
      .from(serviceSourceMaps)
      .where(eq(serviceSourceMaps.serviceId, serviceId));
    if (Number(total) <= SOURCE_MAP_LIMITS.totalBytesPerService) break;
    const oldest = await db
      .select({ release: serviceSourceMaps.release })
      .from(serviceSourceMaps)
      .where(eq(serviceSourceMaps.serviceId, serviceId))
      .orderBy(serviceSourceMaps.createdAt, serviceSourceMaps.id)
      .limit(1);
    if (!oldest[0]) break;
    await db.delete(serviceSourceMaps).where(and(eq(serviceSourceMaps.serviceId, serviceId), eq(serviceSourceMaps.release, oldest[0].release)));
  }
  return kept;
}

/** The releases that have maps, newest first. */
export async function listSourceMaps(db: DB, serviceId: number): Promise<Array<{ release: string; files: number; totalSize: number; createdAt: string }>> {
  const rows = await db
    .select({
      release: serviceSourceMaps.release,
      files: sql<number>`count(*)`,
      totalSize: sql<number>`coalesce(sum(${serviceSourceMaps.size}), 0)`,
      createdAt: sql<string>`min(${serviceSourceMaps.createdAt})`,
    })
    .from(serviceSourceMaps)
    .where(eq(serviceSourceMaps.serviceId, serviceId))
    .groupBy(serviceSourceMaps.release)
    .orderBy(desc(sql`min(${serviceSourceMaps.createdAt})`));
  return rows.map((row) => ({ release: row.release, files: Number(row.files), totalSize: Number(row.totalSize), createdAt: new Date(Number(row.createdAt) * 1000).toISOString() }));
}

/**
 * The maps of a release go once its last event is past the events' retention
 * and they were not uploaded since: a release that has had no error yet keeps
 * its maps for the first one. An event may name its release by a short SHA
 * (`releaseMapsFor`).
 */
export async function pruneSourceMaps(db: DB, now: number = Date.now()): Promise<number> {
  const cutoff = Math.floor(now / 1000) - ERROR_EVENT_RETENTION_DAYS * 86_400;
  const releases = await db
    .select({ serviceId: serviceSourceMaps.serviceId, release: serviceSourceMaps.release, uploaded: sql<number>`max(${serviceSourceMaps.createdAt})` })
    .from(serviceSourceMaps)
    .groupBy(serviceSourceMaps.serviceId, serviceSourceMaps.release)
    .limit(500);
  let gone = 0;
  for (const row of releases) {
    const [{ last = null } = {}] = await db
      .select({ last: sql<number | null>`max(${errorEvents.receivedAt})` })
      .from(errorEvents)
      .innerJoin(errorIssues, eq(errorIssues.id, errorEvents.issueId))
      .where(and(eq(errorIssues.serviceId, row.serviceId), or(
        eq(errorEvents.release, row.release),
        sql`(length(${errorEvents.release}) >= 7 and substr(${row.release}, 1, length(${errorEvents.release})) = lower(${errorEvents.release}))`,
      )));
    if (Math.max(Number(row.uploaded), Number(last ?? 0)) < cutoff) {
      const removed = await db
        .delete(serviceSourceMaps)
        .where(and(eq(serviceSourceMaps.serviceId, row.serviceId), eq(serviceSourceMaps.release, row.release)))
        .returning({ id: serviceSourceMaps.id });
      gone += removed.length;
    }
  }
  return gone;
}
