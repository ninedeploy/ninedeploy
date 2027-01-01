import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONGO_SERVER_EXCLUDED, mongoToolCommand, mysqlCommand, restoreCommand } from '../src/lib/databaseCommands.js';
import { existsSync as existsSyncMock, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  adoptRetainedVolume,
  backupDatabase,
  connectionString,
  createBackupReadStream,
  createDockerVolume,
  databaseLogs,
  readBackupBytes,
  databaseSize,
  defaultPort,
  ENGINES,
  postgresMajor,
  removeVolume,
  resolveDataDir,
  resolveVolumePath,
  restartDatabase,
  restoreDatabase,
  startDatabase,
  stopDatabase,
  volumeExists,
} from '../src/engine/database.js';

const h = vi.hoisted(() => {
  // decrypt handles BOTH envelope round-trips (v0:… = real envelope shape)
  // and DB passwords (pw:… fallback).
  const decrypt = vi.fn((v: string) => (v.startsWith('v0:') ? v.slice(3) : `pw:${v}`));
  const encrypt = vi.fn((v: string) => `v0:${v}`);
  const run = vi.fn(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
    sink?.('');
  });
  // `...args: any[]`: tests install impls with concrete param lists — an
  // untyped signature would pin them to `() => Promise<string>` under strict.
  const capture = vi.fn<(...args: any[]) => Promise<string>>(async () => '[]');
  const pullDockerImage = vi.fn(async () => undefined);
  const ensureDockerImage = vi.fn(async () => undefined);
  const config: { paths: { dataDir: string } } = { paths: { dataDir: '/tmp/nd-db-test' } };
  /** r276: make the next backup encryption fail mid-stream. */
  const cipher = { fail: false };
  return { decrypt, encrypt, run, capture, pullDockerImage, ensureDockerImage, config, cipher };
});

vi.mock('../src/lib/crypto.js', async () => {
  const { PassThrough } = await import('node:stream');
  return {
    decrypt: h.decrypt,
    encrypt: h.encrypt,
    createBackupCipher: () => {
      const cipher = new PassThrough(
        h.cipher.fail ? { transform: (_c, _e, cb) => cb(new Error('ENOSPC: no space left on device')) } : {},
      ) as InstanceType<typeof PassThrough> & { getAuthTag: () => Buffer };
      cipher.getAuthTag = () => Buffer.alloc(16, 7);
      return { cipher, header: Buffer.from('NDBK1:v0:AAAAAAAAAAAAAAAA\n') };
    },
    createBackupDecipher: () => new PassThrough(),
  };
});
vi.mock('../src/lib/exec.js', () => ({ run: h.run, capture: h.capture, sleep: vi.fn() }));
vi.mock('../src/lib/dockerPull.js', () => ({
  pullDockerImage: h.pullDockerImage,
  ensureDockerImage: h.ensureDockerImage,
}));
vi.mock('../src/config.js', () => ({ config: h.config }));

beforeEach(() => {
  vi.clearAllMocks();
  h.run.mockImplementation(async (_cmd: string, _args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
    sink?.(_args.includes('SAVE') ? 'OK' : '');
  });
  h.capture.mockResolvedValue('[]');
  h.pullDockerImage.mockResolvedValue(undefined);
  h.ensureDockerImage.mockResolvedValue(undefined);
});

// ENGINES is a Record<string, EngineConfig>, so under noUncheckedIndexedAccess
// every named access is `EngineConfig | undefined`. Tests only touch known
// engines — alias with concrete keys so `E.postgres` is non-nullable.
const E = ENGINES as Record<
  'postgres' | 'mysql' | 'mariadb' | 'redis' | 'valkey' | 'mongo' | 'clickhouse' | 'meilisearch' | 'rabbitmq',
  NonNullable<(typeof ENGINES)[string]>
>;

const dbRow = (over: Record<string, unknown> = {}) =>
  ({
    id: 1,
    projectId: null,
    name: 'db',
    slug: 'db',
    engine: 'postgres',
    version: null,
    status: 'running',
    containerName: 'c',
    internalHost: null,
    internalPort: null,
    username: null,
    passwordEncrypted: 'enc',
    dbName: null,
    volumeName: 'v',
    cpuShares: 0,
    memLimitMb: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }) as never;

describe('ENGINES metadata', () => {
  it('maps each engine to image, port, volume and env', () => {
    expect(E.postgres.image()).toBe('postgres:18');
    expect(E.postgres.image('17')).toBe('postgres:17');
    expect(E.mysql.image()).toBe('mysql:9.7');
    expect(E.mysql.image('8.4')).toBe('mysql:8.4');
    expect(E.mariadb.image()).toBe('mariadb:12.3');
    expect(E.mariadb.image('11')).toBe('mariadb:11');
    expect(E.redis.image()).toBe('redis:8.8');
    expect(E.redis.image('7')).toBe('redis:7');
    expect(E.mongo.image()).toBe('mongo:8.0');
    expect(E.mongo.image('7.0')).toBe('mongo:7.0');

    expect(E.postgres.port).toBe(5432);
    expect(E.mysql.port).toBe(3306);
    expect(E.mariadb.port).toBe(3306);
    expect(E.redis.port).toBe(6379);
    expect(E.mongo.port).toBe(27017);

    // postgres 18+ moved the data directory under /var/lib/postgresql/<major>/docker
    // and REFUSES the classic /var/lib/postgresql/data mount (docker-library/postgres#1259):
    // mounting there crash-loops the container, its DNS name never registers and the
    // attached app dies with `getaddrinfo EAI_AGAIN` against the database hostname.
    expect(resolveVolumePath(E.postgres)).toBe('/var/lib/postgresql');
    expect(resolveVolumePath(E.postgres, '18')).toBe('/var/lib/postgresql');
    expect(resolveVolumePath(E.postgres, 'pgvector')).toBe('/var/lib/postgresql');
    expect(resolveDataDir(E.postgres)).toBe('/var/lib/postgresql/18/docker');
    expect(resolveDataDir(E.postgres, '19')).toBe('/var/lib/postgresql/19/docker');
    expect(resolveVolumePath(E.postgres, '17')).toBe('/var/lib/postgresql/data');
    expect(resolveDataDir(E.postgres, '17')).toBe('/var/lib/postgresql/data');
    expect(postgresMajor('vector')).toBe(18);
    expect(postgresMajor('17')).toBe(17);
    expect(postgresMajor(undefined)).toBe(18);
    expect(resolveVolumePath(E.mysql)).toBe('/var/lib/mysql');
    expect(resolveVolumePath(E.mariadb)).toBe('/var/lib/mysql');
    expect(resolveVolumePath(E.redis)).toBe('/data');
    expect(resolveVolumePath(E.mongo)).toBe('/data/db');

    expect(E.postgres.username()).toBe('nine');
    expect(E.mysql.username()).toBe('root');
    expect(E.mariadb.username()).toBe('root');
    expect(E.mongo.username()).toBe('nine');
    expect(E.redis.username()).toBeUndefined();
    expect(E.postgres.dbName()).toBe('app');
    expect(E.mysql.dbName()).toBe('app');
    expect(E.mariadb.dbName()).toBe('app');
    expect(E.redis.dbName()).toBeUndefined();
    expect(E.mongo.dbName()).toBeUndefined();

    expect(E.postgres.env('p')).toEqual({ POSTGRES_USER: 'nine', POSTGRES_PASSWORD: 'p', POSTGRES_DB: 'app' });
    expect(E.mysql.env('p')).toEqual({ MYSQL_ROOT_PASSWORD: 'p', MYSQL_DATABASE: 'app' });
    expect(E.mariadb.env('p')).toEqual({ MARIADB_ROOT_PASSWORD: 'p', MARIADB_DATABASE: 'app' });
    expect(E.redis.env('p')).toEqual({});
    // GLIBC_TUNABLES: mongod 8.0 refuses Linux 6.19–7.0.13 with the image's rseq=0 (SERVER-121912).
    expect(E.mongo.env('p')).toEqual({ MONGO_INITDB_ROOT_USERNAME: 'nine', MONGO_INITDB_ROOT_PASSWORD: 'p', GLIBC_TUNABLES: 'glibc.pthread.rseq=1' });
    expect(E.redis.authViaArg).toBe(true);
    expect(E.valkey.authViaArg).toBe(true);
    expect(E.postgres.authViaArg).toBeUndefined();
  });

  it('renders mariadb connection strings', () => {
    expect(E.mariadb.connectionString('db', 3306, 'root', 'pw', undefined)).toBe('mariadb://root:pw@db:3306/app');
  });
});

describe('startDatabase', () => {
  it('starts postgres with volume bind and env flags, reusing a retained volume', async () => {
    h.capture.mockResolvedValue('[{"Name":"v"}]');
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'postgres', version: '16' }), log);

    expect(log).toHaveBeenCalledWith('Reusing retained volume v (previous data restored)');
    expect(h.ensureDockerImage).toHaveBeenCalledWith('postgres:16', log);
    expect(log).toHaveBeenCalledWith('Starting postgres database db (c) …');
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      [
        'run', '-d', '--name', 'c', '--network', 'ninedeploy', '--restart', 'unless-stopped',
        '-v', 'v:/var/lib/postgresql/data',
        // Secrets ride in a 0600 env-file, not on the argv.
        '--env-file', expect.any(String),
        'postgres:16',
      ],
      {},
      log,
    );
  });

  it('mounts postgres 18+ volumes at /var/lib/postgresql (cluster layout, docker-library/postgres#1259)', async () => {
    h.capture.mockResolvedValue('[{"Name":"v"}]');
    const log = vi.fn();

    // dbRow defaults to version null → the 18 default major.
    await startDatabase(dbRow({ engine: 'postgres' }), log);

    const call = h.run.mock.calls.find((c) => (c[1] as string[])[0] === 'run');
    const argv = (call![1] as string[]).join(' ');
    expect(argv).toContain('-v v:/var/lib/postgresql ');
    expect(argv).not.toContain('/var/lib/postgresql/data');
    expect(argv).toContain('postgres:18');
  });

  it('is a no-op when the container is already running (idempotent restart)', async () => {
    // First capture call is the container-state inspect.
    h.capture.mockResolvedValueOnce('running');
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'postgres' }), log);

    expect(log).toHaveBeenCalledWith('c already running — reusing');
    expect(h.ensureDockerImage).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('stops before mutating container state when database image preparation fails', async () => {
    h.capture.mockResolvedValueOnce('exited');
    h.ensureDockerImage.mockRejectedValueOnce(new Error('snapshot recovery failed'));

    await expect(startDatabase(dbRow({ engine: 'mysql' }), vi.fn())).rejects.toThrow('snapshot recovery failed');

    expect(h.ensureDockerImage).toHaveBeenCalledWith('mysql:9.7', expect.any(Function));
    expect(h.run).not.toHaveBeenCalled();
  });

  it('removes a stale same-name container before starting (no name conflict)', async () => {
    // Container not running, volume retained. The rm -f may fail if there was
    // nothing to remove — that's absorbed and we still proceed to start.
    h.capture.mockResolvedValue('[{"Name":"v"}]');
    h.run.mockRejectedValueOnce(new Error('no such container'));
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'postgres' }), log);

    expect(h.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'c'], {}, expect.any(Function));
  });

  it('still starts when the state inspect fails (treats it as not running)', async () => {
    h.capture.mockRejectedValue(new Error('inspect failed'));
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'postgres' }), log);

    expect(log).toHaveBeenCalledWith('Starting postgres database db (c) …');
    expect(h.run).toHaveBeenCalledWith('docker', expect.arrayContaining(['run', '-d', '--name', 'c']), {}, log);
  });

  it('adopts a container that is running after docker run reports code 125', async () => {
    h.capture
      .mockResolvedValueOnce('exited')
      .mockResolvedValueOnce('No such volume')
      .mockResolvedValueOnce('running');
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[0] === 'run') throw new Error('docker run exited with code 125');
    });
    const log = vi.fn();

    await expect(startDatabase(dbRow(), log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('c is running despite docker run failure — adopting it');
  });

  it('preserves a docker run failure when no container is running', async () => {
    h.capture.mockResolvedValue('exited');
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[0] === 'run') throw new Error('docker run exited with code 125');
    });

    await expect(startDatabase(dbRow(), vi.fn())).rejects.toThrow('docker run exited with code 125');
  });

  it('adds cpu/memory flags and defaults the mysql tag when no version is set', async () => {
    h.capture.mockResolvedValue('No such volume');
    const log = vi.fn();

    await startDatabase(
      dbRow({ engine: 'mysql', containerName: 'cm', volumeName: 'vm', cpuShares: 512, cpuLimitMilli: 500, memLimitMb: 256 }),
      log,
    );

    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Reusing retained volume'));
    expect(h.ensureDockerImage).toHaveBeenCalledWith('mysql:9.7', log);
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      [
        'run', '-d', '--name', 'cm', '--network', 'ninedeploy', '--restart', 'unless-stopped',
        '--cpu-shares', '512', '--cpus', '0.5',
        '--memory', '256m', '--memory-swap', '256m',
        '-v', 'vm:/var/lib/mysql',
        '--env-file', expect.any(String),
        'mysql:9.7',
      ],
      {},
      log,
    );
  });

  it('starts redis with a --requirepass argument (no env vars)', async () => {
    h.capture.mockResolvedValue('No such volume');
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'redis', version: '8' }), log);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      // Redis has no env vars → no --env-file; the password rides as the
      // container command's --requirepass argument so the shared network
      // cannot be reached without authenticating. r644: AFTER the image —
      // ahead of it docker parses it as its own (unknown) flag.
      ['run', '-d', '--name', 'c', '--network', 'ninedeploy', '--restart', 'unless-stopped', '-v', 'v:/data', 'redis:8', '--requirepass', 'pw:enc'],
      {},
      log,
    );
  });

  it('starts mongo with init root credentials', async () => {
    h.capture.mockResolvedValue('No such volume');
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'mongo' }), log);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      [
        'run', '-d', '--name', 'c', '--network', 'ninedeploy', '--restart', 'unless-stopped',
        '-v', 'v:/data/db',
        '--env-file', expect.any(String),
        'mongo:8.0',
      ],
      {},
      log,
    );
  });

  it('throws for an unknown engine', async () => {
    await expect(startDatabase(dbRow({ engine: 'oracle' }), vi.fn())).rejects.toThrow('Unknown engine: oracle');
  });

  it('throws when the container or volume name is missing', async () => {
    await expect(
      startDatabase(dbRow({ containerName: null, volumeName: null }), vi.fn()),
    ).rejects.toThrow('database has no container/volume name');
  });
});

describe('volumeExists', () => {
  it('returns true when docker reports the volume', async () => {
    h.capture.mockResolvedValue('[{"Name":"v"}]');
    await expect(volumeExists('v')).resolves.toBe(true);
  });

  it('returns false when docker says the volume does not exist', async () => {
    h.capture.mockResolvedValue('No such volume');
    await expect(volumeExists('v')).resolves.toBe(false);
  });

  it('returns false when the inspect command fails', async () => {
    h.capture.mockRejectedValue(new Error('docker down'));
    await expect(volumeExists('v')).resolves.toBe(false);
  });
});

describe('retained volume provenance + adoption', () => {
  const labels = (over: Record<string, string> = {}): Record<string, string> => ({
    'ninedeploy.managed': 'database',
    'ninedeploy.database.slug': 'db',
    'ninedeploy.database.name': 'Old DB',
    'ninedeploy.database.engine': 'postgres',
    'ninedeploy.database.image': 'postgres:16',
    ...over,
  });
  /** Route capture calls by shape: volumeExists (no --format) vs volumeLabels (--format). */
  const captureVolume = (exists: boolean, volumeLabelsJson: Record<string, string> = {}) => {
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('--format')) return JSON.stringify(volumeLabelsJson);
      return exists ? '[{"Name":"v"}]' : 'No such volume';
    });
  };

  it('stamps provenance labels when startDatabase creates a fresh volume', async () => {
    h.capture.mockResolvedValue('No such volume');
    const log = vi.fn();

    await startDatabase(dbRow({ engine: 'postgres', version: '16', ownerUserId: 7 }), log);

    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        'volume', 'create',
        '--label', 'ninedeploy.managed=database',
        '--label', 'ninedeploy.database.slug=db',
        '--label', 'ninedeploy.database.name=db',
        '--label', 'ninedeploy.database.engine=postgres',
        '--label', 'ninedeploy.database.image=postgres:16',
        '--label', 'ninedeploy.owner=7',
        'v',
      ]),
      {},
      log,
    );
  });

  it('passes caller labels (e.g. the provisioning template) through to the volume', async () => {
    h.capture.mockResolvedValue('No such volume');

    await startDatabase(dbRow({ engine: 'redis' }), vi.fn(), { labels: { 'ninedeploy.template': 'directus' } });

    const createCall = h.run.mock.calls.find((call) => (call[1] as string[])[0] === 'volume');
    expect(createCall).toBeDefined();
    const args = createCall![1] as string[];
    expect(args).toContain('ninedeploy.template=directus');
  });

  it('adoptRetainedVolume is a no-op when the volume does not exist', async () => {
    captureVolume(false);
    await expect(adoptRetainedVolume(dbRow(), vi.fn())).resolves.toEqual({ action: 'fresh' });
  });

  it('skips re-keying for engines that keep credentials outside the volume', async () => {
    captureVolume(true, labels({ 'ninedeploy.database.engine': 'redis' }));
    const log = vi.fn();

    await expect(adoptRetainedVolume(dbRow({ engine: 'redis' }), log)).resolves.toEqual({ action: 'no-rekey-needed' });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('re-keys a retained postgres volume with the cluster\'s own image and verifies the new password', async () => {
    captureVolume(true, labels());
    h.capture.mockImplementation(async (_cmd: string, args: string[], _opts: unknown, input?: Buffer) => {
      if (args.includes('--single')) {
        expect(args).toEqual([
          'run', '--rm', '-i', '-v', 'v:/var/lib/postgresql/data', 'postgres:16',
          'postgres', '--single', '-D', '/var/lib/postgresql/data', 'postgres',
        ]);
        const sql = (input as Buffer).toString();
        expect(sql).toContain("ALTER ROLE nine WITH PASSWORD 'secret' VALID UNTIL 'infinity';");
        return 'NINEDEPLOY_REKEY_OK';
      }
      if (args.includes('--format')) return JSON.stringify(labels());
      return '[{"Name":"v"}]';
    });

    await expect(adoptRetainedVolume(dbRow({ passwordEncrypted: 'v0:secret', version: '16' }), vi.fn())).resolves.toEqual({ action: 'rekeyed' });
    expect(h.ensureDockerImage).toHaveBeenCalledWith('postgres:16', expect.any(Function));
  });

  it('re-keys a postgres 18+ labeled volume with the 18 cluster layout (single mount at /var/lib/postgresql)', async () => {
    captureVolume(true, labels({ 'ninedeploy.database.image': 'pgvector/pgvector:pg18' }));
    h.capture.mockImplementation(async (_cmd: string, args: string[], _opts: unknown, _input?: Buffer) => {
      if (args.includes('--single')) {
        expect(args).toEqual([
          'run', '--rm', '-i', '-v', 'v:/var/lib/postgresql', 'pgvector/pgvector:pg18',
          'postgres', '--single', '-D', '/var/lib/postgresql/18/docker', 'postgres',
        ]);
        return 'NINEDEPLOY_REKEY_OK';
      }
      if (args.includes('--format')) return JSON.stringify(labels({ 'ninedeploy.database.image': 'pgvector/pgvector:pg18' }));
      return '[{"Name":"v"}]';
    });

    await expect(adoptRetainedVolume(dbRow({ passwordEncrypted: 'v0:secret' }), vi.fn())).resolves.toEqual({ action: 'rekeyed' });
  });

  it('escapes single quotes in the generated password', async () => {
    captureVolume(true, labels());
    let sql = '';
    h.capture.mockImplementation(async (_cmd: string, args: string[], _opts: unknown, input?: Buffer) => {
      if (args.includes('--single')) {
        sql = (input as Buffer).toString();
        return 'NINEDEPLOY_REKEY_OK';
      }
      if (args.includes('--format')) return JSON.stringify(labels());
      return '[{"Name":"v"}]';
    });

    await adoptRetainedVolume(dbRow({ passwordEncrypted: "v0:it's", version: '16' }), vi.fn());
    expect(sql).toContain("ALTER ROLE nine WITH PASSWORD 'it''s' VALID UNTIL 'infinity';");
  });

  it('refuses a re-key that the sidecar did not verify', async () => {
    captureVolume(true, labels());
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('--single')) return 'FATAL: database files are incompatible with server';
      if (args.includes('--format')) return JSON.stringify(labels());
      return '[{"Name":"v"}]';
    });

    await expect(adoptRetainedVolume(dbRow({ version: '16' }), vi.fn())).rejects.toThrow(
      /Retained volume "v" holds postgres data \(previously "Old DB", postgres\) but re-keying it failed/,
    );
  });

  it('O2: refuses data of another major before any re-key (postgres would crash-loop on it)', async () => {
    // A database deleted after a major upgrade leaves the OLD major's data
    // under the default name a new database of that slug picks up.
    captureVolume(true, labels());
    h.capture.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('--format')) return JSON.stringify(labels());
      return '[{"Name":"v"}]';
    });
    await expect(adoptRetainedVolume(dbRow({ version: '18' }), vi.fn())).rejects.toThrow(
      /holds PostgreSQL 16 data \(previously "Old DB", postgres\), and this database is set to PostgreSQL 18/,
    );
    await expect(adoptRetainedVolume(dbRow(), vi.fn())).rejects.toThrow(/set to PostgreSQL 18/);
    expect(h.capture.mock.calls.some(([, args]) => (args as string[]).includes('--single'))).toBe(false);
  });

  it('refuses engines it cannot re-key, naming the volume and its origin', async () => {
    captureVolume(true, labels({ 'ninedeploy.database.engine': 'mysql' }));

    await expect(adoptRetainedVolume(dbRow({ engine: 'mysql' }), vi.fn())).rejects.toThrow(
      /Retained volume "v" still holds mysql data \(previously "Old DB", mysql\) whose credentials NineDeploy cannot re-key.*docker volume rm v/,
    );
  });

  it('refuses to mount another engine\'s labeled data directory', async () => {
    captureVolume(true, labels({ 'ninedeploy.database.engine': 'mysql' }));

    await expect(adoptRetainedVolume(dbRow({ engine: 'postgres' }), vi.fn())).rejects.toThrow(
      /holds mysql data \(previously "Old DB", mysql\), not postgres/,
    );
  });

  it('treats an unlabeled retained volume as managed postgres data and still re-keys it', async () => {
    captureVolume(true, {});
    h.capture.mockImplementation(async (_cmd: string, args: string[], _opts: unknown, input?: Buffer) => {
      if (args.includes('--single')) {
        // No label → the row's own default image builds the sidecar.
        expect((args as string[])[5]).toBe('postgres:18');
        expect((input as Buffer).toString()).toContain("ALTER ROLE nine");
        return 'NINEDEPLOY_REKEY_OK';
      }
      if (args.includes('--format')) return '{}';
      return '[{"Name":"v"}]';
    });

    await expect(adoptRetainedVolume(dbRow(), vi.fn())).resolves.toEqual({ action: 'rekeyed' });
  });
});

describe('createDockerVolume', () => {
  it('applies labels at creation', async () => {
    await createDockerVolume('nd-db-x-data', vi.fn(), { 'ninedeploy.managed': 'database', 'ninedeploy.database.engine': 'redis' });
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      ['volume', 'create', '--label', 'ninedeploy.managed=database', '--label', 'ninedeploy.database.engine=redis', 'nd-db-x-data'],
      {},
      expect.any(Function),
    );
  });

  it('creates plain volumes when no labels are given', async () => {
    await createDockerVolume('nd-svc-x-data');
    expect(h.run).toHaveBeenCalledWith('docker', ['volume', 'create', 'nd-svc-x-data'], {}, expect.any(Function));
  });
});


describe('stopDatabase', () => {
  it('stops and removes the container but keeps the volume', async () => {
    const log = vi.fn();

    await stopDatabase(dbRow(), log);

    expect(log).toHaveBeenCalledWith('Stopping c (volume retained) …');
    expect(h.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'c'], {}, expect.any(Function));
  });

  it('takes the anonymous volumes of a MongoDB container along, and of no other engine', async () => {
    await stopDatabase(dbRow({ engine: 'mongo' }), vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['rm', '-f', '-v', 'c'], {}, expect.any(Function));
    h.run.mockClear();
    await stopDatabase(dbRow({ engine: 'mysql' }), vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'c'], {}, expect.any(Function));
  });

  it('does nothing when there is no container name', async () => {
    const log = vi.fn();
    await stopDatabase(dbRow({ containerName: null }), log);
    expect(h.run).not.toHaveBeenCalled();
  });

  it('swallows remove errors', async () => {
    h.run.mockRejectedValueOnce(new Error('gone'));
    await expect(stopDatabase(dbRow(), vi.fn())).resolves.toBeUndefined();
  });
});

describe('removeVolume', () => {
  it('deletes the named volume', async () => {
    const log = vi.fn();

    await removeVolume('v', log);

    expect(log).toHaveBeenCalledWith('Deleting volume v …');
    expect(h.run).toHaveBeenCalledWith('docker', ['volume', 'rm', 'v'], {}, log);
  });

  it('swallows errors', async () => {
    h.run.mockRejectedValueOnce(new Error('volume busy'));
    await expect(removeVolume('v', vi.fn())).resolves.toBeUndefined();
  });
});

describe('connectionString', () => {
  it('builds a postgres connection string with internal host/port', () => {
    const d = dbRow({ engine: 'postgres', internalHost: 'pg.internal', internalPort: 15432 });
    expect(connectionString(d)).toBe('postgres://nine:pw%3Aenc@pg.internal:15432/app');
    expect(h.decrypt).toHaveBeenCalledWith('enc');
  });

  it('falls back to the container name and engine port', () => {
    const d = dbRow({ engine: 'mysql' });
    expect(connectionString(d)).toBe('mysql://root:pw%3Aenc@c:3306/app');
  });

  it('handles missing host/port and an empty user (redis)', () => {
    const d = dbRow({ engine: 'redis', internalHost: null, containerName: null, internalPort: null });
    expect(connectionString(d)).toBe('redis://:pw%3Aenc@:6379');
  });

  it('builds a mongo connection string', () => {
    expect(connectionString(dbRow({ engine: 'mongo' }))).toBe('mongodb://nine:pw%3Aenc@c:27017');
  });

  it('throws for an unknown engine', () => {
    expect(() => connectionString(dbRow({ engine: 'oracle' }))).toThrow('Unknown engine: oracle');
  });
});

describe('defaultPort', () => {
  it('returns the engine port or 0 for unknown engines', () => {
    expect(defaultPort('postgres')).toBe(5432);
    expect(defaultPort('bogus')).toBe(0);
  });
});

describe('databaseSize', () => {
  it('returns 0 for unknown engines or missing container names', async () => {
    await expect(databaseSize(dbRow({ engine: 'oracle' }))).resolves.toBe(0);
    await expect(databaseSize(dbRow({ containerName: null }))).resolves.toBe(0);
    expect(h.capture).not.toHaveBeenCalled();
  });

  it('queries postgres size and falls back to 0 on garbage', async () => {
    h.capture.mockResolvedValueOnce('12345');
    await expect(databaseSize(dbRow({ engine: 'postgres' }))).resolves.toBe(12345);
    expect(h.capture).toHaveBeenCalledWith('docker', ['exec', 'c', 'psql', '-U', 'nine', '-d', 'app', '-tAc', 'SELECT pg_database_size(current_database())']);

    h.capture.mockResolvedValueOnce('not-a-number');
    await expect(databaseSize(dbRow({ engine: 'postgres' }))).resolves.toBe(0);
  });

  it('parses redis used_memory (authed) and returns 0 when absent', async () => {
    h.capture.mockResolvedValueOnce('used_memory:456\n');
    await expect(databaseSize(dbRow({ engine: 'redis' }))).resolves.toBe(456);
    expect(h.capture).toHaveBeenCalledWith('docker', ['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', 'INFO', 'memory'], { env: { REDISCLI_AUTH: 'pw:enc' } });
    expect(h.decrypt).toHaveBeenCalledWith('enc');

    h.capture.mockResolvedValueOnce('no match here');
    await expect(databaseSize(dbRow({ engine: 'redis' }))).resolves.toBe(0);
  });

  it('queries mysql size with the decrypted password', async () => {
    h.capture.mockResolvedValueOnce('789');
    await expect(databaseSize(dbRow({ engine: 'mysql' }))).resolves.toBe(789);
    expect(h.decrypt).toHaveBeenCalledWith('enc');

    h.capture.mockResolvedValueOnce('bad');
    await expect(databaseSize(dbRow({ engine: 'mysql' }))).resolves.toBe(0);
  });

  it('parses mongo dataSize', async () => {
    h.capture.mockResolvedValueOnce('123.5');
    await expect(databaseSize(dbRow({ engine: 'mongo' }))).resolves.toBe(123.5);

    h.capture.mockResolvedValueOnce('nothing');
    await expect(databaseSize(dbRow({ engine: 'mongo' }))).resolves.toBe(0);
  });

  it('returns 0 when the query fails', async () => {
    h.capture.mockRejectedValue(new Error('not ready'));
    await expect(databaseSize(dbRow({ engine: 'postgres' }))).resolves.toBe(0);
  });

  it('returns 0 when the engine is not one of the four handled engines', async () => {
    // A truthy (inherited) ENGINES entry plus a container name passes the guard
    // and reaches the engine dispatch without matching any handled branch.
    await expect(databaseSize(dbRow({ engine: 'toString', containerName: 'c' }))).resolves.toBe(0);
  });
});

describe('backupDatabase', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-backup-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('isolates container staging for overlapping backups of one database', async () => {
    const files = [path.join(tmp, 'concurrent-a.sql'), path.join(tmp, 'concurrent-b.sql')];
    for (const file of files) writeFileSync(file, 'dump');
    await Promise.all(files.map((file) => backupDatabase(dbRow({ engine: 'postgres' }), file, vi.fn())));
    const copies = h.run.mock.calls.filter((call) => call[1][0] === 'cp').map((call) => call[1]);
    expect(copies).toHaveLength(2);
    expect(new Set(copies.map((args) => args[1])).size).toBe(2);
    for (const args of copies) {
      const staged = String(args[1]).slice(2);
      expect(h.run).toHaveBeenCalledWith('docker', expect.arrayContaining([`--file=${staged}`]), {}, expect.any(Function));
      expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', staged], {}, expect.any(Function));
    }
  });

  it('backs up postgres via a container-side dump file + docker cp (no in-memory dump)', async () => {
    const file = path.join(tmp, 'pg.sql');
    writeFileSync(file, ''); // the (mocked) docker cp would land here
    const log = vi.fn();
    await backupDatabase(dbRow({ engine: 'postgres' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'pg_dump', '-U', 'nine', '-d', 'app', '--clean', '--if-exists', expect.stringMatching(/^--file=\/tmp\/ninedeploy-dump-[a-f0-9-]+$/)], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/^c:\/tmp\/ninedeploy-dump-[a-f0-9-]+$/), file], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-dump-[a-f0-9-]+$/)], {}, expect.any(Function));
    expect(h.capture).not.toHaveBeenCalled();
    expect(readFileSync(file).subarray(0, 6).toString()).toBe('NDBK1:');
  });

  it('S7: retries the postgres dump once when it failed while the server was still starting', async () => {
    const file = path.join(tmp, 'pg-starting.sql');
    writeFileSync(file, '');
    const log = vi.fn();
    let dumps = 0;
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[]).includes('pg_dump') && ++dumps === 1) throw new Error('exited with code 1');
    });
    // pg_isready over TCP: refused twice, then up.
    h.capture.mockRejectedValueOnce(new Error('no response')).mockRejectedValueOnce(new Error('no response')).mockResolvedValue('');
    await backupDatabase(dbRow({ engine: 'postgres' }), file, log);
    expect(dumps).toBe(2);
    expect(h.capture).toHaveBeenCalledWith('docker', ['exec', 'c', 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'nine', '-d', 'app']);
    expect(log).toHaveBeenCalledWith('postgres is accepting connections; retrying the dump once');
    expect(readFileSync(file).subarray(0, 6).toString()).toBe('NDBK1:');
  });

  it('S7: fails without a retry when postgres never accepts connections, and fails if the retry fails too', async () => {
    const log = vi.fn();
    let dumps = 0;
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[]).includes('pg_dump')) { dumps++; throw new Error(`pg_dump failed #${dumps}`); }
    });
    h.capture.mockRejectedValue(new Error('no response'));
    const never = path.join(tmp, 'pg-never.sql');
    writeFileSync(never, '');
    await expect(backupDatabase(dbRow({ engine: 'postgres' }), never, log)).rejects.toThrow('pg_dump failed #1');
    expect(dumps).toBe(1);
    expect(log).toHaveBeenCalledWith('postgres still not accepting connections after 20s');

    dumps = 0;
    h.capture.mockReset().mockResolvedValue('');
    const again = path.join(tmp, 'pg-again.sql');
    writeFileSync(again, '');
    await expect(backupDatabase(dbRow({ engine: 'postgres' }), again, log)).rejects.toThrow('pg_dump failed #2');
    expect(dumps).toBe(2);
  });

  it('backs up mysql with the decrypted password via result-file + docker cp', async () => {
    const file = path.join(tmp, 'mysql.sql');
    writeFileSync(file, '');
    const log = vi.fn();
    await backupDatabase(dbRow({ engine: 'mysql' }), file, log);
    // The password in an option file the docker CLI forwards by name, never in the argv.
    // --set-gtid-purged=OFF: a 9.x dump otherwise cannot be restored into the server that wrote it.
    const dump = mysqlCommand('c', 'mysqldump', 'pw:enc', ['-uroot', '--single-transaction', '--quick', '--all-databases', '--set-gtid-purged=OFF', expect.stringMatching(/^--result-file=\/tmp\/ninedeploy-dump-[a-f0-9-]+$/) as unknown as string]);
    expect(h.run).toHaveBeenCalledWith('docker', dump.argv, { env: dump.env }, log);
    expect(JSON.stringify(h.run.mock.calls.map((c: unknown[]) => c[1]))).not.toContain('pw:enc');
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/^c:\/tmp\/ninedeploy-dump-[a-f0-9-]+$/), file], {}, log);
    expect(h.decrypt).toHaveBeenCalledWith('enc');
    expect(h.capture).not.toHaveBeenCalled();
    expect(readFileSync(file).subarray(0, 6).toString()).toBe('NDBK1:');
  });

  it('backs up redis via authed redis-cli SAVE + docker cp, then encrypts', async () => {
    const file = path.join(tmp, 'redis.rdb');
    writeFileSync(file, 'RDB-BYTES'); // the (mocked) docker cp lands here
    const log = vi.fn();
    await backupDatabase(dbRow({ engine: 'redis' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', 'SAVE'], { env: { REDISCLI_AUTH: 'pw:enc' } }, expect.any(Function));
    expect(log).toHaveBeenCalledWith('OK');
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', 'c:/data/dump.rdb', file], {}, log);
    expect(h.decrypt).toHaveBeenCalledWith('enc');
    expect(readFileSync(file).includes(Buffer.from('RDB-BYTES'))).toBe(true);
  });

  it.each(['redis', 'valkey'])('refuses a %s SAVE error instead of encrypting a stale RDB', async (engine) => {
    const file = path.join(tmp, `${engine}-save-error.rdb`);
    writeFileSync(file, 'STALE-RDB');
    h.run.mockImplementation(async (_cmd: string, args: unknown[], _opts: unknown, sink?: (line: string) => void) => {
      if (args.includes('SAVE')) sink?.('(error) ERR disk full');
    });
    await expect(backupDatabase(dbRow({ engine }), file, vi.fn())).rejects.toThrow('SAVE did not answer OK: (error) ERR disk full');
    expect(h.run.mock.calls.some((call) => call[1][0] === 'cp')).toBe(false);
    expect(existsSyncMock(file)).toBe(false);
  });

  it('backs up mongo via a static container temp file + docker cp, then encrypts', async () => {
    const file = path.join(tmp, 'mongo.archive');
    writeFileSync(file, 'MONGO-BYTES');
    const log = vi.fn();
    await backupDatabase(dbRow({ engine: 'mongo' }), file, log);
    // The password in a config file on fd 3, forwarded by name: never in the argv.
    const dump = mongoToolCommand('c', 'mongodump', 'pw:enc', [expect.stringMatching(/^--archive=\/tmp\/ninedeploy-dump-[a-f0-9-]+$/) as unknown as string, '--gzip']);
    expect(h.run).toHaveBeenCalledWith('docker', dump.argv, { env: dump.env }, log);
    expect(JSON.stringify(h.run.mock.calls.map((c: unknown[]) => c[1]))).not.toContain('pw:enc');
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/^c:\/tmp\/ninedeploy-dump-[a-f0-9-]+$/), file], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-dump-[a-f0-9-]+$/)], {}, expect.any(Function));
    expect(readFileSync(file).includes(Buffer.from('MONGO-BYTES'))).toBe(true);
  });

  // r276: a failed backup used to leave the PLAINTEXT dump in the database
  // container's /tmp (the rm only ran on the happy path) and a partial or
  // unencrypted file in backupsDir, while the row was marked failed.
  const stagedRm = ['exec', 'c', 'rm', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-dump-[a-f0-9-]+$/)];

  it('r276: a failed docker cp removes the container temp dump and the partial host file', async () => {
    const file = path.join(tmp, 'cp-fails.sql');
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[])[0] === 'cp') {
        writeFileSync(file, 'PLAINTEXT-PARTIAL'); // disk fills mid-copy
        throw new Error('ENOSPC: no space left on device');
      }
    });
    await expect(backupDatabase(dbRow({ engine: 'postgres' }), file, vi.fn())).rejects.toThrow('ENOSPC');
    expect(h.run).toHaveBeenCalledWith('docker', stagedRm, {}, expect.any(Function));
    expect(existsSyncMock(file)).toBe(false);
  });

  it('r276: a failed dump still removes whatever it left in the container', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if ((args as string[]).includes('mysqldump')) throw new Error('mysqldump: Got errno 28 on write');
    });
    await expect(backupDatabase(dbRow({ engine: 'mysql' }), path.join(tmp, 'dump-fails.sql'), vi.fn())).rejects.toThrow(
      'errno 28',
    );
    expect(h.run).toHaveBeenCalledWith('docker', stagedRm, {}, expect.any(Function));
  });

  it('r276: a failed encryption unlinks the plaintext dump instead of leaving it in backupsDir', async () => {
    const file = path.join(tmp, 'encrypt-fails.archive');
    writeFileSync(file, 'PLAINTEXT-DUMP'); // the (mocked) docker cp landed it
    h.cipher.fail = true;
    try {
      await expect(backupDatabase(dbRow({ engine: 'mongo' }), file, vi.fn())).rejects.toThrow('ENOSPC');
    } finally {
      h.cipher.fail = false;
    }
    expect(existsSyncMock(file)).toBe(false);
    expect(readdirSync(tmp).filter((f) => f.startsWith('encrypt-fails'))).toEqual([]);
    expect(h.run).toHaveBeenCalledWith('docker', stagedRm, {}, expect.any(Function));
  });

  it('throws for databases that are not runnable', async () => {
    await expect(backupDatabase(dbRow({ engine: 'oracle' }), '/f', vi.fn())).rejects.toThrow('database not runnable');
    await expect(backupDatabase(dbRow({ containerName: null }), '/f', vi.fn())).rejects.toThrow('database not runnable');
  });

  it('hits the unsupported fallback for a non-owned engine key', async () => {
    await expect(backupDatabase(dbRow({ engine: 'toString', containerName: 'c' }), '/f', vi.fn())).rejects.toThrow(
      'backup not supported for toString',
    );
  });
});

describe('readBackupBytes', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-read-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('decrypts an envelope backup to the original bytes', () => {
    const f = path.join(tmp, 'enc.dump');
    writeFileSync(f, `v0:${Buffer.from('hello').toString('base64')}`);
    expect(readBackupBytes(f).toString()).toBe('hello');
  });

  it('returns a legacy plaintext backup as-is (raw bytes, not base64)', () => {
    const f = path.join(tmp, 'legacy.dump');
    // Legacy backups predate envelope encryption: the raw file bytes ARE the dump.
    writeFileSync(f, Buffer.from('legacy'));
    expect(readBackupBytes(f).toString()).toBe('legacy');
  });
});

describe('createBackupReadStream', () => {
  const streamTmp = mkdtempSync(path.join(os.tmpdir(), 'nd-stream-read-'));
  afterAll(() => rmSync(streamTmp, { recursive: true, force: true }));

  it('streams the plaintext payload from the current backup envelope', async () => {
    const file = path.join(streamTmp, 'streamed.dump');
    writeFileSync(file, Buffer.concat([
      Buffer.from('NDBK1:v0:AAAAAAAAAAAAAAAA\nhello-stream'),
      Buffer.alloc(16, 7),
    ]));
    const stream = await createBackupReadStream(file);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('hello-stream');
  });
});

describe('restoreDatabase', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nd-restore-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const encFile = (plain: string) => {
    const f = path.join(tmp, `enc-${plain.length}.dump`);
    writeFileSync(f, `v0:${Buffer.from(plain).toString('base64')}>`);
    return f;
  };

  it('removes staged plaintext when the encrypted dump fails its final authentication check', async () => {
    const key = Buffer.alloc(32, 4);
    const iv = Buffer.alloc(12, 3);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update('private dump contents'), cipher.final()]);
    const tag = cipher.getAuthTag();
    tag[0] = tag[0]! ^ 1;
    const file = path.join(tmp, 'corrupt-stream.dump');
    writeFileSync(file, Buffer.concat([Buffer.from(`NDBK1:v0:${iv.toString('base64')}\n`), encrypted, tag]));
    const cryptoModule = await import('../src/lib/crypto.js');
    const decipherSpy = vi.spyOn(cryptoModule, 'createBackupDecipher').mockImplementation((_header, authTag) => {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      return decipher;
    });
    try {
      await expect(restoreDatabase(dbRow({ engine: 'postgres' }), file, vi.fn())).rejects.toThrow();
      expect(readdirSync(tmp).filter((name) => name.startsWith('corrupt-stream.dump.') && name.endsWith('.dec'))).toEqual([]);
      expect(h.run).not.toHaveBeenCalled();
    } finally {
      decipherSpy.mockRestore();
    }
  });

  it('isolates local and container staging for overlapping restores of the same backup', async () => {
    const file = encFile('concurrent restore');
    await Promise.all([1, 2].map(() => restoreDatabase(dbRow({ engine: 'postgres' }), file, vi.fn())));
    const copies = h.run.mock.calls.filter((call) => call[1][0] === 'cp').map((call) => call[1]);
    expect(copies).toHaveLength(2);
    expect(new Set(copies.map((args) => args[1])).size).toBe(2);
    expect(new Set(copies.map((args) => args[2])).size).toBe(2);
    for (const args of copies) {
      expect(existsSyncMock(String(args[1]))).toBe(false);
      expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', String(args[2]).slice(2)], {}, expect.any(Function));
    }
  });

  it('waits for a restore on the same database and continues after its failure', async () => {
    const firstFile = path.join(tmp, 'serialized-first.sql');
    const secondFile = path.join(tmp, 'serialized-second.sql');
    writeFileSync(firstFile, '-- first');
    writeFileSync(secondFile, '-- second');
    let reachedRestore!: () => void;
    const started = new Promise<void>((resolve) => { reachedRestore = resolve; });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let restores = 0;
    h.run.mockImplementation(async (_cmd, args) => {
      if (args.includes('psql') && args[1] === 'c' && restores++ === 0) {
        reachedRestore();
        await pending;
        throw new Error('restore failed');
      }
    });
    const first = restoreDatabase(dbRow({ engine: 'postgres' }), firstFile, vi.fn());
    const firstResult = expect(first).rejects.toThrow('restore failed');
    await started;
    const second = restoreDatabase(dbRow({ engine: 'postgres' }), secondFile, vi.fn());
    // A different database can finish while the first remains suspended.
    try {
      await restoreDatabase(dbRow({ id: 2, engine: 'postgres', containerName: 'other' }), firstFile, vi.fn());
      expect(h.run.mock.calls.some((call) => call[1][0] === 'cp' && call[1][1] === secondFile)).toBe(false);
    } finally {
      release();
      await firstResult;
      await second;
    }
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', secondFile, expect.stringContaining('c:/tmp/ninedeploy-restore-')], {}, expect.any(Function));
  });

  it('restores postgres from an ENCRYPTED backup (decrypts to a temp sibling)', async () => {
    const log = vi.fn();
    const file = encFile('-- plain sql --');
    await restoreDatabase(dbRow({ engine: 'postgres' }), file, log);
    // docker cp receives the DECRYPTED sibling, not the envelope file.
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/\.[a-f0-9-]+\.dec$/), expect.stringMatching(/^c:\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'psql', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-U', 'nine', '-d', 'app', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, log);
  });

  it('restores from a LEGACY plaintext backup as-is (no envelope)', async () => {
    const log = vi.fn();
    const file = path.join(tmp, 'legacy.dump');
    writeFileSync(file, '-- legacy plain --');
    await restoreDatabase(dbRow({ engine: 'postgres' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', file, expect.stringMatching(/^c:\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, log);
  });

  it('restores mysql with the decrypted password in an option file and the dump on stdin (MySQL 9 ignores `source` in -e)', async () => {
    const log = vi.fn();
    const file = encFile('USE app;');
    await restoreDatabase(dbRow({ engine: 'mysql' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/\.[a-f0-9-]+\.dec$/), expect.stringMatching(/^c:\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, log);
    const restore = mysqlCommand('c', 'mysql', 'pw:enc', ['-uroot'], expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/) as unknown as string, { dropGtidPurged: true });
    expect(restore.argv[6]).toContain('GTID_PURGED');
    expect(h.run).toHaveBeenCalledWith('docker', restore.argv, { env: restore.env }, log);
    expect(h.decrypt).toHaveBeenCalledWith('enc');
  });

  it('backs up mariadb via mariadb-dump', async () => {
    const file = path.join(tmp, 'mariadb.sql');
    writeFileSync(file, '');
    const log = vi.fn();
    await backupDatabase(dbRow({ engine: 'mariadb' }), file, log);
    const dump = mysqlCommand('c', 'mariadb-dump', 'pw:enc', ['-uroot', '--single-transaction', '--quick', '--all-databases', expect.stringMatching(/^--result-file=\/tmp\/ninedeploy-dump-[a-f0-9-]+$/) as unknown as string]);
    expect(h.run).toHaveBeenCalledWith('docker', dump.argv, { env: dump.env }, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/^c:\/tmp\/ninedeploy-dump-[a-f0-9-]+$/), file], {}, log);
    expect(h.capture).not.toHaveBeenCalled();
    expect(readFileSync(file).subarray(0, 6).toString()).toBe('NDBK1:');
  });

  it('restores mariadb via the mariadb client', async () => {
    const log = vi.fn();
    const file = encFile('USE app;');
    await restoreDatabase(dbRow({ engine: 'mariadb' }), file, log);
    const restore = mysqlCommand('c', 'mariadb', 'pw:enc', ['-uroot'], expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/) as unknown as string);
    expect(h.run).toHaveBeenCalledWith('docker', restore.argv, { env: restore.env }, log);
  });

  it('queries the mariadb size like mysql', async () => {
    h.capture.mockResolvedValueOnce('4242');
    await expect(databaseSize(dbRow({ engine: 'mariadb' }))).resolves.toBe(4242);
    const size = mysqlCommand('c', 'mariadb', 'pw:enc', ['-uroot', '-N', '-e', 'SELECT IFNULL(SUM(data_length+index_length),0) FROM information_schema.tables']);
    expect(h.capture).toHaveBeenCalledWith('docker', size.argv, { env: size.env });
  });

  it('restores mongo via docker cp + mongorestore --archive=path', async () => {
    const log = vi.fn();
    const file = encFile('MONGO');
    await restoreDatabase(dbRow({ engine: 'mongo' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/\.[a-f0-9-]+\.dec$/), expect.stringMatching(/^c:\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, log);
    const restore = mongoToolCommand('c', 'mongorestore', 'pw:enc', [expect.stringMatching(/^--archive=\/tmp\/ninedeploy-restore-[a-f0-9-]+$/) as unknown as string, '--gzip', '--drop']);
    expect(h.run).toHaveBeenCalledWith('docker', restore.argv, { env: restore.env }, log);
  });

  it('restores a copy of mongo with the server\'s own databases left out (N13)', async () => {
    const log = vi.fn();
    await restoreDatabase(dbRow({ engine: 'mongo' }), encFile('MONGO'), log, { withoutServer: true });
    const restore = mongoToolCommand('c', 'mongorestore', 'pw:enc', [expect.stringMatching(/^--archive=\/tmp\/ninedeploy-restore-[a-f0-9-]+$/) as unknown as string, '--gzip', '--drop', ...MONGO_SERVER_EXCLUDED]);
    expect(h.run).toHaveBeenCalledWith('docker', restore.argv, { env: restore.env }, log);
    // The scope is refused for another engine: a wrong wiring cannot pass as a whole restore.
    expect(() => restoreCommand('mysql', 'c', '/tmp/r.sql', 'pw:enc', { withoutServer: true })).toThrow('for mongo, not mysql');
  });

  it('restores redis via docker cp to /data/dump.rdb + docker restart', async () => {
    const log = vi.fn();
    const file = encFile('REDIS');
    await restoreDatabase(dbRow({ engine: 'redis' }), file, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['stop', 'c'], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.stringMatching(/\.[a-f0-9-]+\.dec$/), 'c:/data/dump.rdb'], {}, log);
    expect(h.run).toHaveBeenCalledWith('docker', ['start', 'c'], {}, log);
    expect(existsSyncMock(h.run.mock.calls.find((call) => call[1][0] === 'cp')![1][1] as string)).toBe(false);
  });

  it('r232: brings redis back up even when the dump copy fails', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if (Array.isArray(args) && args[0] === 'cp') throw new Error('no space left on device');
    });
    const log = vi.fn();
    const file = encFile('REDIS');
    await expect(restoreDatabase(dbRow({ engine: 'redis' }), file, log)).rejects.toThrow(/no space/);
    expect(h.run).toHaveBeenCalledWith('docker', ['start', 'c'], {}, log);
  });

  it('removes the staged restore file and decrypted sibling afterwards', async () => {
    const file = encFile('x');
    await restoreDatabase(dbRow({ engine: 'postgres' }), file, vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, expect.any(Function));
    expect(existsSyncMock(h.run.mock.calls.find((call) => call[1][0] === 'cp')![1][1] as string)).toBe(false);
  });

  it('swallows a failing cleanup after a successful restore', async () => {
    h.run.mockImplementation(async (_cmd: string, args: unknown[]) => {
      if (Array.isArray(args) && args.includes('rm')) throw new Error('cleanup failed');
    });
    const file = encFile('y');
    await expect(restoreDatabase(dbRow({ engine: 'postgres' }), file, vi.fn())).resolves.toBeUndefined();
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', 'c', 'rm', '-f', expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/)], {}, expect.any(Function));
  });

  it('rejects unsupported engines and non-runnable databases', async () => {
    await expect(restoreDatabase(dbRow({ engine: 'oracle' }), '/f', vi.fn())).rejects.toThrow('database not runnable');
    await expect(restoreDatabase(dbRow({ containerName: null }), '/f', vi.fn())).rejects.toThrow('database not runnable');
  });

  it('hits the unsupported fallback for a non-owned engine key', async () => {
    await expect(restoreDatabase(dbRow({ engine: 'toString', containerName: 'c' }), '/f', vi.fn())).rejects.toThrow(
      'restore not supported for toString',
    );
  });

  it('restores a mariadb database using the mariadb CLI client', async () => {
    const file = encFile('mariadb-backup');
    await restoreDatabase(dbRow({ engine: 'mariadb', passwordEncrypted: 'enc-pass' }), file, vi.fn());
    const restore = mysqlCommand('c', 'mariadb', 'pw:enc-pass', ['-uroot'], expect.stringMatching(/^\/tmp\/ninedeploy-restore-[a-f0-9-]+$/) as unknown as string);
    expect(h.run).toHaveBeenCalledWith('docker', restore.argv, { env: restore.env }, expect.any(Function));
  });

  it('restarts a running database container', async () => {
    await restartDatabase(dbRow({ containerName: 'db-cont' }), vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['restart', 'db-cont'], {}, expect.any(Function));
    await expect(restartDatabase(dbRow({ containerName: null }), vi.fn())).rejects.toThrow('database not runnable');
  });

  it('captures database logs and handles errors or missing container', async () => {
    h.capture.mockResolvedValueOnce('line 1\nline 2\n');
    const logs = await databaseLogs(dbRow({ containerName: 'db-cont' }), 50);
    expect(logs).toEqual(['line 1', 'line 2']);
    expect(h.capture).toHaveBeenCalledWith('docker', ['logs', '--tail', '50', 'db-cont']);

    expect(await databaseLogs(dbRow({ containerName: null }))).toEqual([]);

    h.capture.mockRejectedValueOnce(new Error('docker dead'));
    expect(await databaseLogs(dbRow({ containerName: 'db-cont' }))).toEqual([]);
  });

  it('configures extended engines properly (valkey, clickhouse, meilisearch, rabbitmq, vector)', () => {
    expect(E.postgres.image('vector')).toBe('pgvector/pgvector:pg18');
    expect(E.postgres.image('pgvector')).toBe('pgvector/pgvector:pg18');
    expect(E.postgres.image('16')).toBe('postgres:16');
    expect(E.valkey.image('8')).toBe('valkey/valkey:8');
    expect(E.valkey.image()).toBe('valkey/valkey:9.1');
    expect(E.clickhouse.image('24.3')).toBe('clickhouse/clickhouse-server:24.3');
    expect(E.clickhouse.image()).toBe('clickhouse/clickhouse-server:25.8');
    expect(E.meilisearch.image('v1.12')).toBe('getmeili/meilisearch:v1.12');
    expect(E.meilisearch.image()).toBe('getmeili/meilisearch:v1.53');
    expect(E.rabbitmq.image('3-management')).toBe('rabbitmq:3-management');
    expect(E.rabbitmq.image()).toBe('rabbitmq:4-management');

    expect(E.valkey.env('p')).toEqual({});
    expect(E.valkey.username()).toBeUndefined();
    expect(E.valkey.dbName()).toBeUndefined();

    expect(E.clickhouse.env('p')).toEqual({ CLICKHOUSE_USER: 'nine', CLICKHOUSE_PASSWORD: 'p', CLICKHOUSE_DB: 'app' });
    expect(E.clickhouse.username()).toBe('nine');
    expect(E.clickhouse.dbName()).toBe('app');

    expect(E.meilisearch.env('p')).toEqual({ MEILI_MASTER_KEY: 'p', MEILI_NO_ANALYTICS: 'true' });
    expect(E.meilisearch.username()).toBeUndefined();
    expect(E.meilisearch.dbName()).toBeUndefined();

    expect(E.rabbitmq.env('p')).toEqual({ RABBITMQ_DEFAULT_USER: 'nine', RABBITMQ_DEFAULT_PASS: 'p' });
    expect(E.rabbitmq.username()).toBe('nine');
    expect(E.rabbitmq.dbName()).toBeUndefined();

    expect(connectionString(dbRow({ engine: 'valkey', internalHost: 'valkey-h', internalPort: 6379 }))).toBe('valkey://:pw%3Aenc@valkey-h:6379');
    expect(connectionString(dbRow({ engine: 'clickhouse', internalHost: 'ch-h', internalPort: 8123 }))).toBe('clickhouse://nine:pw%3Aenc@ch-h:8123/app');
    expect(E.clickhouse.connectionString('ch-h', 8123, 'nine', 'pw:enc', undefined)).toBe('clickhouse://nine:pw%3Aenc@ch-h:8123/default');
    expect(connectionString(dbRow({ engine: 'meilisearch', internalHost: 'ms-h', internalPort: 7700 }))).toBe('http://:pw%3Aenc@ms-h:7700');
    expect(connectionString(dbRow({ engine: 'rabbitmq', internalHost: 'rb-h', internalPort: 5672 }))).toBe('amqp://nine:pw%3Aenc@rb-h:5672/');
    expect(defaultPort('clickhouse')).toBe(8123);
    expect(defaultPort('meilisearch')).toBe(7700);
    expect(defaultPort('rabbitmq')).toBe(5672);
  });

  it('reuses a running authenticated KV Studio only when its actual JSON configuration matches', async () => {
    const {startDatabaseStudio}=await import('../src/engine/database.js');
    const {redisStudioConfig}=await import('../src/lib/databaseStudioImages.js');
    const password='fixture/@,:"\\value';
    const config=redisStudioConfig('nd-db-owned',6379,password,'owned');
    h.capture.mockResolvedValueOnce('running').mockResolvedValueOnce(JSON.stringify(['NODE_CONFIG='+config]));
    await startDatabaseStudio(dbRow({slug:'owned',engine:'redis',internalHost:'nd-db-owned',passwordEncrypted:'v0:'+password}),18077,vi.fn());
    expect(h.run).not.toHaveBeenCalled();expect(h.ensureDockerImage).not.toHaveBeenCalled();
  });
  it.each(['invalid-json', JSON.stringify(['REDIS_URL=ignored']), '{}'])('replaces a running KV helper whose configuration is unconfirmed: %s', async old => {
    const {startDatabaseStudio}=await import('../src/engine/database.js');
    h.capture.mockResolvedValueOnce('running').mockResolvedValueOnce(old);
    const password='fixture/@,:value';
    await startDatabaseStudio(dbRow({slug:'owned',engine:'redis',internalHost:'nd-db-owned',passwordEncrypted:'v0:'+password}),18077,vi.fn());
    const call=h.run.mock.calls.find(call=>(call[1] as string[]).includes('run'))!;
    expect(call[1]).toContain('NODE_CONFIG');expect((call[1] as string[]).join(' ')).not.toContain(password);
    expect(JSON.parse((call[2] as {env:Record<string,string>}).env.NODE_CONFIG!)).toMatchObject({connections:[{host:'nd-db-owned',password}]});
  });
  it('manages Web Studio containers (Adminer and Redis Commander)', async () => {
    const { studioImageForEngine, isDatabaseStudioRunning, startDatabaseStudio, stopDatabaseStudio } = await import(
      '../src/engine/database.js'
    );
    expect(studioImageForEngine('postgres')).toEqual({ image: 'adminer:6.0.1', containerPort: 8080 });
    expect(studioImageForEngine('redis')).toEqual({ image: 'rediscommander/redis-commander@sha256:19cd0c49f418779fa2822a0496c5e6516d0c792effc39ed20089e6268477e40a', containerPort: 8081 });
    expect(studioImageForEngine('valkey')).toEqual({ image: 'rediscommander/redis-commander@sha256:19cd0c49f418779fa2822a0496c5e6516d0c792effc39ed20089e6268477e40a', containerPort: 8081 });

    h.capture.mockResolvedValueOnce('running');
    expect(await isDatabaseStudioRunning(dbRow({ slug: 'my-db' }))).toBe(true);

    h.capture.mockResolvedValueOnce('stopped');
    expect(await isDatabaseStudioRunning(dbRow({ slug: 'my-db' }))).toBe(false);

    // If already running, startDatabaseStudio returns early
    h.capture.mockResolvedValueOnce('running');
    await startDatabaseStudio(dbRow({ slug: 'my-db', engine: 'postgres', name: 'my-db' }), 18000, vi.fn());

    // Starts Redis commander with REDIS_HOSTS (passwordless local instance)
    h.capture.mockResolvedValueOnce('exited');
    await startDatabaseStudio(
      dbRow({ slug: 'my-redis', engine: 'redis', name: 'my-redis', internalHost: 'my-redis', passwordEncrypted: '' }),
      18001,
      vi.fn(),
    );
    expect(h.ensureDockerImage).toHaveBeenCalledWith('rediscommander/redis-commander@sha256:19cd0c49f418779fa2822a0496c5e6516d0c792effc39ed20089e6268477e40a', expect.any(Function));
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['run', '-d', '--name', 'nd-studio-my-redis', '-p', '127.0.0.1:18001:8081', '-e', 'REDIS_HOSTS=local:my-redis:6379']),
      {},
      expect.any(Function),
    );

    // Password-protected instances use node-config JSON through process Env.
    h.capture.mockResolvedValueOnce('exited');
    await startDatabaseStudio(
      dbRow({ slug: 'my-redis-sec', engine: 'redis', name: 'my-redis-sec', internalHost: 'my-redis', passwordEncrypted: 'v0:sekr3t' }),
      18004,
      vi.fn(),
    );
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['-e', 'NODE_CONFIG']),
      {env:{NODE_CONFIG:JSON.stringify({noSave:true,noLogData:true,connections:[{label:'my-redis-sec',host:'my-redis',port:6379,dbIndex:0,username:'default',password:'sekr3t'}]})}},
      expect.any(Function),
    );
    const secArgs = h.run.mock.calls.find((c) => (c[1] as unknown[]).includes('nd-studio-my-redis-sec'))?.[1] as unknown[];
    expect(secArgs.join(' ')).not.toContain('REDIS_HOSTS');
    expect(secArgs.join(' ')).not.toContain('sekr3t');

    // Starts Valkey studio container using containerName fallback
    h.capture.mockResolvedValueOnce('exited');
    await startDatabaseStudio(
      dbRow({ slug: 'my-valkey', engine: 'valkey', name: 'my-valkey', internalHost: null, containerName: 'nd-valkey', passwordEncrypted: '' }),
      18002,
      vi.fn(),
    );
    expect(h.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['run', '-d', '--name', 'nd-studio-my-valkey', '-p', '127.0.0.1:18002:8081', '-e', 'REDIS_HOSTS=local:nd-valkey:6379']),
      {},
      expect.any(Function),
    );

    // Starts postgres studio container using empty host fallback
    h.capture.mockResolvedValueOnce('exited');
    await startDatabaseStudio(dbRow({ slug: 'my-pg', engine: 'postgres', name: 'my-pg', internalHost: null, containerName: null }), 18003, vi.fn());

    // Stop studio
    await stopDatabaseStudio(dbRow({ slug: 'my-redis', name: 'my-redis' }), vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['rm', '-f', 'nd-studio-my-redis'], {}, expect.any(Function));
  });

  it('backs up and restores valkey database', async () => {
    // Size check
    h.capture.mockResolvedValueOnce('used_memory:1048576');
    const size = await databaseSize(dbRow({ engine: 'valkey', containerName: 'c' }));
    expect(size).toBe(1048576);

    // Backup
    const backupTarget = encFile('valkey-b');
    await backupDatabase(dbRow({ engine: 'valkey', containerName: 'c' }), backupTarget, vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['exec', '-e', 'REDISCLI_AUTH', 'c', 'redis-cli', 'SAVE'], { env: { REDISCLI_AUTH: 'pw:enc' } }, expect.any(Function));

    // Restore
    await restoreDatabase(dbRow({ engine: 'valkey', containerName: 'c' }), backupTarget, vi.fn());
    expect(h.run).toHaveBeenCalledWith('docker', ['stop', 'c'], {}, expect.any(Function));
    expect(h.run).toHaveBeenCalledWith('docker', ['cp', expect.any(String), 'c:/data/dump.rdb'], {}, expect.any(Function));
    expect(h.run).toHaveBeenCalledWith('docker', ['start', 'c'], {}, expect.any(Function));
  });
});

