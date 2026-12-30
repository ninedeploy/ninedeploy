import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DB, deployments, runMigrations, serviceWorkspaces, services, users, workspaces } from '@ninedeploy/db';

/**
 * N17: the worker holds a deploy while its workspace runs its limit of
 * deploys. The check runs at claim time, as a freeze's does, so every trigger
 * is covered; the held deploy says why once in its log, deploys of other
 * workspaces are not held up, and the held one is built as soon as one of its
 * workspace's deploys finishes.
 */

const pipelineMock = vi.hoisted(() => ({ runDeployment: vi.fn(async (..._a: unknown[]) => undefined) }));
vi.mock('../../src/engine/pipeline.js', () => pipelineMock);
const configMock = vi.hoisted(() => ({ config: { deployConcurrency: 2 } }));
vi.mock('../../src/config.js', () => configMock);
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const logsMock = vi.hoisted(() => ({ logBus: { publish: vi.fn(), beginRun: vi.fn(), end: vi.fn(), on: vi.fn(), off: vi.fn() } }));
vi.mock('../../src/engine/logs.js', () => logsMock);
vi.mock('../../src/lib/exec.js', () => ({ capture: vi.fn(async () => ''), run: vi.fn(async () => undefined) }));

const { default: workerPlugin } = await import('../../src/plugins/worker.js');

let db: DB;
let app: ReturnType<typeof Fastify>;

const status = async (id: number) => (await db.query.deployments.findFirst({ where: (d, { eq }) => eq(d.id, id) }))?.status;
const ran = (id: number) => pipelineMock.runDeployment.mock.calls.some((c) => c[1] === id);
const until = async (check: () => Promise<boolean> | boolean) => {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const lines = (id: number) => logsMock.logBus.publish.mock.calls.filter((c) => c[0] === id).map((c) => String(c[1]));

beforeEach(async () => {
  ({ db } = createDb({ url: ':memory:' }));
  await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 2, email: 'admin@example.com', passwordHash: 'x' });
  // Two services share the limited workspace; a third belongs to another one.
  await db.insert(workspaces).values([
    { id: 1, name: 'Acme', slug: 'acme', ownerId: 2, maxConcurrentDeploys: 1 },
    { id: 2, name: 'Other', slug: 'other', ownerId: 2 },
  ]);
  await db.insert(services).values([
    { id: 5, name: 'web', slug: 'web', type: 'docker', branch: 'main', ownerUserId: 2 },
    { id: 6, name: 'api', slug: 'api', type: 'docker', branch: 'main', ownerUserId: 2 },
    { id: 7, name: 'solo', slug: 'solo', type: 'docker', branch: 'main', ownerUserId: 2 },
  ] as never);
  await db.insert(serviceWorkspaces).values([
    { serviceId: 5, workspaceId: 1 },
    { serviceId: 6, workspaceId: 1 },
    { serviceId: 7, workspaceId: 2 },
  ]);
  pipelineMock.runDeployment.mockReset();
  pipelineMock.runDeployment.mockImplementation(async () => undefined);
  logsMock.logBus.publish.mockClear();
});
afterEach(async () => {
  await app?.close();
});

describe('the workspace deploy limit in the worker', () => {
  it('holds a deploy over the limit, builds another workspace’s, and builds the held one once a slot frees', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // The first deploy of the limited workspace runs until the test ends it.
    pipelineMock.runDeployment.mockImplementation(async (_d: unknown, id: number) => {
      if (id === 60) await gate;
    });
    await db.insert(deployments).values([
      { id: 60, serviceId: 5, status: 'queued', trigger: 'webhook' },
      { id: 61, serviceId: 6, status: 'queued', trigger: 'webhook' },
      { id: 62, serviceId: 7, status: 'queued', trigger: 'webhook' },
    ]);
    app = Fastify({ logger: false });
    app.decorate('db', db);
    await app.register(workerPlugin);
    await app.ready();

    try {
      await until(() => ran(60) && ran(62));
      // Deployment 60 is the workspace's one running deploy: 61 waits, 62 (another workspace) does not.
      await until(() => lines(61).length > 0);
      expect(await status(60)).toBe('building');
      expect(await status(61)).toBe('queued');
      expect(await status(62)).toBe('building');
      expect(lines(61)).toEqual(['⏸ Waiting: workspace "Acme" is already running 1 deploy (its limit is 1)']);

      // The deploy finishes (as the pipeline would mark it): the held deploy is claimed.
      await db.update(deployments).set({ status: 'success', finishedAt: new Date() }).where(eq(deployments.id, 60));
      await until(() => ran(61));
      expect(await status(61)).toBe('building');
      // …and its waiting line is not repeated on the ticks in between.
      expect(lines(61)).toHaveLength(1);
    } finally {
      release();
    }
  });

  it('a workspace without a limit builds its deploys together', async () => {
    await db.update(workspaces).set({ maxConcurrentDeploys: 0 }).where(eq(workspaces.id, 1));
    await db.insert(deployments).values([
      { id: 60, serviceId: 5, status: 'queued', trigger: 'webhook' },
      { id: 61, serviceId: 6, status: 'queued', trigger: 'webhook' },
    ]);
    app = Fastify({ logger: false });
    app.decorate('db', db);
    await app.register(workerPlugin);
    await app.ready();
    await until(() => ran(60) && ran(61));
    expect(await status(60)).toBe('building');
    expect(await status(61)).toBe('building');
    expect(lines(60)).toEqual([]);
    expect(lines(61)).toEqual([]);
  });
});
