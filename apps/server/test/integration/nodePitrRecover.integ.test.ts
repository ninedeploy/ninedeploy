/**
 * O1, integration: point-in-time recovery of a NODE's PostgreSQL database on
 * real Docker. The agent's own code runs in this process (`runOp`, sealed), so
 * everything between `startPitrRecovery` and Docker is the real thing on the
 * node's side; only the transport is a function call (it has its own tests,
 * and scripts/smoke-pitr-remote.mjs --node crosses it with a second daemon).
 *
 * Proved here: the new database holds the rows from before the chosen moment
 * and not those after it, with a password of its own; the source keeps
 * running; the recovered database is a full node database (it archives and
 * takes a base backup of its own, which the agent binds by labels); a panel
 * that dies mid-replay leaves rows behind that the sweep ends together with
 * the replay and the volume; and a volume of another database is never
 * removed.
 *
 * Excluded from the default run, gated on RUN_INTEGRATION=1 + Docker.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, type Database, databases, type DB, pitrRecoveries, runMigrations, servers, users } from '@ninedeploy/db';


const ENABLED = process.env.RUN_INTEGRATION === '1';
const PASSWORD = `integ-${process.pid}-${Math.random().toString(36).slice(2)}`;
const MINUTE = 60_000;
const SLUGS = ['it-npr-source', 'it-npr-point', 'it-npr-latest', 'it-npr-cut', 'it-npr-foreign'];

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-node-recover-'));
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
// The panel's and the agent's own lifecycle locks: two hosts, one process here.
vi.mock('../../src/lib/nodeDatabaseLifecycle.js', () => ({ withNodeDatabaseLifecycle: <T>(_id: number, operation: () => Promise<T>) => operation() }));
const h = vi.hoisted(() => ({ offline: false, ops: [] as string[] }));
vi.mock('../../src/lib/agentClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agentClient.js')>()),
  agentTransportSealed: async () => true,
  agentOp: async (_db: unknown, _id: number, op: string, params: Record<string, unknown>, sink: (line: string) => void, opts?: { tolerateExit?: boolean }) => {
    if (h.offline) throw new Error('node disconnected');
    h.ops.push(op);
    const { runOp } = await import('../../src/agent.js');
    const lines: string[] = [];
    const exitCode = await runOp(op, params, (line) => { lines.push(line); sink(line); }, { sealed: true });
    if (exitCode !== 0 && !opts?.tolerateExit) throw new Error(`${op} exited with ${exitCode}: ${lines.join(' ').slice(-400)}`);
    return { exitCode, lines };
  },
}));

const { capture } = await import('../../src/lib/exec.js');
const { decrypt, encrypt } = await import('../../src/lib/crypto.js');
const { nodeDatabaseRuntime } = await import('../../src/lib/nodeDatabase.js');
const { nodePitrDeps, nodePitrInventory } = await import('../../src/lib/nodePitr.js');
const { pitrStatus, runPitrBaseBackup, setPitr, startPitrRecovery, sweepNodePitrRecoveries, failInterruptedPitrRecoveries, INTERRUPTED_RECOVERY_ERROR } = await import('../../src/lib/pitr.js');

let db: DB;
const log: (line: string) => void = process.env['ND_TEST_LOG'] ? (line) => console.log(new Date().toISOString().slice(11, 19), line) : () => undefined;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: string, check: () => Promise<boolean>, ms: number) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check().catch(() => false)) return; await sleep(1_000); }
  throw new Error(`Timed out: ${what}`);
};
const sql = async (slug: string, query: string) =>
  (await capture('docker', ['exec', '-u', 'postgres', `nd-db-${slug}`, 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', 'app', '-X', '-Atq', '-v', 'ON_ERROR_STOP=1', '-c', query], { timeoutMs: 60_000 })).trim();
const rowOf = async (slug: string): Promise<Database> => (await db.query.databases.findFirst({ where: eq(databases.slug, slug) }))!;
const volumes = async (slug: string) => (await capture('docker', ['volume', 'ls', '-q'])).split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`nd-db-${slug}-data`));
const replayOn = async (volume: string) => (await capture('docker', ['ps', '-q', '--filter', 'label=ninedeploy.role=pitr-recovery', '--filter', `volume=${volume}`])).trim();
async function recover(name: string, targetTime: Date | null, deps?: Parameters<typeof startPitrRecovery>[6]) {
  const source = await rowOf(SLUGS[0]!);
  let settled!: (o: { status: string; error: string | null }) => void;
  const done = new Promise<{ status: string; error: string | null }>((resolve) => { settled = resolve; });
  const admitted = await startPitrRecovery(db, source, { name, targetTime }, 1, log, deps ?? nodePitrDeps(db, source, { pollMs: 1_000 }), settled);
  return { ...admitted, done };
}
async function cleanup(slug: string) {
  await capture('docker', ['rm', '-f', '-v', `nd-db-${slug}`]).catch(() => undefined);
  for (const volume of await volumes(slug)) {
    const ids = (await capture('docker', ['ps', '-aq', '--filter', `volume=${volume}`])).split('\n').filter(Boolean);
    for (const id of ids) await capture('docker', ['rm', '-f', id.trim()]).catch(() => undefined);
    await capture('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
  }
  await capture('docker', ['network', 'rm', `nd-dbnet-${slug}`]).catch(() => undefined);
}

describe.skipIf(!ENABLED)('point-in-time recovery of a node’s database (real Docker, the agent in this process)', () => {
  let point: Date;
  beforeAll(async () => {
    for (const slug of SLUGS) await cleanup(slug);
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x', isInstanceOperator: true });
    await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: encrypt('t'), status: 'online' });
    await capture('docker', ['pull', 'postgres:18'], { timeoutMs: 10 * MINUTE });
    await db.insert(databases).values({
      id: 60, ownerUserId: 1, name: SLUGS[0]!, slug: SLUGS[0]!, engine: 'postgres', status: 'running', version: '18', serverId: 3, containerName: null, volumeName: null,
      nodeContainerName: `nd-db-${SLUGS[0]}`, nodeVolumeName: `nd-db-${SLUGS[0]}-data`, username: 'nine', passwordEncrypted: encrypt(PASSWORD), dbName: 'app', memLimitMb: 512,
    });
    let source = await rowOf(SLUGS[0]!);
    await nodeDatabaseRuntime(db, source).start(log);
    expect(await nodeDatabaseRuntime(db, source).probeCredentials(60, 1_000)).toBe(true);
    source = await setPitr(db, source, { enabled: true }, 1, log);
    await until('the first base backup', async () => (await nodePitrInventory(db, source)).baseBackups.length === 1, 3 * MINUTE);
    await sql(SLUGS[0]!, "CREATE TABLE proof(v text); INSERT INTO proof VALUES ('before')");
    await sleep(1_500);
    point = new Date(await sql(SLUGS[0]!, "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"));
    await sleep(1_500);
    await sql(SLUGS[0]!, "INSERT INTO proof VALUES ('after')");
    const want = (await nodePitrInventory(db, source)).segments.length + 1;
    await sql(SLUGS[0]!, 'SELECT pg_switch_wal()');
    await until('the last segment is archived', async () => (await nodePitrInventory(db, source)).segments.length >= want, MINUTE);
  }, 15 * MINUTE);
  afterAll(async () => {
    h.offline = false;
    for (const slug of SLUGS) await cleanup(slug);
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows may still hold a file briefly */ }
  }, 5 * MINUTE);

  it('recovers to a moment and to the end, into full node databases with passwords of their own, while the source runs', async () => {
    const source = await rowOf(SLUGS[0]!);
    expect((await pitrStatus(source, undefined, db)).recoveryUnavailableReason).toBeUndefined();
    const a = await recover(SLUGS[1]!, point);
    expect(await a.done).toEqual({ status: 'completed', error: null });
    expect(await sql(SLUGS[1]!, "SELECT string_agg(v, ',' ORDER BY v) FROM proof")).toBe('before');
    const made = await rowOf(SLUGS[1]!);
    expect(made).toMatchObject({ serverId: 3, status: 'running', containerName: null, volumeName: null, nodeContainerName: `nd-db-${SLUGS[1]}`, nodeVolumeName: `nd-db-${SLUGS[1]}-data`, internalHost: `nd-db-${SLUGS[1]}`, internalPort: 5432, memLimitMb: 512 });
    expect(decrypt(made.passwordEncrypted)).not.toBe(PASSWORD);
    const probe = (row: Database) => nodeDatabaseRuntime(db, row).probeCredentials(3, 1_000);
    expect(await probe(made)).toBe(true);
    expect(await probe({ ...made, passwordEncrypted: encrypt(PASSWORD) })).toBe(false);
    expect(await sql(SLUGS[0]!, 'SELECT count(*) FROM proof')).toBe('2');

    // The agent binds the recovered database by its labels: it archives and is backed up like any other.
    const on = await setPitr(db, made, { enabled: true }, 1, log);
    await until('the recovered database has a base backup', async () => (await nodePitrInventory(db, on)).baseBackups.length >= 1, 3 * MINUTE);
    await runPitrBaseBackup(db, on, 1, log).catch((err: { code?: string }) => { if (err.code !== 'pitr_base_backup_running') throw err; });
    // Two databases at a time: each has a bridge, and a busy host has few address pools left.
    await cleanup(SLUGS[1]!);

    const b = await recover(SLUGS[2]!, null);
    expect(await b.done).toEqual({ status: 'completed', error: null });
    expect(await sql(SLUGS[2]!, "SELECT string_agg(v, ',' ORDER BY v) FROM proof")).toBe('after,before');
    expect(await db.query.pitrRecoveries.findFirst({ where: eq(pitrRecoveries.id, b.recoveryId) })).toMatchObject({ status: 'completed', baseBackup: expect.stringMatching(/^nd-/), recoveredTo: expect.stringContaining('end of the archive') });
    expect(await replayOn(`nd-db-${SLUGS[2]}-data`)).toBe('');
  }, 10 * MINUTE);

  it('says why an archive cannot deliver a moment, and leaves nothing', async () => {
    const r = await recover(SLUGS[3]!, new Date(Date.now() - 86_400_000));
    const end = await r.done;
    expect(end.status).toBe('failed');
    expect(end.error).not.toMatch(/panel log/);
    expect(await volumes(SLUGS[3]!)).toEqual([]);
    expect(await rowOf(SLUGS[3]!)).toBeUndefined();
  }, 3 * MINUTE);

  it('a panel that dies mid-replay: the rows wait for the node, then the replay and its volume go', async () => {
    const volume = `nd-db-${SLUGS[3]}-data`;
    const source = await rowOf(SLUGS[0]!);
    const real = nodePitrDeps(db, source, { pollMs: 1_000 });
    // What a dead panel leaves: both rows, a volume, and a server on it that nobody watches.
    const [target] = await db.insert(databases).values({ name: SLUGS[3]!, slug: SLUGS[3]!, engine: 'postgres', status: 'creating', version: '18', serverId: 3, containerName: null, volumeName: null, nodeContainerName: `nd-db-${SLUGS[3]}`, nodeVolumeName: volume, username: 'nine', dbName: 'app', passwordEncrypted: encrypt('unused-password'), ownerUserId: 1 }).returning();
    const [row] = await db.insert(pitrRecoveries).values({ sourceDatabaseId: source.id, databaseId: target!.id, targetTime: null, status: 'running', requestedBy: 1 }).returning();
    const abandoned = real.recover(source, target!, null, log).catch((err: unknown) => err);
    // Frozen in the middle: a replay of a few rows would be over before anyone looks.
    await until('the replay holds the volume', async () => { await capture('docker', ['pause', (await replayOn(volume)).split('\n')[0]!]); return true; }, MINUTE);

    expect(await failInterruptedPitrRecoveries(db, log)).toBe(0);
    h.offline = true;
    expect(await sweepNodePitrRecoveries(db, log)).toBe(0);
    expect((await rowOf(SLUGS[3]!)).status).toBe('creating');
    h.offline = false;
    expect(await sweepNodePitrRecoveries(db, log)).toBe(1);
    expect(await volumes(SLUGS[3]!)).toEqual([]);
    expect(await replayOn(volume)).toBe('');
    expect(await rowOf(SLUGS[3]!)).toBeUndefined();
    expect(await db.query.pitrRecoveries.findFirst({ where: eq(pitrRecoveries.id, row!.id) })).toMatchObject({ status: 'failed', error: INTERRUPTED_RECOVERY_ERROR, databaseId: null });
    expect(await abandoned).toBeInstanceOf(Error);
    expect(await sql(SLUGS[0]!, 'SELECT count(*) FROM proof')).toBe('2');
  }, 5 * MINUTE);

  it('never removes a volume that is another database’s', async () => {
    const volume = `nd-db-${SLUGS[4]}-data`;
    await capture('docker', ['volume', 'create', '--label', 'ninedeploy.managed=database', '--label', 'ninedeploy.database.engine=postgres', '--label', 'ninedeploy.database.id=999', '--label', `ninedeploy.database.slug=${SLUGS[4]}`, volume]);
    await expect(recover(SLUGS[4]!, null)).rejects.toThrow(/already exists/);
    const source = await rowOf(SLUGS[0]!);
    await nodePitrDeps(db, source).discard!({ ...source, id: 61, slug: SLUGS[4]!, nodeContainerName: `nd-db-${SLUGS[4]}`, nodeVolumeName: volume }, log);
    expect(await volumes(SLUGS[4]!)).toEqual([volume]);
  }, MINUTE);
});
