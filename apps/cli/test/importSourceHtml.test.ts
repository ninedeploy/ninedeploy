import { expect, it } from 'vitest';
import { coolifySource, dokploySource, SourceError } from '../src/lib/importers/sources.js';
it.each([coolifySource, dokploySource])('rejects a successful HTML login page in place of API data', async (make) => {
  const get = make('http://fixture.invalid', 'test', (async () => new Response('<html><body>Sign in</body></html>')) as typeof fetch);
  await expect(get('/api/project.all')).rejects.toBeInstanceOf(SourceError);
});
it('preserves a plain-text version answer', async () => {
  const get = dokploySource('http://fixture.invalid', 'test', (async () => new Response('v0.31.0')) as typeof fetch);
  expect(await get('/api/settings.getDokployVersion')).toBe('v0.31.0');
});
