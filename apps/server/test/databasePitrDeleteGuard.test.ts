/**
 * r20 regression: `DELETE /v1/databases/:id` refuses while a point-in-time
 * recovery is being replayed INTO this database (409 'database_pitr_running').
 *
 * The delete route guards attached services, the plugin veto, the standby and
 * the runtime teardown — but nothing refused a running `pitr_recoveries` row
 * whose RESULT is this row. `mutateDatabase` already refuses mutations during
 * an upgrade (assertNoRunningUpgrade) and a standby promotion
 * (assertNoStandbyPromotion) — a running PITR recovery is the same in-flight
 * lifecycle, unguarded. The harm is not cosmetic (both recovery FKs are SET
 * NULL): `sweepNodePitrRecoveries` can only discard through the result row's
 * identity and skips rows whose databaseId is gone (lib/pitr.ts), so after a
 * mid-recovery delete the row is stuck 'running' and what the replay made on
 * the node is never cleaned; a replay that outlives its result row also boots
 * a container nothing owns and then "completes" (the row update touches 0
 * rows). Only a real migrated SQLite can reproduce the constraint/FK behavior
 * the fake db cannot; the node agent boundary is mocked — the delete teardown
 * answers benignly, and `db.pitr.recover` discard attempts are recorded and
 * refused, which is the sweep's designed retry-until-the-node-answers loop.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

const agentMock = vi.hoisted(() => ({
  ops: [] as string[],
  replies: [] as Array<{ op: string; action?: string }>,
}));

vi.mock('../src/lib/agentCapabilities.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agentCapabilities.js')>()),
  // The node's advertised-capability contract is an external boundary here.
  assertNodeCapability: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/agentClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agentClient.js')>()),
  // The delete teardown's docker ops answer benignly.
  agentOp: vi.fn(async (_db: unknown, _serverId: number, op: string) => {
    agentMock.ops.push(op);
    return { exitCode: 0, lines: [] };
  }),
}));

vi.mock('../src/lib/nodeAgentReply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/nodeAgentReply.js')>()),
  // The sweep's discard goes through the sealed reply channel: the attempt is
  // recorded, then the (mocked-offline) node refuses it — the sweep's own
  // catch keeps the row for the next pass.
  agentReplyCall: vi.fn(async (_db: unknown, _serverId: number, op: string, params: Record<string, unknown>) => {
    agentMock.replies.push({ op, action: (params as { action?: string }).action });
    throw new Error('mocked node offline');
  }),
}));

import { createDb, databases, pitrRecoveries, runMigrations, servers, users } from '@ninedeploy/db';
import { databasesRoutes } from '../src/modules/databases.js';
import { sweepNodePitrRecoveries } from '../src/lib/pitr.js';
import { asUser, buildTestApp } from './helpers.js';

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));

beforeEach(() => {
  // The recorder is module-level; a leaked count from a previous test would
  // make the sweep-attempt assertions read someone else's calls.
  agentMock.ops.length = 0;
  agentMock.replies.length = 0;
});

/** A node source mid-archive, its in-flight replay result, and one uninvolved node database. */
const appWith = async () => {
  const { db } = createDb({ url: ':memory:' });
  await runMigrations(db, MIGRATIONS);
  await db.insert(users).values({ id: 1, email: 'op@example.test', passwordHash: 'x' });
  await db.insert(servers).values({ id: 1, name: 'node-1', host: '203.0.113.10', tokenEncrypted: 'sealed' });
  await db.insert(databases).values({
    id: 8, ownerUserId: 1, name: 'main', slug: 'main', engine: 'postgres', version: '16', status: 'running',
    containerName: null, volumeName: null, serverId: 1,
    nodeContainerName: 'nd-db-main', nodeVolumeName: 'nd-db-main-data',
    username: 'nine', passwordEncrypted: 'enc', dbName: 'app',
  });
  await db.insert(databases).values({
    id: 9, ownerUserId: 1, name: 'copy', slug: 'copy', engine: 'postgres', version: '16', status: 'creating',
    containerName: null, volumeName: null, serverId: 1,
    nodeContainerName: 'nd-db-copy', nodeVolumeName: 'nd-db-copy-data',
    username: 'nine', passwordEncrypted: 'enc', dbName: 'app',
  });
  await db.insert(databases).values({
    id: 10, ownerUserId: 1, name: 'plain', slug: 'plain', engine: 'postgres', version: '16', status: 'running',
    containerName: null, volumeName: null, serverId: 1,
    nodeContainerName: 'nd-db-plain', nodeVolumeName: 'nd-db-plain-data',
    username: 'nine', passwordEncrypted: 'enc', dbName: 'app',
  });
  await db.insert(pitrRecoveries).values({
    sourceDatabaseId: 8, databaseId: 9, status: 'running', requestedBy: 1,
  });
  const app = await buildTestApp({ db });
  await app.register(databasesRoutes);
  return { app, db, close: () => app.close() };
};

describe('DELETE while a point-in-time recovery is being replayed (r20)', () => {
  it('control: the sweep keeps retrying a stuck recovery whose rows all stand', async () => {
    const { app, db, close } = await appWith();
    await sweepNodePitrRecoveries(db, () => undefined);
    expect(agentMock.replies.length, 'first sweep attempts the discard').toBe(1);
    await sweepNodePitrRecoveries(db, () => undefined);
    expect(agentMock.replies.length, 'the next pass retries it').toBe(2);
    await close();
  });

  it('control: deleting an uninvolved database still works', async () => {
    const { app, close } = await appWith();
    const res = await app.inject({ method: 'DELETE', url: '/10', headers: asUser() });
    expect(res.statusCode, res.body).toBe(200);
    await close();
  });

  it('a database a recovery is being replayed into is refused, not deleted mid-replay', async () => {
    const { app, db, close } = await appWith();
    await sweepNodePitrRecoveries(db, () => undefined);
    expect(agentMock.replies.length).toBe(1);

    const res = await app.inject({ method: 'DELETE', url: '/9', headers: asUser() });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'database_pitr_running', message: expect.stringContaining('point-in-time recovery') } });

    // The row and its result are intact, so the sweep can still clean up.
    const row = (await db.select().from(pitrRecoveries))[0]!;
    expect(row.status).toBe('running');
    expect(row.databaseId).toBe(9);
    await sweepNodePitrRecoveries(db, () => undefined);
    expect(agentMock.replies.length, 'the sweep still retries the intact recovery').toBe(2);
    await close();
  });

  it('with force the record goes: a node that never answers must not keep it for good', async () => {
    const { app, db, close } = await appWith();
    const res = await app.inject({ method: 'DELETE', url: '/9?force=true', headers: asUser() });
    expect(res.statusCode, res.body).toBe(200);
    expect((await db.select().from(databases)).map((d) => d.id)).not.toContain(9);
    expect((await db.select().from(pitrRecoveries))[0]).toMatchObject({ status: 'failed', databaseId: null });
    await close();
  });
});
