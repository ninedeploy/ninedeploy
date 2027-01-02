import { describe, expect, it } from 'vitest';
import { configCenterSet } from '../src/commands/configCenter.js';

describe('evidence-audit High/Critical regressions (cli)', () => {
  it('F2575: keeps Infinity/-Infinity as strings instead of coercing to non-finite numbers', async () => {
    const sent: unknown[] = [];
    const client = { config: { set: async (_key: string, p: { value: unknown }) => { sent.push(p.value); return { key: _key }; } } } as any;
    const orig = console.log;
    console.log = () => {};
    try {
      await configCenterSet(client, 'k1', 'Infinity', { secret: true });
      await configCenterSet(client, 'k2', '-Infinity', {});
      await configCenterSet(client, 'k3', '8080', {});
    } finally {
      console.log = orig;
    }
    expect(sent).toEqual(['Infinity', '-Infinity', 8080]);
  });
});
