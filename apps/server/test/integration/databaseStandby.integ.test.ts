/**
 * N12, integration: a standby of a PostgreSQL database on real Docker, and
 * its manual promotion.
 *
 * Everything between the journal (lib/databaseStandby.ts) and Docker is the
 * real thing here: the base backup, the extraction into the standby's volume,
 * the standby replaying the archive, the read-only primary, the clean stop,
 * `pg_promote()`, the switch of the row, the start under the primary's name,
 * and the base backup on the new timeline.
 *
 * What the work item asks to be proved: identical data and roles on a clean
 * target (the standby's own volume); the stored credentials work and a wrong
 * password does not; a planned promotion loses nothing committed, an
 * unplanned one loses at most the primary's last moment (and its volume keeps
 * it); the archive continues on a new timeline with its history file; the
 * previous volume is kept until finalized; and the panel "dying" in the
 * middle of a build or of a promotion is finished by the boot recovery, on
 * real containers.
 *
 * Streaming (the tenth slice): the primary admits its standby's connection
 * with one line in its `pg_hba.conf`; the standby receives from the primary,
 * so a commit is on it within seconds and with no WAL switch; a standby
 * started on the archive alone (as 0.21.0 built it) is started again with
 * streaming by the next pass, and keeps its data.
 *
 * Like the other files here: excluded from the default run, gated on
 * RUN_INTEGRATION=1 + Docker.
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
const READER_PASSWORD = `reader-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUGS = ['it-sb-planned', 'it-sb-unplanned', 'it-sb-crash', 'it-sb-build', 'it-sb-loop', 'it-sb-killed', 'it-sb-stream', 'it-sb-rewound', 'it-sb-rewound-crash', 'it-sb-rewound-pruned', 'it-sb-sync'];
/** The standby polls the archive every 5 s; a base backup of a small cluster takes seconds. */
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-db-standby-'));
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { capture } = await import('../../src/lib/exec.js');
const { encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { probeDatabaseCredentials, startDatabase, volumeExists, volumeLabels, withDatabaseMaintenance } = await import('../../src/engine/database.js');
const { PITR_ARCHIVE_MOUNT, PITR_HELPER_FLAGS, pitrArchiveOf } = await import('../../src/engine/pitrArchive.js');
const { prunePitrArchive, readPitrInventory, recoverableRanges, takePitrBaseBackupHeld, waitForPostgres } = await import('../../src/engine/postgresPitr.js');
const {
  createStandbyVolume, promoteStandby: promoteContainer, removePrimaryContainer, standbyContainerName, standbySpec, standbyState, standbyVolumeName, startStandby,
} = await import('../../src/engine/postgresStandby.js');
const {
  FAILOVER_GRACE_MS, configureFailover, createStandby, finalizeStandby, keptVolume, liveStandby, measureStandby, promoteStandby, recoverInterruptedStandbys, removeStandby, rewindStandby, standbyTick,
} = await import('../../src/lib/databaseStandby.js');

let db: DB;
const log = () => undefined;

/** A query over the unix socket as the image's postgres user, as the managed role; the tuples only. */
const sql = async (container: string, query: string, database = 'postgres'): Promise<string> =>
  (await capture('docker', ['exec', '-u', 'postgres', container, 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', database, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', query], { timeoutMs: 60_000 })).trim();

/** The product's credential probe shape: TCP from the container's own address, where the image does not trust. */
async function proves(container: string, user: string, password: string): Promise<boolean> {
  try {
    const out = await capture(
      'docker',
      ['exec', '-e', `PGPASSWORD=${password}`, '-e', 'PGREQUIREAUTH=scram-sha-256,md5', container, 'sh', '-c', 'h=$(hostname -i 2>/dev/null | cut -d" " -f1); [ -n "$h" ] || exit 2; exec psql -h "$h" -U "$1" -d app -tAc "SELECT 1"', 'sh', user],
      { timeoutMs: 30_000 },
    );
    return out.trim() === '1';
  } catch {
    return false;
  }
}

const until = async (what: string, check: () => Promise<boolean>, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Timed out: ${what}`);
};

const database = async (id: number): Promise<Database> => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
const standby = (id: number) => db.query.databaseStandbys.findFirst({ where: eq(databaseStandbys.id, id) });

async function waitStatus(standbyId: number, status: 'ready' | 'promoted'): Promise<void> {
  // `promoted` counts once the base backup on the new timeline is taken too (the row keeps its phase until then).
  const done = (s: Awaited<ReturnType<typeof standby>>) => s?.status === status && (status === 'ready' || s.phase === null);
  await until(`standby #${standbyId} is ${status}`, async () => {
    const s = await standby(standbyId);
    if (s?.status === 'failed') throw new Error(`standby #${standbyId} failed: ${s.error}`);
    return done(s);
  }, 5 * MINUTE);
}

/** The names in the archive's `wal/` directory, through a networkless one-off container. */
const archiveListing = async (d: Database): Promise<string> =>
  (await capture('docker', ['run', '--rm', ...PITR_HELPER_FLAGS, '--user', 'postgres', '-v', `${pitrArchiveOf(d)}:${PITR_ARCHIVE_MOUNT}:ro`, '--entrypoint', 'sh', 'postgres:18', '-c', 'ls -1 /nd-wal-archive/wal | sort | tr "\\n" " "'], { timeoutMs: 60_000 })).trim();

/** Start the row as the panel does (with archiving), seed it, and wait until it answers. */
async function seed(slug: string, rows: [number, number]): Promise<Database> {
  const [row] = await db.insert(databases).values({
    name: slug, slug, engine: 'postgres', version: '18', status: 'running', pitrEnabled: true,
    containerName: `nd-db-${slug}`, volumeName: `nd-db-${slug}-data`, username: 'nine', passwordEncrypted: encryptSecret(PASSWORD), dbName: 'app',
  } as never).returning();
  const d = row!;
  await startDatabase(d, log);
  // Not over the socket: on a fresh volume the image first runs a temporary server there (the socket only) before the
  // database exists, and a socket probe takes it for ready (seen once in five runs: "database app does not exist").
  // The product's credential probe asks over TCP, where only the real server listens.
  await until('the seeded database answers over TCP', () => probeDatabaseCredentials(d, 5, 1_000), 2 * MINUTE);
  await sql(d.containerName!, 'CREATE TABLE public.orders (id serial primary key, n int)', 'app');
  await sql(d.containerName!, `CREATE ROLE reader LOGIN PASSWORD '${READER_PASSWORD}'; GRANT pg_read_all_data TO reader`, 'app');
  await more(d, rows);
  return d;
}
const more = (d: Database, [from, to]: [number, number]) => sql(d.containerName!, `INSERT INTO public.orders (n) SELECT generate_series(${from}, ${to})`, 'app');
const totals = (d: Database) => sql(d.containerName!, 'SELECT count(*), sum(n) FROM public.orders', 'app');
/** A WAL switch, then the standby has nothing left to replay. */
const caughtUp = (standbyId: number, d: Database) =>
  until('the standby replayed the switch', async () => {
    await sql(d.containerName!, 'SELECT pg_switch_wal()');
    await measureStandby(db, (await standby(standbyId))!);
    return (await standby(standbyId))?.lagBytes === 0;
  }, 2 * MINUTE);

async function cleanup(slug: string) {
  for (const name of [`nd-db-${slug}`, `nd-db-${slug}-standby`, `it-sb-old-${slug}`]) await capture('docker', ['rm', '-f', '-v', name]).catch(() => undefined);
  const volumes = (await capture('docker', ['volume', 'ls', '--format', '{{.Name}}']).catch(() => '')).split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`nd-db-${slug}-data`));
  for (const volume of volumes) await capture('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
}

describe.skipIf(!ENABLED)('a standby of a PostgreSQL database (real Docker)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    // The panel's network, where the primary and the standby answer.
    const networks = await capture('docker', ['network', 'ls', '--format', '{{.Name}}']);
    if (!networks.split('\n').includes('ninedeploy')) await capture('docker', ['network', 'create', 'ninedeploy']);
    await capture('docker', ['pull', 'postgres:18']);
  }, 600_000);

  afterAll(async () => {
    for (const slug of SLUGS) await cleanup(slug);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  it(
    'a planned promotion loses nothing: identical data and roles, the credentials work and a wrong one does not, the archive goes on, the previous volume waits for finalize',
    async () => {
      const slug = SLUGS[0]!;
      const d = await seed(slug, [1, 1000]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const ready = (await standby(s.id))!;
      const sb = standbyContainerName(slug);
      expect(ready).toMatchObject({ status: 'ready', baseBackup: expect.stringMatching(/^nd-[0-9TZ]+$/), volumeName: standbyVolumeName(slug, s.id), previousVolume: null });
      // The standby's own volume, labelled as the database's.
      expect(await volumeLabels(ready.volumeName)).toMatchObject({ 'ninedeploy.managed': 'database', 'ninedeploy.database.slug': slug, 'ninedeploy.database.standby': String(s.id), 'ninedeploy.database.container': sb });

      // Identical data and roles on the clean target, answering reads while it replays.
      expect(await sql(sb, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe(await totals(d));
      expect((await standbyState(sb))?.inRecovery).toBe(true);
      expect(await proves(sb, 'nine', PASSWORD)).toBe(true);
      expect(await proves(sb, 'reader', READER_PASSWORD)).toBe(true);
      expect(await proves(sb, 'nine', 'definitely-wrong')).toBe(false);
      expect(await proves(sb, 'reader', 'definitely-wrong')).toBe(false);
      await expect(sql(sb, 'INSERT INTO public.orders (n) VALUES (1)', 'app')).rejects.toThrow(/read-only/);

      // Streaming. The primary admits its standby's connection with one line, once; the primary sees a sender; the standby receives from it.
      const marked = await capture('docker', ['exec', d.containerName!, 'sh', '-c', 'grep -c "ninedeploy: standby streaming" "$PGDATA/pg_hba.conf"'], { timeoutMs: 30_000 });
      expect(marked.trim()).toBe('1');
      await until('the primary sees its standby streaming', async () => (await sql(d.containerName!, "SELECT count(*) FROM pg_stat_replication WHERE application_name = 'walreceiver' AND state = 'streaming'")) === '1', MINUTE);
      await measureStandby(db, (await standby(s.id))!);
      expect(await standby(s.id)).toMatchObject({ streaming: true });
      expect((await standbyState(sb))?.receiver).toBe('streaming');
      // A commit is on the standby within seconds, with no WAL switch (the archive alone takes up to a minute).
      const at = Date.now();
      await sql(d.containerName!, 'INSERT INTO public.orders (n) VALUES (999999)', 'app');
      await until('the commit is on the standby', async () => (await sql(sb, 'SELECT count(*) FROM public.orders WHERE n = 999999', 'app')) === '1', 30_000);
      const within = Date.now() - at;
      console.log(`[standby integ] a commit reached the standby in ${within} ms, no WAL switch`);
      expect(within).toBeLessThan(15_000);

      // More work on the primary: the standby replays it.
      await more(d, [1001, 1500]);
      await caughtUp(s.id, d);
      // The last write before the handover, not yet archived.
      await more(d, [1501, 1800]);
      const before = await totals(d);

      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(s.id, 'promoted');
      const promoted = (await standby(s.id))!;
      expect(promoted).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: `nd-db-${slug}-data`, phase: null });
      const after = await database(d.id);
      // The row points at the standby's volume; the archive stays where the primary wrote it.
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, s.id), pitrArchiveVolume: `nd-db-${slug}-data-wal`, status: 'running', pitrEnabled: true });

      // Nothing committed is lost: the last write too.
      expect(await sql(after.containerName!, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe(before);
      expect((await standbyState(after.containerName!))?.inRecovery).toBe(false);
      // The stored credentials work on the promoted database, under the same name; a wrong password does not.
      expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
      expect(await proves(after.containerName!, 'nine', 'definitely-wrong')).toBe(false);
      expect(await proves(after.containerName!, 'reader', READER_PASSWORD)).toBe(true);
      expect(await proves(after.containerName!, 'reader', 'definitely-wrong')).toBe(false);
      // The standby's container is gone; its volume is the database's now; the previous volume is kept.
      expect((await standbyState(sb))).toBeNull();
      expect((await volumeLabels(after.volumeName))['ninedeploy.database.standby']).toBe(String(s.id));
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);

      // The archive continues on a new timeline: its history file is there, a base backup was taken on it, and the window reaches now.
      const listing = await archiveListing(after);
      expect(listing).toContain('00000002.history.gz');
      expect(listing).toMatch(/0000000200000000000000[0-9A-F]{2}\.gz/);
      const inv = await readPitrInventory(after);
      expect(inv.baseBackups.at(-1)?.timeline).toBe(2);
      expect(inv.baseBackups).toHaveLength(2);
      expect(recoverableRanges(inv).at(-1)!.to.getTime()).toBeGreaterThan(Date.now() - 10 * MINUTE);
      // Retention to the newest base backup removes the old one and its timeline's segments, never the history file.
      await prunePitrArchive(after, 0, log);
      const pruned = await archiveListing(after);
      expect(pruned).toContain('00000002.history.gz');
      expect((await readPitrInventory(after)).baseBackups.map((b) => b.timeline)).toEqual([2]);

      // Finalize deletes the previous volume, and nothing else.
      await finalizeStandby(db, await database(d.id), 1, log);
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(false);
      expect(await volumeExists(after.volumeName)).toBe(true);
      expect((await standby(s.id))?.status).toBe('finalized');
    },
    900_000,
  );

  it(
    'a standby started on the archive alone (as 0.21.0 built it) is started again with streaming by the next pass, and keeps its data',
    async () => {
      const slug = SLUGS[6]!;
      const d = await seed(slug, [1, 500]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const sb = standbyContainerName(slug);
      // Started again the way 0.21.0 did, without `primary_conninfo`: on the archive alone.
      await startStandby(d, standbySpec(d, s.id), s.id, log, false);
      await waitForPostgres(sb, 90, 2_000);
      await measureStandby(db, (await standby(s.id))!);
      expect(await standby(s.id)).toMatchObject({ streaming: false });
      // The pass finds the standby's command without streaming and the host able: the standby is started again with it.
      await until('the standby streams', async () => {
        await measureStandby(db, (await standby(s.id))!);
        return (await standby(s.id))?.streaming === true;
      }, 3 * MINUTE);
      expect((await standbyState(sb))?.receiver).toBe('streaming');
      expect(await sql(sb, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe(await totals(d));
      // The next pass leaves it alone.
      await measureStandby(db, (await standby(s.id))!);
      expect(await standby(s.id)).toMatchObject({ status: 'ready', streaming: true });
      await removeStandby(db, await database(d.id), 1, log);
    },
    600_000,
  );

  /** What a volume's `postgresql.auto.conf` holds, read through a one-off container of the image, as the image's postgres user. */
  const autoConfOf = async (volume: string): Promise<string> =>
    (await capture('docker', ['run', '--rm', '--user', 'postgres', '--network', 'none', '-v', `${volume}:/var/lib/postgresql`, '--entrypoint', 'sh', 'postgres:18', '-c', 'cat "$PGDATA/postgresql.auto.conf"'], { timeoutMs: 60_000 })).trim();

  it(
    'after a planned handover the previous volume is brought back as the standby, on that same volume, streaming; promoted again it takes writes',
    async () => {
      const slug = SLUGS[7]!;
      const d = await seed(slug, [1, 1000]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const promotedVolume = standbyVolumeName(slug, s.id);
      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(s.id, 'promoted');
      const after = await database(d.id);
      const kept = `nd-db-${slug}-data`;
      expect(await keptVolume(db, after)).toMatchObject({ standbyId: s.id, volumeName: kept, automatic: false });
      // The handover left the old primary read-only, in its own configuration file: a rewind that kept that would make a read-only primary of it one day.
      expect(await autoConfOf(kept)).toMatch(/^default_transaction_read_only = 'on'$/m);
      await more(after, [1001, 1200]);
      const expected = await totals(after);

      // Brought back: no base backup and no volume of its own; the row runs on the previous volume from the start.
      const at = Date.now();
      const back = await rewindStandby(db, after, 1, log);
      expect(back).toMatchObject({ status: 'building', phase: 'rewind', volumeName: kept, baseBackup: '' });
      expect(await keptVolume(db, after)).toBeNull();
      await waitStatus(back.id, 'ready');
      const took = Date.now() - at;
      console.log(`[standby integ] the previous volume of a planned handover was brought back in ${took} ms`);
      expect(took).toBeLessThan(2 * MINUTE);
      const sb = standbyContainerName(slug);
      expect(await standby(back.id)).toMatchObject({ status: 'ready', phase: null, volumeName: kept, baseBackup: '', streaming: true, error: null });
      // The standby's container runs on that volume and names it; no other volume was made.
      expect(await volumeExists(promotedVolume)).toBe(true);
      expect((await capture('docker', ['volume', 'ls', '--format', '{{.Name}}'])).split('\n').map((n) => n.trim()).filter((n) => n.startsWith(`nd-db-${slug}-data`)).sort()).toEqual([kept, `${kept}-wal`, promotedVolume].sort());
      expect((await capture('docker', ['inspect', '--format', '{{range .Mounts}}{{.Name}} {{end}}', sb], { timeoutMs: 15_000 })).trim().split(' ')).toContain(kept);
      expect((await capture('docker', ['inspect', '--format', '{{index .Config.Labels "ninedeploy.database.volume"}}', sb], { timeoutMs: 15_000 })).trim()).toBe(kept);
      // It is a standby of the database as it is now, with the read-only switch gone, and it streams from it.
      expect(await sql(sb, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe(expected);
      expect((await standbyState(sb))?.inRecovery).toBe(true);
      expect(await autoConfOf(kept)).not.toContain('default_transaction_read_only');
      expect(await autoConfOf(kept)).toMatch(/^restore_command = /m);
      await until('the returned standby streams', async () => (await standbyState(sb))?.receiver === 'streaming', MINUTE);
      await sql(after.containerName!, 'INSERT INTO public.orders (n) VALUES (424242)', 'app');
      await until('the commit is on the returned standby', async () => (await sql(sb, 'SELECT count(*) FROM public.orders WHERE n = 424242', 'app')) === '1', 30_000);
      // The volume is the standby's now: nothing is left to finalize.
      await expect(finalizeStandby(db, after, 1, log)).rejects.toThrow('no previous volume to delete');

      // Promoted again, with the handover: the database runs on the volume it ran on before all this, and it takes writes.
      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(back.id, 'promoted');
      const again = await database(d.id);
      expect(again).toMatchObject({ volumeName: kept, pitrArchiveVolume: `${kept}-wal`, status: 'running' });
      expect(await sql(again.containerName!, "SELECT current_setting('default_transaction_read_only')")).toBe('off');
      await sql(again.containerName!, 'INSERT INTO public.orders (n) VALUES (777777)', 'app');
      // 1,200 rows, the two single commits among them.
      expect(await totals(again)).toBe('1202|1922619');
      // The other volume is the kept one now, and the finalize deletes it.
      expect(await keptVolume(db, again)).toMatchObject({ standbyId: back.id, volumeName: promotedVolume });
      await finalizeStandby(db, again, 1, log);
      expect(await volumeExists(promotedVolume)).toBe(false);
      expect(await volumeExists(kept)).toBe(true);
    },
    900_000,
  );

  it(
    'the primary crashed with work the standby never saw: after the promotion that volume is brought back rewound, from the database and the archive, without what it alone had',
    async () => {
      const slug = SLUGS[8]!;
      const d = await seed(slug, [1, 1000]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const sb = standbyContainerName(slug);
      const kept = `nd-db-${slug}-data`;
      // Everything so far is in the archive. The standby is stopped first, so that it does not receive what the primary commits next; the primary then dies with it.
      await caughtUp(s.id, d);
      await capture('docker', ['stop', '--time', '60', sb]);
      await more(d, [1001, 1200]);
      await capture('docker', ['kill', d.containerName!]);
      await capture('docker', ['rm', '-f', '-v', d.containerName!]);
      await capture('docker', ['start', sb]);
      // Started again, it answers when it is up: on a slow runner that is not at once (the first hosted run of this test promoted it before it did).
      await waitForPostgres(sb, 90, 2_000);
      await promoteStandby(db, await database(d.id), { handover: 'unplanned' }, 1, log);
      await waitStatus(s.id, 'promoted');
      const after = await database(d.id);
      // The 200 rows the primary committed on its own are missing from the database.
      expect(await sql(after.containerName!, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe('1000|500500');

      // The crashed volume has a history of its own: this is a rewind in fact (it recovers the crash, and takes what it lacks from the archive).
      const at = Date.now();
      const back = await rewindStandby(db, after, 1, log);
      await waitStatus(back.id, 'ready');
      const took = Date.now() - at;
      console.log(`[standby integ] a crashed primary's volume was brought back in ${took} ms`);
      expect(took).toBeLessThan(3 * MINUTE);
      expect(await standby(back.id)).toMatchObject({ status: 'ready', phase: null, volumeName: kept, baseBackup: '', streaming: true, error: null });
      // What it alone had is gone; it is a standby of the database, on the database's timeline, and streams from it.
      // (Its timeline is read from the segment it replays: the last checkpoint its control file names is still the old one until its first restartpoint.)
      expect(await sql(sb, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe('1000|500500');
      expect((await standbyState(sb))?.inRecovery).toBe(true);
      await until('the returned standby streams', async () => (await standbyState(sb))?.receiver === 'streaming', MINUTE);
      // On the database's timeline: that is the one its WAL receiver takes from the primary.
      expect(await sql(sb, 'SELECT received_tli FROM pg_stat_wal_receiver')).toBe('2');
      await sql(after.containerName!, 'INSERT INTO public.orders (n) VALUES (999999)', 'app');
      await until('the commit is on the returned standby', async () => (await sql(sb, 'SELECT count(*) FROM public.orders WHERE n = 999999', 'app')) === '1', 30_000);
      expect(await proves(sb, 'nine', PASSWORD)).toBe(true);
    },
    900_000,
  );

  it(
    'once the retention removed the WAL since the promotion, the previous volume cannot come back: the build fails, says why, and keeps the volume',
    async () => {
      const slug = SLUGS[9]!;
      const d = await seed(slug, [1, 300]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(s.id, 'promoted');
      const after = await database(d.id);
      const kept = `nd-db-${slug}-data`;
      // The retention keeps the newest base backup only, the one taken after the promotion, and the WAL after it: the WAL from the promotion to
      // that backup is gone from the archive. The database forgets the old segments too once later ones are archived past a checkpoint.
      await prunePitrArchive(after, 0, log);
      expect((await readPitrInventory(after)).baseBackups.map((b) => b.timeline)).toEqual([2]);
      for (let i = 0; i < 3; i++) {
        await sql(after.containerName!, 'SELECT pg_switch_wal()');
        await sql(after.containerName!, 'CHECKPOINT');
      }
      // The volume goes on from where the promotion left it, and has nothing to fall back on: the build says so instead of leaving a standby that never moves.
      const back = await rewindStandby(db, after, 1, log);
      await until('the build failed', async () => {
        const status = (await standby(back.id))?.status;
        if (status === 'ready') throw new Error('the previous volume came back after all: the WAL since the promotion was still somewhere');
        return status === 'failed';
      }, 2 * MINUTE);
      expect((await standby(back.id))?.error).toBe(
        'The previous volume was not brought back: the volume did not connect to the database within 30 seconds: the WAL it needs since the promotion may be gone from the database and from the archive (the retention removes it with the base backups before the newest). Create a standby from a base backup instead It is kept: delete it (finalize), or bring it back again.',
      );
      // Kept again, as before, and nothing runs on it: a standby from a base backup is the way, or deleting the volume.
      expect(await keptVolume(db, after)).toMatchObject({ standbyId: s.id, volumeName: kept });
      expect(await volumeExists(kept)).toBe(true);
      expect(await standbyState(standbyContainerName(slug))).toBeNull();
      expect((await capture('docker', ['ps', '-aq', '--filter', `volume=${kept}`])).trim()).toBe('');
      await finalizeStandby(db, after, 1, log);
      expect(await volumeExists(kept)).toBe(false);
    },
    900_000,
  );

  it(
    'a promotion without the handover: the primary died with work it had not archived, which the standby received as it was committed; the previous volume keeps everything',
    async () => {
      const slug = SLUGS[1]!;
      const d = await seed(slug, [1, 800]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const sb = standbyContainerName(slug);
      await more(d, [801, 1000]);
      await caughtUp(s.id, d);
      // Work the archive does not hold when the primary dies (killed, not stopped: nothing is archived on the way out).
      // Streaming carries it to the standby as it is committed: the standby has it before the primary dies.
      // (On the archive alone it was missing: 200 of 1,200 rows in the probe of the fifth slice.)
      await more(d, [1001, 1200]);
      await until('the standby has the last commits', async () => (await sql(sb, 'SELECT count(*) FROM public.orders', 'app')) === '1200', MINUTE);
      await capture('docker', ['kill', d.containerName!]);
      await capture('docker', ['rm', '-f', '-v', d.containerName!]);

      await promoteStandby(db, await database(d.id), { handover: 'unplanned' }, 1, log);
      await waitStatus(s.id, 'promoted');
      expect(await standby(s.id)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: `nd-db-${slug}-data` });
      const after = await database(d.id);
      expect(after.volumeName).toBe(standbyVolumeName(slug, s.id));
      // Everything committed is there, with the credentials: the 1,200 rows and their sum.
      expect(await sql(after.containerName!, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe('1200|720600');
      expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
      expect(await proves(after.containerName!, 'nine', 'definitely-wrong')).toBe(false);
      // The previous volume keeps what it had: started by anything, it comes up as a primary on the old timeline.
      const old = `it-sb-old-${slug}`;
      await capture('docker', ['run', '-d', '--name', old, '--network', 'none', '-v', `nd-db-${slug}-data:/var/lib/postgresql`, 'postgres:18', '-c', 'archive_mode=off']);
      try {
        await waitForPostgres(old, 90, 2_000);
        expect(await sql(old, 'SELECT count(*) FROM public.orders', 'app')).toBe('1200');
        expect(await sql(old, 'SELECT timeline_id FROM pg_control_checkpoint()')).toBe('1');
        expect(await sql(after.containerName!, 'SELECT timeline_id FROM pg_control_checkpoint()')).toBe('2');
      } finally {
        await capture('docker', ['rm', '-f', '-v', old]);
      }
    },
    900_000,
  );

  it(
    'the panel dies after the standby was promoted and before the row was switched: the boot recovery finishes the switch',
    async () => {
      const slug = SLUGS[2]!;
      const d = await seed(slug, [1, 600]);
      const s = await createStandby(db, d, 1, log);
      await waitStatus(s.id, 'ready');
      const sb = standbyContainerName(slug);
      await caughtUp(s.id, d);
      const before = await totals(d);
      // What the crash leaves: the primary gone for good, the standby already a primary, the journal saying so, the row still on the old volume.
      await removePrimaryContainer(d, log);
      await promoteContainer(sb);
      await until('the standby left recovery', async () => (await standbyState(sb))?.inRecovery === false, MINUTE);
      await db.update(databaseStandbys).set({ status: 'promoting', phase: 'promote', handover: 'unplanned' }).where(eq(databaseStandbys.id, s.id));

      expect(await recoverInterruptedStandbys(db, log)).toBe(0);
      await waitStatus(s.id, 'promoted');
      const after = await database(d.id);
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, s.id), pitrArchiveVolume: `nd-db-${slug}-data-wal`, status: 'running' });
      expect(await sql(after.containerName!, 'SELECT count(*), sum(n) FROM public.orders', 'app')).toBe(before);
      expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
      expect((await archiveListing(after))).toContain('00000002.history.gz');
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
    },
    900_000,
  );

  it(
    'the panel dies during a build: the boot recovery removes what was half-made, and a standby can be built again',
    async () => {
      const slug = SLUGS[3]!;
      const d = await seed(slug, [1, 200]);
      // What the crash leaves: the journal row, and a volume that was made and never filled.
      const [half] = await db.insert(databaseStandbys).values({ databaseId: d.id, containerName: standbyContainerName(slug), volumeName: `nd-db-${slug}-data-sb77`, baseBackup: '', status: 'building', phase: 'prepare' }).returning();
      await createStandbyVolume(d, { ...standbySpec(d, half!.id), volume: `nd-db-${slug}-data-sb77` }, half!.id, log);
      expect(await volumeExists(`nd-db-${slug}-data-sb77`)).toBe(true);

      expect(await recoverInterruptedStandbys(db, log)).toBe(1);
      expect(await standby(half!.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart of the panel; create the standby again.' });
      expect(await volumeExists(`nd-db-${slug}-data-sb77`)).toBe(false);
      expect(await liveStandby(db, d.id)).toBeNull();

      // A ready standby goes with its volume when it is removed; the database itself is untouched.
      const s = await createStandby(db, await database(d.id), 1, log);
      await waitStatus(s.id, 'ready');
      await removeStandby(db, await database(d.id), 1, log);
      expect(await standby(s.id)).toMatchObject({ status: 'removed' });
      expect(await volumeExists(standbyVolumeName(slug, s.id))).toBe(false);
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
      expect(await probeDatabaseCredentials(await database(d.id), 10, 1_000)).toBe(true);
    },
    900_000,
  );

  /**
   * The scheduler's passes over an armed standby, thirty seconds apart as the plugin runs them, until its row leaves
   * `ready` or `atMost` has passed since `since`. `afterMs` counts from `since`: the first look of the watch.
   */
  async function passes(standbyId: number, atMost: number, since = Date.now()): Promise<{ row: NonNullable<Awaited<ReturnType<typeof standby>>>; afterMs: number }> {
    for (;;) {
      await standbyTick(db, log);
      const row = (await standby(standbyId))!;
      if (row.status !== 'ready' || Date.now() - since > atMost) return { row, afterMs: Date.now() - since };
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
  }

  it(
    'the automatic failover: the server cannot start again and keeps dying; once it has been gone for the wait that was set (sixty seconds here), the standby is the database, with everything the primary committed',
    async () => {
      const slug = SLUGS[4]!;
      const d = await seed(slug, [1, 1000]);
      // Armed with a shorter wait than the default: the third look, not the fifth, is the one that takes over.
      const s = await createStandby(db, d, 1, log, undefined, { autoFailover: true, settings: { goneAfterMs: 60_000, silentAfterMs: 60_000 } });
      await waitStatus(s.id, 'ready');
      await more(d, [1001, 1500]);
      await caughtUp(s.id, d);
      // What the primary had not archived when it died. Streaming carries it to the standby as it is committed: the standby has it before the primary dies.
      // (On the archive alone the last 200 rows were missing, and the primary's volume kept them.)
      await more(d, [1501, 1700]);
      await until('the standby has the last commits', async () => (await sql(standbyContainerName(slug), 'SELECT count(*) FROM public.orders', 'app')) === '1700', MINUTE);
      // The server is made unable to start again (a library it must preload; harmless while it runs), then the postmaster
      // dies on its own: the restart policy starts the container again, and the server dies again every time.
      await sql(d.containerName!, "ALTER SYSTEM SET shared_preload_libraries = 'no_such_library_9'");
      await sql(d.containerName!, 'SELECT pg_reload_conf()');
      // The command dies with the container it stops (exit 137): that is the death, not a failure of the command.
      await capture('docker', ['exec', '-u', 'postgres', d.containerName!, 'pg_ctl', '-D', standbySpec(d, 0).dataDir, 'stop', '-m', 'immediate'], { timeoutMs: 60_000 }).catch(() => undefined);
      await until('the container restarts on its own', async () => (await capture('docker', ['inspect', d.containerName!, '--format', '{{.RestartCount}}'])).trim() !== '0', MINUTE);
      expect((await capture('docker', ['inspect', d.containerName!, '--format', '{{.State.Status}}|{{.RestartCount}}'])).trim()).toMatch(/^(restarting|running)\|[1-9]/);

      // The panel's passes: the second look, thirty seconds after the first, does nothing; the third, sixty seconds after it, promotes.
      // The default wait would have stood until the fifth.
      const looked = Date.now();
      const early = await passes(s.id, 30_000, looked);
      expect(early.row.status).toBe('ready');
      expect(early.afterMs).toBeLessThan(60_000);
      const { row, afterMs } = await passes(s.id, 5 * MINUTE, looked);
      expect(row.status).toBe('promoting');
      expect(afterMs).toBeGreaterThanOrEqual(60_000);
      expect(afterMs).toBeLessThan(FAILOVER_GRACE_MS);
      expect(row).toMatchObject({ handover: 'unplanned' });
      expect(row.failoverReason).toMatch(/^The primary did not answer: its container (is restarting|restarted \d+ times since it last answered)\.$/);

      await waitStatus(s.id, 'promoted');
      const after = await database(d.id);
      expect(await standby(s.id)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: `nd-db-${slug}-data`, phase: null, error: null });
      expect(after).toMatchObject({ volumeName: standbyVolumeName(slug, s.id), pitrArchiveVolume: `nd-db-${slug}-data-wal`, status: 'running' });
      // Everything the primary committed, the last 200 rows too: they reached the standby as they were committed.
      expect(await sql(after.containerName!, 'SELECT count(*), min(n), max(n) FROM public.orders', 'app')).toBe('1700|1|1700');
      expect(await probeDatabaseCredentials(after, 10, 1_000)).toBe(true);
      expect(await proves(after.containerName!, 'nine', 'definitely-wrong')).toBe(false);
      expect(await proves(after.containerName!, 'reader', READER_PASSWORD)).toBe(true);
      expect((await archiveListing(after))).toContain('00000002.history.gz');
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
      // Under the database's name runs the standby's volume now, and no other.
      expect((await capture('docker', ['inspect', d.containerName!, '--format', '{{range .Mounts}}{{.Name}} {{end}}'])).trim()).toContain(standbyVolumeName(slug, s.id));
      expect((await capture('docker', ['inspect', d.containerName!, '--format', '{{range .Mounts}}{{.Name}} {{end}}'])).trim()).not.toContain(`nd-db-${slug}-data `);
      // An armed standby means the database is to keep one: from the base backup the promotion took on the new timeline
      // a new standby was built at once, and armed.
      const next = (await liveStandby(db, d.id))!;
      expect(next).toMatchObject({ databaseId: d.id, autoFailover: true, volumeName: standbyVolumeName(slug, next.id), goneAfterMs: 60_000, silentAfterMs: 60_000, pauseAfter: 3 });
      expect(next.baseBackup).toMatch(/^nd-[0-9TZ]+$/);
      expect(next.baseBackup).not.toBe((await standby(s.id))!.baseBackup);
      await waitStatus(next.id, 'ready');
      const again = standbyContainerName(slug);
      // It replays what the database archived since: the same rows, read-only, with the credentials.
      await until('the standby built again has the rows of the database', async () => (await sql(again, 'SELECT count(*) FROM public.orders', 'app')) === '1700', MINUTE);
      expect((await standbyState(again))?.inRecovery).toBe(true);
      expect(await proves(again, 'nine', PASSWORD)).toBe(true);
      // The volume the database ran on before is kept, and is deleted by a finalize while the standby built since is live.
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
      await finalizeStandby(db, after, 1, log);
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(false);
      expect(await standby(s.id)).toMatchObject({ status: 'finalized' });
      expect(await standby(next.id)).toMatchObject({ status: 'ready', autoFailover: true });
      expect(await keptVolume(db, await database(d.id))).toBeNull();
      expect(await volumeExists(standbyVolumeName(slug, next.id))).toBe(true);
    },
    900_000,
  );

  it(
    'the automatic failover: a primary stopped by hand is started again by the panel, and nothing is lost and nothing is promoted',
    async () => {
      const slug = SLUGS[5]!;
      const d = await seed(slug, [1, 800]);
      const s = await createStandby(db, d, 1, log, undefined, { autoFailover: true });
      await waitStatus(s.id, 'ready');
      await more(d, [801, 1200]);
      // Stopped by hand (`docker kill`): the restart policy leaves it exited. What it had not archived is in its own WAL.
      await capture('docker', ['kill', d.containerName!]);
      expect((await capture('docker', ['inspect', d.containerName!, '--format', '{{.State.Status}}'])).trim()).toBe('exited');

      const { row, afterMs } = await passes(s.id, 2 * MINUTE);
      // Three passes, ninety seconds: the primary answers again at the second, so the two minutes start again every time.
      expect(afterMs).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(row).toMatchObject({ status: 'ready', handover: null, failoverReason: null, autoFailover: true });
      expect(await database(d.id)).toMatchObject({ volumeName: `nd-db-${slug}-data`, status: 'running' });
      // Everything committed is there, the last 400 rows too, and the standby replays on.
      await until('the restarted primary answers', async () => probeDatabaseCredentials(await database(d.id), 5, 1_000), 2 * MINUTE);
      expect(await sql(d.containerName!, 'SELECT count(*), min(n), max(n) FROM public.orders', 'app')).toBe('1200|1|1200');
      expect((await standbyState(standbyContainerName(slug)))?.inRecovery).toBe(true);
      expect(await volumeExists(standbyVolumeName(slug, s.id))).toBe(true);

      // Removed by hand (the named volume stays where it is): the row still says the database runs, so it is started again the same way,
      // and nothing is lost either.
      await capture('docker', ['rm', '-f', '-v', d.containerName!]);
      expect(await capture('docker', ['inspect', d.containerName!, '--format', '{{.Name}}']).then(() => 'there', () => 'gone')).toBe('gone');
      // The panel's next look starts it again; the one after sees it answer, and nothing is promoted.
      const again = await passes(s.id, 2 * MINUTE);
      expect(again.row).toMatchObject({ status: 'ready', handover: null, failoverReason: null });
      await until('the removed primary is started again and answers', async () => probeDatabaseCredentials(await database(d.id), 5, 1_000), MINUTE);
      expect(await sql(d.containerName!, 'SELECT count(*), max(n) FROM public.orders', 'app')).toBe('1200|1200');
      expect(await standby(s.id)).toMatchObject({ status: 'ready', handover: null, failoverReason: null });
      expect(await volumeExists(`nd-db-${slug}-data`)).toBe(true);
    },
    900_000,
  );
  it(
    'synchronous replication: a commit waits for the standby and loses nothing at its death; a standby that is away is not waited for from the next pass on, and is again once it streams; the removal lifts it, and a promoted volume never keeps it',
    async () => {
      const slug = SLUGS[10]!;
      const d0 = await seed(slug, [1, 1000]);
      const s = await createStandby(db, d0, 1, log);
      await waitStatus(s.id, 'ready');
      const d = await database(d0.id);
      const setting = () => sql(d.containerName!, 'SHOW synchronous_standby_names');
      // Off until an admin turns it on; on, the primary says so, and a commit costs a few milliseconds (measured: 2.1 ms asynchronous, 5.3 ms synchronous).
      expect(await setting()).toBe('');
      await configureFailover(db, d, 1, { synchronous: true }, log);
      expect(await setting()).toBe('FIRST 1 (walreceiver)');
      const before = Date.now();
      await more(d, [1001, 1100]);
      expect(Date.now() - before).toBeLessThan(5_000);
      // At the commit's return the standby flushed what the primary flushed: the crash of the primary would lose nothing acknowledged.
      expect((await sql(s.containerName, 'SELECT flushed_lsn FROM pg_stat_wal_receiver')).trim()).toBe((await sql(d.containerName!, 'SELECT pg_current_wal_flush_lsn()')).trim());
      // The standby stops: a commit waits for it (measured: for ever, and no statement timeout cuts it)…
      await capture('docker', ['stop', '--time', '120', s.containerName]);
      let ended = false;
      const waiting = more(d, [1101, 1200]).then(() => {
        ended = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(ended).toBe(false);
      // …until the pass finds the standby not streaming and tells the primary to wait for none: the waiting commit ends.
      await measureStandby(db, (await standby(s.id))!);
      expect(await setting()).toBe('');
      await waiting;
      expect(await totals(d)).toBe('1200|720600');
      // The row still says the database waits. The standby back and streaming, the measure sets it again.
      expect(await standby(s.id)).toMatchObject({ synchronous: true, streaming: false, error: 'The standby\u2019s container is not running. Remove the standby and create it again.' });
      await capture('docker', ['start', s.containerName]);
      await until(
        'the database waits for the standby again',
        async () => {
          await measureStandby(db, (await standby(s.id))!);
          return (await standby(s.id))?.streaming === true && (await setting()) === 'FIRST 1 (walreceiver)';
        },
        MINUTE,
      );
      expect(await standby(s.id)).toMatchObject({ streaming: true, error: null });
      // A base backup taken now carries the setting in the primary's postgresql.auto.conf.
      const label = await withDatabaseMaintenance(d, log, () => takePitrBaseBackupHeld(d, log));
      // The removal lifts it first.
      await removeStandby(db, await database(d.id), 1, log);
      expect(await setting()).toBe('');
      // A standby built from that backup carries the setting on its volume. Promoted, it would make every commit of the new primary wait for a standby that is not there:
      // the promotion tells the new primary to wait for none.
      const copy = await createStandby(db, await database(d.id), 1, log, undefined, { fromBaseBackup: label });
      await waitStatus(copy.id, 'ready');
      expect(await sql(copy.containerName, 'SHOW synchronous_standby_names')).toBe('FIRST 1 (walreceiver)');
      await promoteStandby(db, await database(d.id), { handover: 'planned' }, 1, log);
      await waitStatus(copy.id, 'promoted');
      const now = await database(d.id);
      expect(await sql(now.containerName!, 'SHOW synchronous_standby_names')).toBe('');
      const started = Date.now();
      await more(now, [1201, 1250]);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await totals(now)).toBe('1250|781875');
    },
    12 * MINUTE,
  );

});
