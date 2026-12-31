import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { yamlDoubleQuoted } from '../../src/engine/proxy.js';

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
