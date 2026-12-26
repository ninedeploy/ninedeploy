import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb, runMigrations, services, users, volumeImports } from '@ninedeploy/db';
import { asUser, buildTestApp } from '../helpers.js';

vi.stubEnv('NINEDEPLOY_MASTER_KEY', 'a'.repeat(64));

const hooks = vi.hoisted(() => ({
  onWrite: null as null | (() => Promise<void>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args);
      if (args[1] === 'r+') {
        const origWrite = fh.write.bind(fh);
        (fh as { write: typeof origWrite }).write = (async (...parts: Parameters<typeof origWrite>) => {
          const res = await origWrite(...parts);
          const fn = hooks.onWrite;
          if (fn) {
            hooks.onWrite = null;
            await fn();
          }
          return res;
        }) as typeof origWrite;
      }
      return fh;
    },
  };
});

const { volumeImportRoutes } = await import('../../src/modules/volumeImports.js');
const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url));

function makeTarGz(): Buffer {
  const b = Buffer.alloc(1024);
  b.write('a.txt', 0);
  b.write('ustar', 257);
  return gzipSync(b);
}

describe('volume import chunk cancel race', () => {
  it('returns 409 instead of 200 when the import is cancelled mid-write (F2297)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'nd-vol-imp-race-'));
    const { db } = createDb({ url: ':memory:' });
    await runMigrations(db, MIGRATIONS);

    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
    const [svc] = await db.insert(services).values({
      id: 1,
      name: 'shop',
      slug: 'shop',
      type: 'docker',
      image: 'nginx:1',
      volumeMount: '/data',
      ownerUserId: 1,
    } as never).returning();

    const payload = makeTarGz();
    const sha = createHash('sha256').update(payload).digest('hex');

    const app = await buildTestApp({ db, rawBody: true });
    await app.register(volumeImportRoutes, {
      prefix: '/services',
      chunkSize: payload.length,
      stagingDir: root,
      maxBytes: 100_000,
      runJob: async () => undefined,
      isRunning: async () => false,
    });

    try {
      const created = await app.inject({
        method: 'POST',
        url: `/services/${svc!.id}/volume-imports`,
        headers: asUser(1),
        payload: { sizeBytes: payload.length, sha256: sha },
      });
      const impId = created.json().id as number;
      hooks.onWrite = async () => {
        const del = await app.inject({ method: 'DELETE', url: `/services/${svc!.id}/volume-imports/${impId}`, headers: asUser(1) });
        expect(del.statusCode).toBe(200);
      };
      const res = await app.inject({
        method: 'PUT',
        url: `/services/${svc!.id}/volume-imports/${impId}/chunks/0`,
        headers: { ...asUser(1), 'content-type': 'application/octet-stream' },
        payload,
      });
      expect(res.statusCode).toBe(409);
      expect((await db.query.volumeImports.findFirst({ where: eq(volumeImports.id, impId) }))?.status).toBe('cancelled');
    } finally {
      hooks.onWrite = null;
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
