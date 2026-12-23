import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('muted text on the dark theme', () => {
  // The panel tone of the dark theme (--color-panel in index.css): the
  // lightest surface muted text usually sits on.
  const PANEL = '#101a2b';

  it.each(['500', '600'])('slate-%s is readable (4.5:1)', (step) => {
    const hex = new RegExp(`--color-slate-${step}: (#[0-9a-f]{6});`).exec(css)?.[1];
    expect(hex).toBeDefined();
    expect(contrast(hex!, PANEL)).toBeGreaterThanOrEqual(4.5);
  });
});
