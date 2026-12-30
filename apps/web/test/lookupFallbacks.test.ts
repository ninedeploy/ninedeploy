import { expect, it } from 'vitest';
import { monitorStatusUi } from '../src/lib/uptime.js';
import { auditWords } from '../src/lib/auditWords.js';
import { knownPort, readTarget } from '../src/lib/deployTarget.js';
it.each(['constructor', 'toString', '__proto__'])('treats %s as an unknown monitor state', (key) => {
  expect(monitorStatusUi(key)).toEqual(monitorStatusUi('pending'));
});
it.each(['constructor', 'toString', '__proto__'])('keeps an unknown audit action %s as text', (key) => {
  expect(auditWords(key)).toBe(key);
});
it('does not infer a port from an inherited property name', () => {
  expect(knownPort(readTarget('constructor')!)).toBeNull();
  expect(knownPort(readTarget('nginx')!)).toBe(80);
});
