/**
 * N12: engine/postgresStandby.ts — what a standby is called, how its volume is
 * filled, how its container is run, and what is asked of the standby's and of
 * the primary's server. The shell is swapped for one that records.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ninedeploy/db';

const h = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: string[]; input?: string }>, answers: {} as Record<string, string> }));

vi.mock('../../src/lib/dockerPull.js', () => ({ ensureDockerImage: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/crypto.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/crypto.js')>('../../src/lib/crypto.js');
  return { ...actual, decrypt: (v: string) => v.replace(/^enc:/, '') };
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
    run: vi.fn(async (cmd: string, args: string[]) => { answer(cmd, args); }),
  };
});

import {
  containerExists, containerFacts, createStandbyVolume, prepareStandbyArgs, prepareStandbyVolume, primaryLsn, promoteStandby, removePrimaryContainer, resetRestoreSetting,
  runStandbyArgs, setPrimaryReadOnly, standbyContainerName, standbyServerArgs, standbySettings, standbySpec, standbyState, standbyVolumeName, startStandby,
  stopAndRemoveStandby, switchWal,
} from '../../src/engine/postgresStandby.js';
import { PITR_ARCHIVE_COMMAND, PITR_RESTORE_COMMAND } from '../../src/engine/pitrArchive.js';

const row = (over: Partial<Database> = {}): Database => ({
  id: 7, name: 'main', slug: 'main', engine: 'postgres', version: '18', status: 'running', containerName: 'nd-db-main', volumeName: 'nd-db-main-data',
  username: null, passwordEncrypted: 'enc:secret', dbName: 'app', memLimitMb: 512, cpuLimitMilli: 1500, cpuShares: 1024, ownerUserId: 3, pitrEnabled: true,
  pitrArchiveVolume: null, serverId: null, ...over,
} as unknown as Database);

beforeEach(() => {
  h.calls = [];
  h.answers = {};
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

  it('the server archives while it is a standby, and answers reads', () => {
    expect(standbyServerArgs()).toEqual(['-c', 'archive_mode=always', '-c', `archive_command=${PITR_ARCHIVE_COMMAND}`, '-c', 'hot_standby=on']);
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
  });

  it('stops cleanly and is removed with its anonymous volumes; the primary’s container goes the same way, its volume stays', async () => {
    await stopAndRemoveStandby('nd-db-main-standby', () => undefined);
    expect(h.calls.map((c) => c.args.slice(0, 3))).toEqual([['stop', '--time', '120'], ['rm', '-f', '-v', 'nd-db-main-standby'].slice(0, 3)]);
    h.calls = [];
    await removePrimaryContainer(row(), () => undefined);
    expect(h.calls.map((c) => c.args)).toEqual([['stop', '--time', '120', 'nd-db-main'], ['rm', '-f', '-v', 'nd-db-main']]);
    expect(h.calls.some((c) => c.args[0] === 'volume')).toBe(false);
  });
});

describe('what is asked of the servers', () => {
  const psql = (sql: string) => ['exec', '-u', 'postgres', 'nd-db-main-standby', 'psql', '-h', '/var/run/postgresql', '-U', 'nine', '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];

  it('the standby says whether it is in recovery and how far it has replayed; silence is null', async () => {
    h.answers['pg_is_in_recovery()'] = 't|0/4000000\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: true, replayLsn: '0/4000000' });
    h.answers['pg_is_in_recovery()'] = 'f|\n';
    expect(await standbyState('nd-db-main-standby')).toEqual({ inRecovery: false, replayLsn: null });
    h.answers['pg_is_in_recovery()'] = '!Cannot connect to the Docker daemon';
    expect(await standbyState('nd-db-main-standby')).toBeNull();
    delete h.answers['pg_is_in_recovery()'];
    expect(await standbyState('nd-db-main-standby')).toBeNull();
    expect(h.calls[0]!.args).toEqual(psql("SELECT pg_is_in_recovery(), coalesce(pg_last_wal_replay_lsn()::text, '')"));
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

  it('asks Docker what it says of a container: its state, how often the policy restarted it, when it last started; gone is null, a daemon that does not answer is an error', async () => {
    const key = '{{.State.Status}}';
    h.answers[key] = 'restarting|9|2026-11-28T16:01:36.019868309Z\n';
    expect(await containerFacts('nd-db-main')).toEqual({ status: 'restarting', restartCount: 9, startedAt: '2026-11-28T16:01:36.019868309Z' });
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
    expect(h.calls.at(-1)!.args).toEqual(['inspect', 'nd-db-main', '--format', '{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}']);
  });
});
