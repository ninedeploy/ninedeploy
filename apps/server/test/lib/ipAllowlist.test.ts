import { describe, expect, it } from 'vitest';
import { domainAllowlistForStorage, normaliseAllowlistText } from '../../src/lib/ipAllowlist.js';

// A domain's allow-list reaches Traefik's ipAllowList word for word: an entry its
// checker (net.ParseIP, else net.ParseCIDR — pkg/ip/checker.go) refuses fails the
// middleware, and the router is not served. So nothing is "cleaned" here; a bad entry
// is refused and named, as a hostname and a redirect rule are.
describe('a domain allow-list in text form', () => {
  it('stores every entry canonical (a bare address as its one-address range), in order, without duplicates', () => {
    expect(normaliseAllowlistText('1.2.3.4/24, 10.0.0.0/8, 10.0.0.0/8')).toBe('1.2.3.0/24, 10.0.0.0/8');
    expect(normaliseAllowlistText('2001:DB8::/32\n192.0.2.1, , ::1')).toBe('2001:db8::/32, 192.0.2.1/32, ::1/128');
    expect(normaliseAllowlistText('')).toBe('');
    // Older rows hold a JSON array; the panel sends it back as it is.
    expect(normaliseAllowlistText('["10.0.0.0/8","1.2.3.4"]')).toBe('10.0.0.0/8, 1.2.3.4/32');
  });

  it('keeps null and an empty list as no list', () => {
    expect(domainAllowlistForStorage(null)).toBeNull();
    expect(domainAllowlistForStorage(undefined)).toBeNull();
    expect(domainAllowlistForStorage('')).toBe('');
    expect(domainAllowlistForStorage(' , ')).toBe('');
    expect(domainAllowlistForStorage('10.0.0.0/8')).toBe('10.0.0.0/8');
  });

  it.each([
    ['10.0.0.0/33', 'has a prefix longer than /32'],
    ['10.0.0.0/', 'has an invalid prefix length'],
    ['0.0.0.0/0', 'allows every address'],
    ['10.0.0.O/8', 'is not an IP address or CIDR range'],
    ['fe80::1%eth0', 'is not an IP address or CIDR range'],
  ])('refuses %s and names it', (entry, why) => {
    const refusal = (): { statusCode: number; code: string; message: string } => {
      try {
        domainAllowlistForStorage(`10.0.0.0/8, ${entry}`);
      } catch (err) {
        return err as { statusCode: number; code: string; message: string };
      }
      throw new Error('the list was stored');
    };
    expect(refusal()).toMatchObject({ statusCode: 400, code: 'invalid_allowlist' });
    expect(refusal().message).toContain(entry);
    expect(refusal().message).toContain(why);
  });
});
