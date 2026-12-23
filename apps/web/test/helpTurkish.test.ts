import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP_TOPICS } from '../src/help/content.js';
import { HELP_TOPICS_TR } from '../src/help/tr/index.js';
import type { HelpTopic } from '../src/help/types.js';

/**
 * Which English text each Turkish topic was translated from: id → a short
 * hash of the English topic. Changing an English topic fails the test below
 * until its Turkish twin has been read again and the hash is updated.
 */
const SOURCES = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/help-turkish-sources.json'), 'utf8'),
) as Record<string, string>;

const hashOf = (topic: HelpTopic) => createHash('sha256').update(JSON.stringify(topic)).digest('hex').slice(0, 12);

const shapeOf = (topic: HelpTopic) => ({
  sections: topic.sections.map((s) => ({
    body: s.body?.length ?? 0,
    steps: s.steps?.length ?? 0,
    bullets: s.bullets?.length ?? 0,
    tip: s.tip !== undefined,
  })),
  related: (topic.related ?? []).map((r) => r.helpId),
});

describe('Turkish help topics', () => {
  it('has a Turkish topic for every English one, and no other', () => {
    expect(Object.keys(HELP_TOPICS_TR).sort()).toEqual(Object.keys(HELP_TOPICS).sort());
  });

  it('says the same number of things, in the same order', () => {
    for (const [id, topic] of Object.entries(HELP_TOPICS)) {
      expect(shapeOf(HELP_TOPICS_TR[id]!), id).toEqual(shapeOf(topic));
    }
  });

  it('is translated, not copied', () => {
    for (const [id, topic] of Object.entries(HELP_TOPICS)) {
      const tr = HELP_TOPICS_TR[id]!;
      expect(tr.summary, id).not.toBe(topic.summary);
      topic.sections.forEach((s, i) => {
        const other = tr.sections[i]!;
        for (const key of ['body', 'steps', 'bullets'] as const) {
          (s[key] ?? []).forEach((text, n) => {
            if (text.length > 40) expect(other[key]![n], `${id} · ${s.heading}`).not.toBe(text);
          });
        }
      });
    }
  });

  it('was read again after the English last changed', () => {
    const now = Object.fromEntries(Object.entries(HELP_TOPICS).map(([id, topic]) => [id, hashOf(topic)]));
    const stale = Object.keys(now).filter((id) => SOURCES[id] !== now[id]);
    expect(
      stale.map((id) => `${id}: "${now[id]}"`),
      'Update the Turkish topic in src/help/tr, then put these hashes in test/fixtures/help-turkish-sources.json',
    ).toEqual([]);
    expect(Object.keys(SOURCES).filter((id) => !(id in now)), 'hashes of topics that are gone').toEqual([]);
  });
});
