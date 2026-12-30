import { describe, expect, it, vi } from 'vitest';
import { ciServiceRoutes } from '../../src/modules/ci.js';
import { egressRoutes } from '../../src/modules/egress.js';
import { systemRoutes } from '../../src/modules/resources.js';
import { traefikRoutes } from '../../src/modules/traefik.js';
import { asUser, buildTestApp, createFakeDb } from '../helpers.js';

vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const certSpy = vi.hoisted(() => ({ buildCertificateInventory: vi.fn(async () => ({ certificates: [], total: 0 })), expiringWithin: vi.fn(() => []) }));
vi.mock('../../src/lib/certificateInventory.js', () => certSpy);
const execSpy = vi.hoisted(() => ({ capture: vi.fn(async () => '') }));
vi.mock('../../src/lib/exec.js', () => execSpy);
vi.mock('../../src/lib/ci.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/ci.js')>();
  return { ...actual, readLog: vi.fn(() => 'hello world') };
});

describe('audit input guards (traefik, resources, egress, ci)', () => {
  it('F2314: clamps non-finite and excessive certificate threshold/days', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(traefikRoutes);
    certSpy.buildCertificateInventory.mockClear();
    await app.inject({ method: 'GET', url: '/traefik/certificates/inventory?threshold=Infinity', headers: asUser() });
    expect(certSpy.buildCertificateInventory.mock.calls[0]?.[0]).toBe(30);
    certSpy.buildCertificateInventory.mockClear();
    await app.inject({ method: 'GET', url: '/traefik/certificates/expiring?days=999999', headers: asUser() });
    expect(certSpy.buildCertificateInventory.mock.calls[0]?.[0]).toBe(3650);
    await app.close();
  });

  it('F2315: truncates fractional minutes passed to docker events --since', async () => {
    const app = await buildTestApp({ db: createFakeDb() });
    await app.register(systemRoutes);
    execSpy.capture.mockClear();
    await app.inject({ method: 'GET', url: '/docker-events?minutes=1.5', headers: asUser() });
    expect((execSpy.capture.mock.calls[0]?.[1] as string[])?.[2]).toBe('1m');
    await app.close();
  });

  it('F2316: rejects invalid projectId on egress POST and DELETE', async () => {
    const attach = vi.fn(async () => ({}));
    const detach = vi.fn(async () => undefined);
    const driver = { name: 'iptables', list: vi.fn(async () => []), attach, detach };
    const app = await buildTestApp({ db: createFakeDb() });
    (app as unknown as { kernel: { registry: unknown } }).kernel = {
      registry: { getEgressIpDriver: () => driver, listEgressIpDrivers: () => [driver] },
    };
    await app.register(egressRoutes);
    expect((await app.inject({ method: 'DELETE', url: '/-1', headers: asUser() })).json().ok).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/', headers: asUser(), payload: { projectId: 1.5, ip: '203.0.113.10' } })).json().ok).toBe(false);
    expect(attach).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    await app.close();
  });

  it('F2319: rejects malformed CI log offset values with 400', async () => {
    const db = createFakeDb({
      findFirst: {
        services: { id: 1, name: 'web', ownerUserId: 1, environmentId: null },
        ciJobs: { id: 2, serviceId: 1, status: 'done' },
        ciAttempts: { id: 3, jobId: 2, number: 1, status: 'succeeded' },
      },
    });
    const app = await buildTestApp({ db });
    await app.register(ciServiceRoutes);
    for (const bad of ['Infinity', '-1', '1.5', 'abc']) {
      expect((await app.inject({ method: 'GET', url: `/1/ci/jobs/2/attempts/1/log?offset=${bad}`, headers: asUser() })).statusCode, bad).toBe(400);
    }
    await app.close();
  });
});
