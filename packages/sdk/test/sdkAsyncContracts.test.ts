import { afterEach, expect, it, vi } from 'vitest';
import { connectTerminal, type TerminalSocketLike } from '../src/terminal.js';
import { createImportHelpers } from '../src/databaseImport.js';
import { createTransport } from '../src/transport.js';
afterEach(() => vi.useRealTimers());
it('does not allocate a ping after onReady closes the connection', () => {
  vi.useFakeTimers();
  const socket = { send: vi.fn(), close: vi.fn() } as unknown as TerminalSocketLike;
  const c = connectTerminal({ url: 'ws://test', protocols: [] }, { onReady: () => c.close() }, { socketFactory: () => socket });
  socket.onmessage!({ data: '{"t":"ready","sessionId":1}' });
  expect(vi.getTimerCount()).toBe(0);
});
it('waits the remaining import timeout when the poll interval exceeds it', async () => {
  vi.useFakeTimers();
  const get = vi.fn().mockResolvedValueOnce({ status: 'running' }).mockResolvedValue({ status: 'completed' });
  const transport = createTransport({ baseUrl: 'http://test' });
  const h = createImportHelpers({ ...transport, get });
  const pending = h.waitForImport(1, 1, { intervalMs: 200, timeoutMs: 100 });
  const result = pending.catch(e => e);
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toMatchObject({ status: 'completed' });
  expect(get).toHaveBeenCalledTimes(2);
});
it.each([0, 1000])('preserves caller cancellation with timeout %i', async (timeoutMs) => {
  const caller = new AbortController();
  let observed: AbortSignal | undefined;
  const t = createTransport({ baseUrl: 'http://test', timeoutMs, fetch: async (_url, init) => {
    observed = (init as { signal?: AbortSignal }).signal;
    return { ok: true, status: 200, text: async () => '{}' };
  } });
  await t.request('/v1/test', { signal: caller.signal });
  caller.abort();
  expect(observed?.aborted).toBe(true);
});
