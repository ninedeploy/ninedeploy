/**
 * End-to-end smoke for the deploy-queue surface.
 *
 * Exercises the full path the operator sees in production:
 *   SDK client → HTTP request → Fastify route → DB → response → SDK
 *
 * The Fastify `app.inject()` API runs the registered routes against a
 * synthetic request without binding a port; we point the SDK at it by
 * passing a custom `fetch` to `createClient`. This catches contract
 * drift between the SDK shape (typed `QueueResponse` etc.) and the
 * server's response shape — a unit test on either side alone would
 * not surface a missing field or a renamed key.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createClient } from '@ninedeploy/sdk';
import { deployments, services, users } from '@ninedeploy/db';
import { queueResponse } from '@ninedeploy/schemas';
import { deployAbortSignal, runInDeployScope } from '../src/lib/deployAbort.js';
import { deploysRoutes } from '../src/modules/deploys.js';
import { asUser, buildTestApp, createFakeDb, depRow, svcRow } from './helpers.js';
import { closeMigratedDb, migratedDb } from './lib/githubAppKit.js';

const authMocks = vi.hoisted(() => ({
  resolveUser: vi.fn(async () => ({ id: 1, isOperator: true as const })),
}));
vi.mock('../src/lib/auth.js', () => authMocks);

/** Build a `fetch` that delegates to a Fastify app's `inject()`. */
function makeInProcessFetch(app: Awaited<ReturnType<typeof buildTestApp>>) {
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    // The SDK hits absolute URLs like `http://x/v1/services/queue`; the
    // app.inject() helper only needs the path + headers. Strip the
    // synthetic origin before forwarding.
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) {
      if (typeof v === 'string') headers[k] = v;
    }
    // The SDK attaches `Authorization: Bearer <token>`; the in-process
    // test app reads `x-test-user` + `x-test-role` instead. Translate
    // the standard header into the test header so the SDK and the
    // fake auth resolver agree on a stable contract.
    const auth = headers['Authorization'] ?? headers['authorization'];
    if (auth?.startsWith('Bearer ')) {
      headers['x-test-user'] = auth.slice('Bearer '.length);
      headers['x-test-role'] = 'admin';
      delete headers['Authorization'];
      delete headers['authorization'];
    }
    const res = await app.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: path,
      headers,
      // inject() takes a raw string body — the SDK already JSON.stringifies
      // its payloads.
      payload: typeof init?.body === 'string' ? init.body : undefined,
    });
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      text: async () => res.body,
    } as unknown as Response;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SDK ↔ server queue end-to-end', () => {
  it('lists every in-flight deploy through the real route via the real SDK', async () => {
    const db = await migratedDb();
    await db.insert(services).values([{ id: 7, name: 'api', slug: 'api' }, { id: 8, name: 'web', slug: 'web' }]);
    await db.insert(deployments).values([
      { id: 1, serviceId: 7, status: 'building' },
      { id: 2, serviceId: 7, status: 'queued' },
      { id: 3, serviceId: 8, status: 'queued' },
      { id: 4, serviceId: 8, status: 'awaiting_ci' },
    ]);
    const app = await buildTestApp({ db });
    try {
      await app.register(deploysRoutes, { prefix: '/v1/services' });
      const client = createClient({
        baseUrl: 'http://in-process',
        getToken: () => '1',
        fetch: makeInProcessFetch(app),
      });
      const queue = await client.deploys.queue();
      expect(queue.count).toBe(4);
      expect(queue.byStatus).toEqual({ building: 1, queued: 2, deploying: 0, awaiting_ci: 1 });
      expect(queue.items).toHaveLength(4);
      expect(queue.items.find((item) => item.id === 4)).toMatchObject({ status: 'awaiting_ci', serviceName: 'web' });
      expect(queueResponse.safeParse(queue).success).toBe(true);
      // Older SDKs do not send includeCi, so they keep their original enum
      // and exact counter shape even when the instance has a CI-waiting row.
      const legacy = await app.inject({ method: 'GET', url: '/v1/services/queue', headers: asUser() });
      expect(legacy.json()).toMatchObject({ count: 3, byStatus: { building: 1, queued: 2, deploying: 0 } });
      expect(legacy.json().byStatus).not.toHaveProperty('awaiting_ci');
      const item = queue.items[0]!;
      expect(item).toMatchObject({
        id: expect.any(Number),
        serviceId: expect.any(Number),
        serviceName: expect.any(String),
        status: expect.stringMatching(/^(queued|building|deploying)$/),
        createdAt: expect.any(String),
      });
      expect(['api', 'web']).toContain(item.serviceName);
    } finally {
      await app.close();
      closeMigratedDb(db);
    }
  });

  it('round-trips a typed success and a typed error on the same client', async () => {
    // One client, two operations. The success path proves the SDK
    // typed response matches the route JSON. The error path flips
    // the fake DB into "deploy removed" mode and proves the SDK
    // surfaces the server's 404 as a typed NineDeployError — same
    // shape a real consumer would see in production.
    const queue = [depRow({ id: 9, serviceId: 21, status: 'queued' })];
    let removed = false;
    const db = createFakeDb({
      findFirst: {
        services: () => svcRow({ id: 21 }),
        deployments: () => (removed ? undefined : queue[0]),
      },
      findMany: { deployments: queue },
    });
    const app = await buildTestApp({ db });
    await app.register(deploysRoutes, { prefix: '/v1/services' });

    const client = createClient({
      baseUrl: 'http://in-process',
      getToken: () => 'valid',
      fetch: makeInProcessFetch(app),
    });

    // Success: typed shape from server → typed shape to caller.
    const ok = await client.deploys.cancel(21, 9);
    expect(ok).toEqual({ ok: true, status: 'cancelled' });

    // Error: server 404 → typed SDK error with matching status.
    removed = true;
    await expect(client.deploys.remove(21, 9)).rejects.toMatchObject({
      status: 404,
    });

    await app.close();
  });

  it('acts on the exact pre-cancel status across queued->building and building->deploying races (F2289)', async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const db = await migratedDb();
    await db.insert(users).values({ id: 1, email: 'op@example.com', passwordHash: 'x', isInstanceOperator: true });
    await db.insert(services).values({ id: 1, name: 'web', slug: 'web', type: 'docker', image: 'nginx', branch: 'main', ownerUserId: 1 } as never);
    await db.insert(deployments).values([
      { id: 11, serviceId: 1, status: 'queued', trigger: 'user' },
      { id: 12, serviceId: 1, status: 'building', trigger: 'user' },
    ]);

    const origFindFirst = db.query.deployments.findFirst.bind(db.query.deployments);
    let onFirstRead: ((row: { id: number; status: string }) => Promise<void>) | null = null;
    (db.query.deployments as { findFirst: typeof origFindFirst }).findFirst = (async (...args: Parameters<typeof origFindFirst>) => {
      const row = await origFindFirst(...args);
      const hook = onFirstRead;
      if (hook && row) {
        onFirstRead = null;
        await hook(row as { id: number; status: string });
      }
      return row;
    }) as typeof origFindFirst;

    const app = await buildTestApp({ db });
    await app.register(deploysRoutes, { prefix: '/v1/services' });
    try {
      // queued -> building between read and update must still abort the active build scope.
      const r1Done = deferred();
      let r1Run: Promise<void> | null = null;
      let r1Sig: AbortSignal | undefined;
      onFirstRead = async (row) => {
        if (row.id !== 11 || row.status !== 'queued') return;
        const started = deferred();
        r1Run = runInDeployScope(11, async () => {
          r1Sig = deployAbortSignal();
          started.resolve();
          await r1Done.promise;
        });
        await started.promise;
        await db.update(deployments).set({ status: 'building' }).where(eq(deployments.id, 11));
      };
      const c1 = await app.inject({ method: 'POST', url: '/v1/services/1/deploys/11/cancel', headers: asUser() });
      r1Done.resolve();
      await r1Run;
      expect(c1.statusCode).toBe(200);
      expect(r1Sig?.aborted).toBe(true);

      // building -> deploying between read and update must NOT abort routing finalize.
      const r2Done = deferred();
      const r2Started = deferred();
      let r2Sig: AbortSignal | undefined;
      const r2Run = runInDeployScope(12, async () => {
        r2Sig = deployAbortSignal();
        r2Started.resolve();
        await r2Done.promise;
      });
      await r2Started.promise;
      onFirstRead = async (row) => {
        if (row.id !== 12 || row.status !== 'building') return;
        await db.update(deployments).set({ status: 'deploying' }).where(eq(deployments.id, 12));
      };
      const c2 = await app.inject({ method: 'POST', url: '/v1/services/1/deploys/12/cancel', headers: asUser() });
      r2Done.resolve();
      await r2Run;
      expect(c2.statusCode).toBe(200);
      expect(r2Sig?.aborted).toBe(false);
    } finally {
      await app.close();
      closeMigratedDb(db);
    }
  });
});
