import { describe, expect, it } from 'vitest';
import { createClient } from '../src/index.js';

describe('evidence-audit High/Critical regressions (sdk)', () => {
  it('F2536: URL-encodes dynamic path parameters in domains, auth, and network resources', async () => {
    const seen: string[] = [];
    const client = createClient({
      baseUrl: 'https://panel.example.com',
      getToken: () => 'tok',
      fetch: (async (url: string | URL | Request) => {
        seen.push(String(url));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    await client.domains.previewTransfer('../users');
    await client.domains.acceptTransfer('a/b?x=1', { serviceId: 1 });
    await client.auth.oidc.callback('a/b', { code: '1', state: '2' });
    await client.firewall.deleteRule('1/../../reset');
    expect(seen[0]).toContain('..%2Fusers');
    expect(seen[1]).toContain('a%2Fb%3Fx%3D1');
    expect(seen[2]).toContain('a%2Fb');
    expect(seen[3]).toContain('1%2F..%2F..%2Freset');
  });
});
