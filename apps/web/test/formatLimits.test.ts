/** Waits, limits and file text as the panel writes and reads them. */
import { expect, it } from 'vitest';
import { decodeTextFile, formatWait, parseLimit, truncated } from '../src/lib/format.js';
import { memText } from '../src/routes/workspaces/budgetText.js';

it('refuses oversized limits before conversion to millicores can serialize as null', () => {
  expect(parseLimit('9'.repeat(320))).toBeUndefined();
  expect(parseLimit('9'.repeat(307))).toBeUndefined();
});

it('carries rounded minutes into the hour', () => {
  expect([5400, 3630, 7170, 7199, 7200, 90].map(formatWait)).toEqual(['1 h 30 min', '1 h 1 min', '2 h', '2 h', '2 h', '90 s']);
});
it('tells a limit from no limit and from text', () => {
  expect(['', ' ', '0', '512', '0.5', '0,5', '.5'].map(parseLimit)).toEqual([null, null, 0, 512, 0.5, 0.5, 0.5]);
  expect(['512m', '500m', 'abc', '-1', '1e3', '1.2.3', '.'].map(parseLimit)).toEqual(Array(7).fill(undefined));
  expect([truncated(1.9), truncated(null)]).toEqual([1, null]);
});
it('writes a storage figure as a short number', () => {
  expect([memText(512), memText(312.4880142211914), memText(1536.123456)]).toEqual(['512 MB', '312.49 MB', '1.5 GB']);
});
it('decodes UTF-8 only, and keeps a byte order mark', () => {
  const b64 = (...bytes: number[]) => btoa(String.fromCharCode(...bytes));
  expect([decodeTextFile(b64(0x61, 0xc3, 0xa9)), decodeTextFile(b64(0x61, 0xe9)), decodeTextFile(b64(0xef, 0xbb, 0xbf, 0x61)), decodeTextFile('')]).toEqual(['aé', null, '\ufeffa', '']);
});
