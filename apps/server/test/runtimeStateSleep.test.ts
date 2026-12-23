import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createDb, eq, runMigrations, services, users } from '@ninedeploy/db';

/** The runtime patrol acts on the rows it listed at its start: a service that fell asleep since then is stopped on purpose. */
const docker = vi.hoisted(() => ({ up: new Set<string>(), onInspect: async (_name: string): Promise<void> => undefined }));
vi.mock('../src/lib/exec.js', async (original) => ({
  ...(await original<object>()),
  capture: vi.fn(async (_cmd: string, args: string[]) => {
    const name = args.at(-1)!;
    if (args[0] === 'start') docker.up.add(name);
    if (args[0] !== 'inspect') return '';
    if (!args.includes('{{.State.Status}}')) return args.some((a) => a.includes('OOMKilled')) ? 'false|0' : '';
    await docker.onInspect(name);
    return docker.up.has(name) ? 'running' : 'exited';
  }),
}));
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
const { createRuntimeStateReconciler } = await import('../src/plugins/runtimeState.js');

it('leaves a service alone that falls asleep while the pass looks at another one', async () => {
  const { db } = createDb({ url: ':memory:' });
  await runMigrations(db, fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url)));
  await db.insert(users).values({ id: 1, email: 'a@example.com', passwordHash: 'x' });
  await db.insert(services).values([1, 2].map((id) => ({ id, name: `s${id}`, slug: `s${id}`, type: 'docker', branch: 'main', ownerUserId: 1, status: 'running', runtimeId: `s${id}-9` })) as never);
  docker.up.add('s1-9').add('s2-9');
  docker.onInspect = async (name) => {
    if (name !== 's1-9') return;
    await db.update(services).set({ asleepAt: new Date() }).where(eq(services.id, 2));
    docker.up.delete('s2-9');
  };
  const log = { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() };
  await createRuntimeStateReconciler({ db, log } as never).reconcile();
  expect([...docker.up]).toEqual(['s1-9']);
  expect(await db.query.services.findFirst({ where: eq(services.id, 2) })).toMatchObject({ status: 'running', asleepAt: expect.any(Date) });
});
