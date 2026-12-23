/** Auto-update after the image itself was changed. */
import { expect, it, vi } from 'vitest';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/engine/proxy.js', async (o) => ({ ...(await o<object>()), writeDynamicConfig: vi.fn(async () => undefined) }));
import { buildConfigs } from '@ninedeploy/db';
import { sweepAutoUpdates } from '../src/lib/autoUpdate.js';
import { servicesRoutes } from '../src/modules/services.js';
import { asUser, buildTestApp } from './helpers.js';
import { fileDb, svc } from './lib/caseKit.js';
it('does not read another image as a moved tag', async () => {
  const run = async (change: boolean) => {
    const db = await fileDb(); const s = await svc(db, null, { image: 'nginx:1.27', autoUpdate: true, status: 'running' }); await db.insert(buildConfigs).values({ serviceId: s.id } as never);
    // Both tags stand still: each always answers its own digest.
    const sweep = () => sweepAutoUpdates(db, async (_r, _p, tag) => `sha256:${tag === '1.27' ? 'a'.repeat(64) : 'b'.repeat(64)}`);
    await sweep();
    if (change) { const app = await buildTestApp({ db }); await app.register(servicesRoutes, { prefix: '/services' });
      const r = await app.inject({ method: 'PATCH', url: `/services/${s.id}`, headers: asUser({ id: 1, isOperator: true }), payload: { image: 'nginx:1.28' } }); if (r.statusCode !== 200) throw new Error(`setup ${r.statusCode} ${r.body}`); }
    await sweep(); return (await db.query.deployments.findMany()).map((d) => d.message);
  };
  const same = await run(false); expect(same.length === 0, JSON.stringify(same)).toBe(true);
  expect({ deploysWithoutATagMoving: await run(true) }).toEqual({ deploysWithoutATagMoving: [] });
});
