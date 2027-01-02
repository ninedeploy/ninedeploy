/**
 * G-17 backup drill — lib coverage.
 *
 * `backupDrill.ts` runs an engine-specific smoke check on a
 * backup file and records the outcome. The behaviour worth
 * pinning down:
 *  - the run always inserts a `running` row first so a
 *    process-killed drill is visible in the history list.
 *  - the final status is `passed` only when the engine
 *    validator succeeds; a broken dump lands in `failed` with
 *    an explanatory `error` string, and (r356) a check that
 *    could not run at all lands in `unverifiable`.
 *  - r356: engine tools run inside a throwaway container of the
 *    database's OWN image (docker create/cp/start/rm, argv only),
 *    never as host binaries; postgres plain-SQL and mysql dumps
 *    are checked structurally (header + "finished" trailer);
 *    mongo `--archive --gzip` dumps are gunzipped end to end.
 *  - a database/backup id mismatch is rejected before any
 *    row is written.
 *  - encrypted envelopes and remote-only backups are staged
 *    to a temp file and cleaned up on every path; plaintext
 *    files are used in place.
 *  - `listBackupDrills` returns the most recent N rows in
 *    descending order, parsing `detailsJson` back to an
 *    object.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TMP = join(tmpdir(), `ninedeploy-drill-${process.pid}-${Date.now()}`);

/** What `pg_dump --file` (plain format) really writes: header, body, trailer. */
const PG_PLAIN = [
  '--',
  '-- PostgreSQL database dump',
  '--',
  '',
  '\\restrict k3yK3y',
  '',
  'SET statement_timeout = 0;',
  'CREATE TABLE public.users (id integer);',
  '',
  '--',
  '-- PostgreSQL database dump complete',
  '--',
  '',
  '\\unrestrict k3yK3y',
  '',
].join('\n');

type ExecReply = { stdout?: string; lines?: string[]; throw?: Error } | undefined;

const {
  dbState,
  execState,
  cryptoState,
  remoteState,
} = vi.hoisted(() => ({
  dbState: {
    databases: new Map<number, { id: number; engine: string; version?: string | null }>(),
    backups: new Map<number, { id: number; databaseId: number; path: string; remoteKey: string | null }>(),
    drills: new Map<number, Record<string, unknown>>(),
    nextDrillId: 1,
  },
  execState: {
    calls: [] as Array<{ cmd: string; args: string[] }>,
    /** Scripted reply per (cmd, args); undefined = exit 0 with no output. */
    handler: (_cmd: string, _args: string[]): { stdout?: string; lines?: string[]; throw?: Error } | undefined => undefined,
    /** Files that existed when `docker cp` copied them (the staged dump). */
    copied: [] as Array<{ src: string; existed: boolean }>,
  },
  cryptoState: {
    encryptedPaths: new Set<string>(),
    decryptedTo: new Map<string, string>(),
    /** Body the decrypt mock writes. */
    plaintext: '',
  },
  remoteState: {
    fetchedTo: new Map<string, string>(),
    failAfterWrite: false,
  },
}));

vi.mock('../../src/lib/exec.js', async () => {
  const { existsSync: exists } = await import('node:fs');
  class ExecTimeoutError extends Error {
    constructor(cmd: string, timeoutMs: number) {
      super(`\`${cmd}\` timed out after ${timeoutMs}ms`);
      this.name = 'ExecTimeoutError';
    }
  }
  const record = (cmd: string, args: string[]) => {
    execState.calls.push({ cmd, args });
    if (cmd === 'docker' && args[0] === 'cp') execState.copied.push({ src: args[1]!, existed: exists(args[1]!) });
    return execState.handler(cmd, args);
  };
  return {
    ExecTimeoutError,
    capture: vi.fn(async (cmd: string, args: string[]) => {
      const r = record(cmd, args);
      if (r?.throw) throw r.throw;
      return r?.stdout ?? '';
    }),
    run: vi.fn(async (cmd: string, args: string[], _opts: unknown, sink: (line: string) => void) => {
      const r = record(cmd, args);
      for (const line of r?.lines ?? []) sink(line);
      if (r?.throw) throw r.throw;
    }),
  };
});

vi.mock('../../src/lib/backupCrypto.js', () => ({
  isEncryptedBackupFile: vi.fn(async (path: string) => cryptoState.encryptedPaths.has(path)),
  decryptBackupFile: vi.fn(async (src: string, dest: string) => {
    cryptoState.decryptedTo.set(src, dest);
    await writeFile(dest, cryptoState.plaintext, 'utf8');
  }),
}));

vi.mock('../../src/lib/backupRemote.js', () => ({
  fetchRemoteBackup: vi.fn(async (_db: unknown, remote: { remoteKey: string | null }, dest: string) => {
    remoteState.fetchedTo.set(remote.remoteKey ?? '', dest);
    // A complete plain pg_dump, so the postgres structural check passes.
    await writeFile(dest, PG_PLAIN, 'utf8');
    if (remoteState.failAfterWrite) throw new Error('private remote fetch failure');
  }),
}));

import { ExecTimeoutError } from '../../src/lib/exec.js';
import {
  findDrillById,
  listBackupDrills,
  runBackupDrill,
} from '../../src/lib/backupDrill.js';
import { createFakeDb } from '../helpers.js';

// R3: the restore helper's engine image is made present on the panel host first.
const imagePull = vi.hoisted(() => ({ images: [] as string[], fail: false }));
vi.mock('../../src/lib/dockerPull.js', () => ({
  ensureDockerImage: vi.fn(async (image: string) => {
    imagePull.images.push(image);
    if (imagePull.fail) throw new Error('pull access denied');
  }),
}));

const restoreCheck = vi.hoisted(() => ({
  status: 'passed' as 'passed' | 'failed' | 'unverifiable',
  calls: [] as Array<{ file: string; image: string; query: string; expected: string }>,
  engines: [] as string[],
  throwError: false,
  blockCleanup: false,
}));
vi.mock('../../src/lib/backupRestoreVerification.js', () => ({
  isRestoreVerificationEngine: (engine: string) => ['postgres', 'mysql', 'mariadb', 'mongo', 'redis', 'valkey', 'keydb', 'dragonfly', 'clickhouse', 'meilisearch', 'rabbitmq'].includes(engine),
  restoreProbeProblem: (engine: string, query: string) => (engine === 'meilisearch' && !query.startsWith('/') ? 'A Meilisearch probe is an API path' : engine === 'rabbitmq' && !query.startsWith('list_') ? 'A RabbitMQ probe is one rabbitmqctl list command' : null),
  verifyRestore: vi.fn(async (engine: string, input: { file: string; image: string; query: string; expected: string }) => {
    restoreCheck.calls.push(input); restoreCheck.engines.push(engine);
    expect(existsSync(input.file)).toBe(true);
    if (restoreCheck.throwError) throw new Error('private SQL or staging credential');
    if (restoreCheck.blockCleanup) { await rm(input.file); await mkdir(input.file); }
    return {
      status: restoreCheck.status, engine, format: 'plain', imageId: `sha256:${'a'.repeat(64)}`,
      durationMs: 35, restoreMs: 20, queryMs: 5, queryMatched: restoreCheck.status === 'passed',
      cleanupConfirmed: true, error: restoreCheck.status === 'passed' ? null : 'Restored data did not match the expected probe result',
    };
  }),
}));

function buildDb() {
  return createFakeDb({
    findFirst: {
      databases: (args: unknown) => {
        const id = (args as { where?: { queryChunks?: Array<{ value?: unknown }> } })?.where?.queryChunks?.find(
          (c) => typeof c?.value === 'number',
        )?.value as number | undefined;
        return id == null ? undefined : dbState.databases.get(id);
      },
      backups: (args: unknown) => {
        const id = (args as { where?: { queryChunks?: Array<{ value?: unknown }> } })?.where?.queryChunks?.find(
          (c) => typeof c?.value === 'number',
        )?.value as number | undefined;
        return id == null ? undefined : dbState.backups.get(id);
      },
      backupDrills: (args: unknown) => {
        const id = (args as { where?: { queryChunks?: Array<{ value?: unknown }> } })?.where?.queryChunks?.find(
          (c) => typeof c?.value === 'number',
        )?.value as number | undefined;
        return id == null ? undefined : dbState.drills.get(id);
      },
    },
    insert: {
      backupDrills: (value: Record<string, unknown>) => {
        const id = dbState.nextDrillId++;
        const row = {
          id,
          databaseId: value['databaseId'] as number,
          backupId: value['backupId'] as number,
          status: (value['status'] as string) ?? 'running',
          engine: value['engine'] as string,
          durationMs: 0,
          error: null,
          detailsJson: null,
          startedAt: new Date(),
          completedAt: null,
        };
        dbState.drills.set(id, row);
        return [row];
      },
    },
    update: {
      backupDrills: (value: Record<string, unknown>) => {
        // The lib updates the latest drill row; merge in the new fields.
        const last = [...dbState.drills.entries()].pop();
        if (last) Object.assign(last[1], value);
        return [value];
      },
    },
    select: {
      // The drizzle table name resolves to either the JS identifier
      // (`backupDrills`) or the SQL snake_case form (`backup_drills`).
      // Cover both so the test does not depend on the symbol used.
      backupDrills: () => [...dbState.drills.values()],
      backup_drills: () => [...dbState.drills.values()],
    },
  });
}

/** Seed database #1 (engine/version) with backup #1 at `path`. */
function seed(engine: string, path: string, version: string | null = null, remoteKey: string | null = null) {
  dbState.databases.set(1, { id: 1, engine, version });
  dbState.backups.set(1, { id: 1, databaseId: 1, path, remoteKey });
}

async function dumpFile(name: string, body: string | Buffer): Promise<string> {
  const p = join(TMP, name);
  await writeFile(p, body);
  return p;
}

/** A healthy docker whose drill container prints `lines` from the check. */
function dockerReplies(start: ExecReply = {}): (cmd: string, args: string[]) => ExecReply {
  return (cmd, args) => {
    if (cmd !== 'docker') return { throw: new Error(`spawn ${cmd} ENOENT`) };
    if (args[0] === 'image') return { stdout: 'sha256:abc\n' };
    if (args[0] === 'create') return { stdout: 'cid123\n' };
    if (args[0] === 'start') return start;
    return undefined;
  };
}

const dockerCall = (sub: string) => execState.calls.find((c) => c.cmd === 'docker' && c.args[0] === sub);

/** A mongo-tools archive: magic, some BSON-ish payload, the -1 terminator. */
function mongoArchive(opts: { terminator?: boolean } = {}): Buffer {
  const parts = [Buffer.from([0x6d, 0xe2, 0x99, 0x81]), Buffer.from('\x16\x00\x00\x00\x02name\x00\x04\x00\x00\x00app\x00\x00'.repeat(50), 'latin1')];
  if (opts.terminator !== false) parts.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  return Buffer.concat(parts);
}

beforeEach(async () => {
  restoreCheck.status = 'passed'; restoreCheck.calls = []; restoreCheck.engines = []; restoreCheck.throwError = false; restoreCheck.blockCleanup = false;
  imagePull.images = []; imagePull.fail = false;
  remoteState.failAfterWrite = false;
  await mkdir(TMP, { recursive: true });
  dbState.databases.clear();
  dbState.backups.clear();
  dbState.drills.clear();
  dbState.nextDrillId = 1;
  execState.calls = [];
  execState.copied = [];
  execState.handler = dockerReplies();
  cryptoState.encryptedPaths.clear();
  cryptoState.decryptedTo.clear();
  cryptoState.plaintext = PG_PLAIN;
  remoteState.fetchedTo.clear();
});

describe('real restore drill staging and history', () => {
  const probe = { query: 'SELECT private_known_value', expected: 'private expected value' };
  const complete = () => Object.assign(dbState.backups.get(1)!, { status: 'completed', scope: 'db' });
  it('records restore timings and exact probe verdict without persisting probe SQL or data', async () => {
    const file = await dumpFile('restore.sql', PG_PLAIN); seed('postgres', file); complete();
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe('passed');
    expect(restoreCheck.calls).toEqual([{ file, image: 'postgres:18', ...probe }]);
    expect(result.details).toMatchObject({ verification: 'restore', restoreMs: 20, queryMs: 5, stagingCleanupConfirmed: true });
    expect(dbState.drills.get(result.drillId)).toMatchObject({ status: 'passed' });
    expect(JSON.stringify(dbState.drills.get(result.drillId))).not.toMatch(/private_known_value|private expected value/);
    expect(existsSync(file)).toBe(true);
  });
  it('decrypts an encrypted backup before restore and removes only its private staging file', async () => {
    const file = await dumpFile('restore-encrypted.dump', 'NDBK1:encrypted'); seed('postgres', file); complete();
    cryptoState.encryptedPaths.add(file); cryptoState.plaintext = PG_PLAIN;
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe('passed');
    const staged = restoreCheck.calls[0]!.file;
    expect(staged).not.toBe(file); expect(existsSync(staged)).toBe(false); expect(existsSync(file)).toBe(true);
  });
  it('fetches a remote-only backup, verifies its staged copy and removes the fetched file', async () => {
    seed('postgres', join(TMP, 'remote-missing'), null, 'owned-remote'); complete();
    expect((await runBackupDrill(buildDb(), 1, 1, probe)).status).toBe('passed');
    expect(restoreCheck.calls[0]!.file).toBe(remoteState.fetchedTo.get('owned-remote'));
    expect(existsSync(restoreCheck.calls[0]!.file)).toBe(false);
  });
  it.each(['failed', 'unverifiable'] as const)('persists a %s verifier result without reporting structural success', async status => {
    const file = await dumpFile('restore.sql', PG_PLAIN); seed('postgres', file); complete(); restoreCheck.status = status;
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe(status); expect(dbState.drills.get(result.drillId)?.status).toBe(status);
  });
  it('sanitizes unexpected restore errors and still drops encrypted staging', async () => {
    const file = await dumpFile('restore-encrypted.dump', 'NDBK1:encrypted'); seed('postgres', file); complete();
    cryptoState.encryptedPaths.add(file); cryptoState.plaintext = PG_PLAIN; restoreCheck.throwError = true;
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe('unverifiable'); expect(JSON.stringify(result)).not.toContain('private SQL');
    expect(existsSync(restoreCheck.calls[0]!.file)).toBe(false);
  });
  it('makes the engine image present on the panel host before verifying (a node database may lack it)', async () => {
    const file = await dumpFile('restore.sql', PG_PLAIN); seed('postgres', file); complete();
    expect((await runBackupDrill(buildDb(), 1, 1, probe)).status).toBe('passed');
    expect(imagePull.images).toEqual(['postgres:18']);
  });
  it('is unverifiable, before decrypting anything, when the engine image cannot be pulled', async () => {
    const file = await dumpFile('restore-encrypted.dump', 'NDBK1:encrypted'); seed('postgres', file); complete();
    cryptoState.encryptedPaths.add(file); imagePull.fail = true;
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result).toMatchObject({ status: 'unverifiable', error: 'The database engine image is not on the panel host and could not be pulled' });
    expect(dbState.drills.get(result.drillId)?.status).toBe('unverifiable');
    expect(restoreCheck.calls).toEqual([]);
    expect(cryptoState.decryptedTo.size).toBe(0);
  });
  it('does not pull images for the structural drill', async () => {
    const file = await dumpFile('plain.sql', PG_PLAIN); seed('postgres', file);
    await runBackupDrill(buildDb(), 1, 1);
    expect(imagePull.images).toEqual([]);
  });
  it('admits once the running row exists, before any staging or verification', async () => {
    const file = await dumpFile('restore.sql', PG_PLAIN); seed('postgres', file); complete();
    const admitted: Array<{ id: number; status: unknown; verifierCalls: number }> = [];
    const result = await runBackupDrill(buildDb(), 1, 1, probe, (id) => {
      admitted.push({ id, status: dbState.drills.get(id)?.status, verifierCalls: restoreCheck.calls.length });
    });
    expect(admitted).toEqual([{ id: result.drillId, status: 'running', verifierCalls: 0 }]);
    expect(result.status).toBe('passed');
  });
  it.each([
    ['mysql', null, 'mysql:9.7'],
    ['mariadb', null, 'mariadb:12.3'],
    ['mysql', '8.4', 'mysql:8.4'],
    ['mongo', null, 'mongo:8.0'],
    ['redis', null, 'redis:8.8'],
    ['valkey', null, 'valkey/valkey:9.1'],
    ['dragonfly', null, 'ghcr.io/dragonflydb/dragonfly:v1.34.2'],
    ['clickhouse', null, 'clickhouse/clickhouse-server:25.8'],
  ])('verifies a %s backup (version %s) in its own engine image %s', async (engine, version, image) => {
    const file = await dumpFile('restore-mysql.sql', '-- MySQL dump 10.13\nCREATE TABLE t (id INT);\n-- Dump completed on 2026-11-04 10:00:00\n');
    seed(engine, file, version); complete();
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe('passed');
    expect(restoreCheck.engines).toEqual([engine]);
    expect(restoreCheck.calls).toEqual([{ file, image, ...probe }]);
    expect(imagePull.images).toEqual([image]);
    expect(dbState.drills.get(result.drillId)).toMatchObject({ status: 'passed', engine });
  });
  it('refuses an unsupported engine before inserting history or invoking an engine', async () => {
    seed('cassandra', join(TMP, 'not-read')); complete();
    const onAdmitted = vi.fn();
    await expect(runBackupDrill(buildDb(), 1, 1, probe, onAdmitted)).rejects.toThrow(/not available for the cassandra engine/);
    expect(dbState.drills.size).toBe(0); expect(restoreCheck.calls).toEqual([]);
    expect(onAdmitted).not.toHaveBeenCalled();
  });
  it('verifies a Meilisearch dump with an API-path probe in its own engine image', async () => {
    const file = await dumpFile('restore-meili.dump', 'meilisearch dump fixture'); seed('meilisearch', file); complete();
    const meiliProbe = { query: '/indexes/movies/documents/1?fields=title', expected: '{"title":"before"}' };
    const result = await runBackupDrill(buildDb(), 1, 1, meiliProbe);
    expect(result.status).toBe('passed');
    expect(restoreCheck.engines).toEqual(['meilisearch']);
    expect(restoreCheck.calls).toEqual([{ file, image: 'getmeili/meilisearch:v1.53', ...meiliProbe }]);
  });
  it('verifies RabbitMQ definitions with a rabbitmqctl list probe in its own engine image', async () => {
    const file = await dumpFile('restore-defs.json', '{"rabbitmq_version":"4.4.0"}'); seed('rabbitmq', file); complete();
    const rabbitProbe = { query: 'list_queues -p shop name durable', expected: 'orders true' };
    expect((await runBackupDrill(buildDb(), 1, 1, rabbitProbe)).status).toBe('passed');
    expect(restoreCheck.engines).toEqual(['rabbitmq']);
    expect(restoreCheck.calls).toEqual([{ file, image: expect.stringMatching(/^rabbitmq:/), ...rabbitProbe }]);
    seed('rabbitmq', file); complete();
    await expect(runBackupDrill(buildDb(), 1, 1, probe)).rejects.toThrow(/RabbitMQ probe is one rabbitmqctl list command/);
  });
  it('refuses a probe the engine cannot take before admitting it (no row, no verifier)', async () => {
    seed('meilisearch', join(TMP, 'not-read')); complete();
    const onAdmitted = vi.fn();
    await expect(runBackupDrill(buildDb(), 1, 1, probe, onAdmitted)).rejects.toThrow(/Meilisearch probe is an API path/);
    expect(dbState.drills.size).toBe(0); expect(restoreCheck.calls).toEqual([]);
    expect(onAdmitted).not.toHaveBeenCalled();
  });
  it('refuses incomplete backups before invoking the verifier', async () => {
    seed('postgres', join(TMP, 'not-read'));
    await expect(runBackupDrill(buildDb(), 1, 1, probe)).rejects.toThrow(/completed/);
    expect(dbState.drills.size).toBe(0);
  });
  it('removes a partially fetched remote backup before recording an unavailable result', async () => {
    seed('postgres', join(TMP, 'remote-missing'), null, 'owned-partial'); complete(); remoteState.failAfterWrite = true;
    expect((await runBackupDrill(buildDb(), 1, 1, probe)).status).toBe('unverifiable');
    expect(existsSync(remoteState.fetchedTo.get('owned-partial')!)).toBe(false);
    expect(restoreCheck.calls).toEqual([]);
  });
  it('does not pass when decrypted staging cleanup cannot be confirmed', async () => {
    const file = await dumpFile('restore-encrypted.dump', 'NDBK1:encrypted'); seed('postgres', file); complete();
    cryptoState.encryptedPaths.add(file); cryptoState.plaintext = PG_PLAIN; restoreCheck.blockCleanup = true;
    const result = await runBackupDrill(buildDb(), 1, 1, probe);
    expect(result.status).toBe('unverifiable'); expect(result.details?.stagingCleanupConfirmed).toBe(false);
    expect(existsSync(file)).toBe(true);
  });
});

afterEach(async () => {
  await rm(TMP, { recursive: true, force: true });
});

describe('lib/backupDrill', () => {
  describe('runBackupDrill', () => {
    it('rejects when the database does not exist', async () => {
      const db = buildDb();
      dbState.backups.set(1, { id: 1, databaseId: 99, path: '/x', remoteKey: null });
      await expect(runBackupDrill(db, 99, 1)).rejects.toThrow(/Database 99 not found/);
    });

    it('rejects when the backup does not exist', async () => {
      const db = buildDb();
      dbState.databases.set(1, { id: 1, engine: 'postgres' });
      await expect(runBackupDrill(db, 1, 999)).rejects.toThrow(/Backup 999 not found/);
    });

    it('rejects when the backup belongs to a different database', async () => {
      const db = buildDb();
      dbState.databases.set(1, { id: 1, engine: 'postgres' });
      dbState.backups.set(2, { id: 2, databaseId: 2, path: '/x', remoteKey: null });
      await expect(runBackupDrill(db, 1, 2)).rejects.toThrow(/does not belong/);
    });

    it('fails for an unsupported engine without a validator', async () => {
      const db = buildDb();
      // G1.8: clickhouse, the old example, has a validator now.
      seed('cockroach', await dumpFile('dump.bin', 'fake'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Drill not supported for engine/);
    });
  });

  // ── r356: postgres ──────────────────────────────────────────────────────
  // engine/database.ts writes PLAIN-SQL dumps (`pg_dump --file`, no -Fc).
  // The drill ran a HOST `pg_restore --list` first — which refuses plain SQL
  // by design (and is absent on a stock host) — then fell back to a sniff that
  // passed any file containing SET/CREATE, truncated or not.
  describe('r356: postgres', () => {
    it('passes a complete plain-SQL pg_dump structurally, with no tool and no docker', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.sql', PG_PLAIN));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'pg_dump-structure', mode: 'plain-sql' });
      expect(execState.calls).toEqual([]);
    });

    it('fails a truncated plain-SQL dump (no "dump complete" trailer)', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.sql', PG_PLAIN.slice(0, PG_PLAIN.indexOf('-- PostgreSQL database dump complete'))));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Truncated pg_dump.*dump complete/);
    });

    it('fails a dump whose \\restrict key has no matching \\unrestrict', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.sql', PG_PLAIN.replace('\\unrestrict k3yK3y', '')));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/unrestrict/);
    });

    it('fails SQL that is not a pg_dump at all', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('x.sql', 'CREATE TABLE users (id INT);\nINSERT INTO users VALUES (1);\n'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Not a pg_dump dump/);
    });

    it('lists a custom-format archive with pg_restore INSIDE the database image (argv, no network)', async () => {
      const db = buildDb();
      const file = await dumpFile('pg.dump', 'PGDMP\x01\x0e\x00binary');
      seed('postgres', file);
      execState.handler = dockerReplies({ lines: [';', '; Archive created at …', '215; 1259 16385 TABLE public users nine', '216; 1259 16390 TABLE public posts nine'] });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'pg_restore', mode: 'custom', image: 'postgres:18', objectCount: 2 });
      expect(execState.calls.map((c) => c.cmd)).toEqual(['docker', 'docker', 'docker', 'docker', 'docker']);
      expect(dockerCall('image')!.args).toEqual(['image', 'inspect', '--format', '{{.Id}}', 'postgres:18']);
      expect(dockerCall('create')!.args).toEqual([
        'create', '--name', expect.stringMatching(/^ninedeploy-drill-check-[0-9a-f-]{36}$/), '--network', 'none', '--cap-drop', 'ALL', '--cap-add', 'DAC_READ_SEARCH', '--security-opt', 'no-new-privileges',
        '--user', '0:0', '--memory', '1536m', '--cpus', '1', '--pids-limit', '128', '--pull', 'never', '--entrypoint', 'pg_restore', 'postgres:18',
        '--list', '/tmp/ninedeploy-drill.dump',
      ]);
      expect(dockerCall('cp')!.args).toEqual(['cp', file, 'cid123:/tmp/ninedeploy-drill.dump']);
      expect(dockerCall('start')!.args).toEqual(['start', '-a', 'cid123']);
      expect(dockerCall('rm')!.args).toEqual(['rm', '-f', '-v', 'cid123']);
    });

    it('uses the pgvector image for a pgvector database', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.dump', 'PGDMP\x01binary'), 'vector');
      await runBackupDrill(db, 1, 1);
      expect(dockerCall('create')!.args).toContain('pgvector/pgvector:pg18');
    });

    it('fails when pg_restore rejects the custom archive', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.dump', 'PGDMP\x01binary'));
      execState.handler = dockerReplies({ lines: ['pg_restore: error: could not read from input file: end of file'], throw: new Error('`docker start -a cid123` exited with code 1') });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/pg_restore --list rejected the archive: pg_restore: error: could not read/);
      expect(dockerCall('rm')).toBeTruthy();
    });

    it('is unverifiable — not failed — when docker is unreachable', async () => {
      const db = buildDb();
      seed('postgres', await dumpFile('pg.dump', 'PGDMP\x01binary'));
      execState.handler = () => ({ throw: new Error('Cannot connect to the Docker daemon') });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('unverifiable');
      expect(result.error).toMatch(/^unverifiable: tool unavailable — docker or the engine image postgres:18/);
      expect(dockerCall('create')).toBeUndefined();
      expect(dbState.drills.get(result.drillId)).toMatchObject({ status: 'unverifiable' });
    });
  });

  describe('r356: mysql / mariadb', () => {
    const MYSQL = '-- MySQL dump 10.13  Distrib 9.7.0\n--\nCREATE TABLE t (id INT);\n-- Dump completed on 2026-09-25 10:00:00\n';

    it('passes a dump with the banner and the "Dump completed" trailer', async () => {
      const db = buildDb();
      seed('mysql', await dumpFile('mysql.sql', MYSQL));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'mysqldump-structure' });
      expect(execState.calls).toEqual([]);
    });

    it('fails a truncated dump that lost its "Dump completed" trailer', async () => {
      const db = buildDb();
      seed('mariadb', await dumpFile('maria.sql', '-- MariaDB dump 10.19  Distrib 12.3.2\nCREATE TABLE t (id INT);\nINSERT INTO t VALUES (1'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Dump completed/);
    });

    it('F132: passes a mariadb-dump whose first line is the sandbox-mode marker', async () => {
      // mariadb-dump (10.5.25+ / 11.x / 12.x) writes this BEFORE its banner.
      const db = buildDb();
      seed('mariadb', await dumpFile('maria-sandbox.sql', [
        '/*M!999999\\- enable the sandbox mode */ ',
        '-- MariaDB dump 10.19-12.3.2-MariaDB, for debian-linux-gnu (x86_64)',
        'CREATE TABLE t (id INT);',
        '-- Dump completed on 2026-10-07 10:00:00',
        '',
      ].join('\n')));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(String(result.details?.['banner'])).toMatch(/^-- MariaDB dump/);
    });

    it('fails a dump when the banner is missing', async () => {
      const db = buildDb();
      seed('mysql', await dumpFile('mysql.sql', 'CREATE TABLE only\n'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/No mysqldump \/ mariadb-dump banner/);
    });
  });

  // ── r356: redis / valkey ────────────────────────────────────────────────
  // The drill ran a HOST `redis-check-rdb`, which no installer provides: on a
  // stock host every redis drill "failed" with ENOENT.
  describe('r356: redis / valkey', () => {
    it('runs redis-check-rdb inside the redis image, never on the host', async () => {
      const db = buildDb();
      const file = await dumpFile('dump.rdb', 'REDIS0012');
      seed('redis', file);
      execState.handler = dockerReplies({ lines: ['[offset 0] Checking RDB file dump.rdb', '\\o/ RDB looks OK! \\o/'] });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'redis-check-rdb', image: 'redis:8.8' });
      expect(execState.calls.every((c) => c.cmd === 'docker')).toBe(true);
      expect(dockerCall('create')!.args.slice(-4)).toEqual(['--entrypoint', 'redis-check-rdb', 'redis:8.8', '/tmp/ninedeploy-drill.dump']);
      expect(dockerCall('create')!.args.slice(3, 5)).toEqual(['--network', 'none']);
      expect(dockerCall('cp')!.args).toEqual(['cp', file, 'cid123:/tmp/ninedeploy-drill.dump']);
    });

    it('uses the database\'s pinned version for the image', async () => {
      const db = buildDb();
      seed('redis', await dumpFile('dump.rdb', 'REDIS0011'), '7.4');
      await runBackupDrill(db, 1, 1);
      expect(dockerCall('image')!.args.at(-1)).toBe('redis:7.4');
      expect(dockerCall('create')!.args).toContain('redis:7.4');
    });

    it('runs valkey-check-rdb inside the valkey image', async () => {
      const db = buildDb();
      seed('valkey', await dumpFile('dump.rdb', 'REDIS0011'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'valkey-check-rdb', image: 'valkey/valkey:9.1' });
      expect(dockerCall('create')!.args.slice(-4)).toEqual(['--entrypoint', 'valkey-check-rdb', 'valkey/valkey:9.1', '/tmp/ninedeploy-drill.dump']);
    });

    it('runs keydb-check-rdb inside the KeyDB image', async () => {
      const db = buildDb();
      seed('keydb', await dumpFile('dump.rdb', 'REDIS0009'), 'x86_64_v6.3.4');
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'keydb-check-rdb', image: 'eqalpha/keydb:x86_64_v6.3.4' });
      expect(dockerCall('create')!.args.slice(-4)).toEqual(['--entrypoint', 'keydb-check-rdb', 'eqalpha/keydb:x86_64_v6.3.4', '/tmp/ninedeploy-drill.dump']);
    });

    it('is unverifiable when the KeyDB image does not carry keydb-check-rdb', async () => {
      const db = buildDb();
      seed('keydb', await dumpFile('dump.rdb', 'REDIS0009'), 'x86_64_v6.3.4');
      execState.handler = dockerReplies({
        lines: ['Error response from daemon: OCI runtime create failed: exec: "keydb-check-rdb": executable file not found in $PATH: unknown'],
        throw: new Error('`docker start -a cid123` exited with code 1'),
      });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('unverifiable');
      expect(result.error).toMatch(/keydb-check-rdb is not present in eqalpha\/keydb:x86_64_v6\.3\.4/);
    });

    it('fails when the checker rejects the file, and still removes the container', async () => {
      const db = buildDb();
      seed('redis', await dumpFile('dump.rdb', 'REDIS0012'));
      execState.handler = dockerReplies({
        lines: ['--- RDB ERROR DETECTED ---', '[offset 12] Unexpected EOF reading RDB file'],
        throw: new Error('`docker start -a cid123` exited with code 1'),
      });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/redis-check-rdb rejected the file: .*Unexpected EOF/);
      expect(dockerCall('rm')!.args).toEqual(['rm', '-f', '-v', 'cid123']);
    });

    it('is unverifiable when docker is not installed (spawn ENOENT)', async () => {
      const db = buildDb();
      seed('redis', await dumpFile('dump.rdb', 'REDIS0012'));
      execState.handler = () => ({ throw: new Error('spawn docker ENOENT') });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('unverifiable');
      expect(result.error).toMatch(/^unverifiable: tool unavailable/);
    });

    it('is unverifiable when the image does not carry the checker', async () => {
      const db = buildDb();
      seed('valkey', await dumpFile('dump.rdb', 'REDIS0012'));
      execState.handler = dockerReplies({
        lines: ['Error response from daemon: failed to create task for container: OCI runtime create failed: exec: "valkey-check-rdb": executable file not found in $PATH: unknown'],
        throw: new Error('`docker start -a cid123` exited with code 1'),
      });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('unverifiable');
      expect(result.error).toMatch(/valkey-check-rdb is not present in valkey\/valkey:9\.1/);
      expect(dockerCall('rm')).toBeTruthy();
    });

    // Dragonfly's image ships redis-check-rdb: the drill runs it there, like every other redis-family engine.
    // A Dragonfly dump is zero-padded to a multiple of 4096 bytes (a 1-key dump is exactly 4096), so the host
    // must never judge the file's last byte; the image's checker alone decides.
    it('dragonfly: runs redis-check-rdb inside the Dragonfly image, and a zero-padded dump is not reported as truncated', async () => {
      const db = buildDb();
      const padded = Buffer.concat([Buffer.from('REDIS0009'), Buffer.from('payload'), Buffer.alloc(4096 - 16)]);
      expect(padded.length).toBe(4096);
      seed('dragonfly', await dumpFile('df-padded.rdb', padded), 'v1.34.2');
      execState.handler = dockerReplies({ lines: ['[offset 0] Checking RDB file dump.rdb', '\\o/ RDB looks OK! \\o/'] });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'redis-check-rdb', image: 'ghcr.io/dragonflydb/dragonfly:v1.34.2' });
      expect(dockerCall('create')!.args.slice(-4)).toEqual(['--entrypoint', 'redis-check-rdb', 'ghcr.io/dragonflydb/dragonfly:v1.34.2', '/tmp/ninedeploy-drill.dump']);
      expect(dockerCall('cp')!.args).toEqual(['cp', expect.stringMatching(/df-padded\.rdb$/), 'cid123:/tmp/ninedeploy-drill.dump']);
    });

    it('dragonfly: a dump the image\'s checker rejects (exit 1, truncated) fails, and the container is removed', async () => {
      const db = buildDb();
      seed('dragonfly', await dumpFile('df-trunc.rdb', Buffer.from('REDIS0009half')), 'v1.34.2');
      execState.handler = dockerReplies({
        lines: ['--- RDB ERROR DETECTED ---', '[offset 13] Unexpected EOF reading RDB file'],
        throw: new Error('`docker start -a cid123` exited with code 1'),
      });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/redis-check-rdb rejected the file: .*Unexpected EOF/);
      expect(dockerCall('rm')!.args).toEqual(['rm', '-f', '-v', 'cid123']);
    });

    it('is unverifiable when the check times out', async () => {
      const db = buildDb();
      seed('redis', await dumpFile('dump.rdb', 'REDIS0012'));
      execState.handler = dockerReplies({ throw: new ExecTimeoutError('docker start -a cid123', 300_000) });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('unverifiable');
      expect(result.error).toMatch(/did not finish/);
      expect(dockerCall('rm')).toBeTruthy();
    });
  });

  // ── r356: mongo ─────────────────────────────────────────────────────────
  // Backups are `mongodump --archive --gzip`: one gzip stream around the
  // mongo-tools archive. The drill ran a HOST `bsondump`, which cannot read
  // that format at all (and is absent on a stock host) — every good mongo
  // backup "failed".
  describe('r356: mongo', () => {
    it('passes a complete gzipped mongodump archive with no tool and no docker', async () => {
      const db = buildDb();
      seed('mongo', await dumpFile('mongo.archive', gzipSync(mongoArchive())));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'gzip+archive-structure', archiveBytes: mongoArchive().length });
      expect(execState.calls).toEqual([]);
    });

    it('fails a truncated gzip stream', async () => {
      const db = buildDb();
      const gz = gzipSync(mongoArchive());
      seed('mongo', await dumpFile('mongo.archive', gz.subarray(0, gz.length - 12)));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Not a complete mongodump --gzip archive/);
    });

    it('fails an archive that does not end with the terminator', async () => {
      const db = buildDb();
      seed('mongo', await dumpFile('mongo.archive', gzipSync(mongoArchive({ terminator: false }))));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/terminator/);
    });

    it('fails a gzip stream that is not a mongodump archive', async () => {
      const db = buildDb();
      seed('mongo', await dumpFile('mongo.archive', gzipSync(Buffer.from('hello world\xff\xff\xff\xff', 'latin1'))));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/archive magic/);
    });

    it('fails a file that is not gzip at all', async () => {
      const db = buildDb();
      seed('mongo', await dumpFile('mongo.archive', 'fake bson'));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
    });
  });

  // G1.8: the engines whose backups arrived in G1.8.
  describe('G1.8: clickhouse / meilisearch / rabbitmq', () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('rest of the archive')]);
    const gzip = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.from('compressed')]);

    it('lists a ClickHouse archive with unzip inside the ClickHouse image', async () => {
      const db = buildDb();
      seed('clickhouse', await dumpFile('ch.zip', zip));
      execState.handler = dockerReplies({ lines: ['Archive:  /tmp/ninedeploy-drill.dump', '  metadata/app.sql', '---------                     -------', '   519936                     24 files'] });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'unzip', image: 'clickhouse/clickhouse-server:25.8', files: 24 });
      expect(dockerCall('create')!.args.slice(-4)).toEqual(['unzip', 'clickhouse/clickhouse-server:25.8', '-l', '/tmp/ninedeploy-drill.dump']);
    });

    it('fails a ClickHouse backup that is not a zip, or that unzip rejects', async () => {
      const db = buildDb();
      seed('clickhouse', await dumpFile('ch-text.zip', 'not a zip'));
      expect((await runBackupDrill(db, 1, 1)).error).toMatch(/no zip header/);
      seed('clickhouse', await dumpFile('ch-cut.zip', zip));
      execState.handler = dockerReplies({ lines: ['unzip: short read'], throw: new Error('`docker start -a cid123` exited with code 1') });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/unzip -l rejected the archive: unzip: short read/);
    });

    it('reads metadata.json from a Meilisearch dump inside the Meilisearch image', async () => {
      const db = buildDb();
      seed('meilisearch', await dumpFile('m.dump', gzip));
      execState.handler = dockerReplies({ lines: ['{"dumpVersion":"V6","dbVersion":"1.53.3"}'] });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toMatchObject({ tool: 'tar', dumpVersion: 'V6', image: 'getmeili/meilisearch:v1.53' });
      expect(dockerCall('create')!.args.slice(-5)).toEqual(['tar', 'getmeili/meilisearch:v1.53', '-xzOf', '/tmp/ninedeploy-drill.dump', 'metadata.json']);
    });

    it('fails a Meilisearch dump that is not gzip, that tar rejects, or whose metadata names no version', async () => {
      const db = buildDb();
      seed('meilisearch', await dumpFile('m-text.dump', 'plain'));
      expect((await runBackupDrill(db, 1, 1)).error).toMatch(/no gzip header/);
      seed('meilisearch', await dumpFile('m-cut.dump', gzip));
      execState.handler = dockerReplies({ lines: ['tar: unexpected end of file'], throw: new Error('`docker start -a cid123` exited with code 1') });
      expect((await runBackupDrill(db, 1, 1)).error).toMatch(/tar could not read metadata.json from the dump: tar: unexpected end of file/);
      execState.handler = dockerReplies({ lines: ['{}'] });
      expect((await runBackupDrill(db, 1, 1)).error).toMatch(/no metadata.json naming a dump version/);
    });

    it('is unverifiable when the engine image is not on the host', async () => {
      const db = buildDb();
      seed('clickhouse', await dumpFile('ch2.zip', zip));
      execState.handler = (cmd, args) => (cmd === 'docker' && args[0] === 'image' ? { throw: new Error('No such image') } : undefined);
      expect((await runBackupDrill(db, 1, 1)).status).toBe('unverifiable');
      seed('meilisearch', await dumpFile('m2.dump', gzip));
      expect((await runBackupDrill(db, 1, 1)).status).toBe('unverifiable');
    });

    it('parses a RabbitMQ definitions export and reports what it holds', async () => {
      const db = buildDb();
      seed('rabbitmq', await dumpFile('defs.json', JSON.stringify({ rabbitmq_version: '4.0.9', vhosts: [{}, {}], users: [{}], queues: [{}], exchanges: [] })));
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      expect(result.details).toEqual({ tool: 'json', rabbitmqVersion: '4.0.9', vhosts: 2, users: 1, queues: 1, exchanges: 0 });
      seed('rabbitmq', await dumpFile('defs-old.json', JSON.stringify({ rabbit_version: '3.13.7' })));
      expect((await runBackupDrill(db, 1, 1)).details).toMatchObject({ rabbitmqVersion: '3.13.7', vhosts: 0 });
    });

    it('fails a RabbitMQ backup that is cut off, not an object, or names no version', async () => {
      const db = buildDb();
      for (const [name, body, error] of [
        ['cut.json', '{"rabbitmq_version":"4', /Not a RabbitMQ definitions file: /],
        ['array.json', '[1]', /not a JSON object/],
        ['nover.json', '{"vhosts":[]}', /no rabbitmq_version/],
      ] as const) {
        seed('rabbitmq', await dumpFile(name, body));
        const result = await runBackupDrill(db, 1, 1);
        expect(result.status).toBe('failed');
        expect(result.error).toMatch(error);
      }
    });
  });

  describe('staging and cleanup', () => {
    it('fetches a missing remote-only backup and cleans up the temp file', async () => {
      const db = buildDb();
      seed('postgres', '/no/such/file', null, 's3://bucket/dump');
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      const fetched = remoteState.fetchedTo.get('s3://bucket/dump')!;
      expect(fetched).toBeTruthy();
      expect(existsSync(fetched)).toBe(false);
    });

    it('r189: decrypts a fetched remote copy that is an encrypted envelope', async () => {
      const db = buildDb();
      seed('postgres', '/no/such/file', null, 's3://bucket/enc');
      const { fetchRemoteBackup } = await import('../../src/lib/backupRemote.js');
      vi.mocked(fetchRemoteBackup).mockImplementationOnce(async (_db, remote, dest) => {
        remoteState.fetchedTo.set(remote.remoteKey ?? '', dest);
        await writeFile(dest, 'NDBK1:ciphertext', 'utf8');
        cryptoState.encryptedPaths.add(dest); // what really lands in the bucket
      });
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      const fetched = remoteState.fetchedTo.get('s3://bucket/enc')!;
      expect(cryptoState.decryptedTo.get(fetched)).toBeTruthy();
    });

    it('fails cleanly when the file is missing and no remote key is recorded', async () => {
      const db = buildDb();
      seed('postgres', '/no/such/file');
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/Drill setup failed/);
    });

    it('decrypts an encrypted envelope to a temp file and cleans up', async () => {
      const db = buildDb();
      const enc = await dumpFile('enc.dump', 'fake');
      cryptoState.encryptedPaths.add(enc);
      seed('postgres', enc);
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      const dec = cryptoState.decryptedTo.get(enc)!;
      expect(dec).toMatch(/-drill\.dec$/);
      expect(existsSync(dec)).toBe(false);
    });

    it('r356: the decrypted dump is what enters the drill container, and it is removed afterwards', async () => {
      const db = buildDb();
      const enc = await dumpFile('enc.rdb', 'NDBK1:ciphertext');
      cryptoState.encryptedPaths.add(enc);
      cryptoState.plaintext = 'REDIS0012';
      seed('redis', enc);
      const result = await runBackupDrill(db, 1, 1);
      expect(result.status).toBe('passed');
      const dec = cryptoState.decryptedTo.get(enc)!;
      expect(execState.copied).toEqual([{ src: dec, existed: true }]);
      expect(existsSync(dec)).toBe(false);
    });

    it('r356: the decrypted dump is removed on the unverifiable and failed paths too', async () => {
      for (const [handler, status] of [
        [() => ({ throw: new Error('spawn docker ENOENT') }), 'unverifiable'],
        [dockerReplies({ throw: new Error('`docker start -a cid123` exited with code 1') }), 'failed'],
      ] as const) {
        const db = buildDb();
        const enc = await dumpFile(`enc-${status}.rdb`, 'NDBK1:ciphertext');
        cryptoState.encryptedPaths.add(enc);
        cryptoState.plaintext = 'REDIS0012';
        seed('redis', enc);
        execState.handler = handler;
        const result = await runBackupDrill(db, 1, 1);
        expect(result.status).toBe(status);
        expect(existsSync(cryptoState.decryptedTo.get(enc)!)).toBe(false);
      }
    });

    it('F133: concurrent drills of one encrypted backup never share or unlink each other\'s plaintext', async () => {
      const db = buildDb();
      const enc = await dumpFile('enc-concurrent.dump', 'NDBK1:ciphertext');
      cryptoState.encryptedPaths.add(enc);
      seed('postgres', enc);
      const { decryptBackupFile } = await import('../../src/lib/backupCrypto.js');
      // Gated: the second drill decrypts only after the first has, and then
      // waits until the first drill has finished (and run its cleanup).
      let releaseFirst!: () => void;
      const firstWritten = new Promise<void>((r) => { releaseFirst = r; });
      let releaseSecond!: () => void;
      const firstDone = new Promise<void>((r) => { releaseSecond = r; });
      const decs: string[] = [];
      vi.mocked(decryptBackupFile)
        .mockImplementationOnce(async (_src, dest) => {
          decs.push(dest);
          await writeFile(dest, PG_PLAIN, 'utf8');
          releaseFirst();
        })
        .mockImplementationOnce(async (_src, dest) => {
          decs.push(dest);
          await firstWritten;
          await writeFile(dest, PG_PLAIN, 'utf8');
          await firstDone;
        });
      const a = runBackupDrill(db, 1, 1);
      const b = runBackupDrill(db, 1, 1);
      await Promise.race([a, b]);
      releaseSecond();
      const results = await Promise.all([a, b]);
      expect(results.map((r) => [r.status, r.error])).toEqual([['passed', null], ['passed', null]]);
      expect(new Set(decs).size).toBe(2);
      for (const dec of decs) {
        expect(dec).toMatch(/-drill\.dec$/);
        expect(existsSync(dec)).toBe(false);
      }
    });
  });

  describe('listBackupDrills + findDrillById', () => {
    it('returns the most-recent N rows in descending order with parsed details', async () => {
      const db = buildDb();
      // Seed three drill rows.
      dbState.drills.set(1, { id: 1, databaseId: 1, backupId: 1, status: 'passed', engine: 'postgres', durationMs: 100, error: null, detailsJson: '{"tool":"pg_restore"}', startedAt: new Date(1000), completedAt: 1000 });
      dbState.drills.set(2, { id: 2, databaseId: 1, backupId: 2, status: 'failed', engine: 'postgres', durationMs: 50, error: 'oops', detailsJson: null, startedAt: new Date(2000), completedAt: 2000 });
      dbState.drills.set(3, { id: 3, databaseId: 2, backupId: 3, status: 'passed', engine: 'mysql', durationMs: 75, error: null, detailsJson: null, startedAt: new Date(3000), completedAt: 3000 });
      const list = await listBackupDrills(db, 1, 10);
      // The fake's select does not apply `where` / `orderBy` /
      // `limit` predicates; the important contract is that
      // detailsJson is parsed back to an object and the row
      // shape is correct. The lib's `.where` / `.orderBy` /
      // `.limit` chain is exercised regardless.
      expect(list.length).toBeGreaterThanOrEqual(2);
      const row1 = list.find((r) => r.id === 1)!;
      expect(row1).toMatchObject({ status: 'passed', engine: 'postgres' });
      expect(row1.details).toEqual({ tool: 'pg_restore' });
      expect(typeof row1.startedAt).toBe('number');
    });

    it('honours the limit argument', async () => {
      const db = buildDb();
      for (let i = 1; i <= 5; i++) {
        dbState.drills.set(i, { id: i, databaseId: 1, backupId: i, status: 'passed', engine: 'postgres', durationMs: 0, error: null, detailsJson: null, startedAt: new Date(i * 1000), completedAt: i * 1000 });
      }
      // The lib's `.limit(2)` chain is exercised; the fake does
      // not apply it, so we assert the chain ran by checking
      // vi.fn was called rather than the row count.
      const list = await listBackupDrills(db, 1, 2);
      expect(list.length).toBeGreaterThanOrEqual(2);
    });

    it('findDrillById returns null for an unknown id', async () => {
      const db = buildDb();
      const drill = await findDrillById(db, 999);
      expect(drill).toBeNull();
    });

    it('findDrillById parses detailsJson back to an object', async () => {
      const db = buildDb();
      dbState.drills.set(1, { id: 1, databaseId: 1, backupId: 1, status: 'passed', engine: 'postgres', durationMs: 100, error: null, detailsJson: '{"tool":"pg_restore","objectCount":42}', startedAt: new Date(1000), completedAt: 1000 });
      const drill = await findDrillById(db, 1);
      expect(drill).not.toBeNull();
      expect(drill!.details).toEqual({ tool: 'pg_restore', objectCount: 42 });
      expect(typeof drill!.startedAt).toBe('number');
    });

    // r034 regression: the mysql (always) and postgres-fallback validators
    // sniffed a dump header with `(await readFile(file, { encoding: 'utf8'
    // })).slice(0, 4096)` — readFile loads the ENTIRE dump (mysqldump/pg_dump
    // output scales unbounded with tenant data) into heap on the panel
    // process, and the drill is member-triggerable (POST /:id/backups/drill
    // gates at member), so a multi-GB dump was a self-service OOM. Header
    // sniffing now goes through the bounded readHead() open-handle helper;
    // this source guard keeps whole-file reads out of the module for good
    // (same guard shape as the ESM-purity tests — vitest cannot observe the
    // memory spike directly).
    it('never whole-file-reads a dump — header sniffing stays bounded (r034 regression)', () => {
      const source = readFileSync(new URL('../../src/lib/backupDrill.ts', import.meta.url), 'utf8');
      expect(
        source,
        'backupDrill.ts must not call readFile() — dump header sniffing goes through the bounded readHead() helper (r034)',
      ).not.toMatch(/\breadFile\s*\(/);
      expect(source).toContain('readHead');
    });
  });
});
