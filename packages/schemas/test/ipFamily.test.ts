import { describe, expect, it } from 'vitest';
import { ipFamily } from '../src/ipFamily.js';

describe('ipFamily', () => {
  it('tells an IPv4 address from an IPv6 one', () => {
    for (const ip of ['0.0.0.0', '10.1.2.255']) expect(ipFamily(ip), ip).toBe(4);
    for (const ip of ['::', '::1', 'fe80::1', '2001:db8:0:0:0:0:0:1', '::ffff:192.0.2.1', '1:2:3:4:5:6:192.0.2.1']) expect(ipFamily(ip), ip).toBe(6);
  });

  it('refuses what only looks like one', () => {
    for (const ip of ['', 'host', '256.0.0.1', '1.2.3', '1::2::3', ':::', ':', '12345::1', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::8', '::ffff:192.0.2.256', `::${'0'.repeat(50)}`]) expect(ipFamily(ip), ip).toBe(0);
  });
});
