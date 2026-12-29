import { describe, expect, it } from 'vitest';
import { networkReason } from '../../src/lib/errors.js';
import { providerErrorText, redactSecrets } from '../../src/lib/redactSecret.js';
import { describeError } from '../../src/lib/updateCheck.js';

const parseError = (() => {
  try {
    return JSON.parse('<html>') as never;
  } catch (err) {
    return err;
  }
})();
const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');

describe('the reason an outside service could not be used', () => {
  it('is in plain words for a timeout and for a page in place of JSON', () => {
    for (const say of [networkReason, describeError, (e: unknown) => providerErrorText(e, 'tok_12345'), (e: unknown) => redactSecrets(e, ['tok_12345'])]) {
      expect(say(timeout)).toBe('no answer in time');
      expect(say(parseError)).toMatch(/^the answer was not JSON/);
    }
  });

  it('keeps the words of the system, one for each address', () => {
    expect(networkReason(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.1:443') }))).toBe('connect ECONNREFUSED 10.0.0.1:443');
    const both = new AggregateError([new Error('connect ETIMEDOUT 1.2.3.4:443'), new Error('connect ENETUNREACH ::1:443')], '');
    expect(networkReason(new TypeError('fetch failed', { cause: both }))).toBe('connect ETIMEDOUT 1.2.3.4:443, connect ENETUNREACH ::1:443');
    expect(networkReason(new SyntaxError('Invalid regular expression'))).toBe('Invalid regular expression');
    expect(networkReason('odd')).toBe('odd');
  });

  it('takes a token out of the reason under the error too', () => {
    const err = new TypeError('fetch failed', { cause: new Error('invalid header value: Bearer tok_12345') });
    expect(providerErrorText(err, 'tok_12345')).toBe('invalid header value: Bearer [redacted]');
  });
});
