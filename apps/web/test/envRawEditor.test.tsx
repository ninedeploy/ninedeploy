/** The raw .env editor and the values it did not touch. */
import { configure, cleanup } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { appendAndApply, openCard, store } from './caseKit.js';
import { envText, parseEnvText } from '../src/components/EnvCard.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });
const apiMock = vi.hoisted(() => ({ api: { env: {} as Record<string, unknown> } }));
vi.mock('../src/lib/api.js', () => apiMock);

async function run(value: string) {
  const s = store([{ id: 1, key: 'GREETING', value, isSecret: false }]);
  Object.assign(apiMock.api.env, s.api);
  await openCard('GREETING');
  const applied = await appendAndApply('NEW=1');
  cleanup();
  return { applied, vars: s.map() };
}
// Contract: EnvCard.tsx:99-101 (the raw editor diffs, only changed lines are written)
// and :24-27 (the outer quote pair is syntactic, not stored). Adding one line changes one variable.
it('an untouched value keeps its quotes and outer spaces', async () => {
  const ok = await run('hello world');
  expect(ok.applied && ok.vars.GREETING === 'hello world' && ok.vars.NEW === '1', JSON.stringify(ok)).toBe(true);
  const quoted = await run('"hello"');
  const spaced = await run('  padded ');
  expect([quoted.vars.GREETING, spaced.vars.GREETING]).toEqual(['"hello"', '  padded ']);
});
it('an untouched multi-line value survives and the editor stays usable', async () => {
  const ok = await run('hello world');
  expect(ok.applied && ok.vars.GREETING === 'hello world' && ok.vars.NEW === '1', JSON.stringify(ok)).toBe(true);
  const text = await run('line one\nMODE=debug');
  const pem = await run('-----BEGIN KEY-----\nabc\n-----END KEY-----');
  expect([text.vars, pem.applied]).toEqual([{ GREETING: 'line one\nMODE=debug', NEW: '1' }, true]);
});
it('reads its own text back, and leaves out what no quoting carries', () => {
  for (const value of ['', 'plain', 'a "b" c', "it's", '"quoted"', "'single'", '"open', ' padded ', '{"a":1}', 'one\ntwo', '{\n  "a": 1\n}', '# not a comment', 'a=b=c']) {
    expect(parseEnvText(`BEFORE=1\n${envText('V', value)}\nAFTER="x"`), value).toEqual({
      entries: [{ key: 'BEFORE', value: '1' }, { key: 'V', value }, { key: 'AFTER', value: 'x' }], errors: [],
    });
  }
  expect(envText('V', `one "\ntwo '`)).toBeNull();
});
it('keeps a variable the text cannot carry', async () => {
  const kept = await run(`one "\ntwo '`);
  expect(kept).toEqual({ applied: true, vars: { GREETING: `one "\ntwo '`, NEW: '1' } });
});
