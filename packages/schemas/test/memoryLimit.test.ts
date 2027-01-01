/** A memory limit is refused at save when Docker would refuse it at run: 0 = none, otherwise at least 6 MiB (the daemon's minimum). */
import { describe, expect, it } from 'vitest';
import { containerLimitsRequest, createDatabase, createService, memoryLimitMb, setLimits, updateService } from '../src/index.js';

const MESSAGE = /at least 6 MiB/;

describe('memoryLimitMb', () => {
  it('control: 0 and 6 are limits, with and without an upper bound', () => {
    for (const schema of [memoryLimitMb(), memoryLimitMb(1_048_576)]) {
      expect(schema.safeParse(0).success).toBe(true);
      expect(schema.safeParse(6).success).toBe(true);
    }
    expect(memoryLimitMb(1_048_576).safeParse(1_048_576).success).toBe(true);
  });

  it('refuses 1 to 5 — the daemon answers "Minimum memory limit allowed is 6MB" — and still refuses the negatives and the bound', () => {
    for (let mib = 1; mib < 6; mib++) {
      const result = memoryLimitMb().safeParse(mib);
      expect(result.success, `${mib} MiB`).toBe(false);
      expect(JSON.stringify(result.error?.issues ?? result.error)).toMatch(MESSAGE);
    }
    expect(memoryLimitMb().safeParse(-1).success).toBe(false);
    expect(memoryLimitMb(1_048_576).safeParse(1_048_577).success).toBe(false);
  });
});

describe('every input that sets a memory limit', () => {
  const sites: Array<[string, (memLimitMb: number) => boolean]> = [
    ['createService', (n) => createService.safeParse({ name: 'Web', memLimitMb: n }).success],
    ['updateService', (n) => updateService.safeParse({ memLimitMb: n }).success],
    ['createDatabase', (n) => createDatabase.safeParse({ name: 'db', engine: 'postgres', memLimitMb: n }).success],
    ['setLimits', (n) => setLimits.safeParse({ memLimitMb: n }).success],
    ['containerLimitsRequest', (n) => containerLimitsRequest.safeParse({ requestId: 'a'.repeat(32), serviceId: 1, revision: 1, timeoutMs: 30_000, targets: [{ id: 'b'.repeat(64), name: 'web', deploymentId: 1 }], cpuShares: 512, memLimitMb: n }).success],
  ];
  for (const [site, accepts] of sites) {
    it(`${site}: 0 and 64 are accepted, 1 to 5 are refused`, () => {
      expect(accepts(0), '0').toBe(true);
      expect(accepts(64), '64').toBe(true);
      for (let mib = 1; mib < 6; mib++) expect(accepts(mib), `${mib} MiB`).toBe(false);
    });
  }

  it('setLimits still takes null (no change)', () => {
    expect(setLimits.safeParse({ memLimitMb: null }).success).toBe(true);
  });
});
