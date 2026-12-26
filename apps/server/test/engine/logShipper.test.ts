import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, logDrainBatches, logDrainCursors, logDrains, services, servers } from '@ninedeploy/db';
import { shipLogsOnce, pruneLogDrainCursors, parseDockerLogLine, logQueueStatus, logDrainBinding, failureText, type ShipperDeps } from '../../src/engine/logShipper.js';
import { formatLogBatch } from '../../src/engine/logDrainManager.js';
import { decrypt, encrypt } from '../../src/lib/crypto.js';
import { observabilityDb } from '../fixtures/observability.js';

const fixtures: Awaited<ReturnType<typeof observabilityDb>>[] = [];
afterEach(() => { fixtures.splice(0).forEach((f) => { f.close(); }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function setup() {
  const f = await observabilityDb(); fixtures.push(f);
  const [drain] = await f.db.insert(logDrains).values({ name: 'receiver', url: 'https://logs.example/ingest' }).returning();
  let now = new Date('2026-10-22T15:00:00Z');
  const readLogs = vi.fn<ShipperDeps['readLogs']>(async () => ['2026-10-22T15:00:01.000000001Z one line']);
  const dispatch = vi.fn<ShipperDeps['dispatch']>(async () => ({ ok: true, status: 204 }));
  // N15: the transitions of a run, collected instead of sent.
  const notify = vi.fn<NonNullable<ShipperDeps['notify']>>(async () => undefined);
  const deps = { readLogs, dispatch, notify, now: () => now };
  const tick = () => shipLogsOnce(f.db, deps);
  return { ...f, drain: drain!, deps, tick, readLogs, dispatch, notify, time: (v = '2026-10-22T15:01:00Z') => { now = new Date(v); } };
}

describe('durable log-drain shipper', () => {
  it('prunes retired empty cursors while preserving recent sources and cursors with pending logs', async () => {
    const f = await setup();
    const at = new Date('2026-10-22T15:00:00Z'), old = new Date(at.getTime() - 8 * 86400000);
    const binding = logDrainBinding(f.drain);
    await f.db.insert(logDrainCursors).values(['empty-retired', 'pending-retired', 'recent'].map((runtimeKey) => ({
      drainId: f.drain.id, serviceId: 1, runtimeKey, binding, lastTimestamp: old.toISOString(), updatedAt: runtimeKey === 'recent' ? at : old,
    })));
    await f.db.insert(logDrainBatches).values({ drainId: f.drain.id, serviceId: 1, runtimeKey: 'pending-retired', binding,
      payloadEncrypted: encrypt('[]'), payloadBytes: 64, entryCount: 1, nextAttemptAt: at, createdAt: old });
    await pruneLogDrainCursors(f.db, at);
    expect((await f.db.select().from(logDrainCursors)).map((r) => r.runtimeKey).sort()).toEqual(['pending-retired', 'recent']);
    expect(await f.db.select().from(logDrainBatches)).toHaveLength(1);
  });

  it('starts without backfill and delivers only newer timestamps', async () => {
    const f = await setup();
    await f.tick(); expect(f.readLogs).not.toHaveBeenCalled();
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:00Z old boundary', '2026-10-22T15:00:01.000000001Z new']);
    f.time();
    expect(await f.tick()).toMatchObject({ shipped: 1, failed: 0, queued: 1 });
    expect(f.dispatch.mock.calls[0]![1]).toEqual([expect.objectContaining({ line: 'new', service: 'web' })]);
    await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('captures a failed delivery in ciphertext and retries without re-reading its stopped source', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 });
    await f.tick();
    const [batch] = await f.db.select().from(logDrainBatches);
    expect(batch!.payloadEncrypted).not.toContain('one line');
    expect(JSON.parse(decrypt(batch!.payloadEncrypted))[0].line).toBe('one line');
    expect(batch!.lastError).toBe('http_503');
    // N15: the queue says the delivery is failing, why, and when it is next tried — and no log line with it.
    const failing = await logQueueStatus(f.db, f.drain);
    expect(failing).toMatchObject({ pendingBatches: 1, failingBatches: 1, lastError: 'http_503', nextRetryAt: '2026-10-22T15:01:10.000Z', paused: [] });
    expect(JSON.stringify(failing)).not.toContain('one line');
    await f.db.update(services).set({ status: 'stopped' });
    f.time('2026-10-22T15:02:00Z'); f.dispatch.mockResolvedValue({ ok: true, status: 204 });
    expect(await f.tick()).toMatchObject({ shipped: 1 });
    expect(await f.db.select().from(logDrainBatches)).toEqual([]);
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ failingBatches: 0, lastError: null, nextRetryAt: null });
  });
  it('does not resend a successful destination when another destination retries', async () => {
    const f = await setup();
    await f.db.insert(logDrains).values({ name: 'second', url: 'https://other.example/ingest' });
    await f.tick(); f.time();
    f.dispatch.mockImplementation(async (target) => ({ ok: target.url.includes('other'), status: target.url.includes('other') ? 204 : 503 }));
    await f.tick();
    f.dispatch.mockClear(); f.dispatch.mockResolvedValue({ ok: true, status: 204 });
    f.time('2026-10-22T15:02:00Z');
    await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.dispatch.mock.calls[0]![0].url).toBe(f.drain.url);
  });
  it('binds queued payloads to the destination and credentials under which they were captured', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 }); await f.tick();
    await f.db.update(logDrains).set({ url: 'https://changed.example' });
    f.dispatch.mockClear(); f.time('2026-10-22T15:02:00Z'); await f.tick();
    expect(f.dispatch).not.toHaveBeenCalled();
    const d = (await f.db.select().from(logDrains))[0]!;
    expect(await logQueueStatus(f.db, d)).toMatchObject({ pendingBatches: 1, pendingEntries: 1, blockedBatches: 1 });
    await f.db.update(logDrains).set({ url: f.drain.url }); await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('keeps queues while disabled and resumes after being enabled', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 }); await f.tick();
    await f.db.update(logDrains).set({ enabled: false }); f.dispatch.mockClear();
    f.time('2026-10-22T15:02:00Z'); await f.tick();
    expect(f.dispatch).not.toHaveBeenCalled(); expect(await f.db.select().from(logDrainBatches)).toHaveLength(1);
    await f.db.update(logDrains).set({ enabled: true }); f.dispatch.mockResolvedValue({ ok: true, status: 204 });
    await f.tick(); expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('keeps distinct host cursors for identically named containers', async () => {
    const f = await setup();
    await f.db.insert(servers).values({ id: 4, name: 'Node', host: 'node.example', tokenEncrypted: encrypt('test') });
    await f.db.insert(services).values({ id: 2, name: 'Node Web', slug: 'node-web', serverId: 4, type: 'docker', status: 'running', runtimeId: 'web-7' });
    const remote = vi.fn(async () => ['2026-10-22T15:00:02Z from node']);
    const deps = { ...f.deps, readRemoteLogs: remote };
    await shipLogsOnce(f.db, deps); f.time(); await shipLogsOnce(f.db, deps);
    expect(remote).toHaveBeenCalledWith(4, 'web-7', '2026-10-22T15:00:00.000Z');
    const rows = await f.db.select().from(logDrainCursors);
    expect(rows.map((r) => r.runtimeKey).sort()).toEqual(['node:4:web-7', 'web-7']);
    expect(f.dispatch.mock.calls.flatMap((c) => c[1]).map((e) => e.line).sort()).toEqual(['from node', 'one line']);
  });
  it('respects per-service drain selection', async () => {
    const f = await setup();
    await f.db.insert(services).values({ id: 99, name: 'Elsewhere', slug: 'elsewhere' });
    await f.db.insert(logDrains).values({ name: 'private', url: 'https://private.example', serviceId: 99 });
    await f.tick(); f.time(); await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(1); expect(f.dispatch.mock.calls[0]![0].url).toBe(f.drain.url);
  });
  it('preserves lines that share a timestamp across bounded batches', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.readLogs.mockResolvedValue(Array.from({ length: 1001 }, (_, i) => '2026-10-22T15:00:01.123456789Z line-' + i));
    await f.tick(); await f.tick();
    const lines = f.dispatch.mock.calls.flatMap((c) => c[1]).map((e) => e.line);
    expect(lines).toHaveLength(1001); expect(new Set(lines).size).toBe(1001); expect(lines.at(-1)).toBe('line-1000');
  });
  it('rolls a failed capture back without advancing the durable cursor', async () => {
    const f = await setup(); await f.tick(); f.time();
    const original = f.db.transaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'transaction').mockImplementation(async (run) => original(async (tx) => { await run(tx); throw new Error('commit failed'); }));
    await expect(f.tick()).rejects.toThrow('commit failed');
    spy.mockRestore();
    expect(await f.db.select().from(logDrainBatches)).toEqual([]);
    expect((await f.db.select().from(logDrainCursors))[0]!.lastTimestamp).toBe('2026-10-22T15:00:00.000Z');
    await f.tick(); expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('pauses at the encrypted payload limit and retains the unprocessed cursor', async () => {
    const f = await setup(); await f.configure({ logQueueMaxMb: 1 }); await f.tick(); f.time();
    const payloadEncrypted = encrypt(JSON.stringify([{ timestamp: '2026-10-22T15:00:01Z', service: 'web', container: 'web-7', line: 'x'.repeat(200000) }]));
    for (let i = 0; i < 3; i++) await f.db.insert(logDrainBatches).values({
      drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-7', binding: logDrainBinding(f.drain), payloadEncrypted,
      payloadBytes: Buffer.byteLength(payloadEncrypted), entryCount: 1, nextAttemptAt: new Date('2026-10-23'),
    });
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'y'.repeat(200000)]);
    expect(await f.tick()).toMatchObject({ paused: 1, queued: 0 });
    const [cursor] = await f.db.select().from(logDrainCursors);
    expect(cursor!.pausedReason).toBe('queue_full'); expect(cursor!.lastTimestamp).toBe('2026-10-22T15:00:00.000Z');
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ pendingBatches: 3, pausedSources: 1 });
    // N15: which source, and why.
    expect((await logQueueStatus(f.db, f.drain)).paused).toEqual([{ serviceId: 1, serviceName: 'web', runtimeKey: 'web-7', reason: 'queue_full' }]);
    await f.db.delete(logDrainBatches); await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('reports oversized lines without dropping or advancing them', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'x'.repeat(300000)]);
    expect(await f.tick()).toMatchObject({ queued: 0, paused: 1 });
    expect((await f.db.select().from(logDrainCursors))[0]!.pausedReason).toBe('line_too_large');
    expect((await logQueueStatus(f.db, f.drain)).paused).toEqual([{ serviceId: 1, serviceName: 'web', runtimeKey: 'web-7', reason: 'line_too_large' }]);
  });
  it('N15: names each kind of failure as the shipper writes it', async () => {
    const f = await setup(); await f.tick(); f.time();
    // A dispatch that throws is written `delivery_unavailable`; one that answers with no status, `transport_error`.
    f.dispatch.mockRejectedValue(new Error('socket hang up')); await f.tick();
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ failingBatches: 1, lastError: 'delivery_unavailable' });
    f.time('2026-10-22T15:02:00Z');
    f.dispatch.mockResolvedValue({ ok: false }); await f.tick();
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ failingBatches: 1, lastError: 'transport_error', nextRetryAt: '2026-10-22T15:02:20.000Z' });
    // An empty queue names nothing.
    await f.db.delete(logDrainBatches); await f.db.delete(logDrainCursors);
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ pendingBatches: 0, failingBatches: 0, lastError: null, nextRetryAt: null, oldestAt: null, pausedSources: 0, paused: [] });
  });
  it('N15: a batch captured behind a failing one does not move the retry time', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 }); await f.tick();
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ failingBatches: 1, nextRetryAt: '2026-10-22T15:01:10.000Z' });
    // Lines keep being captured while the head of the queue waits for its retry.
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:03.000000001Z another']); f.time('2026-10-22T15:01:05Z'); await f.tick();
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ pendingBatches: 2, failingBatches: 1, lastError: 'http_503', nextRetryAt: '2026-10-22T15:01:10.000Z' });
    // The retry delivers both in one request, in order; a delivered batch stops counting.
    f.time('2026-10-22T15:01:10Z'); f.dispatch.mockResolvedValue({ ok: true, status: 204 }); await f.tick();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.dispatch.mock.calls[1]![1].map((entry) => entry.line)).toEqual(['one line', 'another']);
    expect(await logQueueStatus(f.db, f.drain)).toMatchObject({ pendingBatches: 0, failingBatches: 0, lastError: null, nextRetryAt: null });
  });
  it('N15: tells once when a drain has failed three deliveries in a row, and once when it delivers again', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 });
    await f.tick();
    f.time('2026-10-22T15:01:10Z'); await f.tick();
    expect(f.notify).not.toHaveBeenCalled();
    // The third failure in a row, half a minute after the first: told, with the reason and no log line.
    f.time('2026-10-22T15:01:30Z'); expect(await f.tick()).toMatchObject({ failed: 1, told: 1 });
    expect(f.notify.mock.calls.map(([event]) => event.action)).toEqual(['logdrain.failing']);
    expect(f.notify.mock.calls[0]![0]).toMatchObject({
      entity: 'receiver: delivery failing — the destination answered HTTP 503; 1 batch kept and retried',
      meta: { drainId: f.drain.id, error: 'http_503', failingBatches: 1 },
    });
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain('one line');
    // It goes on failing through the backoff, and is not told again.
    f.time('2026-10-22T15:02:10Z'); await f.tick();
    expect(f.notify).toHaveBeenCalledTimes(1);
    f.time('2026-10-22T15:03:30Z'); f.dispatch.mockResolvedValue({ ok: true, status: 204 });
    expect(await f.tick()).toMatchObject({ shipped: 1, told: 1 });
    expect(f.notify.mock.calls[1]![0]).toMatchObject({ action: 'logdrain.recovered', entity: 'receiver: delivery recovered — 1 line delivered', meta: { drainId: f.drain.id } });
  });
  it('N15: two failed deliveries and a good one tell nothing — a destination that fails every other attempt does not page', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 });
    await f.tick(); f.time('2026-10-22T15:01:10Z'); await f.tick();
    f.time('2026-10-22T15:01:30Z'); f.dispatch.mockResolvedValue({ ok: true, status: 204 }); await f.tick();
    expect(f.notify).not.toHaveBeenCalled();
  });
  it('N15: a capture paused by a full queue is told once with its reason, and told when it resumes', async () => {
    const f = await setup(); await f.configure({ logQueueMaxMb: 1 }); await f.tick(); f.time();
    const payloadEncrypted = encrypt(JSON.stringify([{ timestamp: '2026-10-22T15:00:01Z', service: 'web', container: 'web-7', line: 'x'.repeat(200000) }]));
    for (let i = 0; i < 3; i++) await f.db.insert(logDrainBatches).values({
      drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-7', binding: logDrainBinding(f.drain), payloadEncrypted,
      payloadBytes: Buffer.byteLength(payloadEncrypted), entryCount: 1, nextAttemptAt: new Date('2026-10-23'),
    });
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'y'.repeat(200000)]);
    expect(await f.tick()).toMatchObject({ paused: 1, told: 1 });
    expect(f.notify.mock.calls[0]![0]).toMatchObject({
      action: 'logdrain.capture_paused', entity: 'web (web-7): capture paused — the queue is full',
      meta: { drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-7', reason: 'queue_full' },
    });
    // Still full on the next run: told once.
    await f.tick(); expect(f.notify).toHaveBeenCalledTimes(1);
    await f.db.delete(logDrainBatches);
    expect(await f.tick()).toMatchObject({ queued: 1, told: 1 });
    expect(f.notify.mock.calls[1]![0]).toMatchObject({ action: 'logdrain.capture_resumed', entity: 'web (web-7): capture resumed', meta: { drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-7' } });
  });
  it('N15: a line over the batch limit pauses the capture for good, and that is told once', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'x'.repeat(300000)]);
    expect(await f.tick()).toMatchObject({ paused: 1, told: 1 });
    expect(f.notify.mock.calls[0]![0]).toMatchObject({
      action: 'logdrain.capture_paused', entity: 'web (web-7): capture paused — a log line exceeds the batch limit',
      meta: { drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-7', reason: 'line_too_large' },
    });
    await f.tick(); expect(f.notify).toHaveBeenCalledTimes(1);
  });
  it('N15: with no notifier of its own the transition goes to the audit log, where the feed and the channels read it', async () => {
    const f = await setup(); delete (f.deps as Partial<ShipperDeps>).notify; await f.tick(); f.time();
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'x'.repeat(300000)]);
    await f.tick();
    expect((await f.db.select().from(auditLog)).map((row) => [row.action, row.entity])).toEqual([
      ['logdrain.capture_paused', 'web (web-7): capture paused — a log line exceeds the batch limit'],
    ]);
  });
  it('N15: a channel that is down fails no run', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.notify.mockRejectedValue(new Error('channel down'));
    f.readLogs.mockResolvedValue(['2026-10-22T15:00:02Z ' + 'x'.repeat(300000)]);
    await expect(f.tick()).resolves.toMatchObject({ told: 1 });
    expect((await f.db.select().from(logDrainCursors))[0]!.pausedReason).toBe('line_too_large');
  });
  it('N15: names each error the shipper writes, for the audit entry', () => {
    expect(failureText('http_503')).toBe('the destination answered HTTP 503');
    expect(failureText('transport_error')).toBe('the connection to the destination failed');
    expect(failureText('delivery_unavailable')).toBe('the destination could not be reached');
    expect(failureText('key_or_payload_unavailable')).toBe('a queued batch can no longer be decrypted');
    expect(failureText('something new')).toBe('something new');
  });
  it('leaves a stopped or deleted source independent of delivery and cleans foreign keys on deletion', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 }); await f.tick();
    await f.db.delete(logDrains).where(eq(logDrains.id, f.drain.id));
    expect(await f.db.select().from(logDrainBatches)).toEqual([]);
    expect(await f.db.select().from(logDrainCursors)).toEqual([]);
  });
  it('rotates queued payloads through the normal master-key registry', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.dispatch.mockResolvedValue({ ok: false, status: 503 }); await f.tick();
    vi.resetModules();
    vi.stubEnv('NINEDEPLOY_MASTER_KEYS', '0:' + 'a'.repeat(64));
    const oldKey = await import('../../src/lib/crypto.js');
    const before = oldKey.encrypt(JSON.stringify([{ line: 'queued across rotation' }]));
    await f.db.update(logDrainBatches).set({ payloadEncrypted: before });
    vi.resetModules();
    vi.stubEnv('NINEDEPLOY_MASTER_KEYS', '0:' + 'a'.repeat(64) + ',1:' + 'b'.repeat(64));
    const newKey = await import('../../src/lib/crypto.js');
    const rotation = await import('../../src/lib/keyRotation.js');
    await rotation.rotateSecrets(f.db);
    const after = (await f.db.select().from(logDrainBatches))[0]!.payloadEncrypted;
    expect(after.startsWith('v1:')).toBe(true);
    expect(newKey.decrypt(after)).toBe(newKey.decrypt(before));
  });
  it('stops work on cancellation without acknowledging queued entries', async () => {
    const f = await setup(); await f.tick(); f.time();
    const signal = AbortSignal.abort();
    expect(await shipLogsOnce(f.db, { ...f.deps, signal })).toMatchObject({ queued: 0, shipped: 0 });
    expect(f.readLogs).not.toHaveBeenCalled();
  });
  it('retries a failed log read without advancing its cursor', async () => {
    const f = await setup(); await f.tick(); f.time();
    f.readLogs.mockRejectedValueOnce(new Error('runtime restarting'));
    await f.tick(); expect((await f.db.select().from(logDrainCursors))[0]!.lastTimestamp).toBe('2026-10-22T15:00:00.000Z');
    await f.tick(); expect(f.dispatch).toHaveBeenCalledTimes(1);
  });
  it('parses timestamps and rejects malformed timestamps', () => {
    expect(parseDockerLogLine('2026-10-22T15:00:01.123456789Z hello')).toEqual({ ts: '2026-10-22T15:00:01.123456789Z', line: 'hello' });
    expect(parseDockerLogLine('not timestamped')).toBeNull();
    expect(parseDockerLogLine('2026-99-99T99:99:99Z invalid')).toBeNull();
  });
  it('labels Loki streams the way log search queries them', () => {
    const body = JSON.parse(formatLogBatch('loki', 'json', [
      { timestamp: '2026-10-22T15:00:02Z', service: 'web', container: 'web-7', line: 'a' },
    ]).body);
    expect(body.streams[0].stream).toMatchObject({ service: 'web', job: 'ninedeploy' });
  });
});

describe('R2: a Swarm service ships the lines of every task, wherever it runs', () => {
  const T1 = 'aaaaaaaaaaaaaaaaaaaaaaaaa', T2 = 'bbbbbbbbbbbbbbbbbbbbbbbbb';
  async function swarmSetup() {
    const f = await setup();
    await f.db.update(services).set({ runtimeId: 'nd-web_web', orchestrator: 'swarm', replicas: 2, runtimeReplicas: 1 }).where(eq(services.id, 1));
    const tasks = [{ id: T1, name: 'nd-web_web.1.aaaaaaaaaaaa' }, { id: T2, name: 'nd-web_web.2.bbbbbbbbbbbb' }];
    const listSwarmTasks = vi.fn<NonNullable<ShipperDeps['listSwarmTasks']>>(async () => tasks);
    const readSwarmTaskLogs = vi.fn<NonNullable<ShipperDeps['readSwarmTaskLogs']>>(async (id) =>
      id === T1 ? ['2026-10-22T15:00:03Z first task'] : ['2026-10-22T15:00:02.5Z second task']);
    const tick = () => shipLogsOnce(f.db, { ...f.deps, listSwarmTasks, readSwarmTaskLogs });
    return { ...f, tasks, tick, listSwarmTasks, readSwarmTaskLogs };
  }

  it('one cursor per task; never `docker logs` against the Swarm service name, which no container has', async () => {
    const f = await swarmSetup();
    await f.tick();
    expect((await f.db.select().from(logDrainCursors)).map((c) => c.runtimeKey).sort()).toEqual([`swarm:${T1}`, `swarm:${T2}`]);
    f.time();
    expect(await f.tick()).toMatchObject({ shipped: 2, queued: 2 });
    expect(f.readLogs).not.toHaveBeenCalled();
    expect(f.readSwarmTaskLogs.mock.calls.map((c) => c[0]).sort()).toEqual([T1, T2]);
    const shipped = f.dispatch.mock.calls.flatMap((c) => c[1]);
    expect(shipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ service: 'web', container: 'nd-web_web.1.aaaaaaaaaaaa', line: 'first task' }),
      expect.objectContaining({ service: 'web', container: 'nd-web_web.2.bbbbbbbbbbbb', line: 'second task' }),
    ]));
  });

  it('no destination takes the service: the manager is not asked for its tasks', async () => {
    const f = await swarmSetup();
    await f.db.update(logDrains).set({ enabled: false });
    await f.tick();
    await f.db.insert(services).values({ id: 2, name: 'Other', slug: 'other', ownerUserId: 1, type: 'docker', status: 'stopped', runtimeId: 'other-1' });
    await f.db.update(logDrains).set({ enabled: true, serviceId: 2 });
    await f.tick();
    expect(f.listSwarmTasks).not.toHaveBeenCalled();
  });

  it('a manager that cannot list the tasks skips the service this round, without a cursor', async () => {
    const f = await swarmSetup();
    f.listSwarmTasks.mockRejectedValue(new Error('This node is not a swarm manager.'));
    expect(await f.tick()).toMatchObject({ shipped: 0, queued: 0 });
    expect(await f.db.select().from(logDrainCursors)).toEqual([]);
  });

  it('a compose service whose runtime id looks like a Swarm service is read as containers (review L1)', async () => {
    const f = await swarmSetup();
    await f.db.update(services).set({ type: 'compose', orchestrator: null, slug: 'attacker' }).where(eq(services.id, 1));
    await f.tick(); f.time(); await f.tick();
    expect(f.listSwarmTasks).not.toHaveBeenCalled();
    expect(f.readLogs).toHaveBeenCalledWith('nd-web_web', expect.any(String));
  });

  it('F2258: concurrent drain delete or edit mid-tick neither crashes capture nor queues stale-binding batches', async () => {
    const f = await setup();
    const [drainB] = await f.db.insert(logDrains).values({ name: 'b', url: 'https://logs.example/b' }).returning();
    const at = new Date('2026-10-22T15:00:00Z');
    await f.db.insert(logDrainBatches).values({
      drainId: drainB!.id, serviceId: 1, runtimeKey: 'web-1', binding: logDrainBinding(drainB!),
      payloadEncrypted: encrypt(JSON.stringify([{ timestamp: at.toISOString(), service: 'web', container: 'web-1', line: 'seed' }])),
      payloadBytes: 64, entryCount: 1, nextAttemptAt: at, createdAt: at,
    });
    let deleted = false;
    f.dispatch.mockImplementation(async () => {
      if (!deleted) { deleted = true; await f.db.delete(logDrains).where(eq(logDrains.id, f.drain.id)); }
      return { ok: true, status: 204 };
    });
    await expect(f.tick()).resolves.toMatchObject({ shipped: 1, failed: 0 });

    // Edit drainB mid-readLogs: must not queue a blocked batch under the old binding.
    f.readLogs.mockImplementationOnce(async () => {
      await f.db.update(logDrains).set({ url: 'https://logs.example/b-new' }).where(eq(logDrains.id, drainB!.id));
      return ['2026-10-22T15:00:01.000000001Z after edit'];
    });
    await f.tick();
    const freshB = (await f.db.query.logDrains.findFirst({ where: eq(logDrains.id, drainB!.id) }))!;
    expect((await logQueueStatus(f.db, freshB)).blockedBatches).toBe(0);
  });

  it('F2259: mid-flight AbortSignal does not increment backoff attempts or emit logdrain.failing', async () => {
    const f = await setup();
    const at = new Date('2026-10-22T15:00:00Z');
    await f.db.insert(logDrainBatches).values({
      drainId: f.drain.id, serviceId: 1, runtimeKey: 'web-1', binding: logDrainBinding(f.drain),
      payloadEncrypted: encrypt(JSON.stringify([{ timestamp: at.toISOString(), service: 'web', container: 'web-1', line: 'x' }])),
      payloadBytes: 64, entryCount: 1, attempts: 2, nextAttemptAt: at, createdAt: at,
    });
    const ac = new AbortController();
    f.dispatch.mockImplementationOnce(async () => { ac.abort(); return { ok: false, status: 0, error: 'aborted' }; });
    const res = await shipLogsOnce(f.db, f.deps, ac.signal);
    const [row] = await f.db.select().from(logDrainBatches).where(eq(logDrainBatches.drainId, f.drain.id));
    expect(res.failed).toBe(0);
    expect(row!.attempts).toBe(2);
    expect(row!.nextAttemptAt.toISOString()).toBe(at.toISOString());
    expect(f.notify).not.toHaveBeenCalled();
  });
});
