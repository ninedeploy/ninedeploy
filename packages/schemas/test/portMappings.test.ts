import { describe, expect, it } from 'vitest';
import {
  formatPortMapping,
  healthCheckMode,
  isBindableIp,
  mappedPortCount,
  parsePortMapping,
  portMappings,
  portMappingsOverlap,
  portMappingsProblem,
  redirectRegexProblem,
  redirectRule,
} from '../src/index.js';

/** 0.16.1 port mappings (UDP, ranges, a host IP, allow lists), bindable IPs and redirect regexes. */

describe('isBindableIp', () => {
  it.each([
    ['203.0.113.7', true],
    ['0.0.0.0', false],
    ['01.2.3.4', false],
    ['256.1.1.1', false],
    ['::1', true],
    ['2001:db8::7', true],
    ['1:2:3:4:5:6:7:8', true],
    ['::ffff:192.0.2.1', true],
    ['1:2:3:4:5:6:192.0.2.1', true],
    ['::', false],
    ['0::0', false],
    ['0:0:0:0:0:0:0:0', false],
    ['1:2:3:4:5:6:7:8:9', false],
    ['1:2:3:4:5:6:7', false],
    ['1::2:3:4:5:6:7:8', false],
    ['1::2::3', false],
    ['fe80::1%eth0', false],
    ['10.0.0.0/8', false],
    ['g::1', false],
    ['host', false],
    [`${'1:'.repeat(23)}1`, false],
  ])('%s → %s', (ip, ok) => {
    expect(isBindableIp(ip)).toBe(ok);
  });
});

describe('portMappingsOverlap', () => {
  const a = { hostPort: 100, hostPortEnd: 110, containerPort: 100 };
  it('needs the same protocol (tcp by default), the same or an unset IP, and overlapping ports', () => {
    expect(portMappingsOverlap(a, { hostPort: 105, containerPort: 1 })).toBe(true);
    expect(portMappingsOverlap(a, { hostPort: 105, containerPort: 1, protocol: 'udp' })).toBe(false);
    expect(portMappingsOverlap({ ...a, protocol: 'udp' }, { hostPort: 105, containerPort: 1, protocol: 'udp' })).toBe(true);
    expect(portMappingsOverlap({ ...a, hostIp: '203.0.113.7' }, { hostPort: 105, containerPort: 1, hostIp: '203.0.113.8' })).toBe(false);
    expect(portMappingsOverlap({ ...a, hostIp: '2001:DB8::7' }, { hostPort: 105, containerPort: 1, hostIp: '2001:db8::7' })).toBe(true);
    expect(portMappingsOverlap({ ...a, hostIp: '203.0.113.7' }, { hostPort: 105, containerPort: 1 })).toBe(true);
    expect(portMappingsOverlap(a, { hostPort: 111, containerPort: 1 })).toBe(false);
    expect(portMappingsOverlap({ hostPort: 120, containerPort: 1 }, a)).toBe(false);
  });

  it('reads every spelling of one IPv6 address as the same socket (hostPort/doctor call this across services)', () => {
    const one = { hostPort: 53, containerPort: 53, protocol: 'udp' as const };
    for (const [left, right] of [
      ['2001:db8::1', '2001:db8:0:0:0:0:0:1'],
      ['2001:db8::1', '2001:0db8::1'],
      ['::1', '0:0:0:0:0:0:0:1'],
      ['::ffff:203.0.113.7', '::ffff:cb00:7107'],
      ['::1.2.3.4', '::102:304'],
    ] as const) {
      // The kernel binds one socket however the address was written; so must the
      // check that is meant to refuse the second mapping at save time.
      expect(portMappingsOverlap({ ...one, hostIp: left }, { ...one, hostIp: right })).toBe(true);
      expect(portMappingsProblem([{ ...one, hostIp: left }, { ...one, hostIp: right }])).toMatch(/overlaps/);
    }
    // Different addresses, and the two socket families, stay apart.
    expect(portMappingsOverlap({ ...one, hostIp: '2001:db8::1' }, { ...one, hostIp: '2001:db8::2' })).toBe(false);
    expect(portMappingsOverlap({ ...one, hostIp: '::ffff:203.0.113.7' }, { ...one, hostIp: '203.0.113.7' })).toBe(false);
    // Not addresses at all: kept as written, so junk never equals other junk.
    expect(portMappingsOverlap({ ...one, hostIp: '1::2::3' }, { ...one, hostIp: '1::2::3' })).toBe(true);
    expect(portMappingsOverlap({ ...one, hostIp: '1::2::3' }, { ...one, hostIp: '1::2::4' })).toBe(false);
    expect(portMappingsOverlap({ ...one, hostIp: 'g::1' }, { ...one, hostIp: 'h::1' })).toBe(false);
  });
});

describe('portMappingsProblem', () => {
  it('accepts a valid list and counts ranges', () => {
    expect(portMappingsProblem([{ hostPort: 27015, hostPortEnd: 27030, containerPort: 27015, protocol: 'udp' }, { hostPort: 5432, containerPort: 5432, allowFrom: ['10.0.0.0/8'] }])).toBeNull();
    expect(mappedPortCount({ hostPort: 27015, hostPortEnd: 27030 })).toBe(16);
    expect(mappedPortCount({ hostPort: 80 })).toBe(1);
  });

  it.each([
    ['a range that ends before it starts', [{ hostPort: 10, hostPortEnd: 5, containerPort: 10 }], /ends before it starts/],
    ['a container range past 65535', [{ hostPort: 65000, hostPortEnd: 65010, containerPort: 65530 }], /past 65535/],
    ['an allow list on UDP', [{ hostPort: 53, containerPort: 53, protocol: 'udp' as const, allowFrom: ['10.0.0.0/8'] }], /one TCP port/],
    ['an allow list on a range', [{ hostPort: 6000, hostPortEnd: 6001, containerPort: 6000, allowFrom: ['10.0.0.0/8'] }], /one TCP port/],
    ['an overlap', [{ hostPort: 53, containerPort: 53 }, { hostPort: 50, hostPortEnd: 60, containerPort: 50 }], /overlaps 53:53\/tcp/],
    ['more than 1000 ports', [{ hostPort: 10000, hostPortEnd: 11000, containerPort: 10000 }], /at most 1000/],
  ])('refuses %s', (_what, list, message) => {
    expect(portMappingsProblem(list)).toMatch(message);
  });
});

describe('formatPortMapping', () => {
  it('writes the docker -p operand', () => {
    expect(formatPortMapping({ hostPort: 8080, containerPort: 80 })).toBe('8080:80/tcp');
    expect(formatPortMapping({ hostPort: 27015, hostPortEnd: 27030, containerPort: 27015, protocol: 'udp' })).toBe('27015-27030:27015-27030/udp');
    expect(formatPortMapping({ hostIp: '203.0.113.7', hostPort: 53, containerPort: 5353, protocol: 'udp' })).toBe('203.0.113.7:53:5353/udp');
    expect(formatPortMapping({ hostIp: '2001:db8::7', hostPort: 53, containerPort: 53, protocol: 'udp' })).toBe('[2001:db8::7]:53:53/udp');
  });
});

describe('parsePortMapping', () => {
  it('parses every accepted form', () => {
    expect(parsePortMapping('8080:80')).toEqual({ hostIp: null, hostPort: 8080, hostPortEnd: null, containerPort: 80, protocol: 'tcp' });
    expect(parsePortMapping(' 53/UDP ')).toEqual({ hostIp: null, hostPort: 53, hostPortEnd: null, containerPort: 53, protocol: 'udp' });
    expect(parsePortMapping('27015-27030:27015/udp')).toMatchObject({ hostPortEnd: 27030, containerPort: 27015 });
    expect(parsePortMapping('10-20:30-40')).toMatchObject({ hostPort: 10, hostPortEnd: 20, containerPort: 30 });
    expect(parsePortMapping('5000-5000:6000')).toMatchObject({ hostPortEnd: null });
    expect(parsePortMapping('80:80-80')).toMatchObject({ hostPort: 80, hostPortEnd: null, containerPort: 80 });
    expect(parsePortMapping('203.0.113.7:53/udp')).toMatchObject({ hostIp: '203.0.113.7', hostPort: 53 });
    expect(parsePortMapping('[2001:db8::7]:8080:80')).toMatchObject({ hostIp: '2001:db8::7', containerPort: 80 });
    expect(parsePortMapping('5432@10.0.0.0/8, 203.0.113.4')).toMatchObject({ protocol: 'tcp', allowFrom: ['10.0.0.0/8', '203.0.113.4'] });
  });

  it.each([
    ['a@b@c', /more than one @/],
    ['5432@ , ', /list the addresses after @/],
    ['abc', /not a port mapping/],
    ['1.2.3.453', /not a port mapping/],
    ['0.0.0.0:80', /not an address a port can be bound to/],
    ['[::]:80', /not an address a port can be bound to/],
    ['70000:80', /1 to 65535/],
    ['0:80', /1 to 65535/],
    ['30-20:30', /ends before it starts/],
    ['10-20:30-35', /as long as the host range/],
    ['80:80-81', /as long as the host range/],
  ])('refuses %s', (text, message) => {
    expect(parsePortMapping(text)).toMatch(message);
  });
});

describe('the portMappings field', () => {
  it('runs the list checks', () => {
    expect(portMappings.safeParse([{ hostPort: 53, containerPort: 53, protocol: 'udp' }]).success).toBe(true);
    const twice = portMappings.safeParse([{ hostPort: 53, containerPort: 53 }, { hostPort: 53, containerPort: 53 }]);
    expect(twice.success).toBe(false);
    expect(twice.error?.issues[0]?.message).toMatch(/overlaps/);
  });

  it('healthCheckMode preserves legacy modes and admits explicit HTTP/TCP readiness', () => {
    expect(healthCheckMode.parse('running')).toBe('running');
    expect(healthCheckMode.parse('tcp')).toBe('tcp');
    expect(healthCheckMode.parse('http-strict')).toBe('http-strict');
    expect(healthCheckMode.parse('http')).toBe('http');
    expect(healthCheckMode.safeParse('smtp').success).toBe(false);
  });
});

describe('redirectRegexProblem', () => {
  it('refuses what Go RE2 cannot run, and an invalid regex', () => {
    expect(redirectRegexProblem('^https://a/(.*)')).toBeNull();
    expect(redirectRegexProblem('^https://a/(?!keep)')).toMatch(/lookahead/);
    expect(redirectRegexProblem('(?<=a)b')).toMatch(/lookahead/);
    expect(redirectRegexProblem('(a)\\1')).toMatch(/backreferences/);
    expect(redirectRegexProblem('[a-')).toMatch(/not a valid regular expression/);
  });

  it('refuses what JavaScript accepts and Go RE2, which Traefik compiles with, refuses', () => {
    // Escapes JavaScript treats as identity escapes or its own; RE2 knows none of them.
    for (const re of ['\\u0041', '\\cA', '\\e', '\\G', '\\R', '\\y', '\\Z', '\\k<n>', '(?<n>x)\\k<n>']) {
      expect(redirectRegexProblem(re)).toMatch(/not an escape Go RE2 knows/);
      expect(redirectRule.safeParse({ regex: re, replacement: 'https://b/' }).success).toBe(false);
    }
    // \x needs its two hex digits, or {hex}.
    expect(redirectRegexProblem('\\x')).toMatch(/two hex digits/);
    expect(redirectRegexProblem('\\x4')).toMatch(/two hex digits/);
    expect(redirectRegexProblem('\\x{41}')).toBeNull();
    // RE2's repeat limit is 1000, on either bound.
    expect(redirectRegexProblem('a{1001}')).toMatch(/above Go RE2's limit/);
    expect(redirectRegexProblem('a{1002,}')).toMatch(/above Go RE2's limit/);
    expect(redirectRegexProblem('a{0,1002}')).toMatch(/above Go RE2's limit/);
    expect(redirectRegexProblem('a{2,}')).toBeNull();
    expect(redirectRegexProblem('a{3,7}')).toBeNull();
    // Only the POSIX classes RE2 knows, negated ones included.
    expect(redirectRegexProblem('[[:foo:]]')).toMatch(/not a POSIX class/);
    expect(redirectRegexProblem('[[:^alpha:]]')).toBeNull();
    // A Unicode class RE2 has no name for; one it has.
    expect(redirectRegexProblem('\\p{Foo}')).toMatch(/not a Unicode class/);
    expect(redirectRegexProblem('\\p{L}')).toBeNull();
    // An escaped backslash before a literal is not an escape.
    expect(redirectRegexProblem('\\\\u0041')).toBeNull();
  });

  it('agrees with Go regexp.Compile (measured with Go 1.27; a rule refused by mistake would silently stop redirecting)', () => {
    const accepted = [
      '\\p{Greek}', '\\p{^Greek}', '\\p{^L}', '\\P{Lu}', '\\pL', '\\p{Any}', '\\p{Old_Italic}', '\\p{Thai}', '\\p{L}\\-x', '\\p{L}{2}',
      '\\x{2014}', '\\x41', 'a{1000}', 'a{,1001}', '[{1001}]', 'x\\{1001}', '[[:word:]]', '\\-', '\\_', '\\/', '\\A', '\\z', '(?<n>x)',
      '^https?://a\\.b/(.*)$',
    ];
    for (const re of accepted) expect([re, redirectRegexProblem(re)]).toEqual([re, null]);
    const refused = [
      '\\pX', '\\p', '\\p{Lu', '\\p{Foo}', '\\p{Grek}', '\\p{Alphabetic}', '\\C', '[\\b]', '[a[:foo:]]', '[[:alpha:][:foo:]]', '\\\\\\u0041',
      '\\x{41}{1001}',
    ];
    for (const re of refused) expect([re, redirectRegexProblem(re)]).toEqual([re, expect.any(String)]);
  });

  it('the rule schema reports the problem on the regex', () => {
    expect(redirectRule.safeParse({ regex: '^a$', replacement: 'https://b/' }).data).toEqual({ regex: '^a$', replacement: 'https://b/', permanent: false });
    const bad = redirectRule.safeParse({ regex: '(?!x)', replacement: 'https://b/' });
    expect(bad.error?.issues[0]?.path).toEqual(['regex']);
  });
});
