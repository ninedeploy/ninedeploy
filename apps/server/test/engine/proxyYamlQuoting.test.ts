import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import { domains, services } from '@ninedeploy/db';
import { renderDynamicConfig, yamlDoubleQuoted } from '../../src/engine/proxy.js';

/** One domain's text must never make the file unreadable: every other domain is in it too. */
describe('yamlDoubleQuoted', () => {
  it('a value with any character YAML refuses raw comes back as it was', () => {
    const controls = Array.from({ length: 0xa0 }, (_, i) => String.fromCharCode(i)).join('');
    for (const value of [controls, '\u2028\u2029\ufeff\ufffe\uffff', '^https://a\\.b/"x"(.*)$', 'é😀', '']) {
      const text = `a:\n  regex: "${yamlDoubleQuoted(value)}"\nb: 1\n`;
      expect(text.split('\n')).toHaveLength(4);
      expect(load(text)).toEqual({ a: { regex: value }, b: 1 });
    }
  });

  it('leaves ordinary text as it is written today', () => {
    expect(yamlDoubleQuoted('Host(`a.test`) && PathPrefix(`/ü`)')).toBe('Host(`a.test`) && PathPrefix(`/ü`)');
  });
});

// go-yaml v3, which reads the file for Traefik, refuses the whole stream over any of these
// written raw. js-yaml objects to only some of them, so the text is scanned as well as loaded.
const RAW_GO_YAML_REFUSES = /[\p{Cc}\ufffe\uffff]/u;

describe('custom response header values in the dynamic file', () => {
  const svcRow = { id: 1, slug: 'web', port: 3000, runtimeId: 'web-1' };
  const makeDb = (domainRows: unknown[]) => ({
    select: vi.fn(() => ({
      from: vi.fn((t: unknown) => {
        const resolve = async () => (t === domains ? domainRows : t === services ? [svcRow] : []);
        return Object.assign(Promise.resolve().then(resolve), { where: async () => resolve() });
      }),
    })),
  });
  type Doc = { http: { middlewares: Record<string, { headers?: { customResponseHeaders?: Record<string, string> } }> } };
  const render = (value: string) =>
    renderDynamicConfig(
      makeDb([
        { id: 1, serviceId: 1, hostname: 'app.example.com', path: '/', ssl: false, status: 'active', headers: JSON.stringify([{ name: 'X-T', value }]) },
      ]) as never,
      { serverId: null },
    );

  it.each([
    ['an ordinary value', 'DENY'],
    ['U+FEFF, which go-yaml takes raw', 'a\ufeffb'],
    ['U+FFFE, which go-yaml refuses raw', 'a\ufffeb'],
    ['U+FFFF, which go-yaml refuses raw', 'a\uffffb'],
    ['a line separator, which go-yaml would fold', 'x\u2028y'],
  ])('quotes %s like every other field, so the file stays readable and the value is kept', async (_what, value) => {
    const yaml = await render(value);
    expect(yaml).toContain('customResponseHeaders:');
    // Line breaks are the file's own; nothing else go-yaml refuses may be raw anywhere in it.
    expect(yaml.replace(/\n/g, '')).not.toMatch(RAW_GO_YAML_REFUSES);
    expect((load(yaml) as Doc).http.middlewares['mw_web_1_headers']?.headers?.customResponseHeaders).toEqual({ 'X-T': value });
  });
});
