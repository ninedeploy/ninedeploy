import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { deployments } from '@ninedeploy/db';
import { logBus } from '../../src/engine/logs.js';
import { observabilityDb } from '../fixtures/observability.js';

vi.mock('../../src/engine/pipeline.js', () => ({ runDeployment: vi.fn() }));
const { default: worker } = await import('../../src/plugins/worker.js');

it('preserves a cancellation committed between the recovery scan and its update', async () => {
  const f = await observabilityDb();
  const app = Fastify();
  app.decorate('db', f.db);
  try {
    await f.db.insert(deployments).values([1, 2].map((id) => ({
      id, serviceId: 1, status: 'building' as const, trigger: 'user' as const,
      message: 'Provisioning template dependencies: Ghost',
    })));
    const client = f.client!;
    const execute = client.execute.bind(client);
    let cancelled = false;
    // Let the cancel commit after the worker reads the rows, before SQLite applies recovery.
    client.execute = async (stmt, args?) => {
      const sql = typeof stmt === 'string' ? stmt : stmt.sql;
      if (!cancelled && /^update "deployments"/i.test(sql)) {
        const result = await execute("UPDATE deployments SET status='cancelled', finished_at=123 WHERE id=2 AND status='building'");
        cancelled = result.rowsAffected === 1;
      }
      return typeof stmt === 'string' ? execute(stmt, args) : execute(stmt);
    };
    await app.register(worker);
    expect(cancelled).toBe(true);
    const rows = await execute('SELECT status, finished_at FROM deployments ORDER BY id');
    expect(rows.rows.map((r) => [r.status, r.finished_at])).toEqual([['queued', null], ['cancelled', 123]]);
  } finally {
    await app.close();
    f.close();
  }
});

it('releases only its own stage listener when the worker closes', async () => {
  const f = await observabilityDb();
  const app = Fastify();
  app.decorate('db', f.db);
  const other = vi.fn();
  logBus.on('stage', other);
  const before = logBus.listenerCount('stage');
  try {
    await app.register(worker);
    expect(logBus.listenerCount('stage')).toBe(before + 1);
    await app.close();
    const insert = vi.spyOn(f.db, 'insert');
    logBus.emit('stage', { deploymentId: 1, stage: 'BUILD', outcome: 'success', startedAt: new Date(1), finishedAt: new Date(2) });
    expect(other).toHaveBeenCalledOnce();
    expect(insert).not.toHaveBeenCalled();
    expect(logBus.listenerCount('stage')).toBe(before);
  } finally {
    logBus.off('stage', other);
    await app.close();
    f.close();
  }
});
