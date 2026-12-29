import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { normalizeInstanceUrl } from '../src/address.js';
import { languageOf, networkReason, say } from '../src/messages.js';
import { probeInstance } from '../src/panelApi.js';

describe('what the desktop client says', () => {
  it('explains a failed connection instead of naming a Chromium code', async () => {
    const en = say('en');
    for (const code of ['ERR_CONNECTION_REFUSED', 'ERR_NAME_NOT_RESOLVED', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_CONNECTION_TIMED_OUT', 'ERR_INTERNET_DISCONNECTED', 'ERR_EMPTY_RESPONSE', 'ERR_ADDRESS_UNREACHABLE']) {
      expect(networkReason(`net::${code}`, en)).not.toContain('ERR_');
    }
    expect(networkReason('net::ERR_SOMETHING_NEW', en)).toBe('net::ERR_SOMETHING_NEW');
    const refused = vi.fn(async () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')));
    await expect(probeInstance('https://p.example', refused, say('tr'))).resolves.toEqual({
      ok: false,
      reason: 'https://p.example adresine ulaşılamadı: sunucu yerinde ama bu portta dinleyen yok. Panel kapalı olabilir.',
    });
  });

  it('tells a proxy without a panel behind it from another site', async () => {
    const gateway = vi.fn(async () => new Response('Bad Gateway', { status: 502 }));
    await expect(probeInstance('https://p.example', gateway)).resolves.toMatchObject({ reason: expect.stringContaining('error 502') });
  });

  it('has a Turkish text for every refusal of an address', () => {
    for (const address of ['', 'http://', 'ftp://x', 'https://u:p@x', 'https://x/path']) {
      const result = normalizeInstanceUrl(address);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(say('tr')(result.reason)).not.toBe(result.reason);
    }
    // And for each text main.ts and panelApi.ts pass by hand.
    for (const file of ['main.ts', 'panelApi.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      const used = [...source.matchAll(/\btell\('([^']+)'/g)].map((m) => m[1]!);
      expect(used.length).toBeGreaterThan(0);
      for (const text of used) expect(say('tr')(text)).not.toBe(say('en')(text));
    }
  });

  it('picks the language of the system', () => {
    expect([languageOf('tr-TR'), languageOf('en-US'), languageOf('')]).toEqual(['tr', 'en', 'en']);
  });
});
