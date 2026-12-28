import { mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../src/lib/errors.js';

const infra = vi.hoisted(() => ({
  worker: vi.fn(async () => undefined),
  traefik: vi.fn(async () => undefined),
  collector: vi.fn(async () => undefined),
  backups: vi.fn(async () => undefined),
}));

// Background infra plugins would start real timers and run real docker commands;
// mock them as no-ops so the app under test stays hermetic.
vi.mock('../src/plugins/worker.js', () => ({ default: infra.worker }));
vi.mock('../src/plugins/traefik.js', () => ({ default: infra.traefik }));
// 0.14 background plugins: inert here, so booting the app never reaches the host's Docker (public-DB sidecars) or staging files (imports).
vi.mock('../src/plugins/publicDatabaseAccess.js', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('../src/plugins/databaseImports.js', () => ({ default: vi.fn(async () => undefined) }));
// 0.15 background plugins: terminal boot recovery / reaper (removes helper containers) and the traffic log tailer.
vi.mock('../src/plugins/terminals.js', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('../src/plugins/trafficAnalytics.js', () => ({ default: vi.fn(async () => undefined) }));
// Multi-node: the node database status loop (agent calls, timers).
vi.mock('../src/plugins/nodeDatabases.js', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('../src/plugins/collector.js', () => ({ default: infra.collector }));
vi.mock('../src/plugins/backupScheduler.js', () => ({ default: infra.backups }));

const tmp = path.join(os.tmpdir(), `ninedeploy-app-${process.pid}-${Date.now()}`);
mkdirSync(tmp, { recursive: true });

type AppModule = typeof import('../src/app.js');

async function buildApp(envOverrides: Record<string, string> = {}): Promise<Awaited<ReturnType<AppModule['buildApp']>>> {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NINEDEPLOY_DATA_DIR', tmp);
  vi.stubEnv('NINEDEPLOY_DB_PATH', path.join(tmp, 'ninedeploy.db'));
  for (const [k, v] of Object.entries(envOverrides)) vi.stubEnv(k, v);
  const mod = await import('../src/app.js');
  return mod.buildApp();
}

async function createUsersTable(app: Awaited<ReturnType<AppModule['buildApp']>>) {
  await app.db.run(sql`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    name TEXT,
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
}

afterAll(() => {
  vi.unstubAllEnvs();
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows SQLite file lock */
  }
});

describe('buildApp', () => {
  it('GET /health returns ok and pings the database', { timeout: 20000 }, async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.db).toBe('ok');
    expect(body.version).toBeTruthy();
    expect(typeof body.time).toBe('string');
    await app.close();
  });

  it('r153: mounts SCIM at the RFC path and its management API under /v1/scim', async () => {
    const app = await buildApp();
    await app.ready();
    const has = (method: 'GET' | 'POST', url: string) => app.hasRoute({ method, url });
    expect(has('GET', '/scim/v2/ServiceProviderConfig')).toBe(true);
    expect(has('POST', '/scim/v2/Users')).toBe(true);
    expect(has('GET', '/v1/scim/tokens')).toBe(true);
    expect(has('GET', '/v1/scim/v2/ServiceProviderConfig')).toBe(false);
    expect(has('GET', '/v1/v1/scim/tokens')).toBe(false);
    await app.close();
  });

  it('r231: registers the log-drain shipper (drains had no sender)', async () => {
    const app = await buildApp();
    await app.ready();
    expect(app.hasPlugin('ninedeploy-log-shipper')).toBe(true);
    await app.close();
  });
  it('0.15 D6: the WebSocket server caps frames at 1 MiB and prefers a non-credential subprotocol', async () => {
    const app = await buildApp();
    await app.ready();
    const options = (app as unknown as { websocketServer: { options: { maxPayload: number; handleProtocols: (p: Set<string>) => string | false } } })
      .websocketServer.options;
    expect(options.maxPayload).toBe(1024 * 1024);
    expect(options.handleProtocols(new Set(['ninedeploy.bearer.t', 'ninedeploy']))).toBe('ninedeploy');
    // Bearer-only clients (web app, CLI) keep the 0.14 echo.
    expect(options.handleProtocols(new Set(['ninedeploy.bearer.t']))).toBe('ninedeploy.bearer.t');
    await app.close();
  });

  it('kernel/lib loggers write to the app pino logger while it runs, and to the console again after close', async () => {
    const app = await buildApp();
    await app.ready();
    // Same module instance buildApp wired (buildApp() above reset the registry, then imported app.js).
    const { createLogger } = await import('../src/lib/log.js');
    const child = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const childSpy = vi.spyOn(app.log, 'child').mockReturnValue(child as never);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = new Error('listener blew up');
    createLogger('EventBus-probe').error('listener failed:', err);
    expect(childSpy).toHaveBeenCalledWith({ scope: 'EventBus-probe' });
    expect(child.error).toHaveBeenCalledWith({ err }, 'listener failed:');
    expect(consoleError).not.toHaveBeenCalled();

    await app.close();
    createLogger('EventBus-probe').error('after close');
    expect(consoleError).toHaveBeenCalledWith('[EventBus-probe] after close');
    expect(child.error).toHaveBeenCalledTimes(1);
    childSpy.mockRestore();
    consoleError.mockRestore();
  });

  it('0.15: the route registry records the live route table from the first plugin on', async () => {
    const app = await buildApp();
    await app.ready();
    const keys = new Map(app.routeRegistry.list().map((r) => [r.key, r]));
    expect(keys.get('GET /health')).toMatchObject({ websocket: false });
    expect(keys.get('GET /v1/events')).toMatchObject({ websocket: true });
    expect(keys.get('GET /v1/services/:id/exec')).toMatchObject({ websocket: true });
    expect(keys.has('POST /scim/v2/Users')).toBe(true);
    await app.close();
  });

  it('GET /v1/auth/status reports an uninitialized instance', async () => {
    const app = await buildApp();
    await createUsersTable(app);
    const res = await app.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(res.statusCode).toBe(200);
    // A2: acmeConfigured is reported before setup only.
    expect(res.json()).toEqual({ initialized: false, allowRegistration: false, setupTokenRequired: false, acmeConfigured: false });
    await app.close();
  });

  it('M-3: sends baseline security headers on every response', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // The panel drives deploys, deletions and node approvals — it must never
    // be framable.
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['permissions-policy']).toContain('camera=()');
    await app.close();
  });

  it('M-3: sends a frame-blocking CSP on HTML documents only', async () => {
    const app = await buildApp();
    // The hook keys off content-type, so exercise the document path directly.
    // Routes must be added before the first inject boots the instance.
    app.get('/__csp-probe', async (_req, reply) => reply.type('text/html').send('<p>hi</p>'));
    await app.ready();

    const json = await app.inject({ method: 'GET', url: '/health' });
    // A CSP on a JSON body buys nothing; keep it off the API surface.
    expect(json.headers['content-security-policy']).toBeUndefined();

    const doc = await app.inject({ method: 'GET', url: '/__csp-probe' });
    const csp = doc.headers['content-security-policy'] as string;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain('unsafe-eval');
    await app.close();
  });

  it('M-3: only sends HSTS for HTTPS requests in production', async () => {
    const plain = await buildApp({ NODE_ENV: 'production', NINEDEPLOY_JWT_SECRET: 'a-strong-production-secret-value' });
    const overHttp = await plain.inject({ method: 'GET', url: '/health' });
    expect(overHttp.headers['strict-transport-security']).toBeUndefined();
    const overHttps = await plain.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(overHttps.headers['strict-transport-security']).toContain('max-age=31536000');
    await plain.close();
  });

  it('does not trust local development origins in production', async () => {
    const app = await buildApp({
      NODE_ENV: 'production',
      NINEDEPLOY_JWT_SECRET: 'a-strong-production-secret-value',
      NINEDEPLOY_PUBLIC_URL: 'https://panel.example.test',
    });
    const local = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(local.headers['access-control-allow-origin']).toBeUndefined();

    const panel = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://panel.example.test' },
    });
    expect(panel.headers['access-control-allow-origin']).toBe('https://panel.example.test');
    // F1016: a cross-origin dashboard must be able to read the source diagnostic.
    expect(panel.headers['access-control-expose-headers']).toContain('x-nd-source-error');
    await app.close();
  });

  it('never logs query strings (WebSocket ?token= must not reach the logs)', async () => {
    const app = await buildApp();
    // Assert what pino WRITES, after the req serializer, not the arguments a
    // log method receives. Since fastify 5.12.6 a request child logger without
    // a route log level inherits the root's methods, so a spy on app.log.info
    // sees the raw request object of every request log, query string included,
    // although the written line never carries it. Every child shares the
    // root's destination stream.
    const streamSym = Object.getOwnPropertySymbols(app.log).find((s) => s.description === 'pino.stream');
    expect(streamSym).toBeDefined();
    const stream = (app.log as unknown as Record<symbol, { write(chunk: string): unknown }>)[streamSym!]!;
    await app.ready();
    const written: string[] = [];
    const writeSpy = vi.spyOn(stream, 'write').mockImplementation((chunk: string) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await app.inject({ method: 'GET', url: '/v1/health?token=super-secret-token' });
    } finally {
      writeSpy.mockRestore();
    }
    const incoming = written.filter((line) => line.includes('"incoming request"'));
    expect(incoming.length).toBeGreaterThan(0);
    expect(incoming[0]).toContain('"url":"/v1/health"');
    for (const line of written) {
      expect(line).not.toContain('super-secret-token');
      expect(line).not.toContain('?token');
    }
    await app.close();
  });

  it('turns ZodError into a 400 validation_error envelope', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ nope: true }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(res.json().error.message).toBe('Request validation failed');
    expect(res.json().error.details).toBeDefined();
    await app.close();
  });

  it('returns the Fastify 404 envelope for unknown routes', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/does-not-exist' });
    expect(res.statusCode).toBe(404);
    // Fastify's default not-found handler answers directly (it bypasses the
    // custom error handler), so the body is the standard {message,error,statusCode}.
    expect(res.json()).toEqual({
      message: 'Route GET:/v1/does-not-exist not found',
      error: 'Not Found',
      statusCode: 404,
    });
    await app.close();
  });

  it('masks messages on 500 errors in production', async () => {
    const app = await buildApp({ NODE_ENV: 'production', NINEDEPLOY_JWT_SECRET: 'a-strong-production-secret-value' });
    const errorSpy = vi.spyOn(app.log, 'error');
    app.get('/boom', async () => {
      throw new Error('internal secret detail');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
    expect(errorSpy).toHaveBeenCalledWith({ err: expect.any(Error) }, 'request error');
    await app.close();
  });

  it('keeps the message of a deliberate 5xx in production', async () => {
    const app = await buildApp({ NODE_ENV: 'production', NINEDEPLOY_JWT_SECRET: 'a-strong-production-secret-value' });
    app.get('/node', async () => {
      throw new HttpError(502, 'node_unreachable', 'The node could not be reached: timed out');
    });
    const res = await app.inject({ method: 'GET', url: '/node' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: { code: 'node_unreachable', message: 'The node could not be reached: timed out' } });
    await app.close();
  });

  it('answers 502 with the reason when the agent of a node is silent', async () => {
    const app = await buildApp({ NODE_ENV: 'production', NINEDEPLOY_JWT_SECRET: 'a-strong-production-secret-value' });
    app.get('/silent', async () => {
      throw Object.assign(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:4600') }), { nodeUnreachable: true });
    });
    const res = await app.inject({ method: 'GET', url: '/silent' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: { code: 'node_unreachable', message: 'The node could not be reached: connect ECONNREFUSED 10.0.0.5:4600' } });
    await app.close();
  });

  it('answers 400, not 500, when an update changes nothing', async () => {
    const app = await buildApp();
    app.patch('/thing', async () => {
      throw new Error('No values to set');
    });
    const res = await app.inject({ method: 'PATCH', url: '/thing' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'nothing_to_change', message: 'The request has nothing to change' } });
    await app.close();
  });

  it('exposes the real message on 500 errors outside production', async () => {
    const app = await buildApp();
    app.get('/boom', async () => {
      throw new Error('visible detail');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error', message: 'visible detail' } });
    await app.close();
  });

  it('uses the HttpError statusCode and code for 4xx errors', async () => {
    const app = await buildApp();
    app.get('/teapot', async () => {
      throw new HttpError(418, 'teapot', 'short and stout');
    });
    const res = await app.inject({ method: 'GET', url: '/teapot' });
    expect(res.statusCode).toBe(418);
    expect(res.json()).toEqual({ error: { code: 'teapot', message: 'short and stout' } });
    await app.close();
  });

  it('falls back to 500 when statusCode is outside the 400-599 range', async () => {
    const app = await buildApp();
    app.get('/weird', async () => {
      throw Object.assign(new Error('odd status'), { statusCode: 299 });
    });
    const res = await app.inject({ method: 'GET', url: '/weird' });
    expect(res.statusCode).toBe(500);
    await app.close();
  });

  it('keeps 503 service-unavailable statuses', async () => {
    const app = await buildApp();
    app.get('/unavailable', async () => {
      throw new HttpError(503, 'unavailable', 'try later');
    });
    const res = await app.inject({ method: 'GET', url: '/unavailable' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('unavailable');
    await app.close();
  });
});
