/** A provider's error text is sanitised where every error leaves the CLI: in `error()`. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { error } from '../src/lib/format.js';
import { plain } from '../src/lib/terminalText.js';
import { ipsListAction } from '../src/commands/hostIps.js';

const HOSTILE = 'boom\u001b[2K\n  ✓ nothing to see';
const FORGED = '\n  ✓ nothing to see';

afterEach(() => vi.restoreAllMocks());

describe('a provider error reaching the terminal', () => {
  it('plain() strips the escape and the forged line break, keeping the visible text', () => {
    expect(plain(HOSTILE)).not.toContain('\u001b');
    expect(plain(HOSTILE)).not.toContain(FORGED);
    expect(plain(HOSTILE)).toContain('boom');
  });

  it('error() prints the message sanitised, and still sets the exit code', () => {
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { printed.push(String(m)); });
    process.exitCode = 0;
    error(HOSTILE);
    const out = printed.join(' ');
    expect(out).toContain('boom');
    expect(out).toContain('✓ nothing to see');
    expect(out, JSON.stringify(out)).not.toContain('\u001b');
    expect(out, JSON.stringify(out)).not.toContain(FORGED);
    expect(process.exitCode).toBe(1);
  });

  it('a command whose catch prints err.message inline (hostIps list) prints the panel error sanitised', async () => {
    const client = { hostIps: { list: async () => { throw new Error(HOSTILE); } } } as never;
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { printed.push(String(m)); });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await ipsListAction(client);
    const out = printed.join(' ');
    expect(out).toContain('boom');
    expect(out, JSON.stringify(out)).not.toContain('\u001b');
    expect(out, JSON.stringify(out)).not.toContain(FORGED);
  });
});
