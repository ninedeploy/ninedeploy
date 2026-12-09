/**
 * The preview's paths under the rules of a Linux machine, read here on any
 * platform: `node:path`'s default is replaced by its posix side for this file.
 *
 * Why (December 10, 2026): `path.isAbsolute` follows the platform it runs on.
 * A drive's path (`C:\certs\key.pem`) is absolute on Windows and is not on
 * Linux, so the outlook took it for a file beside the Compose file there: the
 * hosted unit job of `cd2c75c0` failed on one test that is green on a Windows
 * panel's machine. This file is the same test under Linux's rules, and it
 * failed the same way before the fix.
 */
import path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof path>();
  return { ...actual, default: actual.posix };
});

it('reads a drive\'s path as absolute under Linux\'s path rules too, as the hosted runner does', async () => {
  // The premise of the file: on this side a drive's path is not absolute.
  expect(path.isAbsolute('C:\\certs\\key.pem')).toBe(false);
  expect(path.isAbsolute('/etc/stack/cert.pem')).toBe(true);
  const { composeBesideFileReasons, composeReleaseOutlook } = await import('../../src/lib/composeRelease.js');
  const outlook = composeReleaseOutlook({
    services: {
      web: { image: 'nginx:alpine', volumes: ['data:/data'], environment: { KEY: 'value' }, secrets: ['cert', 'cert:again', { source: 'key', target: '/keys/key' }], configs: [{ source: 'nginx', target: '/etc/nginx/nginx.conf' }] },
      worker: { image: 'busybox', secrets: ['cert'] },
    },
    secrets: { cert: { file: '/etc/stack/cert.pem' }, key: { file: 'C:\\certs\\key.pem' } },
    configs: { nginx: { file: '/etc/stack/nginx.conf' } },
  });
  // From a drive's root, in either separator, the file is carried: nothing keeps the record.
  expect(outlook).toEqual({ recordable: true, blockers: [], dependsOn: [], carries: 3 });
  const stack = (file: string) => ({ services: { web: { image: 'nginx:alpine', secrets: ['cert'] } }, secrets: { cert: { file } } });
  expect(composeBesideFileReasons(stack('C:\\certs\\cert.pem'))).toEqual([]);
  expect(composeBesideFileReasons(stack('C:/certs/cert.pem'))).toEqual([]);
  expect(composeBesideFileReasons(stack('/etc/stack/cert.pem'))).toEqual([]);
  // A drive without its root is a path beside the Compose file, on every platform alike.
  expect(composeBesideFileReasons(stack('C:certs\\cert.pem'))).toHaveLength(1);
  expect(composeBesideFileReasons(stack('./cert.pem'))).toHaveLength(1);
});
