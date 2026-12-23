import { describe, expect, it } from 'vitest';
import { foldText, searchHelp } from '../src/help/search.js';
import type { HelpTopic } from '../src/help/types.js';

const topic = (title: string, summary: string, text: string): HelpTopic => ({
  title,
  summary,
  sections: [{ heading: 'H', body: [text], steps: ['s'], bullets: ['b'], tip: 'tip' }],
});

describe('help search', () => {
  it('ignores case and accents, the Turkish i included', () => {
    expect(foldText('GÜVENLİK Işık')).toBe('guvenlik isik');
  });

  it('puts title matches first, then summary, then text', () => {
    const topics = {
      text: topic('A', 'x', 'about yedek here'),
      summary: topic('B', 'yedek in summary', 'x'),
      title: topic('Yedekler', 'x', 'x'),
      none: topic('C', 'x', 'x'),
    };
    expect(searchHelp(topics, 'YEDEK').map((r) => r.id)).toEqual(['title', 'summary', 'text']);
  });

  it('wants every word, and nothing for an empty query', () => {
    const topics = { a: topic('Domains', 'dns', 'x'), b: topic('Domains', 'x', 'x') };
    expect(searchHelp(topics, 'domains dns').map((r) => r.id)).toEqual(['a']);
    expect(searchHelp(topics, '   ')).toEqual([]);
  });
});
