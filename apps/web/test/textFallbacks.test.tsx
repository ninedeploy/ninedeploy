import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate, fill } from '../src/lib/i18n.js';
import { readTarget } from '../src/lib/deployTarget.js';
it.each(['constructor', 'toString', '__proto__'])('preserves untranslated text %s', (text) => {
  expect(translate('tr', text)).toBe(text);
});
it.each(['constructor', 'toString', '__proto__'])('leaves unprovided placeholder %s intact', (key) => {
  const text = `x {${key}}`;
  expect(translate('en', text, {})).toBe(text);
  expect(renderToStaticMarkup(<>{fill(text, {})}</>)).toBe(text);
});
it.each(['100%', '%E0', '%ZZ'])('keeps an incomplete branch escape editable %s', (branch) => {
  expect(readTarget(`https://github.com/acme/app/tree/${branch}`)?.branch).toBe(branch);
});
