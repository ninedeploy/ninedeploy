import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { uptimeMonitors, uptimeChecks, uptimeDaily } from '@ninedeploy/db';
import { probeMonitor, recordCheck, monitorUptimes } from '../../src/lib/uptime.js';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn() }));
it('discards a probe after the expected status changes', async () => {
  const db = await migratedDb();
  try {
    const [m] = await db.insert(uptimeMonitors).values({ id: 1, name: 'check', kind: 'http', target: 'http://test', expectedStatus: '200' }).returning();
    await db.$client.execute("UPDATE uptime_monitors SET expected_status='404'");
    await recordCheck(db, m!, { ok: true, responseMs: 1, statusCode: 200, error: null, certExpiresAt: null });
    expect(await db.query.uptimeChecks.findMany()).toEqual([]);
    expect((await db.query.uptimeMonitors.findFirst())!.status).toBe('pending');
  } finally { closeMigratedDb(db); }
});
it('excludes future checks and days from uptime windows', async () => {
  const db = await migratedDb();
  try {
    await db.insert(uptimeMonitors).values({ id: 1, name: 'check', kind: 'http', target: 'http://test' });
    const now = new Date('2026-12-29T12:00:00Z');
    await db.insert(uptimeChecks).values([{ monitorId: 1, ok: true, ts: now }, { monitorId: 1, ok: false, ts: new Date('2026-12-30') }]);
    await db.insert(uptimeDaily).values([{ monitorId: 1, day: '2026-12-29', checks: 1, failures: 0 }, { monitorId: 1, day: '2026-12-30', checks: 1, failures: 1 }]);
    expect((await monitorUptimes(db, [1], now)).get(1)).toEqual({ h24: 100, d7: 100, d30: 100 });
  } finally { closeMigratedDb(db); }
});
it('uses response headers without waiting for a body when no keyword is configured', async () => {
  vi.useFakeTimers();
  const spy = vi.spyOn(http, 'request').mockImplementation(((_url: unknown, options: { signal: AbortSignal }, callback: (res: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), { end: () => {
      callback(Object.assign(new PassThrough(), { statusCode: 200, headers: {} }));
    } });
    options.signal.addEventListener('abort', () => req.emit('error', new Error('aborted')));
    return req;
  }) as typeof http.request);
  try {
    const pending = probeMonitor({ kind: 'http', target: 'http://test', method: 'GET', expectedStatus: '200', keyword: null, timeoutSeconds: 1, followRedirects: true, verifyTls: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ ok: true, statusCode: 200 });
  } finally { spy.mockRestore(); vi.useRealTimers(); }
});
