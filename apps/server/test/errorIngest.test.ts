/**
 * G5.4 Sentry-compatible ingest on a migrated SQLite: envelopes as the SDKs
 * send them (plain and gzip), the three places a DSN key travels, grouping
 * into issues, the deploy an issue is linked to, regressions, the rate
 * window, and retention.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployments, errorEvents, errorIssues, serviceSourceMaps, services, users, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});
const audit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/lib/audit.js', () => ({ audit }));
vi.mock('../src/lib/panelOrigin.js', () => ({ panelOrigin: vi.fn(async () => 'https://panel.example.com') }));

const lib = await import('../src/lib/errorIngest.js');
const { errorIngestPublicRoutes, serviceErrorRoutes } = await import('../src/modules/errorIngest.js');
const { buildTestApp, asUser } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');

let db: DB;
beforeEach(async () => {
  audit.mockClear();
  lib.resetIngestWindows();
  db = await migratedDb();
  await db.insert(users).values({ id: 1, email: 'a@example.com', passwordHash: 'x' });
  await db.insert(services).values({ id: 5, name: 'api', slug: 'api', type: 'docker', branch: 'main', ownerUserId: 1, image: 'nginx' } as never);
  await db.insert(deployments).values([
    { id: 40, serviceId: 5, status: 'superseded', commitSha: 'aaaaaaa1111111111111111111111111111111aa' },
    { id: 41, serviceId: 5, status: 'running', commitSha: 'bbbbbbb2222222222222222222222222222222bb' },
  ] as never);
});
afterEach(() => closeMigratedDb(db));

async function app() {
  const a = await buildTestApp({ db });
  await a.register(errorIngestPublicRoutes);
  await a.register(serviceErrorRoutes, { prefix: '/services' });
  return a;
}

/** A TypeError thrown in handler() of src/app.js, as @sentry/node reports it. */
const event = (o: { id?: string; release?: string; line?: number; value?: string } = {}) => ({
  event_id: o.id ?? 'a'.repeat(32),
  level: 'error',
  platform: 'node',
  release: o.release,
  environment: 'production',
  exception: {
    values: [
      {
        type: 'TypeError',
        value: o.value ?? "Cannot read properties of undefined (reading 'id')",
        stacktrace: {
          frames: [
            { filename: 'node:internal/process', function: 'processTicks', in_app: false },
            { filename: '/app/src/app.js', module: 'app', function: 'handler', lineno: o.line ?? 10, in_app: true },
          ],
        },
      },
    ],
  },
});

const envelope = (ev: object, dsn?: string) =>
  [JSON.stringify({ event_id: 'a'.repeat(32), sent_at: new Date().toISOString(), ...(dsn ? { dsn } : {}) }), JSON.stringify({ type: 'event' }), JSON.stringify(ev), ''].join('\n');

describe('ingest', () => {
  it('groups one error into one issue across lines and releases, and links the deploy of its release', async () => {
    const a = await app();
    const { dsn } = (await a.inject({ method: 'POST', url: '/services/5/error-ingest', headers: asUser(1) })).json();
    const key = new URL(dsn).username;
    expect(dsn).toBe(`https://${key}@panel.example.com/5`);
    const send = (body: string | Buffer, headers: Record<string, string> = {}, query = '') =>
      a.inject({ method: 'POST', url: `/api/5/envelope/${query}`, headers: { 'content-type': 'application/x-sentry-envelope', ...headers }, payload: body });

    // Header auth, release = an older deploy's commit.
    const first = await send(envelope(event({ release: 'aaaaaaa' })), { 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${key}, sentry_client=sentry.javascript.node/8.0.0` });
    expect(first.statusCode).toBe(200);
    expect(first.headers['access-control-allow-origin']).toBe('*');
    // Query auth, gzip, another line number: the same issue.
    expect((await send(gzipSync(envelope(event({ id: 'b'.repeat(32), line: 99 }))), { 'content-encoding': 'gzip' }, `?sentry_key=${key}`)).statusCode).toBe(200);
    // Envelope dsn auth.
    expect((await send(envelope(event({ id: 'c'.repeat(32) }), dsn))).statusCode).toBe(200);

    const issues = (await a.inject({ method: 'GET', url: '/services/5/errors', headers: asUser(1) })).json();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: "TypeError: Cannot read properties of undefined (reading 'id')", culprit: 'handler (app)', count: 3, firstDeploymentId: 40, lastDeploymentId: 41, firstRelease: 'aaaaaaa' });
    // The alert names the issue, never the sender's text.
    expect(audit).toHaveBeenCalledWith(db, null, 'alert.error_new', `api: new error issue #${issues[0].id}`, expect.objectContaining({ serviceId: 5 }));
    expect(audit).toHaveBeenCalledTimes(2); // the key, then the new issue

    const detail = (await a.inject({ method: 'GET', url: `/services/5/errors/${issues[0].id}`, headers: asUser(1) })).json();
    expect(detail.events).toHaveLength(3);
    expect(detail.events[2]).toMatchObject({ release: 'aaaaaaa', environment: 'production', deploymentId: 40 });
    await a.close();
  });

  it('reopens a resolved issue when it happens again, and keeps a different error apart', async () => {
    const a = await app();
    const { dsn } = (await a.inject({ method: 'POST', url: '/services/5/error-ingest', headers: asUser(1) })).json();
    const post = (ev: object) => a.inject({ method: 'POST', url: '/api/5/envelope/', headers: { 'content-type': 'text/plain' }, payload: envelope(ev, dsn) });
    await post(event());
    const [issue] = await db.select().from(errorIssues);
    expect((await a.inject({ method: 'PATCH', url: `/services/5/errors/${issue!.id}`, headers: asUser(1), payload: { status: 'resolved' } })).json().status).toBe('resolved');
    await post(event({ id: 'd'.repeat(32) }));
    expect((await db.select().from(errorIssues))[0]!.status).toBe('unresolved');
    expect(audit).toHaveBeenCalledWith(db, null, 'alert.error_regressed', expect.any(String), expect.any(Object));
    await post({ event_id: 'e'.repeat(32), message: 'Payment provider timed out after 3000 ms' });
    await post({ event_id: 'f'.repeat(32), message: 'Payment provider timed out after 4500 ms' });
    const all = await db.select().from(errorIssues);
    expect(all).toHaveLength(2);
    expect(all.find((i) => i.title.startsWith('Payment'))?.count).toBe(2);
    await a.close();
  });

  it('refuses a wrong or removed key, a broken envelope and a flood', async () => {
    const a = await app();
    const { dsn } = (await a.inject({ method: 'POST', url: '/services/5/error-ingest', headers: asUser(1) })).json();
    const post = (body: string, k: string) => a.inject({ method: 'POST', url: `/api/5/envelope/?sentry_key=${k}`, headers: { 'content-type': 'text/plain' }, payload: body });
    const key = new URL(dsn).username;
    expect((await post(envelope(event()), 'f'.repeat(32))).statusCode).toBe(401);
    expect((await post('not json', key)).statusCode).toBe(400);
    // Another service's DSN path with this key.
    expect((await a.inject({ method: 'POST', url: `/api/6/envelope/?sentry_key=${key}`, headers: { 'content-type': 'text/plain' }, payload: envelope(event()) })).statusCode).toBe(401);
    const saved = lib.INGEST_RATE.perMinute;
    lib.INGEST_RATE.perMinute = 2;
    try {
      expect((await post(envelope(event()), key)).statusCode).toBe(200);
      expect((await post(envelope(event()), key)).statusCode).toBe(200);
      const limited = await post(envelope(event()), key);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['x-sentry-rate-limits']).toBe('60:error:project');
    } finally {
      lib.INGEST_RATE.perMinute = saved;
    }
    await a.inject({ method: 'DELETE', url: '/services/5/error-ingest', headers: asUser(1) });
    lib.resetIngestWindows();
    expect((await post(envelope(event()), key)).statusCode).toBe(401);
    await a.close();
  });

  it('skips non-event items and decodes length-prefixed payloads', () => {
    const ev = JSON.stringify(event());
    const raw = Buffer.from(
      [JSON.stringify({}), JSON.stringify({ type: 'session' }), '{"sid":"x"}', JSON.stringify({ type: 'event', length: Buffer.byteLength(ev) }), ev].join('\n'),
    );
    expect(lib.parseEnvelope(raw).events).toHaveLength(1);
  });
});

describe('bounds (a browser DSN is public)', () => {
  it('keeps the latest events of an issue, stores a retried event once, folds issues past the cap and pauses alerts past the budget', async () => {
    const saved = { ...lib.ERROR_LIMITS };
    const savedBudget = lib.ALERT_BUDGET.perHour;
    lib.ERROR_LIMITS.eventsPerIssue = 2;
    lib.ERROR_LIMITS.firstEventsKept = 1;
    lib.ERROR_LIMITS.issuesPerService = 2;
    lib.ALERT_BUDGET.perHour = 1;
    try {
      const a = await app();
      const { dsn } = (await a.inject({ method: 'POST', url: '/services/5/error-ingest', headers: asUser(1) })).json();
      const post = (ev: object) => a.inject({ method: 'POST', url: '/api/5/envelope/', headers: { 'content-type': 'text/plain' }, payload: envelope(ev, dsn) });
      for (const id of ['1', '2', '3', '3']) await post(event({ id: id.repeat(32) }));
      const [first] = await db.select().from(errorIssues);
      expect(first!.count).toBe(4);
      // The first event stays; the latest replaces the one before it.
      expect((await db.select().from(errorEvents)).map((e) => e.eventId)).toEqual(['1'.repeat(32), '3'.repeat(32)]);
      // A second distinct issue fits; the third and fourth fold into the overflow issue.
      await post({ event_id: 'a'.repeat(32), message: 'second' });
      await post({ event_id: 'b'.repeat(32), message: 'third' });
      await post({ event_id: 'c'.repeat(32), message: 'fourth' });
      const all = await db.select().from(errorIssues);
      expect(all.map((i) => i.fingerprint).filter((f) => f === 'overflow')).toHaveLength(1);
      expect(all).toHaveLength(3);
      expect(all.find((i) => i.fingerprint === 'overflow')?.count).toBe(2);
      const actions = audit.mock.calls.map((c) => (c as unknown[])[2]);
      // The first issue alerts, the second hits the budget (burst), and the overflow issue alerts regardless.
      expect(actions.filter((x) => x === 'alert.error_new')).toHaveLength(2);
      expect(actions.filter((x) => x === 'alert.error_burst')).toHaveLength(1);
      // Resolving makes room: a new fingerprint gets its own issue again.
      const second = all.find((i) => i.title === 'second')!;
      await a.inject({ method: 'PATCH', url: `/services/5/errors/${second.id}`, headers: asUser(1), payload: { status: 'resolved' } });
      await post({ event_id: 'd'.repeat(32), message: 'fifth' });
      expect((await db.select().from(errorIssues)).some((i) => i.title === 'fifth')).toBe(true);
      // The hard cap counts every status: resolving no longer makes room past it.
      lib.ERROR_LIMITS.totalIssuesPerService = 3;
      const fifth = (await db.select().from(errorIssues)).find((i) => i.title === 'fifth')!;
      await a.inject({ method: 'PATCH', url: `/services/5/errors/${fifth.id}`, headers: asUser(1), payload: { status: 'resolved' } });
      await post({ event_id: 'e'.repeat(32), message: 'sixth' });
      expect((await db.select().from(errorIssues)).some((i) => i.title === 'sixth')).toBe(false);
      await a.close();
    } finally {
      Object.assign(lib.ERROR_LIMITS, saved);
      lib.ALERT_BUDGET.perHour = savedBudget;
    }
  });
});

describe('retention', () => {
  it('drops events after 30 days and issues not seen for 90', async () => {
    const now = Date.now();
    const day = 86_400_000;
    await db.insert(errorIssues).values([
      { id: 1, serviceId: 5, fingerprint: 'a', title: 'old', firstSeen: new Date(now - 100 * day), lastSeen: new Date(now - 95 * day) },
      { id: 2, serviceId: 5, fingerprint: 'b', title: 'live', firstSeen: new Date(now - 100 * day), lastSeen: new Date(now - day) },
    ] as never);
    await db.insert(errorEvents).values([
      { issueId: 2, payload: '{}', receivedAt: new Date(now - 40 * day) },
      { issueId: 2, payload: '{}', receivedAt: new Date(now - day) },
    ] as never);
    expect(await lib.pruneErrorEvents(db, now)).toEqual({ events: 1, issues: 1 });
    expect((await db.select().from(errorIssues)).map((i) => i.title)).toEqual(['live']);
    expect(await db.select().from(errorEvents)).toHaveLength(1);
  });
});

// ── N15: the release's source maps ──────────────────────────────────────────

/** A tiny hand-built map: `/app/src/app.js` line 10 (1-based) came from src/app.ts line 3, function `handleRequest`. */
const tinyMap = {
  version: 3,
  file: '/app/src/app.js',
  sources: ['src/app.ts'],
  names: ['handleRequest'],
  // Two lines; line 2 has one 5-field segment [0,0,2,0,0] → src/app.ts:3:1, name handleRequest.
  mappings: 'AAAA;AAEAA',
};

/** The event the tests send: one in-app frame on the mapped line, one untouched node frame. */
const mappedEvent = {
  exception: {
    values: [
      {
        type: 'TypeError',
        stacktrace: {
          frames: [
            { filename: 'node:internal/process', function: 'processTicks', in_app: false },
            { filename: '/app/src/app.js', module: 'app', function: 'h', lineno: 2, colno: 5, in_app: true },
          ],
        },
      },
    ],
  },
};

describe('source maps (N15)', () => {
  it('decodes VLQ segments and rewrites a frame against its file\'s map', () => {
    expect(lib.decodeMappings('AAAA;AAEAA')).toEqual([[[0, 0, 0, 0]], [[0, 0, 2, 0, 0]]]);
    const maps = new Map([['/app/src/app.js', tinyMap]]);
    expect(lib.applySourceMaps(mappedEvent, maps)).toEqual(['handleRequest — src/app.ts:3', 'processTicks — node:internal/process']);
  });

  it('keeps a frame raw when its file has no map, the position is uncovered, or the map is broken', () => {
    const maps = new Map([
      // No mappings that reach line 10's column: the segment sits on line 1 only.
      ['/app/src/app.js', { version: 3, sources: ['src/app.ts'], mappings: 'AAAA' }],
      ['broken', 'not a map'],
      ['throws', { version: 3, sources: ['x'], mappings: '!!!!' }],
    ]);
    expect(lib.applySourceMaps(mappedEvent, maps)).toEqual(['h — app:2', 'processTicks — node:internal/process']);
    // A malformed segment is refused loudly at decode time, and quietly at apply time.
    expect(() => lib.decodeMappings('!!!!')).toThrow(/VLQ/);
    expect(lib.applySourceMaps(mappedEvent, new Map([['/app/src/app.js', { version: 3, sources: ['src/app.ts'], mappings: '!!!!' }]]))).toEqual([
      'h — app:2',
      'processTicks — node:internal/process',
    ]);
  });

  it('stores a release\'s maps, replaces them wholesale, and reads them back decrypted', async () => {
    const first = await lib.storeSourceMaps(db, 5, 'aaaaaaa1111111111111111111111111111111aa', [{ url: '/app/src/app.js', map: JSON.stringify(tinyMap) }]);
    expect(first).toEqual([{ url: '/app/src/app.js', size: Buffer.byteLength(JSON.stringify(tinyMap)) }]);
    const stored = await db.select().from(serviceSourceMaps);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.mapEncrypted).not.toContain('handleRequest');
    // A second upload naming nothing but another file leaves the first file's map replaced, not doubled.
    const second = await lib.storeSourceMaps(db, 5, 'aaaaaaa1111111111111111111111111111111aa', [{ url: '/app/src/other.js', map: JSON.stringify(tinyMap) }]);
    expect(second).toEqual([{ url: '/app/src/other.js', size: expect.any(Number) }]);
    expect(await db.select().from(serviceSourceMaps)).toHaveLength(1);
    const maps = await lib.releaseMapsFor(db, 5, 'aaaaaaa1111111111111111111111111111111aa');
    expect([...maps.keys()]).toEqual(['/app/src/other.js']);
    expect((maps.get('/app/src/other.js') as { sources: string[] }).sources).toEqual(['src/app.ts']);
  });

  it('drops the oldest release\'s maps past the service budget, and prunes releases with no events left', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024);
    await lib.storeSourceMaps(db, 5, 'aaaaaaa1111111111111111111111111111111aa', [{ url: '/a.js', map: big }]);
    await lib.storeSourceMaps(db, 5, 'bbbbbbb2222222222222222222222222222222bb', [{ url: '/b.js', map: big }]);
    // 8 MiB held: a third release pushes past the budget and the oldest goes.
    await lib.storeSourceMaps(db, 5, 'ccccccc3333333333333333333333333333333cc', [{ url: '/c.js', map: big }]);
    const left = new Set((await db.select().from(serviceSourceMaps)).map((row) => row.release));
    expect(left.has('aaaaaaa1111111111111111111111111111111aa')).toBe(false);
    expect(left.size).toBe(2);
    // No event ever named them: past the retention, all go.
    expect(await lib.pruneSourceMaps(db, Date.now() + 31 * 86_400_000)).toBeGreaterThan(0);
    expect(await db.select().from(serviceSourceMaps)).toHaveLength(0);
  });

  it('the issue read applies the maps of the event\'s release and says so; the payload stays as sent', async () => {
    await lib.storeSourceMaps(db, 5, 'bbbbbbb2222222222222222222222222222222bb', [{ url: '/app/src/app.js', map: JSON.stringify(tinyMap) }]);
    const a = await app();
    try {
      const { dsn } = (await a.inject({ method: 'POST', url: '/services/5/error-ingest', headers: asUser(1) })).json();
      const key = new URL(dsn).username;
      const res = await a.inject({
        method: 'POST',
        url: '/api/5/envelope/',
        headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${key}` },
        payload: envelope({ ...event({ release: 'bbbbbbb' }), exception: mappedEvent.exception }),
      });
      expect(res.statusCode).toBe(200);
      const issues = await a.inject({ method: 'GET', url: '/services/5/errors', headers: asUser() });
      const issueId = (issues.json() as Array<{ id: number }>)[0]!.id;
      const detail = await a.inject({ method: 'GET', url: `/services/5/errors/${issueId}`, headers: asUser() });
      const body = detail.json() as { events: Array<{ payload: Record<string, unknown>; mappedFrames?: string[] }> };
      expect(body.events[0]!.mappedFrames).toEqual(['handleRequest — src/app.ts:3', 'processTicks — node:internal/process']);
      // Raw stays raw: the minified frame is still in the stored payload.
      const frames = (body.events[0]!.payload as typeof mappedEvent).exception.values[0]!.stacktrace.frames;
      expect(frames.at(-1)).toMatchObject({ function: 'h', lineno: 2 });
    } finally {
      await a.close();
    }
  });

  it('uploads through the route (a member), refuses a bad release, and lists the releases', async () => {
    const a = await app();
    try {
      const ok = await a.inject({
        method: 'POST',
        url: '/services/5/source-maps?release=aaaaaaa1',
        headers: { ...asUser(), 'content-type': 'application/json' },
        payload: { entries: [{ url: '/app/src/app.js', map: JSON.stringify(tinyMap) }] },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ release: 'aaaaaaa1', kept: [{ url: '/app/src/app.js' }] });
      const bad = await a.inject({ method: 'POST', url: '/services/5/source-maps?release=nothex', headers: { ...asUser(), 'content-type': 'application/json' }, payload: { entries: [{ url: '/x', map: '{}' }] } });
      expect(bad.statusCode).toBe(400);
      const list = await a.inject({ method: 'GET', url: '/services/5/source-maps', headers: asUser() });
      expect((list.json() as { releases: Array<{ release: string; files: number }> }).releases).toEqual([{ release: 'aaaaaaa1', files: 1, totalSize: expect.any(Number), createdAt: expect.any(String) }]);
    } finally {
      await a.close();
    }
  });
});

describe('source maps as bundlers write them', () => {
  const at = (map: object, lineno: number, colno: number) =>
    lib.applySourceMaps({ exception: { values: [{ stacktrace: { frames: [{ filename: 'a.js', function: 'f', lineno, colno }] } }] } }, new Map([['a.js', map]]))[0];

  it('F2013: every field but the generated column is relative to the segment before it, across lines; the column restarts on each line', () => {
    // Line 1: column 0 → a.ts:1, 8 → a.ts:2, 16 → a.ts:3 (name one). Line 2: column 0 → a.ts:4, 8 → b.ts:5 (name two).
    const map = { version: 3, sources: ['a.ts', 'b.ts'], names: ['one', 'two'], mappings: 'AAAA,QACA,QACAA;AACA,QCCAC' };
    expect([at(map, 1, 1), at(map, 1, 9), at(map, 1, 20), at(map, 2, 1), at(map, 2, 30)]).toEqual(['f — a.ts:1', 'f — a.ts:2', 'one — a.ts:3', 'f — a.ts:4', 'two — b.ts:5']);
  });

  it('F2014: a frame\'s column counts from 1, as V8 and the browsers report it; a map\'s from 0', () => {
    const map = { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA,IACA' };
    expect([at(map, 1, 4), at(map, 1, 5)]).toEqual(['f — a.ts:1', 'f — a.ts:2']);
  });

  const SHA = { a: 'a'.repeat(40), b: 'b'.repeat(40), two: '2'.repeat(40) };
  const DAY = 86_400_000;
  const releases = async () => (await db.select().from(serviceSourceMaps)).map((row) => row.release).sort();

  it('F2015: maps no event names yet are kept for the retention, and maps an event names by its short SHA as long as the event', async () => {
    await lib.storeSourceMaps(db, 5, SHA.a, [{ url: 'a.js', map: '{}' }]);
    await lib.storeSourceMaps(db, 5, SHA.b, [{ url: 'a.js', map: '{}' }]);
    expect(await lib.pruneSourceMaps(db)).toBe(0);
    await lib.recordEvent(db, 5, event({ release: SHA.b.slice(0, 7) }), new Date(Date.now() + 20 * DAY));
    expect(await lib.pruneSourceMaps(db, Date.now() + 31 * DAY)).toBe(1);
    expect(await releases()).toEqual([SHA.b]);
    expect(await lib.pruneSourceMaps(db, Date.now() + 51 * DAY)).toBe(1);
  });

  it('F2016: an upload takes the maps its limits allow, and one release past the service\'s budget is refused and stores nothing', async () => {
    const a = await app();
    try {
      const upload = (count: number) => a.inject({
        method: 'POST', url: `/services/5/source-maps?release=${SHA.a}`, headers: asUser(1),
        payload: { entries: Array.from({ length: count }, (_, i) => ({ url: `${i}.js`, map: '"'.repeat(1024 * 1024) })) },
      });
      expect((await upload(8)).statusCode).toBe(200);
      await db.delete(serviceSourceMaps);
      const files = Array.from({ length: 9 }, (_, i) => ({ url: `${i}.js`, map: 'x'.repeat(1024 * 1024) }));
      await expect(lib.storeSourceMaps(db, 5, SHA.a, files)).rejects.toMatchObject({ statusCode: 400 });
      expect(await releases()).toEqual([]);
    } finally {
      await a.close();
    }
  });

  it('F2018: a release that is no commit SHA matches no map by prefix', async () => {
    await lib.storeSourceMaps(db, 5, SHA.two, [{ url: 'a.js', map: '{"version":3}' }]);
    for (const release of ['2', '%', '222222']) expect((await lib.releaseMapsFor(db, 5, release)).size).toBe(0);
    for (const release of ['2222222', SHA.two]) expect((await lib.releaseMapsFor(db, 5, release)).size).toBe(1);
  });
});

describe('F2017: events of one issue that arrive together', () => {
  it('are all counted: both requests read the issue before either writes it', async () => {
    await lib.recordEvent(db, 5, event({ id: '1'.repeat(32) }));
    const table = db.query.errorIssues;
    const real = table.findFirst.bind(table);
    let reads = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const spy = vi.spyOn(table, 'findFirst').mockImplementation((async (args: never) => {
      const row = await real(args);
      if (++reads === 2) open();
      await gate;
      return row;
    }) as never);
    await Promise.all(['2', '3'].map((id) => lib.recordEvent(db, 5, event({ id: id.repeat(32) }))));
    spy.mockRestore();
    expect((await db.select().from(errorIssues))[0]!.count).toBe(3);
  });
});
