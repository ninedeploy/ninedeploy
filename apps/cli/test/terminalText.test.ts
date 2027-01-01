/** Provider-controlled text (a service, database or project name) reaches tables and key-value blocks without escapes or control characters, colours kept. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { c, kv, table } from '../src/lib/format.js';
import { keepColors, plain } from '../src/lib/terminalText.js';

const HOSTILE = 'web\u001b[2K\n  ✓ deployed';
const FORGED = '\n  ✓ deployed';
const GREEN = '\u001b[32m';

beforeEach(() => { process.env['FORCE_COLOR'] = '1'; });
afterEach(() => { vi.restoreAllMocks(); delete process.env['FORCE_COLOR']; });

const capture = (): string[] => {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { out.push(String(m)); });
  return out;
};

describe('keepColors', () => {
  it('keeps SGR codes and removes everything else plain() removes', () => {
    const coloured = `${GREEN}running\u001b[0m`;
    expect(keepColors(coloured)).toBe(coloured);
    expect(keepColors(HOSTILE)).toBe('web  ✓ deployed');
    expect(plain(HOSTILE)).toBe('web  ✓ deployed');
    expect(keepColors(`x\u001b]0;title\u0007y`)).toBe('xy');
    expect(keepColors(`a\tb\rc\nd`)).toBe('abcd');
  });
});

describe('a provider-controlled name in a table or key-value block', () => {
  it('control: a coloured status cell keeps its colour, and a dimmed placeholder too', () => {
    const out = capture();
    table([{ name: 'web', status: 'running', last: c.dim('—') }]);
    const text = out.join('\n');
    expect(text).toContain(GREEN);
    expect(text).toContain('\u001b[2m—\u001b[0m');
  });

  it('table(): a name carrying an escape and a forged line is printed without them, status still coloured', () => {
    const out = capture();
    table([{ name: HOSTILE, status: 'running' }]);
    const text = out.join('\n');
    expect(text).toContain('web');
    expect(text, JSON.stringify(text)).not.toContain('\u001b[2K');
    expect(text, JSON.stringify(text)).not.toContain(FORGED);
    expect(text).toContain(GREEN);
  });

  it('kv(): the same for a value', () => {
    const out = capture();
    kv('Name', HOSTILE);
    const text = out.join('\n');
    expect(text).toContain('web');
    expect(text, JSON.stringify(text)).not.toContain('\u001b[2K');
    expect(text, JSON.stringify(text)).not.toContain(FORGED);
  });
});
