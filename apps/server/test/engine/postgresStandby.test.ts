/**
 * N12: engine/postgresStandby.ts — what a standby is called, how its volume is
 * filled, how its container is run, and what is asked of the standby's and of
 * the primary's server. The shell is swapped for one that records.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ninedeploy/db';

const h = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: string[]; input?: string }>, answers: {} as Record<string, string>, envFiles: [] as string[] }));

vi.mock('../../src/lib/dockerPull.js', () => ({ ensureDockerImage: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/crypto.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/crypto.js')>('../../src/lib/crypto.js');
  return { ...actual, decrypt: (v: string) => v.replace(/^enc:/, '') };
});
// What the standby's env file holds is what this test is about: the file itself is not written.
vi.mock('../../src/lib/secretFile.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/secretFile.js')>('../../src/lib/secretFile.js');
  return { ...actual, writeSecretFile: vi.fn((_dir: string, name: string, content: string) => { h.envFiles.push(content); return { path: `<tmp>/${name}`, cleanup: () => undefined }; }) };
});
vi.mock('../../src/lib/exec.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/exec.js')>('../../src/lib/exec.js');
  const answer = (cmd: string, args: string[], input?: Buffer | string) => {
    h.calls.push({ cmd, args, input: input ? Buffer.from(input).toString() : undefined });
    const key = args.join(' ');
    for (const [needle, reply] of Object.entries(h.answers)) if (key.includes(needle)) {
      if (reply.startsWith('!')) throw new Error(reply.slice(1));
      return reply;
    }
    return '';
  };
  return {
    ...actual,
    capture: vi.fn(async (cmd: string, args: string[], _opts?: unknown, input?: Buffer) => answer(cmd, args, input)),
    run: vi.fn(async (cmd: string, args: string[], _opts?: unknown, sink?: (line: string) => void) => {
      try { answer(cmd, args); } catch (err) { sink?.((err as Error).message); throw err; }
    }),
  };
});

import {
  allowStandbyReplication, containerExists, containerFacts, createStandbyVolume, prepareStandbyArgs, prepareStandbyVolume, primaryLsn, promoteStandby, removePrimaryContainer, resetRestoreSetting,
  rewindArgs, rewindPreviousVolume, runStandbyArgs, setPrimaryReadOnly, setSynchronous, standbyContainerName, standbyLabels, standbyServerArgs, standbySettings, standbySpec, standbyState, standbyVolumeName, startStandby,
  stopAndRemoveStandby, streamingNow, switchWal, synchronousNow,
} from '../../src/engine/postgresStandby.js';
import { PITR_ARCHIVE_COMMAND, PITR_RESTORE_COMMAND } from '../../src/engine/pitrArchive.js';
import { STANDBY_REWIND_FLAGS, STANDBY_REWIND_SCRIPT, cmdStreams, previousVolumeOf, standbyCmdAsExpected, standbyConninfo, standbyRewindArgs } from '../../src/engine/standbySpec.js';
import { STANDBY_REPLICATION_SCRIPT, standbyReplicationArgs } from '../../src/lib/databaseStandbyNames.js';

const row = (over: Partial<Database> = {}): Database => ({
  id: 7, name: 'main', slug: 'main', engine: 'postgres', version: '18', status: 'running', containerName: 'nd-db-main', volumeName: 'nd-db-main-data',
  username: null, passwordEncrypted: 'enc:secret', dbName: 'app', memLimitMb: 512, cpuLimitMilli: 1500, cpuShares: 1024, ownerUserId: 3, pitrEnabled: true,
  pitrArchiveVolume: null, serverId: null, ...over,
} as unknown as Database);

beforeEach(() => {
  h.calls = [];
  h.answers = {};
  h.envFiles = [];
});

describe('names', () => {
  it('the standby is a managed database container, and its volume resolves to its database', () => {
    expect(standbyContainerName('main')).toBe('nd-db-main-standby');
    expect(standbyVolumeName('main', 4)).toBe('nd-db-main-data-sb4');
    const spec = standbySpec(row(), 4);
    // PostgreSQL 18's cluster layout: the volume holds the whole cluster, the data directory is the release's.
    expect(spec).toEqual({ name: 'nd-db-main-standby', image: 'postgres:18', volume: 'nd-db-main-data-sb4', archive: 'nd-db-main-data-wal', mount: '/var/lib/postgresql', dataDir: '/var/lib/postgresql/18/docker' });
    expect(standbySpec(row({ version: '16', pitrArchiveVolume: 'nd-db-main-data-wal', volumeName: 'nd-db-main-data-sb2' }), 5)).toMatchObject({ archive: 'nd-db-main-data-wal', mount: '/var/lib/postgresql/data', dataDir: '/var/lib/postgresql/data' });
  });

  it('the server archives while it is a standby, and answers reads; with streaming, the WAL receiver knows where the primary is', () => {
    const alone = ['-c', 'archive_mode=always', '-c', `archive_command=${PITR_ARCHIVE_COMMAND}`, '-c', 'hot_standby=on'];
    expect(standbyServerArgs()).toEqual(alone);
    expect(standbyServerArgs(null)).toEqual(alone);
    // The primary's container on the network they share, the image's port, and the database's own user; never the password.
    const conninfo = standbyConninfo('nd-db-main', 'nine');
    expect(conninfo).toBe('host=nd-db-main port=5432 user=nine');
    expect(standbyServerArgs(conninfo)).toEqual([...alone, '-c', `primary_conninfo=${conninfo}`]);
    expect(() => standbyConninfo('nd-db-main', 'nine; rm -rf /')).toThrow('cannot go into a connection string');
    expect(() => standbyConninfo('other', 'nine')).toThrow('Not the container of a managed database');
    // What Docker says of a command: whether it streams, and whether it is one the product starts a standby of with.
    expect(cmdStreams(alone)).toBe(false);
    expect(cmdStreams(standbyServerArgs(conninfo))).toBe(true);
    expect(standbyCmdAsExpected(alone, 'nd-db-main', 'nine')).toBe(true);
    expect(standbyCmdAsExpected(standbyServerArgs(conninfo), 'nd-db-main', 'nine')).toBe(true);
    expect(standbyCmdAsExpected(standbyServerArgs(standbyConninfo('nd-db-other', 'nine')), 'nd-db-main', 'nine')).toBe(false);
    expect(standbyCmdAsExpected(['-c', 'archive_mode=on'], 'nd-db-main', 'nine')).toBe(false);
  });
});

describe('the standby’s volume', () => {
  const spec = standbySpec(row(), 4);

  it('is created with the database’s labels, the standby’s own, and the standby’s container name', async () => {
    await createStandbyVolume(row(), spec, 4, () => undefined);
    const args = h.calls.at(-1)!.args;
    expect(args.slice(0, 2)).toEqual(['volume', 'create']);
    expect(args.at(-1)).toBe('nd-db-main-data-sb4');
    const labels = Object.fromEntries(args.filter((a) => a.includes('=')).map((a) => a.split('=') as [string, string]));
    expect(labels).toMatchObject({
      'ninedeploy.managed': 'database', 'ninedeploy.database.id': '7', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.standby': '4',
      'ninedeploy.database.container': 'nd-db-main-standby', 'ninedeploy.database.image': 'postgres:18', 'ninedeploy.database.engine': 'postgres', 'ninedeploy.owner': '3',
    });
  });

  it('is filled from the base backup by a root helper with no network, made a standby by signal and setting', async () => {
    const args = prepareStandbyArgs(spec, 'nd-20261128T110000000Z');
    expect(args.slice(0, 11)).toEqual(['run', '--rm', '-i', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256']);
    expect(args).toEqual(expect.arrayContaining(['--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--user', '0', '--label', 'ninedeploy.role=pitr-standby-build']));
    // The standby's volume is written; the archive is read only.
    expect(args).toContain('-v', 'nd-db-main-data-sb4:/var/lib/postgresql');
    expect(args).toContain('-v', 'nd-db-main-data-wal:/nd-wal-archive:ro');
    expect(args.slice(-6)).toEqual([
      '-c',
      'set -eu; mkdir -p "$1"; tar -xzf "$2" -C "$1"; touch "$1/standby.signal"; cat >> "$1/postgresql.auto.conf"; chown -R postgres:postgres "$3"; chmod 700 "$1"',
      'prepare', '/var/lib/postgresql/18/docker', '/nd-wal-archive/base/nd-20261128T110000000Z/base.tar.gz', '/var/lib/postgresql',
    ]);
    expect(standbySettings).toBe(`restore_command = '${PITR_RESTORE_COMMAND}'\n`);
    await prepareStandbyVolume(spec, 'nd-20261128T110000000Z', () => undefined);
    expect(h.calls.at(-1)!.input).toBe(standbySettings);
  });
});

describe('the standby’s container', () => {
  const spec = standbySpec(row(), 4);

  it('comes back with the daemon, carries the database’s limits, both volumes and the standby’s flags; the password travels in an env-file', async () => {
    const args = runStandbyArgs(row(), spec, 4, null);
    expect(args.slice(0, 8)).toEqual(['run', '-d', '--name', 'nd-db-main-standby', '--network', 'ninedeploy', '--restart', 'unless-stopped']);
    expect(args).toEqual(expect.arrayContaining(['--cpu-shares', '1024', '--cpus', '1.5', '--memory', '512m', '--memory-swap', '512m']));
    expect(args).toEqual(expect.arrayContaining(['--label', 'ninedeploy.managed=database', '--label', 'ninedeploy.database.id=7', '--label', 'ninedeploy.database.standby=4']));
    // The archive is writable: a promotion archives onto the new timeline.
    expect(args).toEqual(expect.arrayContaining(['-v', 'nd-db-main-data-sb4:/var/lib/postgresql', '-v', 'nd-db-main-data-wal:/nd-wal-archive']));
    expect(args.filter((a) => a.includes(':ro'))).toEqual([]);
    expect(args.slice(args.indexOf('postgres:18') + 1)).toEqual(standbyServerArgs());
    expect(args).not.toContain('--env-file');

    await startStandby(row(), spec, 4, () => undefined);
    const run = h.calls.find((c) => c.args[0] === 'run' && c.args.includes('-d'))!.args;
    expect(run).toContain('--env-file');
    // The password is in the 0600 file the path points at, never on the argv.
    expect(run.some((a) => a.includes('secret'))).toBe(false);
    expect(h.calls.find((c) => c.args[0] === 'rm')!.args).toEqual(['rm', '-f', 'nd-db-main-standby']);
    // On the archive alone: the database's own environment, and no more.
    expect(h.envFiles).toEqual(['POSTGRES_USER=nine\nPOSTGRES_PASSWORD=secret\nPOSTGRES_DB=app\n']);
  });

  it('with streaming, the command names the primary and the env file carries the password once more for the WAL receiver', async () => {
    const spec = standbySpec(row(), 4);
    const conninfo = standbyConninfo('nd-db-main', 'nine');
    const args = runStandbyArgs(row(), spec, 4, null, true);
    expect(args.slice(args.indexOf('postgres:18') + 1)).toEqual(standbyServerArgs(conninfo));
    expect(args.at(-1)).toBe(`primary_conninfo=${conninfo}`);
    // Without a container of the primary there is nothing to stream to.
    expect(() => runStandbyArgs(row({ containerName: null }), spec, 4, null, true)).toThrow('no container name');
    await startStandby(row(), spec, 4, () => undefined, true);
    const run = h.calls.find((c) => c.args[0] === 'run' && c.args.includes('-d'))!.args;
    expect(run.some((a) => a.includes('secret'))).toBe(false);
    // The same password the container already carries for the day it is promoted, nothing new.
    expect(h.envFiles).toEqual(['POSTGRES_USER=nine\nPOSTGRES_PASSWORD=secret\nPOSTGRES_DB=app\nPGPASSWORD=secret\n']);
    // A row that names its own user streams as that user.
    expect(runStandbyArgs(row({ username: 'app_owner' }), spec, 4, null, true).at(-1)).toBe('primary_conninfo=host=nd-db-main port=5432 user=app_owner');
  });

  it('stops cleanly and is removed with its anonymous volumes; the primary’s container goes the same way, its volume stays', async () => {
    await stopAndRemoveStandby('nd-db-main-standby', () => undefined);
    expect(h.calls.map((c) => c.args.slice(0, 3))).toEqual([['stop', '--time', '120'], ['rm', '-f', '-v', 'nd-db-main-standby'].slice(0, 3)]);
    h.calls = [];
    await removePrimaryContainer(row(), () => undefined);
    expect(h.calls.map((c) => c.args)).toEqual([['stop', '--time', '120', 'nd-db-main'], ['rm', '-f', '-v', 'nd-db-main']]);
    expect(h.calls.some((c) => c.args[0] === 'volume')).toBe(false);
    // F2048: a container that is still there would share its volume with the next one: said, not swallowed. One that was gone already is no failure.
    h.answers = { 'rm -f -v nd-db-main-standby': '!Docker kept it' };
    await expect(stopAndRemoveStandby('nd-db-main-standby', () => undefined)).rejects.toThrow('Docker kept it');
    h.answers = { 'rm -f -v nd-db-main-standby': '!Error response from daemon: No such container: nd-db-main-standby' };
    await stopAndRemoveStandby('nd-db-main-standby', () => undefined);
    // r22: a promotion resumes with the primary's container already gone (a run cut
    // after its removal, or a failover of a primary the daemon lost), so its removal
    // says the same of a missing container — and still fails loudly for any other reason.
    h.answers = {
      'stop --time 120 nd-db-main': '!Error response from daemon: No such container: nd-db-main',
      'rm -f -v nd-db-main': '!Error response from daemon: No such container: nd-db-main',
    };
    await removePrimaryContainer(row(), () => undefined);
    h.answers = { 'rm -f -v nd-db-main': '!Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' };
    await expect(removePrimaryContainer(row(), () => undefined)).rejects.toThrow('Cannot connect');
  });
});

describe('the previous volume brought back', () => {
  /** A database whose standby was promoted: it runs on the standby's volume, and keeps the archive its primary wrote. */
  const promoted = row({ volumeName: 'nd-db-main-data-sb4', pitrArchiveVolume: 'nd-db-main-data-wal' });
  const own = { 'ninedeploy.managed': 'database', 'ninedeploy.database.id': '7', 'ninedeploy.database.slug': 'main', 'ninedeploy.database.engine': 'postgres' };

  it('is the standby’s volume, named in the container’s labels; a rewind is of this database’s own volume only', () => {
    const spec = standbySpec(promoted, 9, 'nd-db-main-data');
    expect(spec).toMatchObject({ name: 'nd-db-main-standby', image: 'postgres:18', volume: 'nd-db-main-data', archive: 'nd-db-main-data-wal', mount: '/var/lib/postgresql', dataDir: '/var/lib/postgresql/18/docker' });
    const args = runStandbyArgs(promoted, spec, 9, null, true);
    expect(args).toContain('--label', 'ninedeploy.database.volume=nd-db-main-data', '--label', 'ninedeploy.database.standby=9');
    expect(args).toContain('-v', 'nd-db-main-data:/var/lib/postgresql');
    // A standby on a volume of its own names that one.
    expect(standbyLabels(row(), 4)['ninedeploy.database.volume']).toBe('nd-db-main-data-sb4');
    // What counts as this database's previous volume: a managed PostgreSQL volume of that database (the panel host's labels name the slug, a node's the id too).
    expect(previousVolumeOf(own, promoted)).toBe(true);
    expect(previousVolumeOf({ 'ninedeploy.managed': 'database', 'ninedeploy.database.slug': 'main' }, promoted)).toBe(true);
    expect(previousVolumeOf({ ...own, 'ninedeploy.database.id': '8' }, promoted)).toBe(false);
    expect(previousVolumeOf({ ...own, 'ninedeploy.database.slug': 'other' }, promoted)).toBe(false);
    expect(previousVolumeOf({ ...own, 'ninedeploy.database.engine': 'mysql' }, promoted)).toBe(false);
    expect(previousVolumeOf({ 'ninedeploy.managed': 'database' }, promoted)).toBe(false);
    expect(previousVolumeOf({ 'ninedeploy.managed': 'pitr-archive', 'ninedeploy.database.slug': 'main' }, promoted)).toBe(false);
    expect(previousVolumeOf({}, promoted)).toBe(false);
    expect(previousVolumeOf(null, promoted)).toBe(false);
  });

  it('is rewound by a one-off helper of the database’s image, as postgres and without a capability, with the volume, the archive read-only and the password in an env-file', async () => {
    h.answers['volume inspect'] = JSON.stringify(own);
    h.answers['--entrypoint sh'] = 'pg_rewind: no rewind required\n';
    const said: string[] = [];
    await rewindPreviousVolume(promoted, 'nd-db-main-data', (line) => said.push(line));
    const call = h.calls.find((c) => c.args.includes('--entrypoint'))!;
    expect(call.args).toEqual([
      'run', '--rm', '-i', ...STANDBY_REWIND_FLAGS, '--label', 'ninedeploy.role=pitr-standby-rewind', '--user', 'postgres', '--network', 'ninedeploy', '--env-file', '<tmp>/rewind.env',
      '-v', 'nd-db-main-data:/var/lib/postgresql', '-v', 'nd-db-main-data-wal:/nd-wal-archive:ro', '--entrypoint', 'sh', 'postgres:18',
      '-c', STANDBY_REWIND_SCRIPT, 'rewind', '/var/lib/postgresql/18/docker', 'nd-db-main', 'nine',
    ]);
    expect(call.args).toEqual(rewindArgs(promoted, 'nd-db-main-data', '<tmp>/rewind.env'));
    // The password is in the 0600 file the path points at, never on the argv; nothing else is in the file.
    expect(h.envFiles).toEqual(['PGPASSWORD=secret\n']);
    expect(call.args.some((a) => a.includes('secret'))).toBe(false);
    expect(said).toEqual(['Rewinding nd-db-main-data to the database as it is now …']);
    // Docker was asked what the volume is and whether anything mounts it, and only then the helper ran.
    expect(h.calls.map((c) => c.args.slice(0, 2))).toEqual([['volume', 'inspect'], ['ps', '-aq'], ['run', '--rm']]);
    expect(h.calls[1]!.args).toEqual(['ps', '-aq', '--filter', 'volume=nd-db-main-data']);
    // The script: the restore setting first (pg_rewind takes the WAL it lacks from the archive), the stale pid file of a killed primary gone, the rewind, the settings again and the standby's signal.
    const script = call.args.at(call.args.indexOf('-c') + 1)!;
    expect(script.split('\n')[0]).toBe('set -eu');
    expect(script).toContain(`restore_command = '${PITR_RESTORE_COMMAND}'`);
    const pid = script.indexOf('rm -f "$1/postmaster.pid"');
    expect(pid).toBeGreaterThan(script.indexOf('restore_command = '));
    expect(pid).toBeLessThan(script.indexOf('pg_rewind -P'));
    expect(script).toContain('pg_rewind -P --restore-target-wal --target-pgdata="$1" --source-server="host=$2 port=5432 user=$3 dbname=postgres"');
    expect(script.endsWith('touch "$1/standby.signal"')).toBe(true);
    // A user that is not a role's name, or a container that is not the database's, never reaches the script's arguments.
    expect(() => standbyRewindArgs('/var/lib/postgresql/18/docker', 'other', 'nine')).toThrow('Not the container of a managed database');
    expect(() => standbyRewindArgs('/var/lib/postgresql/18/docker', 'nd-db-main', 'nine; x')).toThrow('cannot go into a connection string');
    expect(standbyRewindArgs('/var/lib/postgresql/18/docker', 'nd-db-main', 'app_owner')).toEqual(['-c', STANDBY_REWIND_SCRIPT, 'rewind', '/var/lib/postgresql/18/docker', 'nd-db-main', 'app_owner']);
  });

  it('refuses the volume the database runs on, a volume that is not this database’s, and one a container still mounts; a helper that fails is thrown with what it said', async () => {
    h.answers['volume inspect'] = JSON.stringify(own);
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data-sb4', () => undefined)).rejects.toThrow('is the volume the database runs on');
    h.calls = [];
    h.answers['volume inspect'] = JSON.stringify({ ...own, 'ninedeploy.database.id': '8' });
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data', () => undefined)).rejects.toThrow('is not a volume of this database');
    // A Docker that cannot say what the volume is: not this database's either, and nothing is run.
    h.answers['volume inspect'] = '!Cannot connect to the Docker daemon';
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data', () => undefined)).rejects.toThrow('is not a volume of this database');
    expect(h.calls.some((c) => c.args.includes('--entrypoint'))).toBe(false);
    // A container still mounts the volume (the script removes a stale pid file, which is safe only then): left alone, and a Docker that cannot say is not an answer either.
    h.answers['volume inspect'] = JSON.stringify(own);
    h.answers['-aq'] = '0f1e2d3c4b5a\n';
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data', () => undefined)).rejects.toThrow('A container still mounts nd-db-main-data (1)');
    h.answers['-aq'] = '!Cannot connect to the Docker daemon';
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data', () => undefined)).rejects.toThrow('Cannot connect to the Docker daemon');
    delete h.answers['-aq'];
    expect(h.calls.some((c) => c.args.includes('--entrypoint'))).toBe(false);
    expect(h.envFiles).toEqual([]);
    await expect(rewindPreviousVolume(row({ containerName: null }), 'nd-db-main-data', () => undefined)).rejects.toThrow('no container name');
    expect(() => rewindArgs(row({ volumeName: null, pitrArchiveVolume: null }), 'nd-db-main-data', '<tmp>/rewind.env')).toThrow('no WAL archive');
    h.answers['volume inspect'] = JSON.stringify(own);
    h.answers['--entrypoint sh'] = '!pg_rewind: error: target server must be shut down cleanly';
    await expect(rewindPreviousVolume(promoted, 'nd-db-main-data', () => undefined)).rejects.toThrow('shut down cleanly');
  });
});

describe('what is asked of the servers', () => {
  const psql = (sql: string) => ['exec', '-u', 'postgres', 'nd-db-main-standby', 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];

  it('the standby says whether it is in recovery, how far it has replayed and how it receives; silence is null', async () => {
    h.answers['pg_is_in_recovery()'] = 't|0/4000000|streaming\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: true, replayLsn: '0/4000000', receiver: 'streaming' });
    expect(streamingNow(await standbyState('nd-db-main-standby'))).toBe(true);
    h.answers['pg_is_in_recovery()'] = 't|0/4000000|catchup\n';
    expect(streamingNow(await standbyState('nd-db-main-standby'))).toBe(true);
    // Still trying to connect: not streaming yet. Nothing after the replay: the archive alone (an agent of 0.21.0 answers two columns).
    h.answers['pg_is_in_recovery()'] = 't|0/4000000|connect\n';
    expect(streamingNow(await standbyState('nd-db-main-standby'))).toBe(false);
    h.answers['pg_is_in_recovery()'] = 't|0/4000000|\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: true, replayLsn: '0/4000000', receiver: null });
    h.answers['pg_is_in_recovery()'] = 't|0/4000000\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: true, replayLsn: '0/4000000', receiver: null });
    expect(streamingNow(null)).toBe(false);
    h.answers['pg_is_in_recovery()'] = 'f|\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: false, replayLsn: null, receiver: null });
    h.answers['pg_is_in_recovery()'] = '!Cannot connect to the Docker daemon';
    expect(await standbyState('nd-db-main-standby')).toBeNull();
    delete h.answers['pg_is_in_recovery()'];
    expect(await standbyState('nd-db-main-standby')).toBeNull();
    expect(h.calls[0]!.args).toEqual(psql("SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, ''), coalesce((SELECT status FROM pg_stat_wal_receiver), '')"));
  });

  it('the primary is made to admit its standby: the catalogue’s script in its container, once; an answer that is neither added nor present is an error', async () => {
    h.answers['standby streaming'] = 'added\n';
    expect(await allowStandbyReplication(row())).toBe('added');
    h.answers['standby streaming'] = 'present\n';
    expect(await allowStandbyReplication(row())).toBe('present');
    expect(h.calls.at(-1)!.args).toEqual(['exec', '-u', 'postgres', 'nd-db-main', 'sh', '-c', STANDBY_REPLICATION_SCRIPT, 'standby', 'nine']);
    expect(h.calls.at(-1)!.args).toEqual(standbyReplicationArgs('nd-db-main', 'nine'));
    h.answers['standby streaming'] = 'psql: error: connection refused\n';
    await expect(allowStandbyReplication(row())).rejects.toThrow('did not say whether it admits a replication connection');
    // A user that is not a role's name never reaches a command line.
    expect(() => standbyReplicationArgs('nd-db-main', 'nine; x')).toThrow('cannot go into the replication rule');
    await expect(allowStandbyReplication(row({ containerName: null }))).rejects.toThrow('no container name');
  });

  it('the primary switches its WAL and says where it is; the standby is promoted once, and a refusal to promote is an error', async () => {
    h.answers['pg_switch_wal()'] = '0/4000000\n';
    expect(await switchWal(row())).toBe('0/4000000');
    h.answers['pg_current_wal_lsn()'] = '0/500A708\n';
    expect(await primaryLsn(row())).toBe('0/500A708');
    h.answers['pg_promote()'] = 't\n';
    await expect(promoteStandby('nd-db-main-standby')).resolves.toBeUndefined();
    h.answers['pg_promote()'] = 'f\n';
    await expect(promoteStandby('nd-db-main-standby')).rejects.toThrow('pg_promote() answered f');
    expect(h.calls.at(-1)!.cmd).toBe('docker');
  });

  it('the primary is made read-only and writable again; the promoted server forgets the standby’s restore setting', async () => {
    await setPrimaryReadOnly(row(), true);
    expect(h.calls.at(-1)!.input).toContain("ALTER SYSTEM SET default_transaction_read_only = 'on';");
    expect(h.calls.at(-1)!.input).toContain('SELECT pg_reload_conf();');
    await setPrimaryReadOnly(row(), false);
    expect(h.calls.at(-1)!.input).toContain('ALTER SYSTEM RESET default_transaction_read_only;');
    await resetRestoreSetting(row());
    expect(h.calls.at(-1)!.input).toBe('ALTER SYSTEM RESET restore_command;\nSELECT pg_reload_conf();\n');
    expect(h.calls.at(-1)!.args).toEqual(expect.arrayContaining(['exec', '-i', '-u', 'postgres', 'nd-db-main', '-f', '-']));
  });

  it('asks Docker whether a container exists at all', async () => {
    h.answers['{{.Name}}'] = '/nd-db-main\n';
    expect(await containerExists('nd-db-main')).toBe(true);
    h.answers['{{.Name}}'] = '!Error: No such object';
    expect(await containerExists('nd-db-main')).toBe(false);
  });

  it('asks Docker what it says of a container: its state, how often the policy restarted it, when it last started, and whether its command streams; gone is null, a daemon that does not answer is an error', async () => {
    const key = '{{.State.Status}}';
    const cmd = (json: string) => `|${json}`;
    h.answers[key] = `restarting|9|2026-11-28T16:01:36.019868309Z${cmd('["-c","archive_mode=on"]')}\n`;
    expect(await containerFacts('nd-db-main')).toEqual({ status: 'restarting', restartCount: 9, startedAt: '2026-11-28T16:01:36.019868309Z', streaming: false });
    // A standby on the archive alone, and one that streams; the archive command holds a `|` of its own, which stays in the command.
    h.answers[key] = `running|0|2026-11-28T11:00:00.000000000Z${cmd(JSON.stringify(standbyServerArgs()))}\n`;
    expect(await containerFacts('nd-db-main-standby')).toMatchObject({ streaming: false });
    h.answers[key] = `running|0|2026-11-28T11:00:00.000000000Z${cmd(JSON.stringify(standbyServerArgs(standbyConninfo('nd-db-main', 'nine'))))}\n`;
    expect(await containerFacts('nd-db-main-standby')).toEqual({ status: 'running', restartCount: 0, startedAt: '2026-11-28T11:00:00.000000000Z', streaming: true });
    // Docker 29 says it in lower case, older ones in upper case.
    h.answers[key] = '!`docker inspect nd-db-main` exited 1: error: no such object: nd-db-main';
    expect(await containerFacts('nd-db-main')).toBeNull();
    h.answers[key] = '!`docker inspect nd-db-main` exited 1: Error response from daemon: No such object: nd-db-main';
    expect(await containerFacts('nd-db-main')).toBeNull();
    // A daemon that does not answer is not a container that is gone.
    h.answers[key] = '!`docker inspect nd-db-main` exited 1: Cannot connect to the Docker daemon at unix:///var/run/docker.sock';
    await expect(containerFacts('nd-db-main')).rejects.toThrow('Cannot connect');
    delete h.answers[key];
    await expect(containerFacts('nd-db-main')).rejects.toThrow('said nothing useful');
    expect(h.calls.at(-1)!.args).toEqual(['inspect', 'nd-db-main', '--format', '{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}|{{json .Config.Cmd}}']);
  });
});

describe('synchronous replication', () => {
  const pg = () => h.calls.at(-1)!;

  it('the primary is made to wait for its standby, or for none, by ALTER SYSTEM and a reload; what it holds is read back, and a primary that does not answer is an error', async () => {
    await setSynchronous(row(), true);
    expect(pg().input).toBe("ALTER SYSTEM SET synchronous_standby_names = 'FIRST 1 (walreceiver)';\nSELECT pg_reload_conf();\n");
    expect(pg().args).toEqual(expect.arrayContaining(['exec', '-i', '-u', 'postgres', 'nd-db-main', '-q', '-f', '-']));
    await setSynchronous(row(), false);
    expect(pg().input).toBe('ALTER SYSTEM RESET synchronous_standby_names;\nSELECT pg_reload_conf();\n');
    h.answers['SHOW synchronous_standby_names'] = 'FIRST 1 (walreceiver)\n';
    expect(await synchronousNow(row())).toBe(true);
    expect(pg().args).toEqual(expect.arrayContaining(['-c', 'SHOW synchronous_standby_names']));
    // Empty: the primary's commits wait for no standby.
    h.answers['SHOW synchronous_standby_names'] = '\n';
    expect(await synchronousNow(row())).toBe(false);
    h.answers['SHOW synchronous_standby_names'] = '!exited 1';
    await expect(synchronousNow(row())).rejects.toThrow('exited 1');
    await expect(synchronousNow(row({ containerName: null }))).rejects.toThrow('no container name');
  });

  it('a volume brought back by a rewind loses the setting with the read-only switch, before and after pg_rewind', () => {
    const settings = STANDBY_REWIND_SCRIPT.match(/sed -i[^\n]+/g) ?? [];
    expect(settings).toHaveLength(2);
    for (const sed of settings) {
      expect(sed).toContain("-e '/^synchronous_standby_names[[:space:]]*=/d'");
      expect(sed).toContain("-e '/^default_transaction_read_only[[:space:]]*=/d'");
      expect(sed).toContain("-e '/^restore_command[[:space:]]*=/d'");
    }
  });
});
