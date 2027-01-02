import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { parseIdpMetadata } from '../src/lib/saml.js';
import { isPrivateAddress } from '../src/lib/egressGuard.js';
import { validateCustomConfig } from '../src/lib/traefikCustomConfig.js';
import { hostMatches as forwardAuthHostMatches } from '../src/lib/forwardAuth.js';
import { hostMatches as maintenanceHostMatches } from '../src/lib/maintenancePages.js';
import { requiredFineGrainedScope } from '../src/plugins/auth.js';
import { dockerBuildArgs } from '../src/engine/builders/docker.js';
import { postgresImageMajor } from '../src/engine/database.js';
import { createUptimeScheduler } from '../src/plugins/uptime.js';
import { WebhookOutPlugin } from '../src/kernel/plugins/webhookOut.js';
import { CloudflareZoneProvider } from '../src/kernel/drivers/cloudflareZone.js';
import { LocalOrchestrator } from '../src/kernel/drivers/localOrchestrator.js';
import { publicRegistryHookRoutes } from '../src/modules/registryHooks.js';
import { forwardAuthVerifyRoutes } from '../src/modules/forwardAuth.js';
import { HttpError } from '../src/lib/errors.js';

describe('evidence-audit High/Critical regressions (server)', () => {
  it('F2542 & F2543: parseIdpMetadata preserves CDATA certificates and decodes XML entities', () => {
    const xml = `<EntityDescriptor entityID="https://idp.example"><SingleSignOnService Location="https://idp.example/sso?a=1&amp;b=2"/><KeyDescriptor><X509Certificate><![CDATA[MIICertBody]]></X509Certificate></KeyDescriptor></EntityDescriptor>`;
    const parsed = parseIdpMetadata(xml);
    expect(parsed.signingCert).toBe('MIICertBody');
    expect(parsed.ssoUrl).toBe('https://idp.example/sso?a=1&b=2');
  });

  it('F2544: isPrivateAddress covers only 192.0.0.0/24 and allows public 192.0.1.x', () => {
    expect(isPrivateAddress('192.0.0.1')).toBe(true);
    expect(isPrivateAddress('192.0.2.1')).toBe(true);
    expect(isPrivateAddress('192.0.1.1')).toBe(false);
  });

  it('F2545: validateCustomConfig rejects TCP routers with empty entryPoints', () => {
    const res = validateCustomConfig('tcp:\n  routers:\n    r1:\n      rule: "HostSNI(`*`)"\n      entryPoints: []\n      service: s1\n');
    expect(res.ok).toBe(false);
  });

  it('F2546 & F2592: hostMatches rejects empty wildcard labels like ".example.com"', () => {
    expect(forwardAuthHostMatches('*.example.com', '.example.com')).toBe(false);
    expect(forwardAuthHostMatches('*.example.com', 'app.example.com')).toBe(true);
    expect(maintenanceHostMatches('*.example.com', '.example.com')).toBe(false);
    expect(maintenanceHostMatches('*.example.com', 'app.example.com')).toBe(true);
  });

  it('F2552: requiredFineGrainedScope ignores Object.prototype keys', () => {
    expect(requiredFineGrainedScope('/v1/toString', 'GET')).toBeNull();
    expect(requiredFineGrainedScope('/v1/constructor', 'POST')).toBeNull();
  });

  it('F2553: dockerBuildArgs ignores inherited Object.prototype properties', () => {
    expect(dockerBuildArgs(['toString', 'constructor', '__proto__'], {}, () => {})).toEqual([]);
    expect(dockerBuildArgs(['FOO'], { FOO: 'bar' }, () => {})).toEqual(['--build-arg', 'FOO=bar']);
  });

  it('F2554: postgresImageMajor strips digest and ignores registry port', () => {
    expect(postgresImageMajor('localhost:5000/postgres')).toBeNull();
    expect(postgresImageMajor('localhost:5000/postgres:17@sha256:abcdef')).toBe(17);
  });

  it('F2555: createUptimeScheduler releases inFlight on synchronous check throw', async () => {
    let calls = 0;
    const sched = createUptimeScheduler({
      load: async () => [{ id: 2, enabled: true, intervalSeconds: 60, lastCheckedAt: null } as any],
      check: () => {
        calls++;
        if (calls === 1) throw new Error('sync boom');
        return Promise.resolve();
      },
    });
    await sched.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(sched.inFlight.has(2)).toBe(false);
    await sched.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toBe(2);
  });

  it('F2562: WebhookOutPlugin.verifySignature handles multi-byte UTF-8 without throwing', () => {
    const sig = WebhookOutPlugin.signBody('hello', 'secret');
    expect(WebhookOutPlugin.verifySignature('hello', 'secret', sig)).toBe(true);
    expect(WebhookOutPlugin.verifySignature('hello', 'secret', 'sha256=é'.padEnd(sig.length, 'a'))).toBe(false);
  });

  it('F2563: CloudflareZoneProvider encodes zoneId and recordId in request paths', async () => {
    const origFetch = globalThis.fetch;
    let urlSeen = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urlSeen = String(input);
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      const cf = new CloudflareZoneProvider(async () => 'tok');
      await cf.deleteRecord('z/1', 'r/2');
      expect(urlSeen).toContain('/zones/z%2F1/dns_records/r%2F2');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('F2599: LocalOrchestrator rejects path traversal in stack/secret/config names', async () => {
    const orch = new LocalOrchestrator();
    await expect(
      orch.deployStack({ name: '../escape', networks: [], services: [], secrets: [], configs: [] }),
    ).rejects.toThrow(/Invalid stack name/);
    expect(await orch.getStackStatus('../escape')).toBeNull();
  });

  it('F2602: publicRegistryHookRoutes rejects hooks whose creator is deactivated', async () => {
    const token = 'secret-hook-token-1234567890abcd';
    const tokenSha256 = createHash('sha256').update(token).digest('hex');
    const app = Fastify();
    app.decorate('db', {
      query: {
        settings: { findFirst: async () => ({ key: 'registry_hook:1', value: JSON.stringify({ tokenSha256, userId: 5, operator: false, createdAt: '2026-01-01T00:00:00Z' }) }) },
        services: { findFirst: async () => ({ id: 1, type: 'docker', image: 'org/app:latest' }) },
        users: { findFirst: async () => ({ id: 5, deactivatedAt: new Date('2026-01-02T00:00:00Z') }) },
      },
    } as any);
    app.setErrorHandler((err: any, _req, reply) => {
      if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      return reply.code(500).send({ error: { message: err?.message } });
    });
    await app.register(publicRegistryHookRoutes);
    const res = await app.inject({ method: 'POST', url: `/1/${token}`, payload: {} });
    await app.close();
    expect(res.statusCode).toBe(404);
  });

  it('F2603: forwardAuthVerifyRoutes blocks protocol-relative //evil.com and malformed //:', async () => {
    const app = Fastify();
    app.decorate('db', {
      query: {
        domains: { findFirst: async () => ({ id: 1, serviceId: 1, hostname: 'app.example.com', path: '/', status: 'active', forwardAuth: JSON.stringify({ minRole: 'viewer' }) }) },
      },
    } as any);
    await app.register(forwardAuthVerifyRoutes);
    const evil = await app.inject({
      method: 'GET',
      url: '/_nd/fa/verify/1',
      headers: { accept: 'text/html', 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-uri': '//evil.com/phish' },
    });
    expect(evil.statusCode).toBe(400);
    const crash = await app.inject({
      method: 'GET',
      url: '/_nd/fa/verify/1',
      headers: { accept: 'text/html', 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-uri': '//:' },
    });
    expect(crash.statusCode).toBe(400);
    await app.close();
  });

  it('F2615: WebhookOutPlugin cancels response body after reading status', async () => {
    let cancelled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const body = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('ok')); },
        cancel() { cancelled = true; },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    try {
      const handlers: Record<string, (p: unknown) => Promise<void>> = {};
      const plugin = new WebhookOutPlugin();
      plugin.init({
        configCenter: {
          get: async (k: string, d?: unknown) => {
            if (k.endsWith(':enabled')) return true;
            if (k.endsWith(':endpoint')) return 'https://hook.example.com/events';
            if (k.endsWith(':events')) return ['deployment.status_changed'];
            return d;
          },
          getSecret: async () => 'sec',
        },
        events: {
          on: (ev: string, fn: (p: unknown) => Promise<void>) => { handlers[ev] = fn; return () => {}; },
          emit: async () => {},
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
      } as any);
      await handlers['deployment.status_changed']?.({ deploymentId: 1, serviceId: 1, status: 'live' });
      expect(cancelled).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
