import { expect, it } from 'vitest';
import { createTransport } from '../src/transport.js';
it.each(['Content-Type', 'content-type', 'CONTENT-TYPE'])('preserves the caller header %s', async (name) => {
  let actual = '';
  const t = createTransport({ baseUrl: 'http://test', fetch: async (_url, init) => {
    actual = new Headers(init.headers).get('Content-Type')!;
    return { ok: true, status: 200, text: async () => '{}' };
  } });
  await t.request('/v1/test', { method: 'POST', headers: { [name]: 'application/custom' }, body: {} });
  expect(actual).toBe('application/custom');
});
it('sends a binary body under one content type, whatever the caller wrote', async () => {
  let headers: Record<string, string> = {};
  const t = createTransport({ baseUrl: 'http://test', fetch: async (_url, init) => {
    headers = init.headers as Record<string, string>;
    return { ok: true, status: 200, text: async () => '{}' };
  } });
  await t.request('/v1/test', { method: 'PUT', headers: { 'content-type': 'text/plain' }, raw: new Uint8Array([1]) });
  expect(headers).toEqual({ 'Content-Type': 'application/octet-stream' });
});
it('signs a request once, whatever case the caller gave its own authorization header', async () => {
  let headers: Record<string, string> = {};
  const t = createTransport({ baseUrl: 'http://test//', getToken: () => 'tok', fetch: async (_url, init) => {
    headers = init.headers as Record<string, string>;
    return { ok: true, status: 200, text: async () => '{}' };
  } });
  await t.request('/v1/test', { method: 'GET', headers: { authorization: 'Bearer old', 'X-Kept': '1' } });
  expect(headers).toEqual({ Authorization: 'Bearer tok', 'X-Kept': '1' });
});
