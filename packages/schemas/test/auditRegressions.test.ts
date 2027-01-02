import { describe, expect, it } from 'vitest';
import { ciJobCreate, containerPath, scanForSecrets } from '../src/index.js';

describe('evidence-audit High/Critical regressions (schemas)', () => {
  it('F2532: containerPath rejects pathological input without catastrophic backtracking', () => {
    const start = Date.now();
    const evil = '/' + 'a/'.repeat(5000) + '!';
    const res = containerPath.safeParse(evil);
    expect(res.success).toBe(false);
    expect(Date.now() - start).toBeLessThan(200);
    expect(containerPath.safeParse('/var/lib/data').success).toBe(true);
  });

  it('F2533: scanForSecrets database-url-credentials runs linearly on long non-matching input', () => {
    const start = Date.now();
    const evil = 'postgres://' + 'a'.repeat(5000) + '!';
    const hits = scanForSecrets(evil);
    expect(hits).toEqual([]);
    expect(Date.now() - start).toBeLessThan(200);
    expect(scanForSecrets('postgres://admin:supersecret@db.internal:5432/app').length).toBeGreaterThan(0);
  });

  it('F2535: ciJobCreate rejects option-injection and traversal git refs', () => {
    for (const bad of ['--upload-pack=evil', '-main', 'a..b', 'refs/heads/main.lock']) {
      expect(ciJobCreate.safeParse({ ref: bad }).success).toBe(false);
    }
    expect(ciJobCreate.safeParse({ ref: 'main' }).success).toBe(true);
    expect(ciJobCreate.safeParse({ ref: 'feature/my-branch' }).success).toBe(true);
  });
});
