import { afterEach, describe, expect, it, vi } from 'vitest';
import { reachPanel } from '../src/index.js';

describe('reachPanel', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes an answer through', async () => {
    const answer = new Response('{}');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer));
    await expect(reachPanel('http://panel:3000')('http://panel:3000/v1/health')).resolves.toBe(answer);
  });

  it('names the address and the reason when nobody answers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:3000') })));
    await expect(reachPanel('http://panel:3000')('http://panel:3000/v1/health')).rejects.toThrow('Could not reach the NineDeploy panel at http://panel:3000 (connect ECONNREFUSED 127.0.0.1:3000).');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to parse URL')));
    await expect(reachPanel('x')('x')).rejects.toThrow('(Failed to parse URL)');
  });

  it('leaves a timeout to the SDK', async () => {
    const timeout = new DOMException('timed out', 'TimeoutError');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));
    await expect(reachPanel('x')('x')).rejects.toBe(timeout);
  });
});
