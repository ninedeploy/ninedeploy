import { afterEach, expect, it, vi } from 'vitest';
import { connectTerminal, type TerminalSocketLike } from '../src/terminal.js';
afterEach(() => vi.useRealTimers());
function setup() {
  vi.useFakeTimers();
  const sent: unknown[] = [];
  const onReady = vi.fn();
  const socket = { send: (data: unknown) => sent.push(data), close: vi.fn() } as unknown as TerminalSocketLike;
  const connection = connectTerminal({ url: 'ws://test', protocols: [] }, { onReady }, { socketFactory: () => socket });
  const ready = () => socket.onmessage!({ data: JSON.stringify({ t: 'ready', sessionId: 1, target: 'shell' }) });
  return { socket, connection, ready, sent, onReady };
}
it('ignores a ready frame delivered after local close', () => {
  const s = setup();
  s.connection.write('held');
  s.connection.close();
  s.ready();
  expect(s.sent).toEqual([]);
  expect(s.onReady).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it('initializes ready once and releases its ping timer on close', () => {
  const s = setup();
  s.ready();
  s.ready();
  s.connection.close();
  expect(s.onReady).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('retains the bytes submitted before readiness even if the caller reuses the buffer', () => {
  const s = setup();
  const bytes = new Uint8Array([65]);
  s.connection.write(bytes);
  bytes[0] = 66;
  s.ready();
  expect(Array.from(s.sent[0] as Uint8Array)).toEqual([65]);
  s.connection.close();
});
