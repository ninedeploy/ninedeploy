/**
 * N12: lib/cacheStandby.ts `cacheStandbyDeps` — the production wiring of a
 * standby of a Redis or Valkey database delegates each hand to the engine
 * function it names, with the database's engine, container and decrypted
 * password, as test/lib/standbyDeps.test.ts does for a PostgreSQL standby.
 * The engine functions are swapped for ones that record, so module mocks
 * apply through the wrappers.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ninedeploy/db';

const { calls, record } = vi.hoisted(() => {
  const calls: string[] = [];
  const record = (name: string, value: unknown = undefined) =>
    vi.fn(async (...args: unknown[]) => {
      calls.push(`${name}(${args.filter((a) => typeof a !== 'function').map((a) => (typeof a === 'object' && a && 'slug' in a ? (a as { slug: string }).slug : String(a))).join(',')})`);
      return value;
    });
  return { calls, record };
});

vi.mock('../../src/lib/crypto.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/crypto.js')>('../../src/lib/crypto.js');
  return { ...actual, decrypt: (v: string) => v.replace(/^enc:/, '') };
});
vi.mock('../../src/engine/redisStandby.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/redisStandby.js')>('../../src/engine/redisStandby.js');
  return {
    ...actual,
    containerRunning: record('containerRunning', true),
    replicaState: record('replicaState', { role: 'slave', linked: true, syncing: false, masterOffset: 1, replicaOffset: 1, lastIoSecondsAgo: 0 }),
    primaryOffset: record('primaryOffset', 1),
    replicaWritesNow: record('replicaWritesNow', true),
    replicaWrites: record('replicaWrites'),
    pauseWrites: record('pauseWrites'),
    resumeWrites: record('resumeWrites'),
    promoteReplica: record('promoteReplica'),
    persistDataset: record('persistDataset'),
    createReplicaVolume: record('createReplicaVolume'),
    startReplica: record('startReplica'),
    stopAndRemoveStandby: record('stopAndRemoveStandby'),
    removePrimaryContainer: record('removePrimaryContainer'),
  };
});
vi.mock('../../src/engine/postgresStandby.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/postgresStandby.js')>('../../src/engine/postgresStandby.js');
  return { ...actual, containerFacts: record('containerFacts', { status: 'running', restartCount: 0, startedAt: 's0' }) };
});
vi.mock('../../src/engine/database.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/engine/database.js')>('../../src/engine/database.js');
  return {
    ...actual,
    probeDatabaseCredentials: record('probeDatabaseCredentials', true),
    startDatabase: record('startDatabase'),
    volumeExists: record('volumeExists', true),
    removeVolume: record('removeVolume'),
    attachDatabaseToServiceBridges: record('attachDatabaseToServiceBridges'),
    withDatabaseMaintenance: vi.fn(async (d: { slug: string }, _log: unknown, op: () => Promise<unknown>) => {
      calls.push(`withDatabaseMaintenance(${d.slug})`);
      return op();
    }),
  };
});

const { cacheStandbyDeps } = await import('../../src/lib/cacheStandby.js');
const { volumeExists } = await import('../../src/engine/database.js');
const { primaryOffset } = await import('../../src/engine/redisStandby.js');

const row = (over: Partial<Database> = {}): Database => ({
  id: 7, name: 'cache', slug: 'cache', engine: 'redis', version: '8.8', status: 'running', containerName: 'nd-db-cache', volumeName: 'nd-db-cache-data', username: null, passwordEncrypted: 'enc:secret',
  dbName: null, memLimitMb: 512, cpuLimitMilli: 0, cpuShares: 0, ownerUserId: 3, serverId: null, ...over,
} as unknown as Database);
const log = () => undefined;

describe('the hands of a standby of a Redis or Valkey database', () => {
  it('each one is the engine function it names, asked with the database, its container and its password', async () => {
    const d = row();
    expect(await cacheStandbyDeps.containerRunning('nd-db-cache')).toBe(true);
    expect(await cacheStandbyDeps.replicaState(d, 'nd-db-cache-standby')).toMatchObject({ role: 'slave' });
    expect(await cacheStandbyDeps.primaryOffset(d)).toBe(1);
    // Synchronous replication: what the database holds, what it is told, and whether the standby is linked (read from its state).
    expect(await cacheStandbyDeps.syncState(d)).toBe(true);
    await cacheStandbyDeps.setSynchronous(d, false);
    expect(await cacheStandbyDeps.standbyStreams(d, 'nd-db-cache-standby')).toBe(true);
    await cacheStandbyDeps.pauseWrites(d);
    await cacheStandbyDeps.resumeWrites(d);
    await cacheStandbyDeps.promote(d, 'nd-db-cache-standby');
    await cacheStandbyDeps.persist(d, 'nd-db-cache-standby');
    expect(await cacheStandbyDeps.maintenance(d, log, async () => 'done')).toBe('done');
    await cacheStandbyDeps.createVolume(d, 4, log);
    await cacheStandbyDeps.startReplica(d, 4, 'nd-db-cache-data-sb4', log);
    await cacheStandbyDeps.stopStandby('nd-db-cache-standby', log);
    await cacheStandbyDeps.removePrimary(d, log);
    await cacheStandbyDeps.start(d, log);
    expect(await cacheStandbyDeps.probe(d)).toBe(true);
    await cacheStandbyDeps.attachBridges(d, ['web'], log);
    expect(await cacheStandbyDeps.volumeExists('nd-db-cache-data')).toBe(true);
    // A volume Docker kept is not a deleted one (F2047).
    await expect(cacheStandbyDeps.removeVolume('nd-db-cache-data', log)).rejects.toThrow('Volume nd-db-cache-data could not be removed');
    vi.mocked(volumeExists).mockResolvedValueOnce(false);
    await cacheStandbyDeps.removeVolume('nd-db-cache-data', log);
    expect(calls).toEqual([
      'containerRunning(nd-db-cache)',
      'replicaState(redis,nd-db-cache-standby,secret)',
      'primaryOffset(redis,nd-db-cache,secret)',
      'replicaWritesNow(redis,nd-db-cache,secret)',
      'replicaWrites(redis,nd-db-cache,secret,false)',
      'replicaState(redis,nd-db-cache-standby,secret)',
      'pauseWrites(redis,nd-db-cache,secret)',
      'resumeWrites(redis,nd-db-cache,secret)',
      'promoteReplica(redis,nd-db-cache-standby,secret)',
      'persistDataset(redis,nd-db-cache-standby,secret)',
      'withDatabaseMaintenance(cache)',
      'createReplicaVolume(cache,4)',
      'startReplica(cache,4,nd-db-cache-data-sb4)',
      'stopAndRemoveStandby(nd-db-cache-standby)',
      'removePrimaryContainer(cache)',
      'startDatabase(cache)',
      // The probe asks for as long as a server of these engines takes to come up after its promotion.
      'probeDatabaseCredentials(cache,45,2000)',
      'attachDatabaseToServiceBridges(cache,web)',
      'volumeExists(nd-db-cache-data)',
      'removeVolume(nd-db-cache-data)',
      'volumeExists(nd-db-cache-data)',
      'removeVolume(nd-db-cache-data)',
    ]);
  });

  it('a Valkey database is asked by its own engine', async () => {
    calls.length = 0;
    await cacheStandbyDeps.pauseWrites(row({ engine: 'valkey', containerName: 'nd-db-kv' }));
    expect(calls).toEqual(['pauseWrites(valkey,nd-db-kv,secret)']);
  });

  it('the watch of an armed standby asks whether the database answers, and what Docker says of its container', async () => {
    calls.length = 0;
    expect(await cacheStandbyDeps.primaryAnswers(row())).toBe(true);
    expect(calls).toEqual(['primaryOffset(redis,nd-db-cache,secret)']);
    // A database that does not answer (its INFO does not come, or it refuses) is one that does not answer: never a throw.
    vi.mocked(primaryOffset).mockRejectedValueOnce(new Error('The primary does not answer.'));
    expect(await cacheStandbyDeps.primaryAnswers(row({ engine: 'valkey', containerName: 'nd-db-kv' }))).toBe(false);
    expect(await cacheStandbyDeps.containerFacts('nd-db-cache')).toMatchObject({ status: 'running', restartCount: 0, startedAt: 's0' });
    expect(calls.at(-1)).toBe('containerFacts(nd-db-cache)');
  });

  it('the clock hands are the real ones', async () => {
    const before = cacheStandbyDeps.now();
    await cacheStandbyDeps.sleep(5);
    expect(cacheStandbyDeps.now()).toBeGreaterThanOrEqual(before + 4);
  });
});
