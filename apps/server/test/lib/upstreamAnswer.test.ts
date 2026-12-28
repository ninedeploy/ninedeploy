import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb } from '../helpers.js';

/** A 200 that is not the service's API: a proxy page, an empty object, a list where an object belongs. */

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/egressGuard.js', async (original) => ({ ...(await original<typeof import('../../src/lib/egressGuard.js')>()), guardedFetch: fetchMock }));

const { answerList, answerListBody, answerObject } = await import('../../src/lib/upstreamAnswer.js');
const { saveHetznerToken } = await import('../../src/lib/hetznerCloud.js');
const { saveVultrToken } = await import('../../src/lib/vultrCloud.js');
const { saveDigitalOceanToken } = await import('../../src/lib/digitaloceanCloud.js');
const { s3List } = await import('../../src/lib/s3.js');
const { HetznerDnsProvider } = await import('../../src/kernel/drivers/hetznerDns.js');

const page = () => new Response('<html>Sign in to the network</html>', { status: 200, headers: { 'content-type': 'text/html' } });
const odd = { statusCode: 502, code: 'upstream_answer_invalid' };

describe('an answer that is not one', () => {
  beforeEach(() => fetchMock.mockReset());

  it('reads an object, and refuses a page, null and a list', async () => {
    await expect(answerObject(Response.json({ a: 1 }), 'X')).resolves.toEqual({ a: 1 });
    for (const res of [page(), Response.json(null), Response.json([1]), Response.json('x'), new Response('')]) await expect(answerObject(res, 'X')).rejects.toMatchObject(odd);
  });

  it('never takes a missing list for an empty one', async () => {
    expect(answerList([], 'X', 'zones')).toEqual([]);
    for (const value of [undefined, null, {}, [null], [5]]) expect(() => answerList(value as never, 'X', 'zones')).toThrow(/the list of zones is missing/);
    await expect(answerListBody(Response.json([{ a: 1 }]), 'X', 'zones')).resolves.toEqual([{ a: 1 }]);
    await expect(answerListBody(page(), 'X', 'zones')).rejects.toMatchObject(odd);
  });

  it.each([['Hetzner Cloud', saveHetznerToken], ['Vultr', saveVultrToken], ['DigitalOcean', saveDigitalOceanToken]])('does not store a %s token that nothing proved', async (name, save) => {
    for (const res of [page(), Response.json({}), Response.json(null), new Response(null, { status: 204 })]) {
      fetchMock.mockResolvedValueOnce(res);
      await expect(save(createFakeDb(), 'A'.repeat(64))).rejects.toMatchObject({ ...odd, message: expect.stringContaining(name) });
    }
  });

  it('does not read a page as an empty bucket', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => page()) as never;
    try {
      await expect(s3List({ endpoint: 'https://s3.example.test', bucket: 'b', region: 'r', accessKeyId: 'a', secretAccessKey: 's' }, 'p')).rejects.toThrow(/not a bucket listing/);
    } finally { globalThis.fetch = real; }
  });

  it('says in plain words that nobody answered', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(saveVultrToken(createFakeDb(), 'A'.repeat(64))).rejects.toMatchObject({ statusCode: 502, message: 'Vultr API unreachable: no answer in time' });
  });

  it('names the DNS service whose zones are missing', async () => {
    fetchMock.mockImplementation(async () => Response.json({}));
    await expect(new HetznerDnsProvider(async () => ({ token: 't' })).listZones()).rejects.toThrow(/Hetzner DNS sent an answer/);
  });
});
