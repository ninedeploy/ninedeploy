/**
 * N12, integration: a standby of a NODE's PostgreSQL database on real Docker.
 *
 * The agent's own code runs in this process — its typed ops through `runOp`
 * (agent.ts), the registry, the binding by labels, the statements built by
 * name — so everything between the journal (lib/databaseStandby.ts) and
 * Docker is the real thing on the node's side too: the base backup, the
 * standby's volume filled by the helper both hosts share, its container on
 * the database's own bridge through `docker.runSpec`, the promotion, the row
 * switched in the column a node keeps, the archive the row names from then
 * on, and the node's retention keeping what a live standby replays from.
 * Only the sealed transport is replaced (by a function call); it has its own
 * tests.
 *
 * What the work item asks to be proved: identical data and roles on the
 * standby's volume; the stored credentials work and a wrong password does
 * not; a planned promotion loses nothing; an armed standby takes over from a
 * crash loop once the wait that was set has passed, and one is built again;
 * and nothing of a node row touches the panel host's Docker through the
 * journal's own hands.
 *
 * Streaming (the tenth slice), through the agent: the primary admits its
 * standby's connection (the catalogue's script, run on the node); the
 * standby's command names the primary and carries no secret, and its env
 * file gave the WAL receiver the password; a commit is on it within seconds.
 *
 * Like the other files here: excluded from the default run, gated on
 * RUN_INTEGRATION=1 + Docker.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, type Database, databases, databaseStandbys, type DB, runMigrations, servers, users } from '@ninedeploy/db';
import type { NodeStandbyAgent } from '../../src/lib/nodeDatabaseStandby.js';

const ENABLED = process.env.RUN_INTEGRATION === '1';
// Generated per run (test-only, never reused) so no credential is hardcoded.
const PASSWORD = `integ-${process.pid}-${Math.random().toString(36).slice(2)}`;
const READER_PASSWORD = `reader-${process.pid}-${Math.random().toString(36).slice(2)}`;
const SLUGS = ['it-nsb-planned', 'it-nsb-loop'];
/** The standby polls the archive every 5 s; a base backup of a small cluster takes seconds. */
const MINUTE = 60_000;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-node-standby-'));
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { config: { ...actual.config, paths: { ...actual.config.paths, dataDir: tmp, backupsDir: path.join(tmp, 'backups') } } };
});
vi.mock('../../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));

const { runOp } = await import('../../src/agent.js');
const { capture } = await import('../../src/lib/exec.js');
const { encrypt: encryptSecret } = await import('../../src/lib/crypto.js');
const { PITR_ARCHIVE_MOUNT, PITR_HELPER_FLAGS } = await import('../../src/engine/pitrArchive.js');
const { retentionPlan } = await import('../../src/engine/postgresPitr.js');
const { standbyConninfo, standbyContainerName, standbyVolumeName } = await import('../../src/engine/standbySpec.js');
const { createStandby, finalizeStandby, liveStandby, measureStandby, pinnedBaseBackups, promoteStandby, removeStandby, rewindStandby, standbyTick } = await import('../../src/lib/databaseStandby.js');
const { nodeDatabaseRuntime } = await import('../../src/lib/nodeDatabase.js');
const { nodeDatabaseStandbyDeps } = await import('../../src/lib/nodeDatabaseStandby.js');
const { NODE_PITR_REPLY, nodePitrTarget } = await import('../../src/lib/nodePitrContract.js');

let db: DB;
/** The journal's lines, printed when `ND_TEST_LOG` is set (where a run on real Docker stands). */
const log: (line: string) => void = process.env['ND_TEST_LOG'] ? (line) => console.log(new Date().toISOString().slice(11, 19), line) : () => undefined;

/** The node's agent, in this process: every op is the agent's own `runOp`, sealed. */
const baseAgent: NodeStandbyAgent = async (op, params, sink) => {
  const lines: string[] = [];
  const exitCode = await runOp(op, params, (line) => { lines.push(line); sink(line); }, { sealed: true });
  return { exitCode, lines };
};
const quiet = () => undefined;
const noCap = { assertCapable: async () => undefined, assertHost: async () => undefined };
/** The journal's hands for a node row, as the journal picks them (lib/nodeDatabaseStandby.ts), with the node's agent in this process. */
const depsFor = (row: Database) => nodeDatabaseStandbyDeps(db, row, { agent: baseAgent, ...noCap });
const runtime = (row: Database) => nodeDatabaseRuntime(db, row, { agent: (op, params, opts) => baseAgent(op, params, quiet, opts), ...noCap });

/** A query over the unix socket as the image's postgres user, as the managed role; the tuples only. From the host, as an operator would. */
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A container's named volumes and where they are mounted, sorted (Docker lists them by mount path). */
const mountsOf = async (name: string): Promise<string[]> =>
  (await capture('docker', ['inspect', name, '--format', '{{range .Mounts}}{{.Name}}={{.Destination}} {{end}}'], { timeoutMs: 15_000 })).trim().split(' ').filter((m) => m !== '').sort();

const rowOf = async (id: number): Promise<Database> => (await db.query.databases.findFirst({ where: eq(databases.id, id) }))!;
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

/** What a `db.pitr` action answered on the node, in this process. */
async function pitr(row: Database, action: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const exitCode = await runOp('db.pitr', { database: nodePitrTarget(row), action, ...extra }, (line) => lines.push(line), { sealed: true });
  const reply = lines.find((line) => line.startsWith(NODE_PITR_REPLY));
  const value = reply ? (JSON.parse(reply.slice(NODE_PITR_REPLY.length)) as Record<string, unknown>) : {};
  if (exitCode !== 0) throw new Error(`db.pitr ${action} failed on the node: ${JSON.stringify(value['error'] ?? lines)}`);
  return value;
}
/** The archive's inventory as the node reads it, with dates as the panel makes them. */
const inventoryOf = async (row: Database) => {
  const { inventory } = await pitr(row, 'inventory');
  const inv = inventory as { segments: Array<{ name: string; timeline: number }>; baseBackups: Array<{ label: string; timeline: number; startedAt: string; finishedAt: string }> };
  return { segments: inv.segments, baseBackups: inv.baseBackups.map((b) => ({ ...b, startedAt: new Date(b.startedAt), finishedAt: new Date(b.finishedAt) })) };
};

/** The names in the archive's `wal/` directory, through a networkless one-off container. */
const archiveListing = async (archive: string): Promise<string> =>
  (await capture('docker', ['run', '--rm', ...PITR_HELPER_FLAGS, '--user', 'postgres', '-v', `${archive}:${PITR_ARCHIVE_MOUNT}:ro`, '--entrypoint', 'sh', 'postgres:18', '-c', 'ls -1 /nd-wal-archive/wal | sort | tr "\\n" " "'], { timeoutMs: 60_000 })).trim();

/** Make the base backup `label` read as taken three days ago: what the retention goes by (the times in its history file, found by the label it carries). */
async function age(archive: string, label: string): Promise<void> {
  const when = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  await capture(
    'docker',
    ['run', '--rm', ...PITR_HELPER_FLAGS, '--user', 'postgres', '-v', `${archive}:${PITR_ARCHIVE_MOUNT}`, '--entrypoint', 'sh', 'postgres:18', '-c',
      'set -e; cd /nd-wal-archive/wal; for f in *.backup.gz; do if gzip -dc "$f" | grep -q "^LABEL: $1$"; then gzip -dc "$f" | sed -e "s/^START TIME: .*/START TIME: $2 GMT/" -e "s/^STOP TIME: .*/STOP TIME: $2 GMT/" | gzip > "$f.new" && mv "$f.new" "$f"; fi; done; true', 'sh', label, when],
    { timeoutMs: 60_000 },
  );
}

/** Start the row as a node does (with archiving), seed it, and wait until it answers. */
async function bringUp(slug: string, rows: [number, number]): Promise<Database> {
  const id = 30 + SLUGS.indexOf(slug);
  await db.insert(databases).values({
    id, ownerUserId: 1, name: slug, slug, engine: 'postgres', status: 'stopped', version: '18', pitrEnabled: true, serverId: 3,
    containerName: null, volumeName: null, nodeContainerName: `nd-db-${slug}`, nodeVolumeName: `nd-db-${slug}-data`,
    username: 'nine', passwordEncrypted: encryptSecret(PASSWORD), dbName: 'app',
  } as never);
  const row = (await rowOf(id))!;
  await runtime(row).start(log);
  // The start route records `running`; the runtime itself does not write the row.
  await db.update(databases).set({ status: 'running' }).where(eq(databases.id, id));
  // Not over the socket: on a fresh volume the image first runs a temporary server there (the socket only) before the
  // database exists, and a socket probe takes it for ready. The product's credential probe asks over TCP.
  await until('the seeded database answers over TCP', () => runtime(row).probeCredentials(5, 1_000), 2 * MINUTE);
  await sql(`nd-db-${slug}`, 'CREATE TABLE public.orders (id serial primary key, n int)', 'app');
  await sql(`nd-db-${slug}`, `CREATE ROLE reader LOGIN PASSWORD '${READER_PASSWORD}'; GRANT pg_read_all_data TO reader`, 'app');
  await sql(`nd-db-${slug}`, `INSERT INTO public.orders (n) SELECT generate_series(${rows[0]}, ${rows[1]})`, 'app');
  return rowOf(id);
}
const totals = (container: string) => sql(container, 'SELECT count(*), sum(n) FROM public.orders', 'app');

async function cleanup(slug: string) {
  for (const name of [`nd-db-${slug}`, `nd-db-${slug}-standby`]) await capture('docker', ['rm', '-f', '-v', name]).catch(() => undefined);
  await capture('docker', ['network', 'rm', `nd-dbnet-${slug}`]).catch(() => undefined);
  const volumes = (await capture('docker', ['volume', 'ls', '--format', '{{.Name}}']).catch(() => '')).split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`nd-db-${slug}-data`));
  for (const volume of volumes) await capture('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
}

describe.skipIf(!ENABLED)('a standby of a node’s database (real Docker, the agent in this process)', () => {
  beforeAll(async () => {
    ({ db } = createDb({ url: ':memory:' }));
    await runMigrations(db, fileURLToPath(new URL('../../../../packages/db/src/migrations', import.meta.url)));
    await db.insert(users).values({ id: 1, email: 'owner@example.com', passwordHash: 'x' });
    // The node's agent, as the panel last heard it: new enough to stream a standby.
    await db.insert(servers).values({ id: 3, name: 'edge-1', host: '10.0.0.5', port: 4600, tokenEncrypted: encryptSecret('t'), status: 'online', agentVersion: '0.22.0', agentCaps: [], agentCheckedAt: new Date() } as never);
    await capture('docker', ['pull', 'postgres:18']);
  }, 900_000);

  afterAll(async () => {
    for (const slug of SLUGS) await cleanup(slug);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold a closed libsql file briefly */
    }
  }, 300_000);

  it(
    'is built beside its primary through the agent, and promoted with the handover: the row switches in its own column, names its archive, and the retention keeps what the standby replays from',
    async () => {
      const slug = SLUGS[0]!;
      let row = await bringUp(slug, [1, 500]);
      const container = `nd-db-${slug}`;
      const archive = `nd-db-${slug}-data-wal`;
      const before = await totals(container);
      const deps = depsFor(row);
      const created = await createStandby(db, row, 1, log, deps);
      await waitStatus(created.id, 'ready');
      const stand = standbyContainerName(slug);
      const sbVolume = standbyVolumeName(slug, created.id);

      // The standby's container: on the database's own bridge, its own volume and the archive, labelled as this database's standby.
      expect((await capture('docker', ['inspect', stand, '--format', '{{range $k, $_ := .NetworkSettings.Networks}}{{$k}} {{end}}'])).trim()).toBe(`nd-dbnet-${slug}`);
      expect(await mountsOf(stand)).toEqual([`${sbVolume}=/var/lib/postgresql`, `${archive}=${PITR_ARCHIVE_MOUNT}`].sort());
      expect((await capture('docker', ['inspect', stand, '--format', '{{index .Config.Labels "ninedeploy.managed"}}|{{index .Config.Labels "ninedeploy.database.id"}}|{{index .Config.Labels "ninedeploy.database.slug"}}|{{index .Config.Labels "ninedeploy.database.standby"}}'])).trim()).toBe(`database|${row.id}|${slug}|${created.id}`);
      // A second copy, read-only, with the database's rows, roles and credentials: the stored password works over TCP and a wrong one does not.
      await until('the standby has the rows of the database', async () => (await sql(stand, 'SELECT count(*) FROM public.orders', 'app')) === '500', MINUTE);
      expect(await proves(stand, 'nine', PASSWORD)).toBe(true);
      expect(await proves(stand, 'nine', 'not-the-password')).toBe(false);
      expect(await proves(stand, 'reader', READER_PASSWORD)).toBe(true);
      await expect(sql(stand, 'CREATE TABLE public.never (x int)', 'app')).rejects.toThrow(/read-only/);

      // Streaming, through the agent: the primary admits its standby's connection with one line, once (the catalogue's script ran on the node);
      // the standby's command names the primary and carries no secret; its env file gave the WAL receiver the password; a commit is on it within seconds.
      expect((await capture('docker', ['exec', container, 'sh', '-c', 'grep -c "ninedeploy: standby streaming" "$PGDATA/pg_hba.conf"'], { timeoutMs: 30_000 })).trim()).toBe('1');
      const command = (await capture('docker', ['inspect', stand, '--format', '{{json .Config.Cmd}}'])).trim();
      expect(command).toContain(`primary_conninfo=${standbyConninfo(container, 'nine')}`);
      expect(command).not.toContain(PASSWORD);
      const env = (await capture('docker', ['inspect', stand, '--format', '{{range .Config.Env}}{{println .}}{{end}}'], { timeoutMs: 15_000 })).trim().split('\n');
      expect(env.filter((line) => line.startsWith('PGPASSWORD='))).toEqual([`PGPASSWORD=${PASSWORD}`]);
      await until('the standby streams', async () => {
        await measureStandby(db, (await standby(created.id))!, deps);
        return (await standby(created.id))?.streaming === true;
      }, MINUTE);
      const at = Date.now();
      await sql(container, 'INSERT INTO public.orders (n) VALUES (999999)', 'app');
      await until('the commit is on the standby', async () => (await sql(stand, 'SELECT count(*) FROM public.orders WHERE n = 999999', 'app')) === '1', 30_000);
      console.log(`[standby node integ] a commit reached the standby in ${Date.now() - at} ms, no WAL switch`);
      // Back to the rows the rest of this scenario counts on, on both.
      await sql(container, 'DELETE FROM public.orders WHERE n = 999999', 'app');
      await until('the standby is back at the rows before', async () => (await sql(stand, 'SELECT count(*) FROM public.orders', 'app')) === '500', 30_000);

      // The retention of the node keeps what a live standby still replays from. A second base backup is taken, and the one the standby
      // was built from is made to read three days old: the retention alone would remove it now.
      await pitr(row, 'baseBackup');
      const first = (await liveStandby(db, row.id))!.baseBackup;
      const second = (await inventoryOf(row)).baseBackups.find((b) => b.label !== first)!;
      await age(archive, first);
      const aged = await inventoryOf(row);
      expect(retentionPlan(aged, 1, new Date()).removeBases.map((b) => b.label)).toEqual([first]);
      await pitr(row, 'prune', { retentionDays: 1, keepBases: await pinnedBaseBackups(db, row.id) });
      expect((await inventoryOf(row)).baseBackups.map((b) => b.label)).toEqual([first, second.label]);
      // The same call without the pin removes it: that is what the pin is worth. (The standby replays on; it is past that WAL.)
      await pitr(row, 'prune', { retentionDays: 1 });
      expect((await inventoryOf(row)).baseBackups.map((b) => b.label)).toEqual([second.label]);

      // The handover, on the node: nothing committed is lost.
      const promoted = await promoteStandby(db, row, { handover: 'planned' }, 1, log, deps);
      await waitStatus(promoted.id, 'promoted');
      row = await rowOf(row.id);
      expect(row).toMatchObject({ status: 'running', serverId: 3, containerName: null, volumeName: null, nodeVolumeName: sbVolume, pitrArchiveVolume: archive });
      expect(await standby(promoted.id)).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: `nd-db-${slug}-data`, phase: null, error: null });
      // Under the database's name runs the standby's volume now, with the archive the row names; no standby container is left.
      expect(await mountsOf(container)).toEqual([`${sbVolume}=/var/lib/postgresql`, `${archive}=${PITR_ARCHIVE_MOUNT}`].sort());
      expect((await capture('docker', ['inspect', container, '--format', '{{json .Config.Cmd}}'])).trim()).toBe('["-c","archive_mode=on","-c","archive_command=f=/nd-wal-archive/wal/%f.gz; if [ -f \\"$f\\" ]; then gzip -dc \\"$f\\" | cmp -s - \\"%p\\"; else gzip -c \\"%p\\" > \\"$f.part\\" && sync \\"$f.part\\" && mv \\"$f.part\\" \\"$f\\"; fi","-c","archive_timeout=60"]');
      expect(await capture('docker', ['inspect', stand, '--format', '{{.Name}}']).then(() => true, () => false)).toBe(false);
      // Identical data and roles on the standby's volume; the credentials work and a wrong one does not.
      expect(await totals(container)).toBe(before);
      expect(await runtime(row).probeCredentials(10, 1_000)).toBe(true);
      expect(await proves(container, 'nine', 'definitely-wrong')).toBe(false);
      expect(await proves(container, 'reader', READER_PASSWORD)).toBe(true);
      // The archive continues on the new timeline, under the name the row keeps: the node's archive operations bind to it.
      expect(await archiveListing(archive)).toContain('00000002.history.gz');
      const after = await inventoryOf(row);
      expect(after.segments.some((s) => s.timeline === 2)).toBe(true);
      expect(after.baseBackups.at(-1)).toMatchObject({ timeline: 2 });
      // The previous volume is kept: it is brought back as the standby through the agent, on that same volume (no copy is made), streaming.
      expect((await capture('docker', ['volume', 'inspect', `nd-db-${slug}-data`, '--format', '{{.Name}}'])).trim()).toBe(`nd-db-${slug}-data`);
      const kept = `nd-db-${slug}-data`;
      const rewindDeps = depsFor(row);
      const rewindAt = Date.now();
      const back = await rewindStandby(db, row, 1, log, rewindDeps);
      expect(back).toMatchObject({ status: 'building', phase: 'rewind', volumeName: kept, baseBackup: '' });
      await waitStatus(back.id, 'ready');
      console.log(`[standby node integ] the previous volume was brought back in ${Date.now() - rewindAt} ms, through the agent`);
      expect(await standby(back.id)).toMatchObject({ status: 'ready', phase: null, volumeName: kept, baseBackup: '', streaming: true, error: null });
      // The standby's container runs on the previous volume, and names it; the agent binds its statements to that.
      expect(await mountsOf(stand)).toEqual([`${kept}=/var/lib/postgresql`, `${archive}=${PITR_ARCHIVE_MOUNT}`].sort());
      expect((await capture('docker', ['inspect', stand, '--format', '{{index .Config.Labels "ninedeploy.database.volume"}}'])).trim()).toBe(kept);
      expect(await totals(stand)).toBe(before);
      // The helper's env file, which carried the password, is gone; the agent's env dir keeps none of it.
      const envDir = path.join(process.cwd(), '.agent-env');
      if (existsSync(envDir)) expect(readdirSync(envDir).filter((name) => name.startsWith('standby-rewind-'))).toEqual([]);
      // A commit is on it within seconds.
      await sql(container, 'INSERT INTO public.orders (n) VALUES (999999)', 'app');
      await until('the commit is on the returned standby', async () => (await sql(stand, 'SELECT count(*) FROM public.orders WHERE n = 999999', 'app')) === '1', 30_000);
      await sql(container, 'DELETE FROM public.orders WHERE n = 999999', 'app');
      await until('the returned standby is back at the rows before', async () => (await sql(stand, 'SELECT count(*) FROM public.orders', 'app')) === '500', 30_000);

      // Promoted again, with the handover: the database runs on the volume it ran on before all this, and takes writes: the handover's
      // read-only switch did not come back with the volume. Now the standby's former volume is the kept one, until the finalize, which deletes it on the node.
      const again = await promoteStandby(db, row, { handover: 'planned' }, 1, log, rewindDeps);
      await waitStatus(again.id, 'promoted');
      row = await rowOf(row.id);
      expect(row).toMatchObject({ status: 'running', nodeVolumeName: kept, pitrArchiveVolume: archive });
      expect(await sql(container, "SELECT current_setting('default_transaction_read_only')")).toBe('off');
      await sql(container, 'INSERT INTO public.orders (n) VALUES (777777)', 'app');
      expect(await totals(container)).toBe('501|903027');
      expect(await standby(again.id)).toMatchObject({ status: 'promoted', handover: 'planned', previousVolume: sbVolume, phase: null, error: null });
      expect(await mountsOf(container)).toEqual([`${kept}=/var/lib/postgresql`, `${archive}=${PITR_ARCHIVE_MOUNT}`].sort());
      await finalizeStandby(db, row, 1, log, depsFor(row));
      expect((await capture('docker', ['volume', 'inspect', sbVolume, '--format', '{{.Name}}']).then(() => true, () => false))).toBe(false);
      expect((await capture('docker', ['volume', 'inspect', kept, '--format', '{{.Name}}'])).trim()).toBe(kept);
    },
    900_000,
  );

  it(
    'armed: the automatic failover from a crash loop on the node once the wait that was set has passed, a standby built again and armed, and the previous volume finalized while it is live',
    async () => {
      const slug = SLUGS[1]!;
      let row = await bringUp(slug, [1, 1000]);
      const container = `nd-db-${slug}`;
      const archive = `nd-db-${slug}-data-wal`;
      const deps = depsFor(row);
      // Armed with a shorter wait than the default: sixty seconds, not two minutes.
      const s = await createStandby(db, row, 1, log, deps, { autoFailover: true, settings: { goneAfterMs: 60_000, silentAfterMs: 60_000 } });
      await waitStatus(s.id, 'ready');
      // Everything committed is archived before the crash: a switch, and the standby has replayed it.
      await sql(container, 'SELECT pg_switch_wal()');
      await until('the standby replayed the switch', async () => {
        await measureStandby(db, (await standby(s.id))!, deps);
        return (await standby(s.id))?.lagBytes === 0;
      }, 2 * MINUTE);
      // The server is made unable to start again (a library it must preload; harmless while it runs), then the postmaster
      // dies on its own: the restart policy starts the container again, and the server dies again every time.
      await sql(container, "ALTER SYSTEM SET shared_preload_libraries = 'no_such_library_9'");
      await sql(container, 'SELECT pg_reload_conf()');
      // The command dies with the container it stops (exit 137): that is the death, not a failure of the command.
      await capture('docker', ['exec', '-u', 'postgres', container, 'pg_ctl', '-D', '/var/lib/postgresql/18/docker', 'stop', '-m', 'immediate'], { timeoutMs: 60_000 }).catch(() => undefined);
      await until('the container restarts on its own', async () => (await capture('docker', ['inspect', container, '--format', '{{.RestartCount}}'])).trim() !== '0', MINUTE);

      // The scheduler's passes, thirty seconds apart as the plugin runs them: the third look, sixty seconds after the first, takes over.
      const looked = Date.now();
      for (;;) {
        await standbyTick(db, log, deps);
        const current = (await standby(s.id))!;
        if (current.status === 'failed') throw new Error(`standby #${s.id} failed: ${current.error}`);
        if (current.status === 'promoting') {
          expect(Date.now() - looked).toBeGreaterThanOrEqual(60_000);
          expect(current).toMatchObject({ handover: 'unplanned' });
          break;
        }
        if (Date.now() - looked > 5 * MINUTE) throw new Error('The standby was not promoted within five minutes.');
        expect(current.status).toBe('ready');
        await sleep(30_000);
      }
      // The passes go on while it runs, as the plugin's do: a promotion a failure left `promoting` is continued by the next pass.
      await until('the promotion is done, to its base backup on the new timeline', async () => {
        await standbyTick(db, log, deps);
        const current = await standby(s.id);
        if (current?.status === 'failed') throw new Error(`standby #${s.id} failed: ${current.error}`);
        return current?.status === 'promoted' && current.phase === null;
      }, 5 * MINUTE);
      row = await rowOf(row.id);
      expect(await standby(s.id)).toMatchObject({ status: 'promoted', handover: 'unplanned', previousVolume: `nd-db-${slug}-data`, phase: null, error: null });
      expect(row).toMatchObject({ status: 'running', containerName: null, volumeName: null, nodeVolumeName: standbyVolumeName(slug, s.id), pitrArchiveVolume: archive });
      // Everything the primary had archived, which was everything: the last rows too.
      expect(await totals(container)).toBe('1000|500500');
      expect(await runtime(row).probeCredentials(10, 1_000)).toBe(true);
      expect(await proves(container, 'nine', 'definitely-wrong')).toBe(false);
      expect(await archiveListing(archive)).toContain('00000002.history.gz');
      // An armed standby means the database is to keep one: from the base backup the promotion took on the new timeline
      // a new standby was built at once on the node, and armed, with the same waits.
      const next = (await liveStandby(db, row.id))!;
      expect(next).toMatchObject({ databaseId: row.id, autoFailover: true, volumeName: standbyVolumeName(slug, next.id), goneAfterMs: 60_000, silentAfterMs: 60_000, pauseAfter: 3 });
      await waitStatus(next.id, 'ready');
      const stand = standbyContainerName(slug);
      await until('the standby built again has the rows of the database', async () => (await sql(stand, 'SELECT count(*) FROM public.orders', 'app')) === '1000', MINUTE);
      expect(await proves(stand, 'nine', PASSWORD)).toBe(true);
      // The previous volume goes while the standby built since is live, and the standby with its container and its volume when removed.
      await finalizeStandby(db, row, 1, log, deps);
      expect(await capture('docker', ['volume', 'inspect', `nd-db-${slug}-data`, '--format', '{{.Name}}']).then(() => true, () => false)).toBe(false);
      expect((await liveStandby(db, row.id))?.status).toBe('ready');
      await removeStandby(db, row, 1, log, deps);
      expect(await capture('docker', ['inspect', stand, '--format', '{{.Name}}']).then(() => true, () => false)).toBe(false);
      expect(await capture('docker', ['volume', 'inspect', next.volumeName, '--format', '{{.Name}}']).then(() => true, () => false)).toBe(false);
      expect(await liveStandby(db, row.id)).toBeNull();
      // The database itself runs on, on the node.
      expect(await totals(container)).toBe('1000|500500');
    },
    900_000,
  );
});
