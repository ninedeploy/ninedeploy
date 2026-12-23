/**
 * N12: lib/databaseStandby.ts `standbyDeps` — the production wiring delegates
 * each step to the engine function it names (wrappers, so module mocks
 * apply), as test/lib/pitrDeps.test.ts does for point-in-time recovery; and
 * the small pure helpers beside it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ninedeploy/db';

const { engine, record } = vi.hoisted(() => {
  const engine = { calls: [] as string[], exists: true, busy: false };
  const record = (name: string, value: unknown = undefined) => vi.fn(async (...args: unknown[]) => {
    engine.calls.push(`${name}(${args.filter((a) => typeof a !== 'function').map((a) => (typeof a === 'object' && a && 'slug' in a ? (a as { slug: string }).slug : String(a))).join(',')})`);
    return value;
  });
  return { engine, record };
});

vi.mock('../../src/engine/postgresStandby.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/postgresStandby.js')>('../../src/engine/postgresStandby.js');
  return {
    ...actual,
    containerFacts: record('containerFacts', { status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00Z' }),
    switchWal: record('switchWal', '0/4000000'),
    primaryLsn: record('primaryLsn', '0/5000000'),
    standbyState: record('standbyState', { inRecovery: true, replayLsn: '0/3000000' }),
    setPrimaryReadOnly: record('setPrimaryReadOnly'),
    promoteStandby: record('promoteStandby'),
    removePrimaryContainer: record('removePrimaryContainer'),
    stopAndRemoveStandby: record('stopAndRemoveStandby'),
    resetRestoreSetting: record('resetRestoreSetting'),
    synchronousNow: record('synchronousNow', true),
    setSynchronous: record('setSynchronous'),
    createStandbyVolume: record('createStandbyVolume'),
    prepareStandbyVolume: record('prepareStandbyVolume'),
    startStandby: record('startStandby'),
    allowStandbyReplication: record('allowStandbyReplication', 'added'),
    rewindPreviousVolume: record('rewindPreviousVolume'),
  };
});
vi.mock('../../src/engine/postgresPitr.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/postgresPitr.js')>('../../src/engine/postgresPitr.js');
  return {
    ...actual,
    waitForPostgres: record('waitForPostgres'),
    takePitrBaseBackupHeld: record('takePitrBaseBackupHeld', 'nd-x'),
    readPitrInventory: record('readPitrInventory', { segments: [{ ordinal: 4 }] }),
  };
});
vi.mock('../../src/engine/database.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/database.js')>('../../src/engine/database.js');
  return {
    ...actual,
    containerRunning: record('containerRunning', true),
    probeDatabaseCredentials: record('probeDatabaseCredentials', true),
    removeVolume: vi.fn(async (name: string) => { engine.calls.push(`removeVolume(${name})`); if (!engine.busy) engine.exists = false; }),
    startDatabase: record('startDatabase'),
    // Whether a volume exists is the one answer a case changes: recorded like the rest, read from the state.
    volumeExists: vi.fn(async (name: string) => { engine.calls.push(`volumeExists(${name})`); return engine.exists; }),
    attachDatabaseToServiceBridges: record('attachDatabaseToServiceBridges'),
    withDatabaseMaintenance: vi.fn(async (d: { slug: string }, _log: unknown, op: () => Promise<unknown>) => { engine.calls.push(`withDatabaseMaintenance(${d.slug})`); return op(); }),
  };
});
vi.mock('../../src/lib/exec.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/exec.js')>('../../src/lib/exec.js');
  return {
    ...actual,
    // `du -sb <dir>` answers bytes and a path; `df -PB1 <dir>` a header and the line with the free space fourth.
    capture: vi.fn(async (_cmd: string, args: string[]) => (args.includes('du') ? '1048576 /var/lib/postgresql/18/docker\n' : 'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/x 100 60 40 60% /var/lib/postgresql\n')),
  };
});

const { discardStandby, lsnOfSegment, standbyDeps } = await import('../../src/lib/databaseStandby.js');
const engineModule = await import('../../src/engine/postgresStandby.js');

describe('standbyDeps', () => {
  it('calls the engine functions, and reads the room for a copy inside the primary’s container', async () => {
    const d = { slug: 'main', containerName: 'nd-db-main', username: null, engine: 'postgres', version: '18', volumeName: 'nd-db-main-data' } as Database;
    const log = () => undefined;
    expect(await standbyDeps.containerRunning('nd-db-main')).toBe(true);
    // What Docker says of a container, for the automatic failover (null is the engine's to say of a missing one).
    expect(await standbyDeps.containerFacts('nd-db-main')).toEqual({ status: 'running', restartCount: 0, startedAt: '2026-11-28T10:00:00Z' });
    expect(await standbyDeps.switchWal(d)).toBe('0/4000000');
    expect(await standbyDeps.primaryLsn(d)).toBe('0/5000000');
    expect(await standbyDeps.state('nd-db-main-standby', 'nine')).toEqual({ inRecovery: true, replayLsn: '0/3000000' });
    await standbyDeps.setReadOnly(d, true);
    await standbyDeps.setReadOnly(d, false);
    await standbyDeps.waitReady('nd-db-main-standby');
    await standbyDeps.promote('nd-db-main-standby', 'nine');
    await standbyDeps.removePrimary(d, log);
    await standbyDeps.stopStandby('nd-db-main-standby', log);
    await standbyDeps.start(d, log);
    await standbyDeps.resetRestoreSetting(d);
    // Synchronous replication: what the primary holds, what it is told, and whether the standby streams (read from its state).
    expect(await standbyDeps.syncState(d)).toBe(true);
    await standbyDeps.setSynchronous(d, true);
    expect(await standbyDeps.standbyStreams(d, 'nd-db-main-standby')).toBe(false);
    expect(await standbyDeps.probe(d)).toBe(true);
    await standbyDeps.attachBridges(d, ['web'], log);
    expect(await standbyDeps.maintenance(d, log, async () => 'kept')).toBe('kept');
    expect(await standbyDeps.baseBackup(d, log)).toBe('nd-x');
    expect(await standbyDeps.inventory(d)).toEqual({ segments: [{ ordinal: 4 }] });
    // Through the standby's container when one is named: the primary's cannot be asked after its death.
    expect(await standbyDeps.inventory(d, 'nd-db-main-standby')).toEqual({ segments: [{ ordinal: 4 }] });
    await standbyDeps.createVolume(d, 4, log);
    await standbyDeps.prepareVolume(d, 4, 'nd-x', log);
    // On the volume the row names: the standby's own, or the previous volume brought back.
    await standbyDeps.startStandby(d, 4, log, true, 'nd-db-main-data-sb4');
    // The panel host always can stream, and always can bring the previous volume back: the primary's file is its own to change.
    expect(await standbyDeps.canStream(d)).toBe(true);
    expect(await standbyDeps.canRewind(d)).toBe(true);
    await standbyDeps.rewind(d, 'nd-db-main-data', log);
    const said: string[] = [];
    expect(await standbyDeps.allowStreaming(d, (line) => said.push(line))).toBe(true);
    expect(said).toEqual(['The primary now admits its standby’s replication connection.']);
    expect(await standbyDeps.volumeExists('v')).toBe(true);
    // A volume Docker kept is not a deleted one (F2047).
    engine.busy = true;
    await expect(standbyDeps.removeVolume('v', log)).rejects.toThrow('Volume v could not be removed');
    engine.busy = false;
    await standbyDeps.removeVolume('v', log);
    engine.exists = true;
    // PostgreSQL 18's cluster layout: the data directory and its mount inside the container.
    expect(await standbyDeps.dataDirBytes(d)).toBe(1_048_576);
    expect(await standbyDeps.freeBytes(d)).toBe(40);
    await standbyDeps.sleep(0);
    expect(standbyDeps.now()).toBeGreaterThan(0);
    // The functions the log filters out are not part of the record.
    expect(engine.calls.map((call) => call.split('(')[0])).toEqual([
      'containerRunning', 'containerFacts', 'switchWal', 'primaryLsn', 'standbyState', 'setPrimaryReadOnly', 'setPrimaryReadOnly', 'waitForPostgres', 'promoteStandby',
      'removePrimaryContainer', 'stopAndRemoveStandby', 'startDatabase', 'resetRestoreSetting', 'synchronousNow', 'setSynchronous', 'standbyState', 'probeDatabaseCredentials', 'attachDatabaseToServiceBridges',
      'withDatabaseMaintenance', 'takePitrBaseBackupHeld', 'readPitrInventory', 'readPitrInventory', 'createStandbyVolume', 'prepareStandbyVolume', 'startStandby',
      'rewindPreviousVolume', 'allowStandbyReplication', 'volumeExists', 'removeVolume', 'volumeExists', 'removeVolume', 'volumeExists',
    ]);
    // The standby is started with streaming when the journal says so, and without when it does not; on the volume it was told (the spec's).
    expect(engine.calls).toContain('startStandby(main,[object Object],4,true)');
    expect(vi.mocked(engineModule.startStandby).mock.calls.at(-1)![1]).toMatchObject({ volume: 'nd-db-main-data-sb4' });
    expect(engine.calls).toContain('rewindPreviousVolume(main,nd-db-main-data)');
    expect(engine.calls).toContain('standbyState(nd-db-main-standby,nine)');
    expect(engine.calls).toContain('containerFacts(nd-db-main)');
    expect(engine.calls).toContain('readPitrInventory(main,nd-db-main-standby)');
    expect(engine.calls).toContain('attachDatabaseToServiceBridges(main,web)');
    expect(engine.calls).toContain('prepareStandbyVolume([object Object],nd-x)');
  });

  it('what the primary holds for synchronous replication is null while it does not answer, and never a throw', async () => {
    engine.calls = [];
    vi.mocked(engineModule.synchronousNow).mockRejectedValueOnce(new Error('`docker exec` exited 1: connection refused'));
    expect(await standbyDeps.syncState({ slug: 'main', containerName: 'nd-db-main' } as Database)).toBe(null);
  });

  it('a discarded standby loses its container and, when it has one, its volume', async () => {
    engine.calls = [];
    // The database is the panel host's: its own hands are the default ones.
    await discardStandby({} as never, { id: 1, serverId: null } as never, { containerName: 'nd-db-main-standby', volumeName: 'nd-db-main-data-sb4' }, () => undefined);
    expect(engine.calls).toEqual(['stopAndRemoveStandby(nd-db-main-standby)', 'volumeExists(nd-db-main-data-sb4)', 'removeVolume(nd-db-main-data-sb4)', 'volumeExists(nd-db-main-data-sb4)']);
    engine.calls = [];
    engine.exists = false;
    await discardStandby({} as never, { id: 1, serverId: null } as never, { containerName: 'nd-db-main-standby', volumeName: 'nd-db-main-data-sb5' }, () => undefined);
    expect(engine.calls).toEqual(['stopAndRemoveStandby(nd-db-main-standby)', 'volumeExists(nd-db-main-data-sb5)']);
    engine.exists = true;
  });

  it('names the first location of a WAL segment', () => {
    expect(lsnOfSegment(0)).toBe('00000000/00000000');
    expect(lsnOfSegment(4)).toBe('00000000/04000000');
    expect(lsnOfSegment(255)).toBe('00000000/FF000000');
    expect(lsnOfSegment(256)).toBe('00000001/00000000');
    // The end of the archive is the last segment's start: the standby has replayed it once it is there.
    expect(lsnOfSegment(0xA)).toBe('00000000/0A000000');
  });
});
