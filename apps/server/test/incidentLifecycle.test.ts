import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertRules, createDb, type DB, eq, runMigrations, services, uptimeMonitors, users } from '@ninedeploy/db';

/**
 * What an incident channel (PagerDuty, Opsgenie) is left with after someone
 * edits, pauses or deletes a monitor or an alert rule, and what checks that
 * overlap with an edit or with each other may write.
 */
const h = vi.hoisted(() => ({ audit: vi.fn(async (..._a: unknown[]) => undefined), probe: vi.fn() }));
vi.mock('../src/lib/audit.js', () => ({ audit: h.audit }));
vi.mock('../src/lib/uptime.js', async (original) => ({ ...(await original<typeof import('../src/lib/uptime.js')>()), probeMonitor: h.probe }));

const { recordCheck } = await import('../src/lib/uptime.js');
const { evaluateAlerts, ensureAlertState } = await import('../src/lib/alerting.js');
const { incidentActionFor } = await import('../src/lib/incidentChannels.js');
const { monitorRoutes } = await import('../src/modules/uptime.js');
const { alertRoutes } = await import('../src/modules/alerts.js');
const { asUser, buildTestApp } = await import('./helpers.js');

const bad = { ok: false, responseMs: null, statusCode: null, error: 'timed out', certExpiresAt: null };
const good = { ok: true, responseMs: 5, statusCode: 200, error: null, certExpiresAt: null };
const OP = asUser({ id: 1, isOperator: true });
let db: DB;
let app: Awaited<ReturnType<typeof buildTestApp>>;

beforeEach(async () => {
  ({ db } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
  await db.insert(services).values({ id: 5, name: 'web', slug: 'web', type: 'docker', branch: 'main', ownerUserId: 1 } as never);
  app = await buildTestApp({ db });
  await app.register(monitorRoutes, { prefix: '/m' });
  await app.register(alertRoutes, { prefix: '/a' });
  h.audit.mockClear();
  h.probe.mockReset();
});

/** The incidents still open after every event recorded so far. */
const open = () => {
  const left = new Set<string>();
  for (const [, , action, entity, meta] of h.audit.mock.calls) {
    const step = incidentActionFor({ id: 0, action, entity, meta: meta ?? {}, ts: '' } as never);
    if (step?.kind === 'trigger') left.add(step.key);
    if (step?.kind === 'resolve') left.delete(step.key);
  }
  return [...left];
};
const events = (prefix: string) => h.audit.mock.calls.map((c) => String(c[2])).filter((a) => a.startsWith(prefix));
const send = async (method: 'PATCH' | 'DELETE' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, headers: OP, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const monitor = async (over: Record<string, unknown> = {}) =>
  (await db.insert(uptimeMonitors).values({ name: 'API', kind: 'http', target: 'https://api.example.com/', status: 'up', statusSince: new Date(), failuresBeforeDown: 1, ...over } as never).returning())[0]!;
const row = async (id: number) => (await db.query.uptimeMonitors.findFirst({ where: eq(uptimeMonitors.id, id) }))!;

describe('a monitor that is down', () => {
  const down = async () => {
    const m = await monitor();
    await recordCheck(db, m, bad);
    expect(open()).toEqual([`monitor-${m.id}`]);
    return m;
  };
  it('stays down when a save changes nothing about its target, and its recovery closes the incident', async () => {
    const m = await down();
    expect(await send('PATCH', `/m/${m.id}`, { name: 'API 2', kind: m.kind, target: m.target, timeoutSeconds: 30 })).toMatchObject({ status: 'down', name: 'API 2' });
    expect(open()).toHaveLength(1);
    await recordCheck(db, await row(m.id), good);
    expect(open()).toEqual([]);
  });
  it.each([['paused', { enabled: false }], ['pointed elsewhere', { target: 'https://new.example.com/' }]])('closes its incident when it is %s', async (_what, patch) => {
    const m = await down();
    await send('PATCH', `/m/${m.id}`, patch);
    expect(open()).toEqual([]);
  });
  it('closes its incident when it is deleted', async () => {
    const m = await down();
    await send('DELETE', `/m/${m.id}`);
    expect(open()).toEqual([]);
  });
});

it('an edit of a monitor that is up announces no recovery', async () => {
  const m = await monitor();
  await send('PATCH', `/m/${m.id}`, { enabled: false });
  expect(events('alert.monitor_')).toEqual([]);
});

it('a monitor given another target forgets the certificate of the old one', async () => {
  const m = await monitor({ certExpiresAt: new Date('2027-01-02T00:00:00Z') });
  expect((await send('PATCH', `/m/${m.id}`, { name: 'x' })).certExpiresAt).not.toBeNull();
  expect((await send('PATCH', `/m/${m.id}`, { kind: 'tcp', target: 'db.example.com:5432' })).certExpiresAt).toBeNull();
});

describe('a check that ends after the monitor changed', () => {
  it.each([['paused', { enabled: false }, 'paused'], ['pending', { target: 'https://new.example.com/' }, 'pending']])('leaves it %s', async (_n, patch, status) => {
    const probed = await monitor();
    await send('PATCH', `/m/${probed.id}`, patch);
    await recordCheck(db, probed, bad);
    expect(await row(probed.id)).toMatchObject({ status, consecutiveFailures: 0, lastError: null });
    expect(events('alert.monitor_')).toEqual([]);
  });
  it('writes nothing for a monitor deleted meanwhile', async () => {
    const probed = await monitor();
    await db.delete(uptimeMonitors);
    await recordCheck(db, probed, bad);
    expect(await db.query.uptimeChecks.findMany()).toEqual([]);
    expect(events('alert.monitor_')).toEqual([]);
  });
});

it.each([['down', 'up', bad], ['up', 'down', good]] as const)('two checks that end together announce "%s" once', async (to, from, result) => {
  const m = await monitor({ status: from });
  await Promise.all([recordCheck(db, m, result), recordCheck(db, m, result)]);
  expect(events('alert.monitor_')).toEqual([`alert.monitor_${to}`]);
});

describe('an alert rule', () => {
  const firing = async () => {
    const [rule] = await db.insert(alertRules).values({ name: 'cpu', serviceId: 5, metric: 'cpu', operator: '>', threshold: 80, durationWindows: 1 }).returning();
    await ensureAlertState(db, rule!.id);
    await evaluateAlerts(db, [{ serviceId: 5, kind: 'cpu', value: 85 }]);
    expect(open()).toEqual([`alert-rule-${rule!.id}`]);
    return rule!.id;
  };
  it.each([['raised', { threshold: 90 }], ['turned off', { enabled: false }]])('closes its incident when it is %s while it fires', async (_what, patch) => {
    const id = await firing();
    await send('PATCH', `/a/${id}`, patch);
    expect(open()).toEqual([]);
  });
  it('closes its incident when it is deleted while it fires', async () => {
    await send('DELETE', `/a/${await firing()}`);
    expect(open()).toEqual([]);
  });
  it('pages nobody when it is created, edited or deleted', async () => {
    const made = await send('POST', '/a', { name: 'disk', metric: 'disk', operator: '>', threshold: 90 });
    await send('PATCH', `/a/${made.id}`, { threshold: 95 });
    await send('DELETE', `/a/${made.id}`);
    expect(events('alert.')).toEqual(['alert.create', 'alert.update', 'alert.delete']);
    expect(open()).toEqual([]);
  });
  it('counts its breaching samples from one again after a gap without samples', async () => {
    const [rule] = await db.insert(alertRules).values({ name: 'cpu', serviceId: 5, metric: 'cpu', operator: '>', threshold: 80, durationWindows: 3 }).returning();
    await ensureAlertState(db, rule!.id);
    const hot = async (at: number) => { vi.setSystemTime(at); await evaluateAlerts(db, [{ serviceId: 5, kind: 'cpu', value: 95 }], new Date(at)); return events('alert.fired').length; };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const t = Date.parse('2026-12-01T00:00:00Z');
      expect(await hot(t)).toBe(0);
      expect(await hot(t + 3_600_000)).toBe(0);
      expect(await hot(t + 3_630_000)).toBe(0);
      expect(await hot(t + 3_660_000)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
