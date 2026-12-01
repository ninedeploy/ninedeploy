/**
 * N12, integration: a standby of a Redis or Valkey database on real Docker,
 * and its manual promotion.
 *
 * Everything between the journal (lib/cacheStandby.ts) and the servers is the
 * real thing here: the replica started with the database's own command and
 * two arguments more, its first full sync, the reads it answers and the writes
 * it refuses, the writes held for the handover and the replica catching up,
 * the removal of the database's container, `REPLICAOF NO ONE`, the save on
 * the replica's volume, the start of that volume under the database's name,
 * and the previous volume started as the replica again.
 *
 * What the work item asks to be proved: identical data on the replica; the
 * stored credentials work on it and a wrong password does not; a write is on
 * it within seconds; a planned promotion loses nothing the database
 * acknowledged and the database is back under its own name; an unplanned one
 * promotes the replica where it stands after the database crashed; the
 * previous volume comes back as the replica; and removing the standby removes
 * its volume.
 *
 * The automatic failover (the thirteenth slice): a database stopped by hand
 * is started again by the panel once; one that cannot start again (a dataset
 * it refuses to load) hands the database to the replica by itself after its
 * wait, and a new standby is built and armed; a server that runs and answers
 * nobody (CLIENT PAUSE ... ALL) does the same after its silent wait.
 *
 * Like the other files here: excluded from the default run, gated on
 * RUN_INTEGRATION=1 + Docker. The files run one at a time on CI, so this one
 * is kept short: five scenarios, each proving one thing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, type Database, databases, databaseStandbys, type DB, runMigrations, users } from '@ninedeploy/db';

const ENABLED = process.env.RUN_INTEGRATION === '1';
// Generated per run (test-only, never reused) so no credential is hardcoded.
const PASSWORD = `integ-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUGS = { planned: 'it-rc-planned', unplanned: 'it-rc-unplanned', rewound: 'it-rc-valkey-rewound', automatic: 'it-rc-auto', silent: 'it-rc-silent', sync: 'it-rc-sync' } as const;
/** The server answers within it; the replica links within it after its start. */
const MINUTE = 60_000;
/** How many keys `k:<i>` a server holds (1 to `n`), and what their sum is: the data, in two numbers. */
const data = (n: number) => `${n} ${(n * (n + 1)) / 2}`;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-db-cache-standby-'));
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { capture } = await import('../../src/lib/exec.js');
const { encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { probeDatabaseCredentials, startDatabase, volumeExists, volumeLabels } = await import('../../src/engine/database.js');
const { ask, replicaState } = await import('../../src/engine/redisStandby.js');
const { standbyContainerName, standbyVolumeName } = await import('../../src/engine/standbySpec.js');
const { cacheStandbyStatus } = await import('../../src/lib/cacheStandby.js');
const { configureFailover, createStandby, finalizeStandby, liveStandby, promoteStandby, removeStandby, rewindStandby, standbyTick } = await import('../../src/lib/databaseStandby.js');
// Mocked above: what the panel did by itself is read from its calls.
const { audit } = await import('../../src/lib/audit.js');

let db: DB;
const log = () => undefined;

const until = async (what: string, check: () => Promise<boolean>, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out: ${what}`);
};

const database = async (id: number): Promise<Database> => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
const standby = (id: number) => db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) });

async function waitStatus(standbyId: number, status: 'ready' | 'promoted'): Promise<void> {
  // `promoted` counts once the phase is gone too (the row keeps it until the volume runs under the database's name).
  const done = (s: Awaited<ReturnType<typeof standby>>) => s?.status === status && (status === 'ready' || s.phase === null);
  await until(`the standby #${standbyId} is ${status}`, async () => {
    const s = await standby(standbyId);
    if (s?.status === 'failed') throw new Error(`the standby #${standbyId} failed: ${s.error}`);
    return done(s);
  }, 3 * MINUTE);
}

type Engine = 'redis' | 'valkey';
/** How many keys `k:*` a server holds, and the sum of their values. */
const digest = (engine: Engine, container: string) =>
  ask(engine, container, PASSWORD, 'EVAL', "local n, s = 0, 0 for _, k in ipairs(redis.call('KEYS', 'k:*')) do n = n + 1 s = s + tonumber(redis.call('GET', k)) end return n .. ' ' .. s", '0');
/** Keys `k:<i>` with their number as the value. */
async function keys(engine: Engine, container: string, from: number, to: number): Promise<void> {
  for (let at = from; at <= to; at += 100) {
    const pairs: string[] = [];
    for (let i = at; i <= Math.min(at + 99, to); i++) pairs.push(`k:${i}`, String(i));
    await ask(engine, container, PASSWORD, 'MSET', ...pairs);
  }
}
/** A single write outside the counted keys: `SET <name> <value>`. */
const write = (engine: Engine, container: string, name: string) => ask(engine, container, PASSWORD, 'SET', name, '1');
const has = async (engine: Engine, container: string, name: string) => (await ask(engine, container, PASSWORD, 'GET', name)) === '1';

/** Start the row as the panel does, seed it, and wait until it answers. */
async function seed(engine: Engine, slug: string, count: number): Promise<Database> {
  const [row] = await db
    .insert(databases)
    .values({
      name: slug, slug, engine, version: engine === 'redis' ? '8.8' : '9.1', status: 'running',
      containerName: `nd-db-${slug}`, volumeName: `nd-db-${slug}-data`, passwordEncrypted: encryptSecret(PASSWORD),
    } as never)
    .returning();
  const d = row!;
  await startDatabase(d, log);
  await until('the seeded database answers', () => probeDatabaseCredentials(d, 10, 1_000), MINUTE);
  await keys(engine, d.containerName!, 1, count);
  return d;
}

/** A build, and the row once it is ready. */
async function build(d: Database) {
  const s = await createStandby(db, d, 1, log);
  expect(s).toMatchObject({ status: 'building', phase: 'start', baseBackup: '', autoFailover: false });
  await waitStatus(s.id, 'ready');
  return (await standby(s.id))!;
}

/** What a replica proves of itself: linked, the database's data, the database's password and no other, and no writes. */
async function expectReplica(engine: Engine, d: Database, sb: string, data_: string) {
  expect(await replicaState(engine, sb, PASSWORD)).toMatchObject({ role: 'slave', linked: true, syncing: false });
  expect(await digest(engine, sb)).toBe(data_);
  expect(await probeDatabaseCredentials({ ...d, containerName: sb }, 10, 1_000)).toBe(true);
  expect(await probeDatabaseCredentials({ ...d, containerName: sb, passwordEncrypted: encryptSecret('definitely-wrong') }, 3, 500)).toBe(false);
  await expect(ask(engine, sb, PASSWORD, 'SET', 'never-written', '1')).rejects.toThrow(/READONLY/);
}

/** Whether the database's server answers under its own name right now. */
async function answers(slug: string): Promise<boolean> {
  try {
    await capture('docker', ['exec', '-e', `REDISCLI_AUTH=${PASSWORD}`, `nd-db-${slug}`, 'redis-cli', '--no-auth-warning', 'PING'], { timeoutMs: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Promote with the handover while asking the database's server under its
 * name every 100 ms: for how long it did not answer is the downtime a client
 * sees. (A primary whose writes are held still answers reads.)
 */
async function planned(slug: string, d: Database, standbyId: number): Promise<number> {
  let from: number | null = null;
  let back = 0;
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      if (!(await answers(slug))) from ??= Date.now();
      else if (from !== null) back ||= Date.now();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  await promoteStandby(db, d, { handover: 'planned' }, 1, log);
  await waitStatus(standbyId, 'promoted');
  watching = false;
  await watcher;
  // Never answered again: the wait for the row would have thrown first, so this is a server that was never lost.
  return from === null ? 0 : (back || Date.now()) - from;
}

async function cleanup(slug: string) {
  for (const name of [`nd-db-${slug}`, `nd-db-${slug}-standby`]) await capture('docker', ['rm', '-f', '-v', name]).catch(() => undefined);
  const volumes = (await capture('docker', ['volume', 'ls', '--format', '{{.Name}}']).catch(() => '')).split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`nd-db-${slug}-data`));
  for (const volume of volumes) await capture('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
}

describe.skipIf(!ENABLED)('a standby of a Redis or Valkey database (real Docker)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    // The panel's network, where the database and its replica answer.
    const networks = await capture('docker', ['network', 'ls', '--format', '{{.Name}}']);
    if (!networks.split('\n').includes('ninedeploy')) await capture('docker', ['network', 'create', 'ninedeploy']);
    await capture('docker', ['pull', 'redis:8.8']);
    await capture('docker', ['pull', 'valkey/valkey:9.1']);
  }, 600_000);

  afterAll(async () => {
    for (const slug of Object.values(SLUGS)) await cleanup(slug);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  it(
    'a planned promotion loses nothing the database acknowledged: identical data on the replica, the credentials, a write within seconds, the database back under its name, the previous volume for finalize, and a standby removed with its volume',
    async () => {
      const slug = SLUGS.planned;
      const d = await seed('redis', slug, 1000);
      const sb = standbyContainerName(slug);
      const at = Date.now();
      const ready = await build(d);
      console.log(`[cache standby integ] redis: the replica was ready ${Date.now() - at} ms after its admission`);
      expect(ready).toMatchObject({ status: 'ready', phase: null, volumeName: standbyVolumeName(slug, ready.id), previousVolume: null, autoFailover: false });
      expect(await volumeLabels(ready.volumeName)).toMatchObject({ 'ninedeploy.managed': 'database', 'ninedeploy.database.slug': slug, 'ninedeploy.database.standby': String(ready.id), 'ninedeploy.database.container': sb });
      await expectReplica('redis', d, sb, data(1000));

      // A write is on the replica within seconds; the pass measures no lag.
      const wrote = Date.now();
      await write('redis', d.containerName!, 'first:write');
      await until('the write is on the replica', () => has('redis', sb, 'first:write'), 15_000);
      console.log(`[cache standby integ] redis: a write reached the replica in ${Date.now() - wrote} ms`);
      await standbyTick(db, log);
      expect(await standby(ready.id)).toMatchObject({ streaming: true, lagBytes: 0 });

      // Without the handover the database must not answer: it does, so that is refused.
      await expect(promoteStandby(db, await database(d.id), { handover: 'unplanned' }, 1, log)).rejects.toThrow(/still answers/);
      // More work, then the last write before the handover.
      await keys('redis', d.containerName!, 1001, 1500);
      await until('the replica has the work', async () => (await digest('redis', sb)) === data(1500), 30_000);
      await write('redis', d.containerName!, 'last:write');

      const down = await planned(slug, await database(d.id), ready.id);
      console.log(`[cache standby integ] redis: the database did not answer for ${down} ms under its name during the planned promotion`);
      expect(down).toBeLessThan(20_000);
      const promoted = (await standby(ready.id))!;
      expect(promoted).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: `nd-db-${slug}-data`, phase: null });
      const after = await database(d.id);
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, ready.id), status: 'running' });

      // Nothing the database acknowledged is lost, the last write too; it takes writes again; the credentials work and a wrong password does not.
      expect(await digest('redis', after.containerName!)).toBe(data(1500));
      expect(await has('redis', after.containerName!, 'last:write')).toBe(true);
      expect((await replicaState('redis', after.containerName!, PASSWORD))?.role).toBe('master');
      expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
      expect(await probeDatabaseCredentials({ ...after, passwordEncrypted: encryptSecret('definitely-wrong') }, 3, 500)).toBe(false);
      expect(await write('redis', after.containerName!, 'after:write')).toBe('OK');
      // The replica's container is gone; its volume is the database's now, started from its saved dataset; the previous volume is kept.
      expect(await replicaState('redis', sb, PASSWORD)).toBeNull();
      expect((await volumeLabels(after.volumeName))['ninedeploy.database.standby']).toBe(String(ready.id));
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
      expect(await cacheStandbyStatus(db, after)).toMatchObject({ engine: 'redis', previous: { volumeName: `nd-db-${slug}-data`, automatic: false }, rewindRefusal: null });

      // Finalize deletes the previous volume, and nothing else.
      await finalizeStandby(db, after, 1, log);
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(false);
      expect(await volumeExists(after.volumeName)).toBe(true);
      expect((await standby(ready.id))?.status).toBe('finalized');

      // A standby built again is removed with its container and its volume; the database's own volume stays, with its data.
      const again = await build(await database(d.id));
      expect(again.volumeName).not.toBe(after.volumeName);
      await removeStandby(db, await database(d.id), 1, log);
      expect((await standby(again.id))?.status).toBe('removed');
      expect(await replicaState('redis', sb, PASSWORD)).toBeNull();
      expect(await volumeExists(again.volumeName)).toBe(false);
      expect(await volumeExists(after.volumeName)).toBe(true);
      expect(await digest('redis', (await database(d.id)).containerName!)).toBe(data(1500));
    },
    300_000,
  );

  it(
    'a promotion without the handover: the database crashed, and the replica is promoted where it stands, with everything it had',
    async () => {
      const slug = SLUGS.unplanned;
      const d = await seed('redis', slug, 800);
      const ready = await build(d);
      const sb = standbyContainerName(slug);
      await expectReplica('redis', d, sb, data(800));
      // The replica has everything; then the database crashes.
      await standbyTick(db, log);
      expect(await standby(ready.id)).toMatchObject({ streaming: true, lagBytes: 0 });
      await capture('docker', ['kill', d.containerName!]);
      await promoteStandby(db, await database(d.id), { handover: 'unplanned' }, 1, log);
      await waitStatus(ready.id, 'promoted');
      const after = await database(d.id);
      expect(await standby(ready.id)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: `nd-db-${slug}-data` });
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, ready.id), status: 'running' });
      // With everything it had, and taking writes.
      expect(await digest('redis', after.containerName!)).toBe(data(800));
      expect((await replicaState('redis', after.containerName!, PASSWORD))?.role).toBe('master');
      expect(await write('redis', after.containerName!, 'after:write')).toBe('OK');
      // The crashed database's volume is kept, as after any promotion, until finalize.
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
      expect(await cacheStandbyStatus(db, after)).toMatchObject({ previous: { volumeName: `nd-db-${slug}-data`, automatic: false } });
      await finalizeStandby(db, after, 1, log);
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(false);
    },
    300_000,
  );

  it(
    'the previous volume comes back as the replica (Valkey): given what it missed, and removed with its volume',
    async () => {
      const slug = SLUGS.rewound;
      const d = await seed('valkey', slug, 600);
      const ready = await build(d);
      const sb = standbyContainerName(slug);
      await expectReplica('valkey', d, sb, data(600));
      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(ready.id, 'promoted');
      const after = await database(d.id);
      expect(after.volumeName).toBe(standbyVolumeName(slug, ready.id));
      expect(await digest('valkey', after.containerName!)).toBe(data(600));
      // Work on the database that the previous volume never saw.
      await keys('valkey', after.containerName!, 601, 700);

      const at = Date.now();
      const back = await rewindStandby(db, await database(d.id), 1, log);
      expect(back).toMatchObject({ status: 'building', phase: 'rewind', volumeName: `nd-db-${slug}-data`, baseBackup: '' });
      await waitStatus(back.id, 'ready');
      console.log(`[cache standby integ] valkey: the previous volume was the replica ${Date.now() - at} ms after the rewind was admitted`);
      // The same volume, made the replica again: it was given what it missed.
      expect(await standby(back.id)).toMatchObject({ status: 'ready', volumeName: `nd-db-${slug}-data`, streaming: true });
      expect(await volumeExists(standbyVolumeName(slug, ready.id))).toBe(true);
      await expectReplica('valkey', after, sb, data(700));
      expect(await cacheStandbyStatus(db, after)).toMatchObject({ previous: null, rewindRefusal: null });
      // A write on the database is on it within seconds.
      await write('valkey', after.containerName!, 'late:write');
      await until('the write is on the returned replica', () => has('valkey', sb, 'late:write'), 15_000);

      // It is the standby's volume now: removing the standby removes it, and the database keeps its own.
      await removeStandby(db, await database(d.id), 1, log);
      expect((await standby(back.id))?.status).toBe('removed');
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(false);
      expect(await volumeExists(after.volumeName)).toBe(true);
      expect(await digest('valkey', after.containerName!)).toBe(data(700));
    },
    300_000,
  );

  it(
    'the automatic failover: a database stopped by hand is started again by the panel and nothing is lost; one that cannot start any more hands the database to the replica by itself, and a new standby is built and armed',
    async () => {
      const slug = SLUGS.automatic;
      const d = await seed('redis', slug, 900);
      const sb = standbyContainerName(slug);
      const ready = await build(d);
      const armed = await configureFailover(db, await database(d.id), null, { autoFailover: true, goneAfterMs: 30_000, silentAfterMs: 30_000 });
      expect(armed).toMatchObject({ status: 'ready', autoFailover: true });
      expect((await cacheStandbyStatus(db, await database(d.id))).failover).toBeNull();

      // Stopped by hand: Docker leaves it so. The panel starts it again at its next look, once, and nothing is lost.
      await capture('docker', ['stop', d.containerName!]);
      await standbyTick(db, log);
      expect(vi.mocked(audit).mock.calls.filter((c) => c[2] === 'database.standby_primary_restart')).toHaveLength(1);
      await until('the database answers again', async () => (await replicaState('redis', sb, PASSWORD))?.linked === true, 30_000);
      expect(await probeDatabaseCredentials(await database(d.id), 10, 1_000)).toBe(true);
      await standbyTick(db, log);
      expect((await cacheStandbyStatus(db, await database(d.id))).failover).toBeNull();
      expect(await standby(ready.id)).toMatchObject({ status: 'ready', autoFailover: true });

      // A server that cannot start again: a dataset it refuses to load. The policy starts it again and again.
      await ask('redis', d.containerName!, PASSWORD, 'SAVE');
      await capture('docker', ['stop', d.containerName!]);
      await capture('docker', ['run', '--rm', '-v', `${d.volumeName}:/data`, 'redis:8.8', 'sh', '-c', 'head -c 400000 /dev/urandom > /data/dump.rdb']);
      await capture('docker', ['start', d.containerName!]);
      const count = async () => Number((await capture('docker', ['inspect', d.containerName!, '--format', '{{.RestartCount}}'])).trim());
      await until('the server has failed to start again and again', async () => (await count()) >= 3, 30_000);
      // The first look: gone (restarting, or restarted again and again), and the wait begins; the policy's restarts are not the panel's.
      await standbyTick(db, log);
      const waiting = (await cacheStandbyStatus(db, await database(d.id))).failover;
      expect(waiting?.reason).toMatch(/its container (is restarting|restarted \d+ times since it last answered)/);
      expect(waiting?.at.getTime() - waiting.since.getTime()).toBe(30_000);
      expect(vi.mocked(audit).mock.calls.filter((c) => c[2] === 'database.standby_primary_restart')).toHaveLength(1);
      expect(await standby(ready.id)).toMatchObject({ status: 'ready' });

      // Its wait over, and it still does not answer: the replica is promoted where it stands, by the panel.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, waiting!.at.getTime() - Date.now()) + 1_000));
      await standbyTick(db, log);
      await until('the panel failed the database over', async () => (await standby(ready.id))?.status === 'promoted' && (await standby(ready.id))?.phase === null, 2 * MINUTE);
      // The reason is the one of the look that promoted: what Docker read between the looks may have changed it (restarting, or restarted N times).
      const said = (await standby(ready.id))!.failoverReason!;
      expect(said).toMatch(/^The primary did not answer: its container (is \w+|restarted \d+ times since it last answered)\.$/);
      expect(await standby(ready.id)).toMatchObject({ handover: 'unplanned', failoverReason: said, previousVolume: `nd-db-${slug}-data` });
      expect(vi.mocked(audit).mock.calls.map((c) => [c[2], c[3]])).toContainEqual(['database.standby_failover', `${slug}: automatic failover: ${said}`]);
      const after = await database(d.id);
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, ready.id), status: 'running' });
      expect(await digest('redis', after.containerName!)).toBe(data(900));
      expect(await write('redis', after.containerName!, 'after:write')).toBe('OK');
      // The server that could not start is gone for good: the container under the database's name now mounts the volume that was the standby's, and nothing mounts the old one.
      const mounts = (await capture('docker', ['inspect', after.containerName!, '--format', '{{range .Mounts}}{{.Name}} {{end}}'])).trim().split(/\s+/);
      expect(mounts).toEqual([standbyVolumeName(slug, ready.id)]);

      // An armed standby means the database is to keep one: a replica of the database as it is now, armed, with the same waits.
      const rebuilt = await liveStandby(db, d.id);
      expect(rebuilt).toBeTruthy();
      await waitStatus(rebuilt!.id, 'ready');
      expect(await standby(rebuilt!.id)).toMatchObject({ status: 'ready', autoFailover: true, goneAfterMs: 30_000, silentAfterMs: 30_000, pauseAfter: 3 });
      await expectReplica('redis', after, sb, data(900));
      expect((await cacheStandbyStatus(db, after)).failover).toBeNull();
    },
    300_000,
  );

  it('the automatic failover: a database whose server runs and answers nothing for its silent wait hands the database to the replica', async () => {
    const slug = SLUGS.silent;
    const d = await seed('redis', slug, 700);
    const sb = standbyContainerName(slug);
    const ready = await build(d);
    await configureFailover(db, await database(d.id), null, { autoFailover: true, goneAfterMs: 30_000, silentAfterMs: 30_000 });
    // Its container runs; its server answers nobody for a minute and a half.
    await ask('redis', d.containerName!, PASSWORD, 'CLIENT', 'PAUSE', '90000', 'ALL');
    const at = Date.now();
    await standbyTick(db, log);
    const waiting = (await cacheStandbyStatus(db, await database(d.id))).failover;
    // The look waits out the command's time before it calls the server silent.
    expect(Date.now() - at).toBeGreaterThanOrEqual(14_000);
    expect(waiting).toMatchObject({ reason: 'it does not answer' });
    expect(waiting!.at.getTime() - waiting!.since.getTime()).toBe(30_000);
    expect(await standby(ready.id)).toMatchObject({ status: 'ready' });
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, waiting!.at.getTime() - Date.now()) + 1_000));
    await standbyTick(db, log);
    await until('the panel failed the database over', async () => (await standby(ready.id))?.status === 'promoted' && (await standby(ready.id))?.phase === null, 2 * MINUTE);
    expect(await standby(ready.id)).toMatchObject({ handover: 'unplanned', failoverReason: 'The primary did not answer: it does not answer.' });
    const after = await database(d.id);
    expect(await digest('redis', after.containerName!)).toBe(data(700));
    expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
    const rebuilt = await liveStandby(db, d.id);
    await waitStatus(rebuilt!.id, 'ready');
    expect(await standby(rebuilt!.id)).toMatchObject({ status: 'ready', autoFailover: true });
    // The standby built again is a replica of the database as it is now.
    await expectReplica('redis', after, sb, data(700));
  }, 300_000);
  it('synchronous replication: on, the database refuses a write while the replica is away, a pass lifts that, the replica linked again sets it, a restart of the database forgets it and a pass sets it again, and the removal lifts it', async () => {
    const d = await seed('redis', SLUGS.sync, 100);
    const built = await build(d);
    const current = () => database(d.id);
    const setting = async () => (await ask('redis', d.containerName!, PASSWORD, 'CONFIG', 'GET', 'min-replicas-to-write'))!.trim();
    const held = async () => {
      await standbyTick(db, log);
      return (await setting()).endsWith('"1"');
    };
    // Off until an admin turns it on; on, the database says so at once.
    expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
    await configureFailover(db, await current(), 1, { synchronous: true }, log);
    expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "1"');
    expect(await write('redis', d.containerName!, 'sync:write')).toBe('OK');
    // The replica away: refused at once (measured on the image). The pass finds the standby not linked and lifts it: the write goes.
    await capture('docker', ['stop', built.containerName]);
    await expect(write('redis', d.containerName!, 'refused')).rejects.toThrow('NOREPLICAS');
    await standbyTick(db, log);
    expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
    expect(await write('redis', d.containerName!, 'refused')).toBe('OK');
    // The replica back and linked: set again within a pass.
    await capture('docker', ['start', built.containerName]);
    await until('the database refuses writes without its replica again', held, MINUTE);
    expect(await has('redis', built.containerName, 'refused')).toBe(true);
    // A restart of the database forgets the setting, which lives in its memory alone: the next pass sets it again.
    await capture('docker', ['restart', d.containerName]);
    await until('the database answers again', () => probeDatabaseCredentials(d, 10, 1_000), MINUTE);
    expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
    await until('set again after the restart', held, MINUTE);
    // Removed: lifted first, and the row is gone.
    await removeStandby(db, await current(), 1, log);
    expect(await setting()).toBe('1) "min-replicas-to-write"\n2) "0"');
    expect((await standby(built.id))?.status).toBe('removed');
  }, 5 * MINUTE);

});
