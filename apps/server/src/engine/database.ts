import { createReadStream, createWriteStream, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Database } from '@ninedeploy/db';
import { config } from '../config.js';
import { createBackupCipher, createBackupDecipher, decrypt } from '../lib/crypto.js';
import { ensureDockerImage } from '../lib/dockerPull.js';
import { capture, run, sleep } from '../lib/exec.js';
import { HELPER_IMAGE } from '../lib/inventory.js';
import { connectContainerToServiceBridge, ensureServiceBridge } from '../lib/serviceBridge.js';
import { writeSecretFile } from '../lib/secretFile.js';
import { createKeyedOperationGuard } from '../lib/keyedOperationGuard.js';
import { acquireCrossProcessLock, LockUnavailableError, type CrossProcessLock } from '../lib/crossProcessLock.js';
import { conflict, HttpError } from '../lib/errors.js';
import { type DbCommand, type DumpScope, type RestoreScope, dbCommandEnv, dumpCommands, isRedisFamily, mongoshCommand, mongoToolCommand, mysqlCommand, probeCommand, redisCliCommand, restoreCommand, saveReplyProblem } from '../lib/databaseCommands.js';
import { backupClickhouse, backupMeilisearch, backupRabbitmq, restoreClickhouse, restoreMeilisearch, restoreRabbitmq } from './extraEngineBackups.js';
import { redisStudioConfig, studioImageForEngine } from '../lib/databaseStudioImages.js';
export { studioImageForEngine } from '../lib/databaseStudioImages.js';
import { NETWORK } from './proxy.js';
import { ensurePitrArchive, PITR_ARCHIVE_MOUNT, pitrArchiveOf, pitrArchiving, pitrServerArgs } from './pitrArchive.js';

const swallow = () => {};
const withDatabaseBackupOperation = createKeyedOperationGuard<number>();
const withVolumeOperation = createKeyedOperationGuard<string>();

/**
 * Wrap a long backup/restore operation in BOTH serialization layers: the
 * in-process keyed queue (fast path) and a cross-process lock file under the
 * data directory, so an overlapping panel process (systemd restart overlap,
 * a second instance on the same data dir) cannot interleave a backup with a
 * restore on the same target. A busy lock surfaces as 409, not a 500.
 */
async function withExclusiveOperation<T>(
  kind: string,
  log: (line: string) => void,
  op: () => Promise<T>,
): Promise<T> {
  const lockPath = path.join(config.paths.dataDir, 'op-locks', `${kind.replace(/[^a-zA-Z0-9._-]/g, '_')}.lock`);
  let lock: CrossProcessLock | undefined;
  try {
    // A genuinely overlapping process is rare (restart overlap); fail fast
    // with a clear 409 instead of hanging the request for the default wait.
    lock = await acquireCrossProcessLock(lockPath, { acquireTimeoutMs: 2_000 });
  } catch (error) {
    if (error instanceof LockUnavailableError) {
      log(`operation lock busy: ${kind}`);
      throw conflict(`Another backup/restore operation is already running for ${kind}`);
    }
    throw error;
  }
  try {
    return await op();
  } finally {
    lock.release();
  }
}

/**
 * Multi-node T6 (design §5.4 "Locks"): the same two serialization layers for
 * a database on a NODE — the in-process queue per database id, then the
 * cross-process lock file on the panel keyed `database-<id>` — so a dump and
 * a restore (or an import) of one node database never overlap. Panel-host
 * databases keep their own calls above, unchanged.
 */
export function withDatabaseOperationLock<T>(id: number, log: (line: string) => void, op: () => Promise<T>): Promise<T> {
  return withDatabaseBackupOperation(id, () => withExclusiveOperation(`database-${id}`, log, op));
}

/**
 * O2: hold a panel-host database's operation locks — the in-process queue by
 * id and the cross-process lock its backups and restores take — across a
 * multi-step operation (a major upgrade). Inside, call the `*Held` dump and
 * restore below: the locked ones would queue behind this very hold.
 */
export function withDatabaseMaintenance<T>(d: Database, log: (line: string) => void, op: () => Promise<T>): Promise<T> {
  return withDatabaseBackupOperation(d.id, () => withExclusiveOperation(`database-${d.containerName ?? d.id}`, log, op));
}

/** {@link backupDatabase} for a caller that holds {@link withDatabaseMaintenance}. */
export function dumpDatabaseHeld(d: Database, file: string, log: (line: string) => void): Promise<void> {
  return backupDatabaseUnlocked(d, file, log);
}

/** {@link restoreDatabase} for a caller that holds {@link withDatabaseMaintenance}. */
export function restoreDatabaseHeld(d: Database, file: string, log: (line: string) => void): Promise<void> {
  return restoreDatabaseUnlocked(d, file, log);
}

/** Matches a versioned secret envelope ("v<ver>:…"). Backups written since the
 *  encryption change carry this prefix; anything else is a legacy plaintext dump. */
const ENVELOPE_RE = /^v\d+:/;
const STREAM_HEADER_PREFIX = 'NDBK1:';
const GCM_TAG_BYTES = 16;

/**
 * Encrypt a backup file in place (master-key envelope over base64-encoded dump
 * content — binary-safe). Plain dumps on disk would leak every DB credential
 * they contain to anyone who steals the data directory, defeating the at-rest
 * encryption of the credentials themselves.
 */
async function encryptFileInPlace(file: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.enc`;
  const { cipher, header } = createBackupCipher();
  const output = createWriteStream(tmp, { mode: 0o600 });
  let headerWritten = false;
  const envelope = new Transform({
    transform(chunk, _encoding, callback) {
      if (!headerWritten) {
        this.push(header);
        headerWritten = true;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (!headerWritten) this.push(header);
      this.push(cipher.getAuthTag());
      callback();
    },
  });
  try {
    await pipeline(createReadStream(file), cipher, envelope, output);
    renameSync(tmp, file);
  } catch (error) {
    output.destroy();
    try { unlinkSync(tmp); } catch { /* absent */ }
    throw error;
  }
}

interface StreamBackupLayout {
  dataStart: number;
  dataEnd: number;
  header: string;
  authTag: Buffer;
}

async function streamBackupLayout(file: string): Promise<StreamBackupLayout | null> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    const prefix = Buffer.alloc(Math.min(128, stat.size));
    await handle.read(prefix, 0, prefix.length, 0);
    const newline = prefix.indexOf(0x0a);
    if (newline < 0) return null;
    const header = prefix.subarray(0, newline + 1).toString('utf8');
    if (!header.startsWith(STREAM_HEADER_PREFIX) || stat.size < newline + 1 + GCM_TAG_BYTES) return null;
    const authTag = Buffer.alloc(GCM_TAG_BYTES);
    await handle.read(authTag, 0, GCM_TAG_BYTES, stat.size - GCM_TAG_BYTES);
    return { dataStart: newline + 1, dataEnd: stat.size - GCM_TAG_BYTES - 1, header, authTag };
  } finally {
    await handle.close();
  }
}

async function fileHead(file: string, bytes = 32): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(head, 0, bytes, 0);
    return head.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Plaintext backup stream for downloads; current backups never enter the heap. */
export async function createBackupReadStream(file: string): Promise<Readable> {
  const layout = await streamBackupLayout(file);
  if (layout) {
    // An empty dump is a header and a tag with no data: createReadStream refuses end < start,
    // so feed the decipher nothing; its final() still checks the tag.
    const data = layout.dataEnd < layout.dataStart ? Readable.from([]) : createReadStream(file, { start: layout.dataStart, end: layout.dataEnd });
    const plain = createBackupDecipher(layout.header, layout.authTag);
    // Not `pipe`: a download the client drops destroys the decipher, and the file has to be closed with it.
    void pipeline(data, plain).catch(() => undefined);
    return plain;
  }
  const head = await fileHead(file);
  if (ENVELOPE_RE.test(head)) return Readable.from(readBackupBytes(file));
  return createReadStream(file);
}

/** Read a backup file and return its PLAINTEXT bytes (envelope-aware). */
export function readBackupBytes(file: string): Buffer {
  // Single read: legacy files are returned as their raw bytes; envelope files
  // are base64-decoded after decryption. (Full-file buffering is inherent to
  // the single-line envelope format; multi-GB dumps are handled by the
  // container-side dump + docker cp path, not by growing this buffer.)
  const raw = readFileSync(file);
  if (ENVELOPE_RE.test(raw.toString('utf8').slice(0, 32))) {
    return Buffer.from(decrypt(raw.toString('utf8')), 'base64');
  }
  return raw;
}

/**
 * Prepare a backup file for restore: encrypted backups are decrypted to a
 * sibling temp file; legacy plaintext files are used as-is. Returns the path to
 * feed to `docker cp` and a cleanup function.
 */
export async function stageForRestore(file: string): Promise<{ path: string; cleanup: () => void }> {
  const layout = await streamBackupLayout(file);
  if (layout) {
    const dec = `${file}.${randomUUID()}.dec`;
    try {
      const data = layout.dataEnd < layout.dataStart ? Readable.from([]) : createReadStream(file, { start: layout.dataStart, end: layout.dataEnd });
      await pipeline(
        data,
        createBackupDecipher(layout.header, layout.authTag),
        createWriteStream(dec, { mode: 0o600 }),
      );
    } catch (error) {
      // GCM may have emitted plaintext before its final tag check fails.
      // No caller cleanup exists yet because staging has not returned.
      try { unlinkSync(dec); } catch { /* absent or inaccessible */ }
      throw error;
    }
    return { path: dec, cleanup: () => { try { unlinkSync(dec); } catch { /* gone */ } } };
  }
  const head = await fileHead(file);
  if (!ENVELOPE_RE.test(head)) return { path: file, cleanup: () => undefined };
  const dec = `${file}.${randomUUID()}.dec`;
  try {
    writeFileSync(dec, readBackupBytes(file), { mode: 0o600 });
  } catch (error) {
    try { unlinkSync(dec); } catch { /* absent or inaccessible */ }
    throw error;
  }
  return { path: dec, cleanup: () => { try { unlinkSync(dec); } catch { /* gone */ } } };
}

interface EngineConfig {
  image: (version?: string) => string;
  port: number;
  /** Container path the managed volume is mounted at. A function for engines
   *  whose layout depends on the resolved version (postgres 18+). */
  volumePath: string | ((version?: string) => string);
  /** The engine's data directory inside the container. Defaults to the mount
   *  path; postgres 18+ splits them (single mount at /var/lib/postgresql,
   *  data under /var/lib/postgresql/<major>/docker). */
  dataDir?: (version?: string) => string;
  env: (password: string) => Record<string, string>;
  /** Engines that cannot take a password via env vars (redis/valkey/keydb/dragonfly)
   *  get it as a `--requirepass` container-command argument instead. */
  authViaArg?: boolean;
  /** 0.15.6: further container-command arguments after `--requirepass <pw>`
   *  (keydb, dragonfly). Absent for every engine that existed before. */
  extraArgs?: readonly string[];
  username: () => string | undefined;
  dbName: () => string | undefined;
  connectionString: (host: string, port: number, user: string, password: string, dbName: string | undefined) => string;
}

/** RFC-3986-encode a userinfo/password segment so special chars can't break (or inject into) the URI. */
function enc(segment: string): string {
  return encodeURIComponent(segment);
}

// ── postgres 18+ cluster layout ────────────────────────────────────────────
//
// The official postgres 18+ (and pgvector pg18) images moved the data
// directory to a major-version-specific path (/var/lib/postgresql/<major>/docker,
// pg_ctlcluster-compatible) and REFUSE to start when they detect the classic
// /var/lib/postgresql/data mount — which is exactly what every deploy here
// used to mount. The container then crash-loops, its DNS name never
// registers, and the attached app dies with `getaddrinfo EAI_AGAIN` against
// the database hostname. For 18+ the volume must be mounted ONCE at
// /var/lib/postgresql and the data lives in the versioned subdirectory
// (docker-library/postgres#1259). Older majors keep the classic layout.

const POSTGRES_DEFAULT_MAJOR = 18;

export function postgresMajor(version?: string | null): number {
  if (version === 'vector' || version === 'pgvector') return 18;
  const parsed = Number.parseInt(String(version ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : POSTGRES_DEFAULT_MAJOR;
}

function postgresClusterLayout(version?: string | null): boolean {
  return postgresMajor(version) >= 18;
}

/** Layout for a CONCRETE postgres image. The re-key sidecar must match the
 *  image that owns the volume's data (recorded in the volume label) — that
 *  can be an older major than the row's configured version. */
function postgresImageLayout(image: string, fallbackVersion?: string | null): { mount: string; dataDir: string } {
  const major = postgresImageMajor(image) ?? postgresMajor(fallbackVersion);
  return major >= 18
    ? { mount: '/var/lib/postgresql', dataDir: `/var/lib/postgresql/${major}/docker` }
    : { mount: '/var/lib/postgresql/data', dataDir: '/var/lib/postgresql/data' };
}

/** Resolve the volume mount path for a database row's engine + version. */
export function resolveVolumePath(cfg: EngineConfig, version?: string | null): string {
  return typeof cfg.volumePath === 'function' ? cfg.volumePath(version ?? undefined) : cfg.volumePath;
}

/** Resolve the engine's in-container data directory (defaults to the mount path). */
export function resolveDataDir(cfg: EngineConfig, version?: string | null): string {
  return cfg.dataDir ? cfg.dataDir(version ?? undefined) : resolveVolumePath(cfg, version);
}

/** Dragonfly's default release tag (`v` prefix included), overridable per database row. */
export const DRAGONFLY_DEFAULT_VERSION = 'v1.34.2';

/** KeyDB's default tag for a CPU architecture (see the `keydb` engine above). */
export function keydbDefaultTag(arch: string = process.arch): string {
  return arch === 'arm64' ? 'arm64_v6.3.4' : 'x86_64_v6.3.4';
}

/**
 * Default image versions per engine. The user can override per-database by
 * setting the `version` field on the row, which is forwarded to the image
 * factory below (e.g. `mysql:${version || default}`). This keeps the platform
 * on the latest stable GA while leaving the door open for older / LTS
 * installs without any code change.
 *
 * The defaults below are the latest GA minors as of Aug 2026, pulled from
 * Docker Hub. They are updated when a new GA is released; integration tests
 * cover the same majors so a bump that breaks the test image fails CI.
 */
export const ENGINES: Record<string, EngineConfig> = {
  postgres: {
    image: (v) => (v === 'vector' || v === 'pgvector' ? 'pgvector/pgvector:pg18' : `postgres:${v || '18'}`),
    port: 5432,
    volumePath: (v) => (postgresClusterLayout(v) ? '/var/lib/postgresql' : '/var/lib/postgresql/data'),
    dataDir: (v) => (postgresClusterLayout(v) ? `/var/lib/postgresql/${postgresMajor(v)}/docker` : '/var/lib/postgresql/data'),
    env: (p) => ({ POSTGRES_USER: 'nine', POSTGRES_PASSWORD: p, POSTGRES_DB: 'app' }),
    username: () => 'nine',
    dbName: () => 'app',
    connectionString: (h, prt, u, p, d) => `postgres://${enc(u)}:${enc(p)}@${h}:${prt}/${d}`,
  },
  mysql: {
    // MySQL 9.7 is the current Innovation release (Jul 2026); pin to `8.4`
    // on a database row for the current LTS track.
    image: (v) => `mysql:${v || '9.7'}`,
    port: 3306,
    volumePath: '/var/lib/mysql',
    env: (p) => ({ MYSQL_ROOT_PASSWORD: p, MYSQL_DATABASE: 'app' }),
    username: () => 'root',
    dbName: () => 'app',
    connectionString: (h, prt, u, p, d) => `mysql://${enc(u)}:${enc(p)}@${h}:${prt}/${d ?? 'app'}`,
  },
  mariadb: {
    image: (v) => `mariadb:${v || '12.3'}`,
    port: 3306,
    volumePath: '/var/lib/mysql',
    env: (p) => ({ MARIADB_ROOT_PASSWORD: p, MARIADB_DATABASE: 'app' }),
    username: () => 'root',
    dbName: () => 'app',
    connectionString: (h, prt, u, p, d) => `mariadb://${enc(u)}:${enc(p)}@${h}:${prt}/${d ?? 'app'}`,
  },
  redis: {
    image: (v) => `redis:${v || '8.8'}`,
    port: 6379,
    volumePath: '/data',
    env: () => ({}),
    authViaArg: true,
    username: () => undefined,
    dbName: () => undefined,
    connectionString: (h, prt, _u, p) => `redis://:${enc(p)}@${h}:${prt}`,
  },
  valkey: {
    image: (v) => `valkey/valkey:${v || '9.1'}`,
    port: 6379,
    volumePath: '/data',
    env: () => ({}),
    authViaArg: true,
    username: () => undefined,
    dbName: () => undefined,
    connectionString: (h, prt, _u, p) => `valkey://:${enc(p)}@${h}:${prt}`,
  },
  keydb: {
    // KeyDB (Snap's multithreaded Redis fork) publishes arch-specific version
    // tags only: `x86_64_v6.3.4` / `arm64_v6.3.4` (its multi-arch tag is
    // `latest`, which is never used here). The default follows the panel
    // host's CPU; set `version` on the row for a node of the other
    // architecture or for another release.
    image: (v) => `eqalpha/keydb:${v || keydbDefaultTag()}`,
    port: 6379,
    volumePath: '/data',
    env: () => ({}),
    authViaArg: true,
    // `--dir /data` pins the RDB to the volume whatever the image's workdir is.
    // `--server-threads` is left at KeyDB's own default.
    extraArgs: ['--dir', '/data'],
    username: () => undefined,
    dbName: () => undefined,
    // The `redis://` scheme: every Redis client library understands it, none knows `keydb://`.
    connectionString: (h, prt, _u, p) => `redis://:${enc(p)}@${h}:${prt}`,
  },
  dragonfly: {
    // Dragonfly is published on ghcr.io (docker.dragonflydb.io is a mirror of it).
    image: (v) => `ghcr.io/dragonflydb/dragonfly:${v || DRAGONFLY_DEFAULT_VERSION}`,
    port: 6379,
    volumePath: '/data',
    env: () => ({}),
    authViaArg: true,
    // Snapshots are written as a Redis-compatible RDB file, `/data/dump.rdb`,
    // the one file every redis-family backup and restore moves: `--dbfilename
    // dump` + `--df_snapshot_format=false` give that name and that format
    // (Dragonfly's own default is a timestamped .dfs set). A graceful stop
    // snapshots to it, and it is loaded again on start. `--snapshot_cron`
    // adds the periodic snapshot Redis has by default (every 15 minutes).
    // `--logtostderr` is the image's own default command line, which these
    // arguments replace: without it the log goes to files, not `docker logs`.
    extraArgs: ['--logtostderr', '--dir=/data', '--dbfilename=dump', '--df_snapshot_format=false', '--snapshot_cron=*/15 * * * *'],
    username: () => undefined,
    dbName: () => undefined,
    connectionString: (h, prt, _u, p) => `redis://:${enc(p)}@${h}:${prt}`,
  },
  mongo: {
    // Mongo 8.0 is the current GA track (8.3 is newer but still pre-LTS);
    // pin to `7.0` on a database row for the previous LTS.
    image: (v) => `mongo:${v || '8.0'}`,
    port: 27017,
    volumePath: '/data/db',
    // GLIBC_TUNABLES: the mongo:8 images set glibc.pthread.rseq=0 so the
    // upgraded TCMalloc can use per-CPU caches. On Linux 6.19 through 7.0.13
    // that crashes, so mongod 8.0 refuses to start at all ("Linux kernel
    // versions 6.19 and newer has a known incompatibility", SERVER-121912).
    // rseq=1 falls back to per-thread caches (MongoDB 7's behaviour), which
    // start on every kernel. Seen on hosted runners in R3 run 41926197835.
    env: (p) => ({ MONGO_INITDB_ROOT_USERNAME: 'nine', MONGO_INITDB_ROOT_PASSWORD: p, GLIBC_TUNABLES: 'glibc.pthread.rseq=1' }),
    username: () => 'nine',
    dbName: () => undefined,
    connectionString: (h, prt, u, p) => `mongodb://${enc(u)}:${enc(p)}@${h}:${prt}`,
  },
  clickhouse: {
    // 25.8.32.x is the current stable line (Aug 2026). The image was
    // mistakenly published as `26.7` in an earlier commit — that tag does
    // not exist on Docker Hub, so it would have failed every image pull.
    image: (v) => `clickhouse/clickhouse-server:${v || '25.8'}`,
    port: 8123,
    volumePath: '/var/lib/clickhouse',
    env: (p) => ({ CLICKHOUSE_USER: 'nine', CLICKHOUSE_PASSWORD: p, CLICKHOUSE_DB: 'app' }),
    username: () => 'nine',
    dbName: () => 'app',
    connectionString: (h, prt, u, p, d) => `clickhouse://${enc(u)}:${enc(p)}@${h}:${prt}/${d ?? 'default'}`,
  },
  meilisearch: {
    image: (v) => `getmeili/meilisearch:${v || 'v1.53'}`,
    port: 7700,
    volumePath: '/meili_data',
    env: (p) => ({ MEILI_MASTER_KEY: p, MEILI_NO_ANALYTICS: 'true' }),
    username: () => undefined,
    dbName: () => undefined,
    connectionString: (h, prt, _u, p) => `http://:${enc(p)}@${h}:${prt}`,
  },
  rabbitmq: {
    image: (v) => `rabbitmq:${v || '4-management'}`,
    port: 5672,
    volumePath: '/var/lib/rabbitmq',
    env: (p) => ({ RABBITMQ_DEFAULT_USER: 'nine', RABBITMQ_DEFAULT_PASS: p }),
    username: () => 'nine',
    dbName: () => undefined,
    connectionString: (h, prt, u, p) => `amqp://${enc(u)}:${enc(p)}@${h}:${prt}/`,
  },
};

/**
 * The `version` a row needs so that `ENGINES[engine].image(version)` yields
 * exactly `image`, or null when no tag does. Matching by the round trip,
 * not by parsing, keeps registries with a port and engines whose default is
 * not a plain tag honest. (`vector` maps to a constant pgvector image: a bump
 * of that constant is the same in-place jump a default bump would be.)
 */
export function versionForImage(engine: string, image: string): string | null {
  const cfg = ENGINES[engine];
  if (!cfg) return null;
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  const candidates = colon > slash ? [image.slice(colon + 1)] : [];
  if (engine === 'postgres') candidates.push('vector');
  return candidates.find((v) => v.length > 0 && cfg.image(v) === image) ?? null;
}

/**
 * The tag a row without a version runs today. A row must never be left
 * without one: the image factory falls back to the default, so a later bump
 * of that default would start the new server on the old data directory, and
 * MySQL, MariaDB, Redis and Meilisearch rewrite or refuse it in place. Null
 * for KeyDB, whose default depends on the CPU of the host that runs it.
 */
export function defaultVersionTag(engine: string): string | null {
  const cfg = ENGINES[engine];
  if (!cfg || engine === 'keydb') return null;
  return versionForImage(engine, cfg.image(undefined));
}

/** Check if database studio container is running. */
export async function isDatabaseStudioRunning(d: Database): Promise<boolean> {
  const name = `nd-studio-${d.slug}`;
  return containerRunning(name);
}

/** Start database web studio container on shared network. */
export async function startDatabaseStudio(d: Database, port: number, log: (line: string) => void): Promise<void> {
  const name = 'nd-studio-' + d.slug;
  const password = isRedisFamily(d.engine) && d.passwordEncrypted ? decrypt(d.passwordEncrypted) : '';
  const host = d.internalHost || d.containerName || '';
  const connectionConfig = password ? redisStudioConfig(host, defaultPort(d.engine), password, d.slug) : undefined;
  if (await containerRunning(name)) {
    if (!connectionConfig) return;
    // Recreate older helpers that ignored REDIS_URL or carry stale credentials.
    let configured = false;
    try {
      const env: unknown = JSON.parse(await capture('docker', ['inspect', name, '--format', '{{json .Config.Env}}']));
      configured = Array.isArray(env) && env.includes('NODE_CONFIG=' + connectionConfig);
    } catch { /* no confirmed configuration: replace the managed helper */ }
    if (configured) return;
  }
  await run('docker', ['rm', '-f', name], {}, swallow).catch(() => undefined);
  const studio = studioImageForEngine(d.engine);
  log('Preparing Web Studio image ' + studio.image + ' …');
  await ensureDockerImage(studio.image, log);
  const args = ['run', '-d', '--name', name, '--network', NETWORK, '--restart', 'unless-stopped',
    '-p', '127.0.0.1:' + port + ':' + studio.containerPort];
  const env: Record<string, string> = {};
  if (isRedisFamily(d.engine)) {
    if (connectionConfig) { args.push('-e', 'NODE_CONFIG'); env.NODE_CONFIG = connectionConfig; }
    else args.push('-e', 'REDIS_HOSTS=local:' + host + ':' + defaultPort(d.engine));
  }
  args.push(studio.image);
  log('Starting Web Studio for ' + d.name + ' on :' + port + ' …');
  await run('docker', args, connectionConfig ? { env } : {}, log);
}

/** Stop database web studio container. */
export async function stopDatabaseStudio(d: Database, log: (line: string) => void): Promise<void> {
  const name = `nd-studio-${d.slug}`;
  log(`Stopping Web Studio ${name} …`);
  await run('docker', ['rm', '-f', name], {}, swallow).catch(() => undefined);
}

/** Whether a container exists and is currently in the `running` state. */
export async function containerRunning(name: string): Promise<boolean> {
  try {
    const out = await capture('docker', ['inspect', name, '--format', '{{.State.Status}}']);
    return out.trim() === 'running';
  } catch {
    return false;
  }
}

/** Run a managed database container on the shared network with a persistent volume. */
export async function startDatabase(
  d: Database,
  log: (line: string) => void,
  opts: { labels?: Record<string, string>; requireFreshVolume?: boolean } = {},
): Promise<void> {
  const cfg = ENGINES[d.engine];
  if (!cfg) throw new Error(`Unknown engine: ${d.engine}`);
  if (!d.containerName || !d.volumeName) throw new Error('database has no container/volume name');

  // Idempotency: if the database is already running, do nothing (e.g. on server
  // restart). This avoids a `docker run` name-conflict failure.
  if (await containerRunning(d.containerName)) {
    if (opts.requireFreshVolume) throw conflict(`Database container "${d.containerName}" already exists`);
    log(`${d.containerName} already running — reusing`);
    return;
  }

  // Never let `docker run` perform an implicit pull. Docker 29/containerd can
  // fail that hidden pull with code 125 when overlayfs snapshot metadata is
  // stale; the shared helpers detect and safely recover that condition, and a
  // registry that refused for a moment is given its second attempt there (on
  // December 10, 2026 such a refusal of a re-pull, on an image this host
  // already had, took two integration tests with it in 90 ms).
  //
  // An image the host already has is not pulled again (a re-pull asks the
  // registry on every start of every database, and a moving tag would swap
  // what `docker run` starts behind the version the row pins): inspect first,
  // pull only when missing — the same ensure the deploy health probe, Traefik
  // and the volume helpers use.
  const image = cfg.image(d.version ?? undefined);
  log(`Ensuring database image ${image} is available (pulled only when the host lacks it) …`);
  await ensureDockerImage(image, log);

  // Ensure the volume exists BEFORE `docker run` so it can be stamped with its
  // provenance labels at creation: a volume implicitly created by `-v` would
  // come up anonymous of origin, and a retained volume must stay traceable to
  // the database that made it even after its row is deleted.
  if (await volumeExists(d.volumeName)) {
    if (opts.requireFreshVolume) {
      throw new HttpError(409, 'fresh_volume_required', `A retained volume "${d.volumeName}" already exists for this name`);
    }
    log(`Reusing retained volume ${d.volumeName} (previous data restored)`);
  } else {
    const labels = databaseVolumeLabels(d, opts.labels);
    const creationLabel = 'ninedeploy.database.creation';
    if (opts.requireFreshVolume) labels[creationLabel] = randomUUID();
    await createDockerVolume(d.volumeName, log, labels);
    // Docker reports success even when another create claimed this name first.
    if (opts.requireFreshVolume && (await volumeLabels(d.volumeName))[creationLabel] !== labels[creationLabel]) {
      throw new HttpError(409, 'fresh_volume_required', `Could not verify a fresh volume "${d.volumeName}"`);
    }
  }

  // R3: a PostgreSQL database with point-in-time recovery on archives its WAL
  // into a second volume (engine/pitrArchive.ts).
  const archiving = pitrArchiving(d);
  if (archiving) await ensurePitrArchive(d, image, log, volumeExists);

  // Remove any stale (stopped) container of the same name so `docker run` does
  // not fail with a name conflict; the retained volume preserves the data.
  if (!opts.requireFreshVolume) {
    await run('docker', databaseRemovalArgs(d.engine, d.containerName), {}, swallow).catch(() => undefined);
  }

  const password = decrypt(d.passwordEncrypted);
  const args = ['run', '-d', '--name', d.containerName, '--network', NETWORK, '--restart', 'unless-stopped'];
  if (d.cpuShares > 0) args.push('--cpu-shares', String(d.cpuShares));
  // Hard CPU cap (--cpus) and swap pinned to the memory limit (see the app
  // builder — without it Docker allows swap = 2× the limit).
  if (d.cpuLimitMilli > 0) args.push('--cpus', String(d.cpuLimitMilli / 1000));
  if (d.memLimitMb > 0) args.push('--memory', `${d.memLimitMb}m`, '--memory-swap', `${d.memLimitMb}m`);
  args.push('-v', `${d.volumeName}:${resolveVolumePath(cfg, d.version)}`);
  // N12: the archive is the one the primary wrote, wherever the data volume is now.
  const archive = pitrArchiveOf(d);
  if (archiving && archive) args.push('-v', `${archive}:${PITR_ARCHIVE_MOUNT}`);
  // Pass secrets via a 0600 env-file instead of `-e KEY=value` on the argv —
  // argv is visible to every local user via `ps`.
  const vars = cfg.env(password);
  const envFile = Object.keys(vars).length > 0
    ? writeSecretFile('nd-db', 'database.env', `${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n')}\n`)
    : null;
  if (envFile) args.push('--env-file', envFile.path);
  args.push(image);
  // The image's entrypoint prepends `postgres` to leading `-c` flags.
  if (archiving) args.push(...pitrServerArgs());
  // redis/valkey have no password env var — the password is passed as the
  // container command's `--requirepass` argument (visible via docker inspect,
  // but the container refuses unauthenticated connections on the shared
  // network, closing the "any container can FLUSHALL" gap). r644: it must
  // FOLLOW the image — before it, `docker run` parses it as one of its own
  // flags and refuses to start ("unknown flag: --requirepass"). The images'
  // entrypoints prepend redis-server / valkey-server to a leading `--` arg.
  if (cfg.authViaArg) args.push('--requirepass', password, ...(cfg.extraArgs ?? []));

  log(`Starting ${d.engine} database ${d.name} (${d.containerName}) …`);
  let startFailed = false;
  let startError: unknown;
  try {
    await run('docker', args, {}, log);
  } catch (err) {
    startFailed = true;
    startError = err;
  } finally {
    envFile?.cleanup();
  }

  if (startFailed) {
    // Docker can return 125 after the daemon has already created and started
    // the container (for example when its response path races with containerd).
    // Reconcile against daemon state before reporting a false failure and
    // leaving the persisted DB row in `error`.
    if (await containerRunning(d.containerName)) {
      log(`${d.containerName} is running despite docker run failure — adopting it`);
      return;
    }
    throw startError;
  }
}

/**
 * O2: run a database image on a volume with NO network — no attached service,
 * Studio or proxy can reach it — under the row's credentials and limits. The
 * major upgrade dumps the old cluster through one (the fence) and restores
 * into the new one through another (the staging copy). `--restart no`: a
 * daemon restart must never bring one back. The caller removes it by name.
 */
export async function runIsolatedDatabase(
  d: Database,
  spec: { name: string; image: string; volume: string; mount: string; env?: Record<string, string> },
  log: (line: string) => void,
): Promise<void> {
  const cfg = ENGINES[d.engine];
  if (!cfg) throw new Error(`Unknown engine: ${d.engine}`);
  // `-v`: the anonymous volumes the image declares besides the data one (MongoDB's `/data/configdb`) go with the helper.
  await run('docker', ['rm', '-f', '-v', spec.name], {}, swallow).catch(() => undefined);
  const args = ['run', '-d', '--name', spec.name, '--network', 'none', '--restart', 'no', '--label', `${MANAGED_VOLUME_LABEL}=database-upgrade`, '--label', `ninedeploy.database.slug=${d.slug}`];
  if (d.memLimitMb > 0) args.push('--memory', `${d.memLimitMb}m`, '--memory-swap', `${d.memLimitMb}m`);
  args.push('-v', `${spec.volume}:${spec.mount}`);
  const vars = { ...cfg.env(decrypt(d.passwordEncrypted)), ...spec.env };
  const envFile = Object.keys(vars).length > 0
    ? writeSecretFile('nd-db', 'database.env', `${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n')}\n`)
    : null;
  if (envFile) args.push('--env-file', envFile.path);
  args.push(spec.image);
  log(`Starting ${spec.name} (${spec.image}, no network) …`);
  try {
    await run('docker', args, {}, log);
  } finally {
    envFile?.cleanup();
  }
}

/**
 * O2: stop a helper container and report how it exited. MySQL and MariaDB
 * shut down cleanly on SIGTERM; the long bound leaves room for a slow InnoDB
 * shutdown (`innodb_fast_shutdown = 0`) of a large database. A stop that runs
 * out of time ends in SIGKILL (exit code 137): the caller must not copy that
 * data directory. The container is removed either way.
 */
export async function stopContainerClean(name: string, log: (line: string) => void, timeoutSec = 3600): Promise<number | null> {
  await run('docker', ['stop', '--time', String(timeoutSec), name], { timeoutMs: (timeoutSec + 120) * 1000 }, log).catch(() => undefined);
  let code: number | null = null;
  try {
    const out = (await capture('docker', ['inspect', name, '--format', '{{.State.Running}}|{{.State.ExitCode}}'])).trim();
    const [running, exit] = out.split('|');
    code = running === 'false' && exit !== undefined && /^\d+$/.test(exit) ? Number(exit) : null;
  } catch {
    code = null;
  }
  await run('docker', ['rm', '-f', '-v', name], {}, swallow).catch(() => undefined);
  return code;
}

/**
 * O2: copy every file of one volume into another (ownership, modes and links
 * kept) through a networkless helper of `image`, with the source mounted
 * read-only. The source must belong to no running container. The helper is
 * NAMED: if the panel dies or the command times out, the container keeps
 * copying, and the caller (or boot recovery) removes it by that name before
 * it can remove the target volume.
 */
export async function copyDockerVolume(from: string, to: string, image: string, name: string, log: (line: string) => void): Promise<void> {
  log(`Copying volume ${from} → ${to} …`);
  await run('docker', ['rm', '-f', name], {}, swallow).catch(() => undefined);
  await run('docker', [
    'run', '--rm', '--name', name, '--network', 'none', '--entrypoint', 'sh',
    '--label', `${MANAGED_VOLUME_LABEL}=database-upgrade`,
    '-v', `${from}:/from:ro`, '-v', `${to}:/to`,
    image, '-c', 'cp -a /from/. /to/',
  ], { timeoutMs: 6 * 60 * 60 * 1000, heartbeatMs: 60_000, onProgress: log }, log);
}

/** The mount path for a postgres volume whose data belongs to `image` (see {@link postgresImageLayout}). */
export function postgresMountForImage(image: string, fallbackVersion?: string | null): string {
  return postgresImageLayout(image, fallbackVersion).mount;
}

/** The tag of an image reference: neither a registry's port nor a digest is one. */
function postgresImageTag(image: string): string {
  const withoutDigest = image.split('@')[0] ?? '';
  const slash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.lastIndexOf(':');
  return colon > slash ? withoutDigest.slice(colon + 1) : '';
}

/** The postgres major an image tag runs (`postgres:16`, `pgvector/pgvector:pg17`), or null when the tag does not say. */
export function postgresImageMajor(image: string): number | null {
  const tag = postgresImageTag(image);
  const m = tag.match(/^(?:pg)?(\d+)/);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

/**
 * Join a running managed database to the per-slug bridge of every service it
 * is attached to. The DB stays on the shared `ninedeploy` mesh as a baseline
 * (so the operator can still reach it for management even when no service is
 * up); the per-slug bridges are added on top.
 *
 * `serviceSlugs` should come from the caller's view of the database's
 * current attachments. Passing an empty array is a no-op.
 */
export async function attachDatabaseToServiceBridges(
  d: Database,
  serviceSlugs: string[],
  log: (line: string) => void,
): Promise<void> {
  if (!d.containerName || serviceSlugs.length === 0) return;
  for (const slug of serviceSlugs) {
    await ensureServiceBridge(slug, log);
    await connectContainerToServiceBridge(d.containerName, slug, log);
  }
}

/** Whether a named Docker volume exists. */
export async function volumeExists(name: string): Promise<boolean> {
  try {
    const out = await capture('docker', ['volume', 'inspect', name]);
    return !out.includes('No such volume');
  } catch {
    return false;
  }
}

// ── retained-volume provenance + adoption ──────────────────────────────────
//
// A database volume intentionally outlives its Hub row (deleting a database
// keeps the data). That retention has a sharp edge: engines that store
// credentials INSIDE the data directory (postgres, mysql, mongo, …) only honor
// POSTGRES_PASSWORD-style env vars during FIRST initialization, so a new row
// remounting a retained volume boots a server whose real password belongs to
// the deleted installation. The app then crash-loops on auth failures and the
// deploy dies at its healthcheck with no hint why. These helpers make the
// retained volume traceable (labels) and re-keyable (per-engine reset) so a
// redeploy over old data either works or explains itself.

/** Label namespace stamped on managed database volumes at creation. */
const MANAGED_VOLUME_LABEL = 'ninedeploy.managed';

/** Labels describing the database that created a volume. `extra` carries
 *  caller-specific provenance (e.g. the provisioning template id). */
export function databaseVolumeLabels(d: Database, extra: Record<string, string> = {}): Record<string, string> {
  const cfg = ENGINES[d.engine];
  if (!cfg) throw new Error(`Unknown engine: ${d.engine}`);
  return {
    [MANAGED_VOLUME_LABEL]: 'database',
    'ninedeploy.database.slug': d.slug,
    'ninedeploy.database.name': d.name,
    'ninedeploy.database.engine': d.engine,
    // The exact image that initialized the cluster: maintenance sidecars must
    // match the data directory's major version, not today's default.
    'ninedeploy.database.image': cfg.image(d.version ?? undefined),
    'ninedeploy.database.container': d.containerName ?? '',
    'ninedeploy.owner': String(d.ownerUserId ?? ''),
    ...extra,
  };
}

/** Read a volume's labels; `{}` when the volume is absent or unlabeled. */
export async function volumeLabels(name: string): Promise<Record<string, string>> {
  try {
    const out = await capture('docker', ['volume', 'inspect', '--format', '{{json .Labels}}', name]);
    const parsed = JSON.parse(out.trim()) as Record<string, string> | null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Engines whose credentials live outside the data directory: the volume can
 *  be remounted under a new row with no re-key step at all. */
const CREDENTIALS_OUTSIDE_VOLUME = new Set(['redis', 'valkey', 'keydb', 'dragonfly']);
/** Engines with an implemented automatic credential re-key (see below). */
const REKEYABLE = new Set(['postgres']);

/** Human-readable origin of a retained volume for error messages. */
function volumeProvenance(labels: Record<string, string>): string {
  if (labels[MANAGED_VOLUME_LABEL] !== 'database') return '';
  const name = labels['ninedeploy.database.name'] ?? labels['ninedeploy.database.slug'];
  const engine = labels['ninedeploy.database.engine'];
  return ` (previously ${name ? `"${name}"` : 'a NineDeploy database'}${engine ? `, ${engine}` : ''})`;
}

/**
 * Re-key a retained postgres data directory to `password` WITHOUT knowing the
 * old credentials: a throwaway sidecar running the cluster's own image opens
 * the data directory in single-user mode and rewrites the role's password.
 * Single-user mode bypasses pg_hba authentication entirely, which is the point
 * — the old password is exactly what nobody has anymore. The session ends at
 * EOF, so success is verified by a follow-up catalog probe keyed to the ALTER
 * itself (single-user mode reports statement errors without failing the
 * process, so an unverified exit code would silently succeed).
 */
async function resetPostgresVolumePassword(
  d: Database,
  image: string,
  log: (line: string) => void,
): Promise<void> {
  const cfg = ENGINES.postgres;
  if (!cfg) throw new Error('postgres engine config missing');
  const password = decrypt(d.passwordEncrypted);
  const user = cfg.username()!;
  // Two single quotes escape one inside a SQL string literal; the passwords
  // this Hub generates are base64url anyway, so this is belt-and-braces.
  const sqlPassword = password.replace(/'/g, "''");
  const sql = [
    `ALTER ROLE ${user} WITH PASSWORD '${sqlPassword}' VALID UNTIL 'infinity';`,
    `SELECT 'NINEDEPLOY_REKEY_OK' FROM pg_roles WHERE rolname = '${user}' AND rolvaliduntil = 'infinity'::timestamptz;`,
    '\\q',
  ].join('\n');
  await ensureDockerImage(image, log);
  // The sidecar image comes from the volume's provenance label — it can be an
  // older major than the row's configured version, and the data directory must
  // match the IMAGE's layout (postgres 18+ moved it under /var/lib/postgresql).
  const { mount: mountPath, dataDir } = postgresImageLayout(image, d.version);
  log(`Re-keying retained volume ${d.volumeName} (${user} @ ${image}) …`);
  const out = await capture(
    'docker',
    ['run', '--rm', '-i', '-v', `${d.volumeName}:${mountPath}`, image, 'postgres', '--single', '-D', dataDir, 'postgres'],
    { timeoutMs: 300_000, heartbeatMs: 20_000, heartbeatLabel: `Re-keying retained volume ${d.volumeName}`, onProgress: log },
    Buffer.from(`${sql}\n`),
  );
  if (!out.includes('NINEDEPLOY_REKEY_OK')) {
    throw new Error(`the verification probe did not confirm the new password (sidecar output: ${out.trim().slice(-400) || 'empty'})`);
  }
}

export type RetainedVolumeAdoption = { action: 'fresh' | 'rekeyed' | 'no-rekey-needed' };

/**
 * Whether starting `d` could still mount a volume whose credentials belong to
 * someone else. The marker `initializedAt` retires the gate: it is stamped
 * once THIS row's start has been made consistent with the volume's contents,
 * so a failed first attempt (the row flips to 'error', marker stays NULL)
 * retries the adoption on the next deploy instead of silently booting the
 * deleted installation's credentials. Healthy 'running'/'stopped' rows —
 * including pre-marker rows that have always owned their volume — skip the
 * gate so restarts never trip the non-rekeyable-engine refusal.
 */
export function needsVolumeAdoption(d: Pick<Database, 'status' | 'initializedAt'>): boolean {
  return d.initializedAt == null && (d.status === 'creating' || d.status === 'error');
}

/**
 * Prepare a retained volume under `d.volumeName` for a BRAND-NEW database row.
 * Callers must invoke this right after inserting the fresh row (whose password
 * is what the app will receive) and before `startDatabase`. Without it, the
 * reinstall-over-old-data case boots a server re-keyed to a password the
 * deleted installation owned and the deployment dies at its healthcheck.
 *
 * Refuses — with the volume's provenance — what cannot be made consistent:
 * another engine's data directory, or engines with no re-key implementation.
 */
export async function adoptRetainedVolume(
  d: Database,
  log: (line: string) => void,
): Promise<RetainedVolumeAdoption> {
  if (!d.volumeName || !(await volumeExists(d.volumeName))) return { action: 'fresh' };

  const labels = await volumeLabels(d.volumeName);
  const provenance = volumeProvenance(labels);
  const labeledEngine = labels['ninedeploy.database.engine'];
  if (labeledEngine && labeledEngine !== d.engine) {
    throw new Error(
      `Retained volume "${d.volumeName}" holds ${labeledEngine} data${provenance}, not ${d.engine} — pick a different database name or delete the volume`,
    );
  }

  if (CREDENTIALS_OUTSIDE_VOLUME.has(d.engine)) {
    log(`Retained volume ${d.volumeName} reused — ${d.engine} credentials live on the container, nothing to re-key`);
    return { action: 'no-rekey-needed' };
  }

  if (!REKEYABLE.has(d.engine)) {
    throw new Error(
      `Retained volume "${d.volumeName}" still holds ${d.engine} data${provenance} whose credentials NineDeploy cannot re-key automatically. Starting it would boot a server no app can authenticate to. Delete the volume to start fresh (Volumes panel, or \`docker volume rm ${d.volumeName}\`), or point this database at a different volume`,
    );
  }

  const clusterImage = labels['ninedeploy.database.image'] ?? ENGINES.postgres?.image(d.version ?? undefined) ?? 'postgres';
  // O2: postgres refuses to start on another major's data directory, so the
  // new row would crash-loop. Its kept pre-upgrade volume makes this likelier:
  // a database deleted after a major upgrade leaves the OLD major's data under
  // the default `nd-db-<slug>-data` name a new database of that slug reuses.
  const labeledMajor = labels['ninedeploy.database.image'] ? postgresImageMajor(labels['ninedeploy.database.image']) : null;
  const rowMajor = postgresMajor(d.version);
  if (labeledMajor != null && labeledMajor !== rowMajor) {
    throw new Error(
      `Retained volume "${d.volumeName}" holds PostgreSQL ${labeledMajor} data${provenance}, and this database is set to PostgreSQL ${rowMajor}: postgres does not start on another major's data. Create it with version ${labeledMajor} and upgrade it from the database page, point it at a different volume, or delete the volume (Volumes panel, or \`docker volume rm ${d.volumeName}\`)`,
    );
  }
  try {
    await resetPostgresVolumePassword(d, clusterImage, log);
  } catch (err) {
    throw new Error(
      `Retained volume "${d.volumeName}" holds postgres data${provenance} but re-keying it failed: ${err instanceof Error ? err.message : err}. The data directory may come from an incompatible postgres major (the attempt used ${clusterImage}). Delete the volume to start fresh (Volumes panel, or \`docker volume rm ${d.volumeName}\`)`,
    );
  }
  return { action: 'rekeyed' };
}


/**
 * Whether removing a database's container takes its anonymous volumes along.
 * Only MongoDB: its image declares `/data/configdb` beside the data directory,
 * a standalone server writes nothing there, and every start and stop left one
 * more such volume behind. The data is in a named volume, which `rm -v` keeps.
 */
export const dropsAnonymousVolumes = (engine: string): boolean => engine === 'mongo';

function databaseRemovalArgs(engine: string, name: string): string[] {
  return ['rm', '-f', ...(dropsAnonymousVolumes(engine) ? ['-v'] : []), name];
}

/** Stop + remove the database container, but KEEP its volume so data survives. */
export async function stopDatabase(d: Database, log: (line: string) => void): Promise<void> {
  if (d.containerName) {
    log(`Stopping ${d.containerName} (volume retained) …`);
    await run('docker', databaseRemovalArgs(d.engine, d.containerName), {}, () => {}).catch(() => undefined);
  }
}

/** Permanently delete a named volume (destructive — the real cleanup). */
export async function removeVolume(name: string, log: (line: string) => void): Promise<void> {
  log(`Deleting volume ${name} …`);
  await run('docker', ['volume', 'rm', name], {}, log).catch(() => undefined);
}

// ── managed volume snapshot / restore ─────────────────────────────────────
//
// A named Docker volume can only be read through a container that mounts it:
// the panel may itself be containerised and has no path to the daemon's
// storage directory. These helpers therefore create a throwaway sidecar,
// tar inside it, and move the archive across with `docker cp` — the same
// shape the database dump/restore paths above already use, and the reason
// neither side bind-mounts a host directory (which would have to be resolvable
// by the daemon rather than by this process).

/** Sidecar image for the tar work. Same PINNED tag the rest of the volume
 *  tooling already prepares (see lib/inventory HELPER_IMAGE), so the pull is
 *  usually a no-op and the tag cannot float under us. */
const VOLUME_TAR_IMAGE = HELPER_IMAGE;
/** Archive path inside the sidecar. Exported for the node agent's `volume.import` stream (multi-node §1.5). */
export const VOLUME_TMP_ARCHIVE = '/tmp/ninedeploy-volume.tar.gz';

/** Create a named Docker volume. Idempotent: `docker volume create` returns the
 *  existing volume unchanged when the name is already taken (labels are only
 *  applied at creation — Docker has no post-hoc volume label update). */
export async function createDockerVolume(
  name: string,
  log: (line: string) => void = swallow,
  labels: Record<string, string> = {},
): Promise<void> {
  log(`Creating volume ${name} …`);
  const args = ['volume', 'create'];
  for (const [key, value] of Object.entries(labels)) {
    if (value !== '') args.push('--label', `${key}=${value}`);
  }
  args.push(name);
  await run('docker', args, {}, log);
}

/** Snapshot a named volume into a gzipped tarball on the host, encrypted at
 * rest under the master-key envelope — the same posture as database dumps,
 * so a stolen data directory leaks neither DB credentials nor volume files. */
export function backupVolume(
  name: string,
  destFile: string,
  log: (line: string) => void,
): Promise<void> {
  return withVolumeOperation(name, () =>
    withExclusiveOperation(`volume-${name}`, log, () => backupVolumeUnlocked(name, destFile, log)));
}

async function backupVolumeUnlocked(
  name: string,
  destFile: string,
  log: (line: string) => void,
): Promise<void> {
  await ensureDockerImage(VOLUME_TAR_IMAGE, log);
  log(`Snapshotting volume ${name} …`);
  const cid = (
    await capture('docker', [
      'create',
      '-v', `${name}:/v:ro`,
      VOLUME_TAR_IMAGE,
      'tar', '-czf', VOLUME_TMP_ARCHIVE, '-C', '/v', '.',
    ])
  ).trim();
  try {
    await run('docker', ['start', '-a', cid], {}, log);
    await run('docker', ['cp', `${cid}:${VOLUME_TMP_ARCHIVE}`, destFile], {}, log);
  } finally {
    await run('docker', ['rm', '-f', cid], {}, swallow).catch(() => undefined);
  }
  await encryptFileInPlace(destFile);
  log(`Snapshot written to ${destFile}`);
}

/**
 * The sidecar script that restores an archive into the mounted volume at
 * `/v`. Extraction goes to a hidden staging directory FIRST; only after the
 * whole archive has been extracted do same-filesystem renames swap the
 * restored tree into place — so a corrupt member or a full disk aborts the
 * restore with the volume's previous contents untouched. Restoring into
 * staging without emptying the volume first would instead merge the two
 * trees and leave the volume in a state that never existed.
 *
 * Trade-off: the staging copy means the volume transiently needs space for
 * both the old and the restored contents — but running out of space now
 * fails the restore harmlessly instead of destroying the old data halfway
 * through an in-place extraction.
 */
export function volumeRestoreScript(suffix: string): string {
  const stage = `/v/.nd-restore-${suffix}`;
  const old = `/v/.nd-restore-old-${suffix}`;
  return [
    'set -e',
    // Preflight: reject unreadable archives before any work at all.
    `tar -tzf ${VOLUME_TMP_ARCHIVE} >/dev/null`,
    // Full extraction into staging — the long, failure-prone phase happens
    // before a single byte of current data is touched.
    `mkdir ${stage}`,
    `tar -xzf ${VOLUME_TMP_ARCHIVE} -C ${stage}`,
    // Commit phase: pure renames. Current data moves aside, the restored
    // tree takes its place, then the old copy is deleted. Any rename
    // failure rolls the aside-move back (the old copy is still intact).
    `mkdir ${old}`,
    `rollback() {`,
    `  for g in ${old}/..?* ${old}/.[!.]* ${old}/*; do`,
    // -L too: `[ -e ]` follows a symlink, so one whose target is elsewhere
    // (or not moved yet, like link.html -> index.html) would be dropped.
    '    { [ -e "$g" ] || [ -L "$g" ]; } && mv -f "$g" /v/ || true',
    '  done',
    `  rm -rf ${stage} ${old}`,
    '}',
    'for f in /v/..?* /v/.[!.]* /v/*; do',
    `  case "$f" in ${stage}|${old}) continue ;; esac`,
    '  if [ -e "$f" ] || [ -L "$f" ]; then',
    `    mv -f "$f" ${old}/ || { rollback; exit 1; }`,
    '  fi',
    'done',
    `for f in ${stage}/..?* ${stage}/.[!.]* ${stage}/*; do`,
    '  if [ -e "$f" ] || [ -L "$f" ]; then',
    '    mv -f "$f" /v/ || { rollback; exit 1; }',
    '  fi',
    'done',
    // Best-effort: the restore is committed; a stale aside copy must not
    // fail the operation after the data is already in place.
    `rm -rf ${old} ${stage} 2>/dev/null || true`,
  ].join('\n');
}

/**
 * Restore a gzipped tarball back into a named volume.
 *
 * Atomicity: the archive is fully extracted into a staging directory inside
 * the volume before any existing content is moved away; the swap itself is
 * a short sequence of same-filesystem renames. A failure during extraction
 * (corrupt member, ENOSPC) leaves the volume exactly as it was.
 */
export function restoreVolume(
  name: string,
  srcFile: string,
  log: (line: string) => void,
): Promise<void> {
  return withVolumeOperation(name, () =>
    withExclusiveOperation(`volume-${name}`, log, () => restoreVolumeUnlocked(name, srcFile, log)));
}

async function restoreVolumeUnlocked(
  name: string,
  srcFile: string,
  log: (line: string) => void,
): Promise<void> {
  await ensureDockerImage(VOLUME_TAR_IMAGE, log);
  log(`Restoring volume ${name} …`);
  // Snapshots are encrypted at rest; decrypt to a temp sibling for the copy
  // into the sidecar. Legacy plaintext tarballs (pre-encryption) stage as-is.
  const staged = await stageForRestore(srcFile);
  const cid = (
    await capture('docker', [
      'create',
      '-v', `${name}:/v`,
      VOLUME_TAR_IMAGE,
      'sh', '-c',
      volumeRestoreScript(randomUUID().slice(0, 8)),
    ])
  ).trim();
  try {
    await run('docker', ['cp', staged.path, `${cid}:${VOLUME_TMP_ARCHIVE}`], {}, log);
    await run('docker', ['start', '-a', cid], {}, log);
  } finally {
    await run('docker', ['rm', '-f', cid], {}, swallow).catch(() => undefined);
    staged.cleanup();
  }
  log(`Volume ${name} restored`);
}

/** Build the connection string a service uses to reach this database. */
export function connectionString(d: Database): string {
  const cfg = ENGINES[d.engine];
  if (!cfg) throw new Error(`Unknown engine: ${d.engine}`);
  const password = decrypt(d.passwordEncrypted);
  const user = cfg.username() ?? '';
  return cfg.connectionString(d.internalHost ?? d.containerName ?? '', d.internalPort ?? cfg.port, user, password, cfg.dbName());
}

export const defaultPort = (engine: string): number => ENGINES[engine]?.port ?? 0;

// ── storage + backup / restore ────────────────────────────────────────────

/** Live on-disk size of a managed database (bytes), via engine-specific query. */
export async function databaseSize(d: Database): Promise<number> {
  const cfg = ENGINES[d.engine];
  if (!cfg || !d.containerName) return 0;
  try {
    if (d.engine === 'postgres') {
      const out = await capture('docker', ['exec', d.containerName, 'psql', '-U', cfg.username()!, '-d', cfg.dbName()!, '-tAc', "SELECT pg_database_size(current_database())"]);
      return Number(out.trim()) || 0;
    }
    if (isRedisFamily(d.engine)) {
      const pass = decrypt(d.passwordEncrypted);
      const info = redisCliCommand(d.engine, d.containerName, pass, 'INFO', 'memory');
      const out = await capture('docker', info.argv, dbCommandEnv(info));
      const m = /used_memory:(\d+)/.exec(out);
      return m ? Number(m[1]) : 0;
    }
    if (d.engine === 'mysql' || d.engine === 'mariadb') {
      const pass = decrypt(d.passwordEncrypted);
      const client = d.engine === 'mysql' ? 'mysql' : 'mariadb';
      const size = mysqlCommand(d.containerName, client, pass, ['-uroot', '-N', '-e', 'SELECT IFNULL(SUM(data_length+index_length),0) FROM information_schema.tables']);
      const out = await capture('docker', size.argv, dbCommandEnv(size));
      return Number(out.trim()) || 0;
    }
    if (d.engine === 'mongo') {
      // Managed mongo always has a root user (MONGO_INITDB_ROOT_*), so the
      // stats command needs the same credentials the dump/restore paths use —
      // an unauthenticated dbStats is rejected and the size silently reads 0.
      const stats = mongoshCommand(d.containerName, decrypt(d.passwordEncrypted), 'db.getSiblingDB("app").stats().dataSize');
      const out = await capture('docker', stats.argv, dbCommandEnv(stats));
      return Number(out.match(/[\d.]+/)?.[0]) || 0;
    }
  } catch {
    /* engine not ready yet */
  }
  return 0;
}

/**
 * Dump a managed database to `file` (host path). Implemented with arg arrays +
 * `docker cp` only — never a host `sh -c` — so a crafted password or path can
 * never break out into shell execution. Passwords travel as a docker argv
 * `--password=` value (visible to a local admin via `docker inspect`, but not
 * shell-injectable) rather than an interpolated shell string.
 *
 * `scope.applicationOnly`: the application database alone, where a backup
 * takes the server whole (lib/databaseCommands.ts `DumpScope`): a preview
 * copy of a MySQL or MariaDB database is made from such a dump, so that the
 * server's accounts never reach it (lib/previewDatabases.ts).
 */
export function backupDatabase(d: Database, file: string, log: (line: string) => void, scope: DumpScope = {}): Promise<void> {
  return withDatabaseBackupOperation(d.id, () =>
    withExclusiveOperation(`database-${d.containerName ?? d.id}`, log, () => backupDatabaseUnlocked(d, file, log, scope)));
}

/**
 * S7: a backup taken in the first seconds of a new (or restarted) postgres
 * container failed with pg_dump exit 1. The image initializes with a
 * temporary server that listens on the Unix socket only, then restarts; the
 * container is "running" throughout. TCP answers only once the real server is
 * up. Called after a failed dump only, so a successful backup sends exactly the
 * commands it always did (test/databaseArgv015 pins them):
 *  - 'ready': TCP answered at once (the dump may have hit the restart gap);
 *  - 'became-ready': the server was still starting and is up now;
 *  - 'not-ready': it never answered within the wait.
 */
export async function waitForPostgresTcp(cn: string, user: string, db: string, log: (line: string) => void, attempts = 20, delayMs = 1_000): Promise<'ready' | 'became-ready' | 'not-ready'> {
  for (let i = 0; i < attempts; i++) {
    try {
      await capture('docker', ['exec', cn, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', user, '-d', db]);
      return i === 0 ? 'ready' : 'became-ready';
    } catch {
      /* starting up */
    }
    if (i === 0) log('postgres is not accepting connections yet; waiting…');
    if (i < attempts - 1) await sleep(delayMs);
  }
  log(`postgres still not accepting connections after ${Math.round((attempts * delayMs) / 1000)}s`);
  return 'not-ready';
}

async function backupDatabaseUnlocked(d: Database, file: string, log: (line: string) => void, scope: DumpScope = {}): Promise<void> {
  const DUMP_TMP = `/tmp/ninedeploy-dump-${randomUUID()}`;
  const cfg = ENGINES[d.engine];
  if (!cfg || !d.containerName) throw new Error('database not runnable');
  const cn = d.containerName;
  // r276: a failed backup (dump error, `docker cp` failure, full disk, a failed
  // encryption) used to leave the PLAINTEXT dump behind — in the database
  // container's /tmp (the `rm` only ran on the happy path) and/or as a
  // partial or unencrypted file in backupsDir — while the row was marked
  // failed. The in-container temp is now always removed, and the host file
  // is unlinked on any failure.
  let usesDumpTmp = false;
  try {
    if (d.engine === 'postgres') {
      // Dump to a file INSIDE the container, then `docker cp` it out — the
      // whole dump never sits in this process's memory (a `capture`d stdout
      // string would OOM the server on large databases).
      // r165: --clean --if-exists makes the dump replace what is there. Without
      // it the restore's first CREATE hit "already exists" under ON_ERROR_STOP,
      // so a backup could only ever be restored into an EMPTY database.
      usesDumpTmp = true;
      const dump = () => run('docker', ['exec', cn, 'pg_dump', '-U', cfg.username()!, '-d', cfg.dbName()!, '--clean', '--if-exists', `--file=${DUMP_TMP}`], {}, log);
      try {
        await dump();
      } catch (err) {
        // The server may have been starting or restarting (see
        // waitForPostgresTcp). Once it answers over TCP, retry once; a dump
        // that fails again fails with that error.
        const ready = await waitForPostgresTcp(cn, cfg.username()!, cfg.dbName()!, log);
        if (ready === 'not-ready') throw err;
        log('postgres is accepting connections; retrying the dump once');
        await dump();
      }
      await run('docker', ['cp', `${cn}:${DUMP_TMP}`, file], {}, log);
    } else if (d.engine === 'mysql' || d.engine === 'mariadb') {
      const pass = decrypt(d.passwordEncrypted);
      // --single-transaction: InnoDB dumps run inside one consistent snapshot
      // instead of taking per-table locks — without it a scheduled backup blocks
      // writes on the live databases it is supposed to protect, and a multi-DB
      // dump is not even a point-in-time-consistent restore. --quick streams
      // row-by-row instead of buffering each table.
      usesDumpTmp = true;
      // The shared builder: mysqldump (without GTID_PURGED) or mariadb-dump; the server whole, or the application database alone.
      const dump = dumpCommands(d.engine, cn, DUMP_TMP, pass, scope).dump;
      await run('docker', dump.argv, dbCommandEnv(dump), log);
      await run('docker', ['cp', `${cn}:${DUMP_TMP}`, file], {}, log);
    } else if (isRedisFamily(d.engine)) {
      const pass = decrypt(d.passwordEncrypted);
      // The shared builder: redis/valkey/keydb `SAVE`, dragonfly `SAVE RDB` (see ENGINES.dragonfly).
      const reply: string[] = [];
      const save = dumpCommands(d.engine, cn, '', pass).dump;
      await run('docker', save.argv, dbCommandEnv(save), (line) => {
        reply.push(line);
        log(line);
      });
      const problem = saveReplyProblem(d.engine, reply.join('\n'));
      if (problem) throw new Error(problem);
      await run('docker', ['cp', `${cn}:/data/dump.rdb`, file], {}, log);
    } else if (d.engine === 'mongo') {
      // mongodump can write its binary archive straight to a file via
      // --archive=<path> — no stdout plumbing. Auth is mandatory (the
      // container is initialized with a root user); the password reaches it
      // in a config file on fd 3, never the argv (the shared builder).
      usesDumpTmp = true;
      const dump = dumpCommands('mongo', cn, DUMP_TMP, decrypt(d.passwordEncrypted)).dump;
      await run('docker', dump.argv, dbCommandEnv(dump), log);
      await run('docker', ['cp', `${cn}:${DUMP_TMP}`, file], {}, log);
    } else if (d.engine === 'clickhouse') {
      // G1.8: the three engines below (engine/extraEngineBackups.ts).
      await backupClickhouse({ cn, password: decrypt(d.passwordEncrypted), username: cfg.username()! }, file, log);
    } else if (d.engine === 'meilisearch') {
      await backupMeilisearch({ cn, password: decrypt(d.passwordEncrypted) }, file, log);
    } else if (d.engine === 'rabbitmq') {
      await backupRabbitmq({ cn }, file, log);
    } else {
      throw new Error(`backup not supported for ${d.engine}`);
    }
    // Everything on disk is encrypted with the master key: a stolen data dir
    // must not leak the (otherwise encrypted-at-rest) DB credentials via dumps.
    await encryptFileInPlace(file);
  } catch (err) {
    try { unlinkSync(file); } catch { /* never written */ }
    throw err;
  } finally {
    if (usesDumpTmp) {
      await run('docker', ['exec', cn, 'rm', '-f', DUMP_TMP], {}, swallow).catch(() => {
        log(`⚠ could not remove the temporary dump ${DUMP_TMP} from ${cn} — delete it by hand`);
      });
    }
  }
}

/**
 * Restore a managed database from `file` (host path). The dump is copied into
 * the container at a unique temp path, restored via a file-reading flag, then
 * removed — no host shell, no stdin plumbing, no interpolation. Encrypted
 * backups are transparently decrypted to a temp sibling first; legacy
 * plaintext backups (pre-encryption) restore as-is. `scope` narrows what a
 * mongo restore covers (lib/databaseCommands.ts `RestoreScope`): a copy of a
 * database leaves the server's own databases out; a restore of the database
 * itself covers the whole dump.
 */
export function restoreDatabase(d: Database, file: string, log: (line: string) => void, scope: RestoreScope = {}): Promise<void> {
  return withDatabaseBackupOperation(d.id, () =>
    withExclusiveOperation(`database-${d.containerName ?? d.id}`, log, () => restoreDatabaseUnlocked(d, file, log, scope)));
}

async function restoreDatabaseUnlocked(d: Database, file: string, log: (line: string) => void, scope: RestoreScope = {}): Promise<void> {
  const RESTORE_TMP = `/tmp/ninedeploy-restore-${randomUUID()}`;
  const cfg = ENGINES[d.engine];
  if (!cfg || !d.containerName) throw new Error('database not runnable');
  const cn = d.containerName;
  // Validate the engine BEFORE touching the filesystem so an unsupported engine
  // fails with the right error even for a nonexistent path.
  if (
    d.engine !== 'postgres' &&
    d.engine !== 'mysql' &&
    d.engine !== 'mariadb' &&
    d.engine !== 'mongo' &&
    d.engine !== 'redis' &&
    d.engine !== 'valkey' &&
    d.engine !== 'keydb' &&
    d.engine !== 'dragonfly' &&
    d.engine !== 'clickhouse' &&
    d.engine !== 'meilisearch' &&
    d.engine !== 'rabbitmq'
  ) {
    throw new Error(`restore not supported for ${d.engine}`);
  }

  // G1.8: these three manage their own temp files (engine/extraEngineBackups.ts).
  if (d.engine === 'clickhouse' || d.engine === 'meilisearch' || d.engine === 'rabbitmq') {
    const staged = await stageForRestore(file);
    try {
      const password = decrypt(d.passwordEncrypted);
      if (d.engine === 'clickhouse') await restoreClickhouse({ cn, password, username: cfg.username()! }, staged.path, log);
      else if (d.engine === 'rabbitmq') await restoreRabbitmq({ cn }, staged.path, log);
      else {
        if (!d.volumeName) throw new Error('database has no volume name');
        await restoreMeilisearch({ cn, password, volumeName: d.volumeName, image: cfg.image(d.version ?? undefined) }, staged.path, log);
      }
    } finally {
      staged.cleanup();
    }
    return;
  }

  const staged = await stageForRestore(file);
  try {
    if (isRedisFamily(d.engine)) {
      // Stop BEFORE copying: a graceful redis shutdown SAVEs the in-memory
      // dataset to dump.rdb, so a copy-then-restart order lets the dying
      // process overwrite the backup we just staged — the "restored" server
      // then reloads its own old data. Stop first so nothing can rewrite it.
      await run('docker', ['stop', cn], {}, log);
      // r232: the container comes back up whether or not the copy worked — a
      // failed `docker cp` used to leave the database stopped, every attached
      // service failing its connections, with no restore to show for it.
      try {
        await run('docker', ['cp', staged.path, `${cn}:/data/dump.rdb`], {}, log);
      } finally {
        await run('docker', ['start', cn], {}, log);
      }
    } else {
      await run('docker', ['cp', staged.path, `${cn}:${RESTORE_TMP}`], {}, log);
      if (d.engine === 'postgres') {
        // ON_ERROR_STOP: bare `psql -f` continues past statement errors and
        // still exits 0, which would report a partially-applied dump as a
        // successful restore. --single-transaction (r165): the dump's DROPs
        // and CREATEs apply atomically — a failure mid-way rolls the database
        // back to exactly what it was, never a half-dropped schema. Dumps taken
        // before --clean still fail on existing objects, harmlessly.
        await run('docker', ['exec', cn, 'psql', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-U', cfg.username()!, '-d', cfg.dbName()!, '-f', RESTORE_TMP], {}, log);
      } else if (d.engine === 'mysql' || d.engine === 'mariadb') {
        // The dump on stdin, not `-e "source …"`: MySQL 9's client ignores client commands in -e.
        const restore = restoreCommand(d.engine, cn, RESTORE_TMP, decrypt(d.passwordEncrypted));
        await run('docker', restore.argv, dbCommandEnv(restore), log);
      } else {
        // mongo: the shared builder (the password in a config file on fd 3); with the scope, the server's own databases are left out
        const restore = restoreCommand('mongo', cn, RESTORE_TMP, decrypt(d.passwordEncrypted), scope);
        await run('docker', restore.argv, dbCommandEnv(restore), log);
      }
    }
  } finally {
    staged.cleanup();
    if (!isRedisFamily(d.engine)) {
      await run('docker', ['exec', cn, 'rm', '-f', RESTORE_TMP], {}, swallow).catch(() => undefined);
    }
  }
}

/** Restart an existing database container. */
export async function restartDatabase(d: Database, log: (line: string) => void): Promise<void> {
  if (!d.containerName) throw new Error('database not runnable');
  await run('docker', ['restart', d.containerName], {}, log);
}

/** Fetch recent logs from the database container. */
export async function databaseLogs(d: Database, lines = 100): Promise<string[]> {
  if (!d.containerName) return [];
  try {
    const raw = await capture('docker', ['logs', '--tail', String(lines), d.containerName]);
    return raw.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// ── dump import (0.14, DESIGN §3) ─────────────────────────────────────────
//
// The import counterpart of `restoreDatabase`: same locks, same `docker cp`
// staging and argv-only execution (never a host shell), but for dumps that
// came from OUTSIDE NineDeploy. Format detection, the non-operator refusals
// and the job bookkeeping live in `lib/databaseImport.ts`; this file only
// knows how to run one engine's restore tool against a staged file.

/** The formats `importDatabase` can run (mirrors `databaseImportFormat`). */
export type DatabaseImportFormat = 'pg_custom' | 'pg_plain' | 'mysql_sql' | 'mongo_archive' | 'rdb';

export interface DatabaseImportPlan {
  format: DatabaseImportFormat;
  /** mongo only: the archive is gzip-compressed (`--gzip`). Every other
   *  engine is handed an already-decompressed file. */
  gzip?: boolean;
  /** postgres custom format: `--clean --if-exists`. */
  clean?: boolean;
  /** postgres: `--single-transaction`. */
  singleTransaction?: boolean;
  /** mongo: `--drop`. */
  drop?: boolean;
  /** mysql/mariadb: the client's sandbox flag (`probeMysqlSandboxFlag`), or
   *  null to run without one — the caller allows that for operators only. */
  sandboxFlag?: string | null;
  /**
   * The pre-import safety backup: dumped with `backupDatabase`'s own code
   * INSIDE the same lock as the import, so no other backup or restore can
   * slip between the two. `onDone` / `onFailed` record the outcome on the
   * caller's rows; a failed safety backup aborts the import.
   */
  safetyBackup?: {
    file: string;
    onDone: () => Promise<void>;
    onFailed: (err: unknown) => Promise<void>;
  };
}

/** A multi-GB restore legitimately runs for hours; `run`'s 30-minute default would kill it. */
export const IMPORT_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * mysql/mariadb imports feed the staged dump on stdin (`mysqlCommand` with a
 * file): the script takes the file and the client argv POSITIONALLY, so no
 * path can break out of it, and the password comes from an option file in
 * the environment. stdin rather than the client's `source` command because
 * mariadb's `--sandbox` disables `source` along with `system`, `tee` and
 * `pager`, and MySQL 9 ignores client commands in `-e`.
 */

/** `docker exec -e` value for plain-SQL postgres imports. */
export const PSQL_IMPORT_PGOPTIONS = 'PGOPTIONS=-c standard_conforming_strings=on';

/**
 * The `docker` argv that restores the dump staged at `tmp` inside container
 * `cn`. Pure (exported for the argv tests); `rdb` has no single command — it
 * is a stop / copy / start sequence in `importDatabase`.
 */
export function importCommand(
  engine: string,
  cn: string,
  tmp: string,
  plan: DatabaseImportPlan,
  password: string,
): DbCommand {
  const plain = (argv: string[]): DbCommand => ({ argv, env: {} });
  if (engine === 'postgres' && plan.format === 'pg_custom') {
    return plain([
      'exec', cn, 'pg_restore', '--no-owner', '--no-acl', '--exit-on-error',
      ...(plan.singleTransaction ? ['--single-transaction'] : []),
      ...(plan.clean ? ['--clean', '--if-exists'] : []),
      '-U', 'nine', '-d', 'app', tmp,
    ]);
  }
  if (engine === 'postgres' && plan.format === 'pg_plain') {
    // standard_conforming_strings is forced on at connect time (over any
    // ALTER ROLE / ALTER DATABASE default): the meta-command filter in
    // lib/databaseImport.ts lexes string literals under that assumption.
    // ON_ERROR_STOP: a failed `COPY … FROM stdin` stops psql instead of
    // letting it read the COPY data that follows as commands.
    return plain([
      'exec', '-e', PSQL_IMPORT_PGOPTIONS, cn, 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
      ...(plan.singleTransaction ? ['--single-transaction'] : []),
      '-U', 'nine', '-d', 'app', '-f', tmp,
    ]);
  }
  if ((engine === 'mysql' || engine === 'mariadb') && plan.format === 'mysql_sql') {
    const client = engine === 'mysql' ? 'mysql' : 'mariadb';
    return mysqlCommand(cn, client, password, ['-uroot', ...(plan.sandboxFlag ? [plan.sandboxFlag] : []), '--local-infile=0', 'app'], tmp);
  }
  if (engine === 'mongo' && plan.format === 'mongo_archive') {
    return mongoToolCommand(cn, 'mongorestore', password, [
      `--archive=${tmp}`,
      ...(plan.gzip ? ['--gzip'] : []),
      ...(plan.drop ? ['--drop'] : []),
      '--nsExclude=admin.*', '--nsExclude=config.*', '--nsExclude=local.*',
    ]);
  }
  throw new Error(`import of ${plan.format} is not supported for ${engine}`);
}

/**
 * Import a dump into a managed database. Serialized with backups and restores
 * of the same database (the in-process queue plus the cross-process lock),
 * and preceded — under that same lock — by the plan's safety backup.
 */
export function importDatabase(d: Database, file: string, plan: DatabaseImportPlan, log: (line: string) => void): Promise<void> {
  return withDatabaseBackupOperation(d.id, () =>
    withExclusiveOperation(`database-${d.containerName ?? d.id}`, log, async () => {
      if (plan.safetyBackup) {
        log('Taking the pre-import safety backup');
        try {
          await backupDatabaseUnlocked(d, plan.safetyBackup.file, log);
        } catch (err) {
          await plan.safetyBackup.onFailed(err);
          throw err;
        }
        await plan.safetyBackup.onDone();
      }
      await importDatabaseUnlocked(d, file, plan, log);
    }));
}

async function importDatabaseUnlocked(d: Database, file: string, plan: DatabaseImportPlan, log: (line: string) => void): Promise<void> {
  if (!ENGINES[d.engine] || !d.containerName) throw new Error('database not runnable');
  const cn = d.containerName;
  if (plan.format === 'rdb') {
    if (!isRedisFamily(d.engine)) throw new Error(`import of rdb is not supported for ${d.engine}`);
    // The restore sequence: stop first (a graceful shutdown SAVEs over the
    // file we are about to place), copy, and always start again (r232).
    await run('docker', ['stop', cn], {}, log);
    try {
      await run('docker', ['cp', file, `${cn}:/data/dump.rdb`], { timeoutMs: IMPORT_TIMEOUT_MS }, log);
    } finally {
      await run('docker', ['start', cn], {}, log);
    }
    return;
  }
  const password = decrypt(d.passwordEncrypted);
  // Build (and so validate) the command before anything is copied.
  const tmp = `/tmp/ninedeploy-import-${randomUUID()}`;
  const command = importCommand(d.engine, cn, tmp, plan, password);
  try {
    await run('docker', ['cp', file, `${cn}:${tmp}`], { timeoutMs: IMPORT_TIMEOUT_MS }, log);
    await run('docker', command.argv, { ...dbCommandEnv(command), timeoutMs: IMPORT_TIMEOUT_MS, heartbeatMs: 60_000, heartbeatLabel: 'import' }, log);
  } finally {
    await run('docker', ['exec', cn, 'rm', '-f', tmp], {}, swallow).catch(() => {
      log(`⚠ could not remove the staged dump ${tmp} from ${cn} — delete it by hand`);
    });
  }
}

/**
 * The mysql/mariadb client's sandbox flag, probed through `--help` in the
 * database's own container: mariadb's `--sandbox` (10.5.25+, 11.x) or mysql's
 * `--system-command=OFF` (8.0.40+ / 8.4.3+ / 9.1+). Null when the client has
 * neither, or the probe could not run — the caller then refuses non-operators.
 */
export async function probeMysqlSandboxFlag(d: Database): Promise<string | null> {
  if ((d.engine !== 'mysql' && d.engine !== 'mariadb') || !d.containerName) return null;
  const client = d.engine === 'mysql' ? 'mysql' : 'mariadb';
  let help: string;
  try {
    help = await capture('docker', ['exec', d.containerName, client, '--help'], { timeoutMs: 30_000 });
  } catch {
    return null;
  }
  if (d.engine === 'mariadb') return /(^|\s)--sandbox\b/m.test(help) ? '--sandbox' : null;
  return /(^|\s)--system-command\b/m.test(help) ? '--system-command=OFF' : null;
}

/**
 * After an import: can NineDeploy still sign in with the credentials it
 * holds? A dump can carry `ALTER USER`, `mysql.user` rows or an admin-db user
 * that change them. Every probe authenticates for real (postgres over the
 * container's own network address: the image trusts the local socket and
 * 127.0.0.1, which would prove nothing — until 0.18.28 it asked 127.0.0.1). A few
 * attempts, because redis/valkey come back from the restart still loading.
 */
export async function probeDatabaseCredentials(d: Database, attempts = 5, delayMs = 2_000): Promise<boolean> {
  const cfg = ENGINES[d.engine];
  if (!cfg || !d.containerName) return false;
  const cn = d.containerName;
  const password = decrypt(d.passwordEncrypted);
  const once = async (): Promise<boolean> => {
    if (d.engine === 'postgres' || d.engine === 'mysql' || d.engine === 'mariadb') {
      // The shared builder: PGPASSWORD forwarded by name, the mysql password in an option file.
      const probe = probeCommand(d.engine, cn, password)!;
      const out = await capture('docker', probe.argv, dbCommandEnv(probe));
      return out.trim() === '1';
    }
    if (d.engine === 'mongo') {
      const ping = probeCommand('mongo', cn, password)!;
      const out = await capture('docker', ping.argv, dbCommandEnv(ping));
      return out.trim() === '1';
    }
    if (isRedisFamily(d.engine)) {
      const ping = redisCliCommand(d.engine, cn, password, 'PING');
      const out = await capture('docker', ping.argv, dbCommandEnv(ping));
      return out.trim() === 'PONG';
    }
    return false;
  };
  for (let i = 0; i < attempts; i++) {
    try {
      if (await once()) return true;
    } catch {
      /* not ready yet, or the credentials were refused */
    }
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}
