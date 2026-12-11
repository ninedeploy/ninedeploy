/** G2.2 maintenance mode and custom error pages on a migrated SQLite: routes, the pages Traefik fetches, and the rendered routing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { load } from 'js-yaml';
import { domains, servers, serviceTargets, services, settings, users, type DB } from '@ninedeploy/db';

vi.hoisted(() => {
  process.env['NINEDEPLOY_MASTER_KEY'] = 'ab'.repeat(32);
});
const auditMock = vi.hoisted(() => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/lib/audit.js', () => auditMock);
const reach = vi.hoisted(() => ({ reason: null as string | null }));
vi.mock('../src/lib/panelUpstream.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/panelUpstream.js')>()),
  wakeUnreachableReason: vi.fn(async () => reach.reason),
}));
const rerender = vi.hoisted(() => ({ writeDynamicConfig: vi.fn(async () => undefined) }));
vi.mock('../src/engine/proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/engine/proxy.js')>()),
  writeDynamicConfig: rerender.writeDynamicConfig,
}));

// P2: the node's agent is asked through these; the tests answer for it.
const nodeCap = vi.hoisted(() => ({ assert: vi.fn(async () => undefined) }));
vi.mock('../src/lib/agentCapabilities.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agentCapabilities.js')>()),
  assertNodeCapability: nodeCap.assert,
}));
vi.mock('../src/lib/agentClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agentClient.js')>()),
  agentTransportSealed: vi.fn(async () => true),
}));

const { maintenancePageRoutes, serviceMaintenanceRoutes } = await import('../src/modules/maintenance.js');
const { renderDynamicConfig } = await import('../src/engine/proxy.js');
const { buildTestApp, asUser } = await import('./helpers.js');
const { closeMigratedDb, migratedDb } = await import('./lib/githubAppKit.js');

let db: DB;
beforeEach(async () => {
  vi.clearAllMocks();
  reach.reason = null;
  db = await migratedDb();
  await db.insert(users).values({ id: 1, email: 'a@example.com', passwordHash: 'x' });
  await db.insert(services).values({ id: 5, name: 'shop', slug: 'shop', type: 'docker', branch: 'main', ownerUserId: 1, runtimeId: 'shop-1', port: 3000, status: 'running' } as never);
  await db.insert(domains).values([
    { id: 1, serviceId: 5, hostname: 'shop.example.com', path: '/', ssl: true, status: 'active' },
    { id: 2, serviceId: 5, hostname: '*.stores.example.com', path: '/', ssl: true, status: 'active' },
  ] as never);
  await db.insert(settings).values({ key: 'panel_domain', value: 'panel.example.com' as never, updatedAt: new Date() });
});
afterEach(() => closeMigratedDb(db));

const getSettingKeys = async () => (await db.select({ key: settings.key }).from(settings)).map((r) => r.key).sort();

async function app() {
  const a = await buildTestApp({ db });
  await a.register(serviceMaintenanceRoutes, { prefix: '/services' });
  await a.register(maintenancePageRoutes);
  return a;
}

describe('maintenance mode', () => {
  it('turns on with its page and bypass list, re-renders, and serves the page only on the service hosts', async () => {
    const a = await app();
    const on = await a.inject({
      method: 'PUT',
      url: '/services/5/maintenance',
      headers: asUser(1),
      payload: { maintenance: { title: 'Upgrading <db>', message: 'Back at 10:00', retryAfterSeconds: 120, bypass: ['203.0.113.7', '2001:db8::/32'] } },
    });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ maintenance: { title: 'Upgrading <db>', bypass: ['203.0.113.7', '2001:db8::/32'] }, since: expect.any(String) });
    expect(rerender.writeDynamicConfig).toHaveBeenCalled();
    expect(auditMock.audit).toHaveBeenCalledWith(db, 1, 'service.maintenance.on', 'shop #5', { serviceId: 5, bypass: 2 });

    const page = await a.inject({ method: 'GET', url: '/_nd/maintenance/5/cart?x=1', headers: { host: 'shop.example.com', accept: 'text/html' } });
    expect(page.statusCode).toBe(503);
    expect(page.headers['retry-after']).toBe('120');
    expect(page.body).toContain('Upgrading &#60;db&#62;');
    const wild = await a.inject({ method: 'POST', url: '/_nd/maintenance/5', headers: { host: 'eu.stores.example.com' }, payload: 'x' });
    expect(wild.statusCode).toBe(503);
    expect(wild.body).toContain('Back at 10:00');
    // Not one of the service's hosts, or the panel's own: nothing.
    expect((await a.inject({ method: 'GET', url: '/_nd/maintenance/5', headers: { host: 'other.example.com' } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/_nd/maintenance/5', headers: { host: 'panel.example.com' } })).statusCode).toBe(404);

    const off = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: null } });
    expect(off.json()).toEqual({ maintenance: null, since: null });
    await a.close();
  });

  it('refuses bad bypass entries, node services and an unreachable panel', async () => {
    const a = await app();
    const put = (maintenance: unknown) => a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance } as object });
    expect((await put({ bypass: ['10.0.0.0/33'] })).statusCode).toBe(400);
    expect((await put({ bypass: ['evil`) || Host(`x'] })).statusCode).toBe(400);
    reach.reason = 'Traefik cannot reach the panel';
    const refused = await put({});
    expect(refused.statusCode).toBe(400);
    expect(JSON.stringify(refused.json())).toContain('maintenance_unreachable');
    await a.close();
  });
});

describe('custom error pages', () => {
  it('stores pages per status and serves them with that status; a missing one gets the default', async () => {
    const a = await app();
    const set = await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': '<h1>Oops</h1>' } } });
    expect(set.json()).toEqual({ pages: { '502': '<h1>Oops</h1>' } });
    const custom = await a.inject({ method: 'GET', url: '/_nd/errors/5/502', headers: { host: 'shop.example.com' } });
    expect(custom.statusCode).toBe(502);
    expect(custom.body).toBe('<h1>Oops</h1>');
    const fallback = await a.inject({ method: 'GET', url: '/_nd/errors/5/504', headers: { host: 'shop.example.com' } });
    expect(fallback.statusCode).toBe(504);
    expect(fallback.body).toContain('Gateway timeout');
    expect((await a.inject({ method: 'GET', url: '/_nd/errors/5/500', headers: { host: 'shop.example.com' } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/_nd/errors/5/502', headers: { host: 'panel.example.com' } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': 'x'.repeat(70_000) } } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: {} } })).json()).toEqual({ pages: {} });
    await a.close();
  });
});

describe('moving to a node', () => {
  it('refuses maintenance and custom pages for a service that also runs on fan-out nodes', async () => {
    const { encrypt } = await import('../src/lib/crypto.js');
    await db.insert(servers).values({ id: 7, name: 'edge', host: 'edge.example.test', tokenEncrypted: encrypt('fixture-node-token') } as never);
    await db.insert(serviceTargets).values({ serviceId: 5, serverId: 7, status: 'idle' } as never);
    const a = await app();
    const maint = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: {} } });
    expect(maint.statusCode).toBe(400);
    expect(maint.json().error).toMatchObject({ code: 'maintenance_unsupported', message: expect.stringContaining('also runs on nodes') });
    const pages = await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': '<h1>Oops</h1>' } } });
    expect(pages.statusCode).toBe(400);
    expect(pages.json().error.code).toBe('error_pages_unsupported');
    // Switching off is never refused.
    expect((await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: null } })).statusCode).toBe(200);
    await a.close();
  });

  it('names what keeps the service on the panel host until it is cleared', async () => {
    const { panelHostOnlyRefusal, setErrorPages, setMaintenance } = await import('../src/lib/maintenance.js');
    expect(await panelHostOnlyRefusal(db, 5)).toBeNull();
    await setErrorPages(db, 5, { '503': '<h1>Busy</h1>' });
    expect(await panelHostOnlyRefusal(db, 5)).toContain('custom error pages');
    await setMaintenance(db, 5, { title: 'Down', message: 'Soon', retryAfterSeconds: 60, bypass: [] });
    expect(await panelHostOnlyRefusal(db, 5)).toContain('maintenance mode');
    await setMaintenance(db, 5, null);
    await setErrorPages(db, 5, {});
    expect(await panelHostOnlyRefusal(db, 5)).toBeNull();
  });

  it('counts panel sign-in on one of its own domains, not on another service', async () => {
    const { panelHostOnlyRefusal } = await import('../src/lib/maintenance.js');
    const { setForwardAuth } = await import('../src/lib/forwardAuth.js');
    await db.insert(services).values({ id: 6, name: 'blog', slug: 'blog', type: 'docker', branch: 'main', ownerUserId: 1, port: 3000, status: 'running' } as never);
    await db.insert(domains).values({ id: 3, serviceId: 6, hostname: 'blog.example.com', path: '/', ssl: true, status: 'active' } as never);
    await setForwardAuth(db, 3, { minRole: 'viewer' });
    expect(await panelHostOnlyRefusal(db, 5)).toBeNull();
    expect(await panelHostOnlyRefusal(db, 6)).toContain('panel sign-in');
    await setForwardAuth(db, 3, null);
    expect(await panelHostOnlyRefusal(db, 6)).toBeNull();
  });
});

describe('page HTML lives on its own rows', () => {
  it('stores each page as its own row and only the status list in the render\'s row', async () => {
    const { getErrorPages, setErrorPages, splitErrorPagePayloads, routingOverrides } = await import('../src/lib/maintenance.js');
    const html = `<p>${'x'.repeat(32 * 1024)}</p>`;
    // A row written before the split still holds the pages and is read as before.
    await db.insert(settings).values({ key: 'error_pages:5', value: { pages: { '502': html, '504': html } }, updatedAt: new Date() });
    expect((await getErrorPages(db, 5)).pages).toEqual({ '502': html, '504': html });
    expect((await routingOverrides(db)).errorPages.get(5)).toEqual(['502', '504']);
    // The one-time split moves the HTML out; the metadata row no longer holds it.
    expect(await splitErrorPagePayloads(db)).toBe(1);
    expect(await splitErrorPagePayloads(db)).toBe(0);
    const meta = await db.query.settings.findFirst({ where: (await import('drizzle-orm')).eq(settings.key, 'error_pages:5') });
    expect(JSON.stringify(meta?.value)).not.toContain('xxxx');
    expect(JSON.stringify(meta?.value)).toBe('{"statuses":["502","504"]}');
    expect((await getErrorPages(db, 5)).pages).toEqual({ '502': html, '504': html });
    // Writing removes a page's row and the statuses that are gone.
    await setErrorPages(db, 5, { '503': '<h1>Busy</h1>' });
    expect((await getErrorPages(db, 5)).pages).toEqual({ '503': '<h1>Busy</h1>' });
    expect((await getSettingKeys()).filter((k) => k.startsWith('error_page'))).toEqual(['error_page_html:5:503', 'error_pages:5']);
    await setErrorPages(db, 5, {});
    expect((await getSettingKeys()).filter((k) => k.startsWith('error_page'))).toEqual([]);
  });

  it('returns each service\'s statuses and never its page bodies, even at 32 KiB a page', async () => {
    const { routingOverrides } = await import('../src/lib/maintenance.js');
    const html = `<p>${'x'.repeat(32 * 1024)}</p>`;
    await db.insert(settings).values({ key: 'error_pages:5', value: { pages: { '502': html, '504': html, '505': 'not a status' } }, updatedAt: new Date() });
    const overrides = await routingOverrides(db);
    expect(overrides.errorPages.get(5)).toEqual(['502', '504']);
    expect(JSON.stringify([...overrides.errorPages])).not.toContain('x'.repeat(100));
    // A row whose value is not JSON contributes no statuses and hides nothing else.
    await db.$client.execute({ sql: 'insert into settings (key, value) values (?, ?)', args: ['error_pages:6', 'not json'] });
    await db.$client.execute({ sql: 'insert into settings (key, value) values (?, ?)', args: ['maintenance:5', JSON.stringify({ title: 'Down', message: '', retryAfterSeconds: 60, bypass: [] })] });
    const after = await routingOverrides(db);
    expect(after.errorPages.get(5)).toEqual(['502', '504']);
    expect(after.maintenance.get(5)).toMatchObject({ title: 'Down' });
  });
});

describe('rendered routing', () => {
  type Doc = { http: { routers: Record<string, { rule: string; service: string; middlewares?: string[] }>; middlewares: Record<string, Record<string, unknown>> } };

  it('sends a service in maintenance to the panel, with a ClientIP twin to the app for the bypass list', async () => {
    const a = await app();
    await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: { bypass: ['203.0.113.7'] } } });
    await a.close();
    const doc = load(await renderDynamicConfig(db, { serverId: null })) as Doc;
    expect(doc.http.routers['shop_1']).toMatchObject({ service: 'svc_ninedeploy_wake', middlewares: ['mw_ninedeploy_maint_5'] });
    expect(doc.http.routers['shop_1_bypass']).toMatchObject({ rule: '(Host(`shop.example.com`)) && (ClientIP(`203.0.113.7`))', service: 'svc_shop_1' });
    expect(doc.http.middlewares['mw_ninedeploy_maint_5']).toEqual({ addPrefix: { prefix: '/_nd/maintenance/5' } });
  });

  it('keeps routing a stopped service in maintenance, and adds the errors middleware for custom pages', async () => {
    await db.update(services).set({ status: 'stopped' }).where((await import('drizzle-orm')).eq(services.id, 5));
    expect((load(await renderDynamicConfig(db, { serverId: null })) as Doc | undefined)?.http?.routers?.['shop_1']).toBeUndefined();
    const a = await app();
    await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: {} } });
    expect((load(await renderDynamicConfig(db, { serverId: null })) as Doc).http.routers['shop_1']?.service).toBe('svc_ninedeploy_wake');

    await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: null } });
    await db.update(services).set({ status: 'running' }).where((await import('drizzle-orm')).eq(services.id, 5));
    await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': '<p>x</p>', '503': '<p>y</p>' } } });
    await a.close();
    const doc = load(await renderDynamicConfig(db, { serverId: null })) as Doc;
    expect(doc.http.routers['shop_1']).toMatchObject({ service: 'svc_shop_1', middlewares: ['mw_ninedeploy_errors_5'] });
    expect(doc.http.middlewares['mw_ninedeploy_errors_5']).toEqual({ errors: { status: ['502', '503'], service: 'svc_ninedeploy_wake', query: '/_nd/errors/5/{status}' } });
  });
});

describe('P2: on a node, the node serves the pages', () => {
  // clearAllMocks keeps implementations: each test sets the re-render it needs.
  beforeEach(() => { rerender.writeDynamicConfig.mockImplementation(async () => undefined); });
  type Doc = { http: { routers: Record<string, { rule: string; service: string; middlewares?: string[] }>; middlewares: Record<string, Record<string, unknown>>; services: Record<string, { loadBalancer: { servers: Array<{ url: string }> } }> } };
  const onNode = async () => {
    const { encrypt } = await import('../src/lib/crypto.js');
    await db.insert(servers).values({ id: 7, name: 'edge', host: 'edge.example.test', tokenEncrypted: encrypt('fixture-node-token') } as never);
    await db.update(services).set({ serverId: 7 }).where((await import('drizzle-orm')).eq(services.id, 5));
  };
  /** A fake agent: answers the ping with `caps`, records every op, and answers each pages op. */
  const agent = (caps: string[], failOp?: string) => {
    const ops: Array<{ op: string; params: Record<string, unknown> }> = [];
    const call = async (op: string, params: Record<string, unknown>, sink: (l: string) => void) => {
      ops.push({ op, params });
      if (op === 'agent.ping') return { exitCode: 0, lines: [`ND-AGENT ${JSON.stringify({ version: '0.18.27', caps })}`] };
      if (op === failOp) {
        sink(`ND-PAGES ${JSON.stringify({ error: { status: 409, code: 'node_pages_unsupported', message: 'The page server needs the agent to run as the ninedeploy-agent container' } })}`);
        throw new Error(`Node proxy operation ${op} failed`);
      }
      const line = `ND-PAGES ${JSON.stringify({ ok: true })}`;
      sink(line);
      return { exitCode: 0, lines: [line] };
    };
    return { ops, call };
  };

  it.each([
    { path: 'maintenance', old: { maintenance: { title: 'Old page' } }, next: { maintenance: { title: 'New page' } } },
    { path: 'error-pages', old: { pages: { '502': '<h1>Old page</h1>' } }, next: { pages: { '502': '<h1>New page</h1>' } } },
  ].flatMap(feature => ['missing', 'stale-page-ack'].map(fault => ({ ...feature, fault }))))('keeps a failed restoration of existing node pages unconfirmed: $path / $fault', async (feature) => {
    await onNode();
    const { syncNodePages } = await import('../src/lib/nodePagesSync.js');
    const { getMaintenance, getErrorPages } = await import('../src/lib/maintenance.js');
    const good = agent(['proxy.pages']);
    rerender.writeDynamicConfig.mockImplementation(async () => { await syncNodePages(db, 7, good.call, () => undefined); });
    const a = await app();
    try {
      const url = `/services/5/${feature.path}`;
      const read = () => feature.path === 'maintenance' ? getMaintenance(db, 5) : getErrorPages(db, 5);
      const before = await a.inject({ method: 'PUT', url, headers: asUser(1), payload: feature.old });
      expect(before.statusCode, before.body).toBe(200); // Healthy-node control.
      const stored = await read();
      // The node cannot take either the new page or the restored old page.
      rerender.writeDynamicConfig.mockImplementation(async () => undefined);
      if (feature.fault === 'stale-page-ack') rerender.writeDynamicConfig.mockImplementationOnce(async () => {
        await syncNodePages(db, 7, good.call, () => undefined);
        throw new Error('routing acknowledgement lost after writing the new pages');
      });
      const failed = await a.inject({ method: 'PUT', url, headers: asUser(1), payload: feature.next });
      expect(failed.statusCode, failed.body).toBe(503);
      expect((await a.inject({ url, headers: asUser(1) })).statusCode).toBe(503);
      expect(await read()).toEqual(stored);
      // A retry must restore and acknowledge the old page before saving again.
      rerender.writeDynamicConfig.mockImplementation(async () => { await syncNodePages(db, 7, good.call, () => undefined); });
      const retry = await a.inject({ method: 'PUT', url, headers: asUser(1), payload: feature.next });
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject(feature.next);
      if (feature.path === 'maintenance') expect(retry.json().since).toBe(before.json().since);
    } finally { await a.close(); }
  });

  it('saves maintenance for a node service once its agent can serve the pages, without asking whether Traefik reaches the panel', async () => {
    await onNode();
    reach.reason = 'Traefik cannot reach the panel';
    // The re-render syncs the node, and its page server takes the pages.
    const { syncNodePages } = await import('../src/lib/nodePagesSync.js');
    const ok = agent(['proxy.pages']);
    rerender.writeDynamicConfig.mockImplementation(async () => { await syncNodePages(db, 7, ok.call, () => undefined); });
    const a = await app();
    const on = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: { title: 'Down' } } });
    expect(on.statusCode, on.body).toBe(200);
    expect(nodeCap.assert).toHaveBeenCalledWith(db, 7, { cap: 'proxy.pages', feature: 'serve maintenance and error pages', sealedRequired: true });
    expect((await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': '<h1>Oops</h1>' } } })).statusCode).toBe(200);
    await a.close();
  });

  it('refuses with the agent answer when the node cannot, and saves nothing', async () => {
    await onNode();
    const { HttpError } = await import('../src/lib/errors.js');
    nodeCap.assert.mockRejectedValueOnce(new HttpError(422, 'node_agent_outdated', 'The agent on node edge (version 0.18.26) cannot serve maintenance and error pages. Update the node agent to v0.18.27 or newer'));
    const a = await app();
    const refused = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: {} } });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toMatchObject({ code: 'node_agent_outdated', message: expect.stringContaining('v0.18.27') });
    expect((await a.inject({ method: 'GET', url: '/services/5/maintenance', headers: asUser(1) })).json()).toEqual({ maintenance: null, since: null });
    await a.close();
  });

  it('changes nothing when the node could not take the pages at the re-render, and re-renders the old state', async () => {
    await onNode();
    const { syncNodePages, resetNodePagesOutcomes } = await import('../src/lib/nodePagesSync.js');
    resetNodePagesOutcomes();
    const fake = agent(['proxy.pages'], 'proxy.pages.ensure');
    rerender.writeDynamicConfig.mockImplementation(async () => { await syncNodePages(db, 7, fake.call, () => undefined); });
    const a = await app();
    const res = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: {} } });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatchObject({ code: 'node_pages_unapplied', message: expect.stringMatching(/was not changed.*ninedeploy-agent container/) });
    expect((await a.inject({ method: 'GET', url: '/services/5/maintenance', headers: asUser(1) })).json()).toEqual({ maintenance: null, since: null });
    // Saved, re-rendered, put back, re-rendered again.
    expect(rerender.writeDynamicConfig).toHaveBeenCalledTimes(2);
    await a.close();
    resetNodePagesOutcomes();
  });

  it('changes nothing when the re-render never reached the node pages step (unreachable node, refused write), whatever an older sync said', async () => {
    await onNode();
    const { setErrorPages, setMaintenance, getMaintenance, getErrorPages } = await import('../src/lib/maintenance.js');
    const { syncNodePages, resetNodePagesOutcomes } = await import('../src/lib/nodePagesSync.js');
    await setMaintenance(db, 5, { title: 'Old title', message: 'old', retryAfterSeconds: 60, bypass: [] });
    await setErrorPages(db, 5, { '502': '<h1>old</h1>' });
    const before = await getMaintenance(db, 5);
    // An earlier sync succeeded; this re-render never syncs the node at all.
    resetNodePagesOutcomes();
    expect(await syncNodePages(db, 7, agent(['proxy.pages']).call, () => undefined)).toBe(true);
    rerender.writeDynamicConfig.mockImplementation(async () => undefined);
    const a = await app();
    const maint = await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: { title: 'New title' } } });
    expect(maint.statusCode).toBe(503);
    expect(maint.json().error.code).toBe('proxy_setting_unconfirmed');
    expect((await a.inject({ url: '/services/5/maintenance', headers: asUser(1) })).statusCode).toBe(503);
    expect(await getMaintenance(db, 5)).toEqual(before);
    const pages = await a.inject({ method: 'PUT', url: '/services/5/error-pages', headers: asUser(1), payload: { pages: { '502': '<h1>new</h1>' } } });
    expect(pages.statusCode).toBe(503);
    expect((await getErrorPages(db, 5)).pages).toEqual({ '502': '<h1>old</h1>' });
    // An unconfirmed previous state is restored before another change is accepted.
    expect((await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: null } })).statusCode).toBe(503);
    rerender.writeDynamicConfig.mockImplementation(async () => { await syncNodePages(db, 7, agent(['proxy.pages']).call, () => undefined); });
    expect((await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: null } })).statusCode).toBe(200);
    await a.close();
    resetNodePagesOutcomes();
  });

  it('saves for a node service with no active domain: there is nothing to route', async () => {
    await onNode();
    await db.update(domains).set({ status: 'pending' });
    rerender.writeDynamicConfig.mockImplementation(async () => undefined);
    const a = await app();
    expect((await a.inject({ method: 'PUT', url: '/services/5/maintenance', headers: asUser(1), payload: { maintenance: {} } })).statusCode).toBe(200);
    await a.close();
  });

  it('builds each node service pages: its own active hosts, the rendered maintenance page, custom errors only', async () => {
    await onNode();
    const { setErrorPages, setMaintenance } = await import('../src/lib/maintenance.js');
    const { nodePagesPayload } = await import('../src/lib/nodePagesSync.js');
    expect(await nodePagesPayload(db, 7)).toEqual([]);
    await db.insert(domains).values({ id: 4, serviceId: 5, hostname: 'Panel.Example.com', path: '/', ssl: true, status: 'active' } as never);
    await setMaintenance(db, 5, { title: 'Up<grading>', message: 'Soon', retryAfterSeconds: 90, bypass: [] });
    await setErrorPages(db, 5, { '503': '<h1>Busy</h1>' });
    const [p] = await nodePagesPayload(db, 7);
    expect(p).toMatchObject({ serviceId: 5, hosts: ['shop.example.com', '*.stores.example.com'], errors: { '503': '<h1>Busy</h1>' } });
    expect(p!.maintenance).toMatchObject({ retryAfter: 90, text: 'Up<grading>. Soon\n', html: expect.stringContaining('Up&#60;grading&#62;') });
    // Another node, or a fan-out service, gets nothing.
    expect(await nodePagesPayload(db, 8)).toEqual([]);
    await db.insert(servers).values({ id: 8, name: 'edge2', host: 'edge2.example.test', tokenEncrypted: 'x' } as never);
    await db.insert(serviceTargets).values({ serviceId: 5, serverId: 8, status: 'idle' } as never);
    expect(await nodePagesPayload(db, 7)).toEqual([]);
  });

  it('writes every page, prunes the rest and ensures the server before saying yes; costs nothing without pages', async () => {
    await onNode();
    const { syncNodePages, nodePagesOutcome } = await import('../src/lib/nodePagesSync.js');
    const idle = agent(['proxy.pages']);
    expect(await syncNodePages(db, 7, idle.call, () => undefined)).toBe(false);
    expect(idle.ops).toEqual([]);

    const { setMaintenance } = await import('../src/lib/maintenance.js');
    await setMaintenance(db, 5, { title: 'Down', message: '', retryAfterSeconds: 60, bypass: [] });
    const busy = agent(['proxy.pages']);
    expect(await syncNodePages(db, 7, busy.call, () => undefined)).toBe(true);
    expect(busy.ops.map((o) => o.op)).toEqual(['agent.ping', 'proxy.pages.write', 'proxy.pages.prune', 'proxy.pages.ensure']);
    expect(busy.ops[2]!.params).toEqual({ keep: [5] });
    expect(nodePagesOutcome(7)).toEqual({ ok: true, reason: null, serviceIds: [5] });

    // An older agent: no pages op is sent, and the caller is told no.
    const old = agent([]);
    const lines: string[] = [];
    expect(await syncNodePages(db, 7, old.call, (l) => lines.push(l))).toBe(false);
    expect(old.ops.map((o) => o.op)).toEqual(['agent.ping']);
    expect(lines.join('\n')).toMatch(/keep routing to the app/);
    expect(nodePagesOutcome(7)).toMatchObject({ ok: false, reason: expect.stringContaining('0.18.27') });
  });

  it('routes the node service to its page server only when the sync confirmed it; maintenance wins and errors use it too', async () => {
    await onNode();
    const { setErrorPages, setMaintenance } = await import('../src/lib/maintenance.js');
    await setMaintenance(db, 5, { title: 'Down', message: '', retryAfterSeconds: 60, bypass: ['203.0.113.7'] });
    const without = load(await renderDynamicConfig(db, { serverId: 7 })) as Doc;
    expect(without.http.routers['shop_1']).toMatchObject({ service: 'svc_shop_1' });
    expect(without.http.routers['shop_1_bypass']).toBeUndefined();

    const doc = load(await renderDynamicConfig(db, { serverId: 7, pages: true })) as Doc;
    expect(doc.http.routers['shop_1']).toMatchObject({ service: 'svc_ninedeploy_pages', middlewares: ['mw_ninedeploy_maint_5'] });
    expect(doc.http.routers['shop_1_bypass']).toMatchObject({ service: 'svc_shop_1' });
    expect(doc.http.services['svc_ninedeploy_pages']).toEqual({ loadBalancer: { servers: [{ url: 'http://ninedeploy-pages:8080' }] } });
    // Never the panel: a node cannot reach it.
    expect(doc.http.services['svc_ninedeploy_wake']).toBeUndefined();

    await setMaintenance(db, 5, null);
    await setErrorPages(db, 5, { '502': '<p>x</p>' });
    const errors = load(await renderDynamicConfig(db, { serverId: 7, pages: true })) as Doc;
    expect(errors.http.routers['shop_1']).toMatchObject({ service: 'svc_shop_1', middlewares: ['mw_ninedeploy_errors_5'] });
    expect(errors.http.middlewares['mw_ninedeploy_errors_5']).toEqual({ errors: { status: ['502'], service: 'svc_ninedeploy_pages', query: '/_nd/errors/5/{status}' } });
    // The panel's own proxy no longer routes the node service at all.
    expect((load(await renderDynamicConfig(db, { serverId: null })) as Doc | undefined)?.http?.routers?.['shop_1']).toBeUndefined();
  });

  it('lets a service in maintenance move to ONE node whose agent serves the pages, never to a fan-out target', async () => {
    const { panelHostOnlyRefusal, setMaintenance } = await import('../src/lib/maintenance.js');
    await setMaintenance(db, 5, { title: 'Down', message: '', retryAfterSeconds: 60, bypass: [] });
    expect(await panelHostOnlyRefusal(db, 5, async () => true)).toBeNull();
    expect(await panelHostOnlyRefusal(db, 5, async () => false)).toMatch(/update the node's agent/);
    expect(await panelHostOnlyRefusal(db, 5)).toBe('Turn maintenance mode off before the service runs on a node');
  });
});
