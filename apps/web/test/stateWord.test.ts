import { describe, expect, it } from 'vitest';
import { translate } from '../src/lib/i18n.js';
import { STATE_WORDS, stateWord } from '../src/lib/stateWord.js';

const tr = (text: string) => translate('tr', text);

describe('stateWord', () => {
  it('says a role, a state and a joined word in Turkish', () => {
    expect(stateWord('member', tr)).toBe('üye');
    expect(stateWord('online', tr)).toBe('çevrimiçi');
    expect(stateWord('rolled_back', tr)).toBe('geri alındı');
  });

  it('keeps a word it does not know, without the underscore', () => {
    expect(stateWord('brand_new', tr)).toBe('brand new');
    expect(stateWord('rolled_back', (text) => text)).toBe('rolled back');
  });

  it('says nothing for a field that is not there', () => {
    expect(stateWord(undefined, tr)).toBe('');
    expect(stateWord(null, tr)).toBe('');
  });

  it('lists each word once', () => {
    expect(new Set(STATE_WORDS).size).toBe(STATE_WORDS.length);
  });
});
