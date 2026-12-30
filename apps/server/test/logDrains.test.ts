import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { describe, expect, it, vi } from 'vitest';
import { createDb, logDrains } from '@ninedeploy/db';
import { logDrainRoutes } from '../src/modules/logDrains.js';
import { encrypt } from '../src/lib/crypto.js';
import { asUser, buildTestApp, createFakeDb, drainRow } from './helpers.js';

describe('log drains API', () => {
  const fakeDrain = {
    id: 1,
    name: 'Datadog Prod',
    type: 'datadog',
    url: 'https://http-intake.logs.datadoghq.com',
    apiKeyEncrypted: encrypt('test-secret-key'),
    serviceId: null,
    enabled: true,
    format: 'json',
    headersJson: JSON.stringify({ 'X-Env': 'prod' }),
    createdAt: new Date('2026-08-18T10:00:00Z'),
    updatedAt: new Date('2026-08-18T10:00:00Z'),
  };

  const fakeDrainPlain = {
    id: 2,
    name: 'Syslog Drain',
    type: 'syslog',
    url: 'syslog://syslog.internal:514',
    apiKeyEncrypted: null,
    serviceId: 4,
    enabled: false,
    format: 'rfc5424',
    headersJson: null,
    createdAt: new Date('2026-08-18T10:00:00Z'),
    updatedAt: new Date('2026-08-18T10:00:00Z'),
  };

  it('lists all log drains and supports serviceId filtering', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrain, fakeDrainPlain],
          services: [],
        },
      }),
    });
    await app.register(logDrainRoutes);

    const res = await app.inject({ method: 'GET', url: '/', headers: asUser() });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: 1,
      name: 'Datadog Prod',
      type: 'datadog',
      hasApiKey: true,
      headers: { 'X-Env': 'prod' },
    });
    expect(list[1]).toMatchObject({
      id: 2,
      name: 'Syslog Drain',
      hasApiKey: false,
      enabled: false,
    });

    // Filter by serviceId
    const resFiltered = await app.inject({ method: 'GET', url: '/?serviceId=4', headers: asUser() });
    expect(resFiltered.statusCode).toBe(200);
  });

  it('gets a single log drain by id or returns 404', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrainPlain],
          services: [],
        },
      }),
    });
    await app.register(logDrainRoutes);

    const res = await app.inject({ method: 'GET', url: '/2', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Syslog Drain');
    expect(res.json().hasApiKey).toBe(false);

    const fullApp = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrain],
          services: [],
        },
      }),
    });
    await fullApp.register(logDrainRoutes);
    const resFull = await fullApp.inject({ method: 'GET', url: '/1', headers: asUser() });
    expect(resFull.statusCode).toBe(200);
    expect(resFull.json().headers).toEqual({ 'X-Env': 'prod' });
    expect(resFull.json().hasApiKey).toBe(true);

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(logDrainRoutes);
    const res404 = await emptyApp.inject({ method: 'GET', url: '/999', headers: asUser() });
    expect(res404.statusCode).toBe(404);
  });

  it('creates a log drain with validation and encryption', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: { services: [{ id: 10 }] },
        insert: {
          log_drains: [
            drainRow({
              name: 'Loki Drain',
              type: 'loki',
              apiKeyEncrypted: 'v1:encrypted',
              serviceId: 10,
              format: 'raw',
              headersJson: JSON.stringify({ 'X-Loki-Tenant': 'team-a' }),
            }),
          ],
        },
      }),
    });
    await app.register(logDrainRoutes);

    const res = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: {
        name: 'Loki Drain',
        type: 'loki',
        url: 'https://loki.example.com',
        apiKey: ['loki', 'auth', 'token'].join('-'),
        serviceId: 10,
        format: 'raw',
        headers: { 'X-Loki-Tenant': 'team-a' },
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      name: 'Loki Drain',
      type: 'loki',
      hasApiKey: true,
      serviceId: 10,
      format: 'raw',
      headers: { 'X-Loki-Tenant': 'team-a' },
    });

    // Create without apiKey and without serviceId
    const plainApp = await buildTestApp({
      db: createFakeDb({
        insert: {
          log_drains: [
            drainRow({
              name: 'Plain Drain',
              type: 'http',
              apiKeyEncrypted: null,
              serviceId: null,
              format: 'json',
              headersJson: null,
            }),
          ],
        },
      }),
    });
    await plainApp.register(logDrainRoutes);

    const resPlain = await plainApp.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: {
        name: 'Plain Drain',
        type: 'http',
        url: 'https://httpbin.org/post',
      },
    });
    expect(resPlain.statusCode).toBe(201);
    expect(resPlain.json().hasApiKey).toBe(false);

    // Invalid payload
    const resInvalid = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: '' },
    });
    expect(resInvalid.statusCode).toBe(422);
  });

  it('G3.4: accepts the new targets and refuses a URL that does not name what they need', async () => {
    const app = await buildTestApp({ db: createFakeDb({ insert: { log_drains: [drainRow({ name: 'CW', type: 'cloudwatch' })] } }) });
    await app.register(logDrainRoutes);
    const post = (type: string, url: string) => app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { name: 'x', type, url } });
    const bad = await post('cloudwatch', 'https://logs.eu-west-1.amazonaws.com/?group=g');
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toMatch(/group=<log group>&stream=<log stream>/);
    expect((await post('elasticsearch', 'https://es.example.com:9200/')).statusCode).toBe(422);
    expect((await post('cloudwatch', 'https://logs.eu-west-1.amazonaws.com/?group=g&stream=s')).statusCode).toBe(201);
    expect((await post('unknown', 'https://x.example.com/')).statusCode).toBe(422);
    await app.close();
  });

  it('updates an existing log drain with all optional fields', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrain],
          services: [{ id: 3 }],
        },
        update: {
          log_drains: [{ ...fakeDrain, name: 'Renamed Drain', enabled: false }],
        },
      }),
    });
    await app.register(logDrainRoutes);

    const res = await app.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser(),
      payload: {
        name: 'Renamed Drain',
        type: 'vector',
        url: 'https://vector.example.com',
        serviceId: 3,
        enabled: false,
        format: 'json',
        headers: { 'X-New': 'val' },
        apiKey: 'new-key',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Renamed Drain');

    // Patch on plain drain with serviceId: null and apiKey: ''
    const plainApp = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrainPlain],
        },
        update: {
          log_drains: [{ ...fakeDrainPlain, name: 'Plain Drain Updated', serviceId: null, headersJson: null, apiKeyEncrypted: null }],
        },
      }),
    });
    await plainApp.register(logDrainRoutes);

    const resPlainPatch = await plainApp.inject({
      method: 'PATCH',
      url: '/2',
      headers: asUser(),
      payload: {
        serviceId: null,
        apiKey: '',
      },
    });
    expect(resPlainPatch.statusCode).toBe(200);
    expect(resPlainPatch.json().hasApiKey).toBe(false);
    expect(resPlainPatch.json().headers).toBeUndefined();

    // Patch with only name (all optional fields omitted)
    const resOnlyName = await app.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser(),
      payload: { name: 'Only Name' },
    });
    expect(resOnlyName.statusCode).toBe(200);

    // Update 404
    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(logDrainRoutes);
    const res404 = await emptyApp.inject({
      method: 'PATCH',
      url: '/999',
      headers: asUser(),
      payload: { name: 'New' },
    });
    expect(res404.statusCode).toBe(404);

    // Invalid update
    const resInvalid = await app.inject({
      method: 'PATCH',
      url: '/1',
      headers: asUser(),
      payload: { type: 'invalid-type' },
    });
    expect(resInvalid.statusCode).toBe(422);
  });

  it('deletes a log drain or returns 404', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrain],
        },
      }),
    });
    await app.register(logDrainRoutes);

    const res = await app.inject({ method: 'DELETE', url: '/1', headers: asUser() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const emptyApp = await buildTestApp({ db: createFakeDb() });
    await emptyApp.register(logDrainRoutes);
    const res404 = await emptyApp.inject({ method: 'DELETE', url: '/999', headers: asUser() });
    expect(res404.statusCode).toBe(404);
  });

  it('tests connection to log drain destination with and without api key', async () => {
    const app = await buildTestApp({
      db: createFakeDb({
        select: {
          log_drains: [fakeDrain, fakeDrainPlain],
        },
      }),
    });
    await app.register(logDrainRoutes);

    // Mock fetch for probe (success)
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 } as never);

    try {
      const res = await app.inject({ method: 'POST', url: '/1/test', headers: asUser() });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);

      const plainApp = await buildTestApp({
        db: createFakeDb({
          select: {
            log_drains: [fakeDrainPlain],
          },
        }),
      });
      await plainApp.register(logDrainRoutes);
      const resPlain = await plainApp.inject({ method: 'POST', url: '/2/test', headers: asUser() });
      expect(resPlain.statusCode).toBe(200);

      // Probe failure
      globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 } as never);
      const resFail = await app.inject({ method: 'POST', url: '/1/test', headers: asUser() });
      expect(resFail.statusCode).toBe(200);
      expect(resFail.json().ok).toBe(false);

      const emptyApp = await buildTestApp({ db: createFakeDb() });
      await emptyApp.register(logDrainRoutes);
      const res404 = await emptyApp.inject({ method: 'POST', url: '/999/test', headers: asUser() });
      expect(res404.statusCode).toBe(404);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('F600: refuses a serviceId that names no service (404, nothing written)', async () => {
    const db = createFakeDb({ select: { log_drains: [fakeDrain], services: [] } });
    const insert = vi.spyOn(db, 'insert');
    const update = vi.spyOn(db, 'update');
    const app = await buildTestApp({ db });
    await app.register(logDrainRoutes);

    const created = await app.inject({
      method: 'POST',
      url: '/',
      headers: asUser(),
      payload: { name: 'Dangling', type: 'http', url: 'https://logs.example.com/in', serviceId: 999 },
    });
    expect(created.statusCode).toBe(404);
    expect(created.json().error.message).toBe('Service not found');

    const patched = await app.inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { serviceId: 999 } });
    expect(patched.statusCode).toBe(404);
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('F601: refuses drain URLs the http(s)-only transport can never deliver to', async () => {
    const db = createFakeDb({ select: { log_drains: [fakeDrain] } });
    const insert = vi.spyOn(db, 'insert');
    const update = vi.spyOn(db, 'update');
    const app = await buildTestApp({ db });
    await app.register(logDrainRoutes);

    for (const url of ['syslog://logs.example.com:514', 'logs.example.com/in', 'file:///etc/passwd']) {
      const res = await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { name: 'x', type: 'syslog', url } });
      expect(res.statusCode, url).toBe(422);
    }
    const patched = await app.inject({ method: 'PATCH', url: '/1', headers: asUser(), payload: { url: 'udp://logs.example.com:514' } });
    expect(patched.statusCode).toBe(422);
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('requires admin permissions', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(logDrainRoutes);

    const res = await app.inject({ method: 'GET', url: '/', headers: asUser({ isOperator: false }) });
    expect(res.statusCode).toBe(403);
  });

  it('F2301: rejects malformed ids and serviceId instead of coercing with parseInt', async () => {
    const db = createFakeDb({ select: { log_drains: [fakeDrain] } });
    const del = vi.spyOn(db, 'delete');
    const app = await buildTestApp({ db });
    await app.register(logDrainRoutes);

    for (const bad of ['abc', '1abc', '0', '-1']) {
      expect((await app.inject({ method: 'GET', url: `/?serviceId=${encodeURIComponent(bad)}`, headers: asUser() })).statusCode, `GET ?serviceId=${bad}`).toBe(400);
      expect((await app.inject({ method: 'GET', url: `/${encodeURIComponent(bad)}`, headers: asUser() })).statusCode, `GET /${bad}`).toBe(400);
      expect((await app.inject({ method: 'PATCH', url: `/${encodeURIComponent(bad)}`, headers: asUser(), payload: { name: 'x' } })).statusCode, `PATCH /${bad}`).toBe(400);
      expect((await app.inject({ method: 'DELETE', url: `/${encodeURIComponent(bad)}`, headers: asUser() })).statusCode, `DELETE /${bad}`).toBe(400);
      expect((await app.inject({ method: 'POST', url: `/${encodeURIComponent(bad)}/test`, headers: asUser() })).statusCode, `POST /${bad}/test`).toBe(400);
    }
    expect(del).not.toHaveBeenCalled();
  });

  it('F2304: PATCH /:id with an empty body returns 200 on real SQLite instead of No values to set', async () => {
    const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
    const { db } = createDb({ url: ':memory:' });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [drain] = await db
      .insert(logDrains)
      .values({ name: 'ops-drain', type: 'http', url: 'https://logs.example.com/in', enabled: true, format: 'json' })
      .returning();
    const app = await buildTestApp({ db });
    await app.register(logDrainRoutes);
    const res = await app.inject({ method: 'PATCH', url: `/${drain!.id}`, headers: asUser(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: drain!.id, enabled: true });
    await app.close();
  });
});
