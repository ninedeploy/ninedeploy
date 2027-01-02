import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isValidCron, parseCron } from '../src/lib/cron.js';
import { useAgo } from '../src/lib/useAgo.js';

describe('evidence-audit High/Critical regressions (web)', () => {
  it('F2522: parseCron rejects concatenated month/weekday names', () => {
    expect(parseCron('0 0 * JANFEB *')).toBeNull();
    expect(isValidCron('0 0 * * SUNMON')).toBe(false);
    const ok = parseCron('0 0 * JAN-FEB MON,WED,FRI');
    expect(ok?.months.has(1)).toBe(true);
    expect(ok?.months.has(2)).toBe(true);
  });

  it('F2620: useAgo returns em-dash for invalid dates instead of throwing TypeError', () => {
    let bad = '';
    function Harness() {
      const ago = useAgo();
      bad = ago('not-a-date');
      return <span>{bad}</span>;
    }
    renderToStaticMarkup(<Harness />);
    expect(bad).toBe('—');
  });
});
