// Client surface: databases, backups, backupDestinations, volumeBackups.
// Split out of the former single-file SDK entry (src/index.ts); the public
// surface is re-exported unchanged from there.
import type {
  CreateVolumeBackupInput,
  Backup,
  BackupPolicy,
  BackupPolicyInput,
  BackupWithDb,
  CreateDatabaseInput,
  CreateEmptyDatabaseInput,
  ManagedDatabase,
  DatabaseDetail,
  SetLimitsInput,
  PublicAccessPut,
  PublicAccessStatus,
  DatabaseImport,
  DatabaseImportCreate,
  DatabaseUpgrade,
  DatabaseUpgradeOptions,
  DatabaseStandbyAutoFailover,
  DatabaseStandbyCreate,
  DatabaseStandbyInfo,
  LegacyVersionStatus,
  StandbyStatus,
  BackupDestinationObject,
  BackupReplica,
  BackupReplicasView,
} from '@ninedeploy/schemas';
import type { ImportWaitOptions, ImportFileData, ImportFileOptions } from '../databaseImport.js';
import type { RemotePitrConfig, RemotePitrStatus } from '../types.js';
import type { BackupDrillResult, BackupDrillEntry, BackupRestoreProbe, PgbouncerStatus, DatabaseCredentialsWithPublic, PitrRecovery, PitrRecoveryAdmission, PitrStatus } from '../types.js';
import type { Transport } from '../transport.js';
import { createImportHelpers } from '../databaseImport.js';

export interface DatabasesApi {
  databases: {
    /** `query` is appended verbatim, e.g. `?projectId=3` (project scoping). */
    list: (query?: string) => Promise<ManagedDatabase[]>;
    create: (input: CreateDatabaseInput) => Promise<ManagedDatabase>;
    /** Operator only. Creates on the panel host and refuses retained data. */
    createEmpty: (input: CreateEmptyDatabaseInput) => Promise<ManagedDatabase>;
    get: (id: number) => Promise<DatabaseDetail>;
    remove: (id: number, options?: { force?: boolean }) => Promise<void>;
    restart: (id: number) => Promise<void>;
    stop: (id: number) => Promise<void>;
    start: (id: number) => Promise<void>;
    logs: (id: number, lines?: number) => Promise<{ logs: string[] }>;
    credentials: (id: number) => Promise<DatabaseCredentialsWithPublic>;
    setLimits: (id: number, input: SetLimitsInput) => Promise<{ cpuShares: number | null; memLimitMb: number | null }>;
    startStudio: (id: number, port?: number) => Promise<{ ok: boolean; port: number | null; url: string; serverId?: number }>;
    stopStudio: (id: number) => Promise<{ ok: boolean }>;
    /**
     * PgBouncer sidecar (G-32). Returns the current sidecar
     * state — `enabled` + `running` + the URL the services
     * should connect to. Use the same call after
     * `enablePgbouncer` / `disablePgbouncer` for a fresh
     * read (the route returns the post-mutation status).
     */
    pgbouncerStatus: (id: number) => Promise<PgbouncerStatus>;
    /**
     * Spin up the sidecar. `port` is optional — the row's
     * existing `pgbouncerPort` (default 6432) is used
     * when omitted. Only `engine='postgres'` is supported;
     * the server returns 422 for any other engine.
     */
    enablePgbouncer: (id: number, input?: { port?: number }) => Promise<PgbouncerStatus>;
    /** Stop + remove the sidecar and clear the row's flags. */
    disablePgbouncer: (id: number) => Promise<PgbouncerStatus>;
    /**
     * Run an engine-specific smoke check against a backup
     * file (pg_restore --list, redis-check-rdb, mysqldump
     * header parse, ...). Returns the drill row with `status`
     * of `passed` or `failed`; a failed drill is a real
     * signal that the backup cannot be restored cleanly, not
     * a warning. `unverifiable` (r356) means the check could
     * not run at all. Requires the `member` role on the database.
     *
     * R3: with `restore` (every engine: PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse, Meilisearch, RabbitMQ, Redis, Valkey, KeyDB or Dragonfly; `admin` role — the probe reads the
     * backup like a download does) the backup is really restored into an
     * isolated helper and checked with a known-data query. That takes minutes,
     * so the panel answers at once with `status: 'running'` and
     * `pending: true`; poll `drill(id, drillId)` for the verdict. One
     * verification runs at a time per panel (409 `restore_verification_busy`).
     */
    drillBackup: (id: number, input: { backupId: number; restore?: BackupRestoreProbe }) => Promise<BackupDrillResult>;
    /** List the most recent drills for a database, newest first. */
    drills: (id: number) => Promise<BackupDrillEntry[]>;
    /** R3: one drill of a database — poll it while a restore verification is `running`. */
    drill: (id: number, drillId: number) => Promise<BackupDrillEntry>;
    /**
     * R3: PostgreSQL point-in-time recovery (panel-host databases). Reading
     * follows the backups list; changing it, a base backup and a recovery
     * need `admin` on the database.
     */
    pitr: {
      remote: {
        get: (id: number) => Promise<RemotePitrStatus>;
        set: (id: number, input: Omit<RemotePitrConfig, 'archiveId'> & { passphrase?: string; resetStream?: boolean }) => Promise<RemotePitrStatus>;
        checkpoint: (id: number) => Promise<{ started: true }>;
      };
      get: (id: number) => Promise<PitrStatus>;
      /**
       * Enabling (the database must be running) restarts it with WAL
       * archiving into a second volume and takes the first base backup in the
       * background; disabling restarts it without and DELETES the archive.
       * `retentionDays` is 1–35 (default 7).
       */
      set: (id: number, input: { enabled: boolean; retentionDays?: number }) => Promise<PitrStatus>;
      /** Take a base backup now (202); the outcome lands on `get` (`lastBaseBackupAt` / `lastError`). */
      baseBackup: (id: number) => Promise<{ started: true }>;
      /**
       * Recover into a NEW database named `name`, to `targetTime` (an ISO
       * timestamp with a zone, or a Date) or, without one, to the latest
       * archived point. Answers at once (202); poll `recovery(id, recoveryId)`
       * until it is `completed` or `failed`. One recovery runs at a time per
       * panel (409 `pitr_recovery_busy`).
       */
      recover: (id: number, input: { name: string; targetTime?: string | Date | null }) => Promise<PitrRecoveryAdmission>;
      recoveries: (id: number) => Promise<PitrRecovery[]>;
      recovery: (id: number, recoveryId: number) => Promise<PitrRecovery>;
    };
    /**
     * O2: major-version upgrades (PostgreSQL, MySQL and MariaDB on the panel
     * host). `options` reads the running server's release and what it can
     * move to (`versions`). `start` takes one of them as `toVersion` (or a
     * PostgreSQL major as `toMajor`), checks the server, then answers 202 with
     * the running upgrade: the database is stopped and dumped (the dump is
     * kept in its backups), then PostgreSQL is restored into a new volume on
     * the target major, and MySQL/MariaDB are copied into one and upgraded
     * there in place; the copy is compared before the switch.
     * The previous volume stays until `finalize`; until then `rollback`
     * points the database back at it. Starting, rolling back and finalizing
     * need `admin` on the database.
     */
    upgrades: {
      list: (id: number) => Promise<DatabaseUpgrade[]>;
      options: (id: number) => Promise<DatabaseUpgradeOptions>;
      start: (id: number, input: { toMajor: number } | { toVersion: string }) => Promise<DatabaseUpgrade>;
      rollback: (id: number, upgradeId: number) => Promise<DatabaseUpgrade>;
      finalize: (id: number, upgradeId: number) => Promise<DatabaseUpgrade & { removedVolume: string }>;
      /** Poll until the upgrade is no longer `running` (default every 2 s, for up to 2 h). */
      wait: (id: number, upgradeId: number, opts?: { intervalMs?: number; timeoutMs?: number }) => Promise<DatabaseUpgrade>;
    };
    /**
     * N12: the release of a database that has no version (a row from an
     * install before 0.18.28 whose volume was not created by the default
     * image). `get` says what is known and which releases may be named;
     * `set` names one, before the first start. Naming needs `admin` on the
     * database.
     */
    version: {
      get: (id: number) => Promise<LegacyVersionStatus>;
      set: (id: number, input: { version: string }) => Promise<LegacyVersionStatus>;
    };
    /**
     * N12: a standby replica of a PostgreSQL database on the panel host, built
     * from its WAL archive, its manual promotion and its automatic failover.
     * `status` reads the standby, what can be done with it, and a failover in
     * waiting; `create`, `setAutoFailover`, `remove`, `promote`, `rewind` and
     * `finalize` need `admin` on the database. A promotion with the handover
     * (the default) loses nothing committed; without it the primary does not
     * answer, and what it had not archived is missing. Armed, the panel
     * promotes the standby by itself once the primary is gone for two minutes.
     */
    standby: {
      status: (id: number) => Promise<StandbyStatus>;
      /** `autoFailover` arms the standby from its creation, and the waits are its own from then on; it is watched from the moment it is ready. */
      create: (id: number, input?: Partial<DatabaseStandbyCreate>) => Promise<DatabaseStandbyInfo>;
      /** Arm or disarm the automatic failover, and set its waits (at least one field; a wait not given stays). */
      setAutoFailover: (id: number, input: boolean | DatabaseStandbyAutoFailover) => Promise<DatabaseStandbyInfo>;
      remove: (id: number) => Promise<{ ok: true }>;
      promote: (id: number, input?: { handover?: 'planned' | 'unplanned' }) => Promise<DatabaseStandbyInfo>;
      /**
       * Bring the volume the database ran on before the promotion back as its
       * standby: rewound to the database as it is now (`pg_rewind`), with no
       * copy of the data directory to make. What that volume holds that the
       * database never saw is lost. 409 when nothing is kept (`status`
       * says why, in `rewindRefusal`).
       */
      rewind: (id: number) => Promise<DatabaseStandbyInfo>;
      /** Delete the volume the database ran on before the promotion; 409 once it was brought back by `rewind`. */
      finalize: (id: number) => Promise<{ ok: true }>;
    };
    /**
     * 0.14: public access through a per-database Traefik TCP sidecar. Reading
     * needs `admin` on the database; `set` and `disable` are operator-only.
     * Public access exposes the database's ROOT credentials.
     */
    publicAccess: {
      get: (id: number) => Promise<PublicAccessStatus>;
      /** Applies synchronously; answers the GET shape. */
      set: (id: number, input: PublicAccessPut) => Promise<PublicAccessStatus>;
      disable: (id: number) => Promise<{ ok: boolean }>;
    };
    /**
     * 0.14: dump imports. Uploads are chunked at the server-advertised
     * `chunkSize`; an S3 source (operator-only) downloads in the background
     * (`uploading` → `pending`) and is then started like an upload.
     */
    imports: {
      create: (id: number, input: DatabaseImportCreate) => Promise<DatabaseImport>;
      /** Chunk `index` must be the next one (`receivedBytes / chunkSize`). */
      uploadChunk: (id: number, importId: number, index: number, chunk: Uint8Array) => Promise<DatabaseImport>;
      /** 202: the job runs in the background; poll `get` or use `wait`. */
      start: (id: number, importId: number) => Promise<DatabaseImport>;
      list: (id: number) => Promise<DatabaseImport[]>;
      get: (id: number, importId: number) => Promise<DatabaseImport>;
      /** Cancels an `uploading` or `pending` import. */
      cancel: (id: number, importId: number) => Promise<DatabaseImport>;
      /** Poll until the import finishes (or, with `until: 'uploaded'`, leaves `uploading`). */
      wait: (id: number, importId: number, opts?: ImportWaitOptions) => Promise<DatabaseImport>;
    };
    /**
     * 0.14: upload a dump in chunks (resuming from the server's
     * `receivedBytes` when `resumeImportId` is given), start it, and
     * optionally poll until it finishes.
     */
    importFile: (id: number, data: ImportFileData, opts?: ImportFileOptions) => Promise<DatabaseImport>;
  };
  backups: {
    storage: (databaseId: number) => Promise<{ sizeBytes: number }>;
    backupNow: (databaseId: number) => Promise<Backup>;
    listForDb: (databaseId: number) => Promise<Backup[]>;
    restore: (databaseId: number, backupId: number) => Promise<{ ok: boolean }>;
    list: () => Promise<BackupWithDb[]>;
    remove: (backupId: number) => Promise<void>;
    downloadUrl: (backupId: number) => string;
    /** 0.12: the database's backup schedule. `configured: false` = no policy
     *  saved — the built-in daily run with 7 kept applies. */
    getPolicy: (databaseId: number) => Promise<BackupPolicy>;
    /** 0.12: save (replace) the database's backup schedule, retention and destination. */
    setPolicy: (databaseId: number, input: BackupPolicyInput) => Promise<BackupPolicy>;
    /** G3.3: more destinations for the scheduled dumps, each with its own retention (operators set them). */
    replicas: {
      get: (databaseId: number) => Promise<BackupReplicasView>;
      set: (databaseId: number, replicas: BackupReplica[]) => Promise<BackupReplicasView>;
    };
  };
  backupDestinations: {
    list: () => Promise<Array<{ id: number; name: string; endpoint: string; region: string; bucket: string; prefix: string; active: boolean; createdAt: string }>>;
    create: (input: { name: string; endpoint: string; region?: string; bucket: string; prefix?: string; accessKeyId: string; secretAccessKey: string }) => Promise<{ id: number }>;
    update: (id: number, input: Partial<{ name: string; endpoint: string; region: string; bucket: string; prefix: string; active: boolean; accessKeyId: string; secretAccessKey: string }>) => Promise<{ ok: boolean }>;
    remove: (id: number) => Promise<{ ok: boolean }>;
    test: (id: number) => Promise<{ ok: boolean }>;
    /** 0.14: list objects (operator-only); `prefix` defaults to the destination prefix. */
    objects: (id: number, prefix?: string) => Promise<BackupDestinationObject[]>;
  };
  /** Per-volume backup history. The base URL is `/v1/volumes/:name/backups`;
   *  restore + download go through the same path. The global `/v1/backups`
   *  list/delete are exposed as `backups` below. */
  volumeBackups: {
    list: (volumeName: string) => Promise<Backup[]>;
    create: (volumeName: string, input: CreateVolumeBackupInput) => Promise<Backup>;
    restore: (volumeName: string, backupId: number) => Promise<{ ok: boolean }>;
    downloadUrl: (volumeName: string, backupId: number) => string;
  };
}

export function databasesApi(t: Transport): DatabasesApi {
  const { get, send, request } = t;
  const { importPath, getImport, uploadChunk, startImport, waitForImport, importFile } = createImportHelpers(t);
  return {
    databases: {
      list: (query) => get<ManagedDatabase[]>(`/v1/databases${query ?? ''}`),
      create: (input) => send<ManagedDatabase>('POST', '/v1/databases', input),
      createEmpty: (input) => send<ManagedDatabase>('POST', '/v1/databases/empty', input),
      get: (id) => get<DatabaseDetail>(`/v1/databases/${id}`),
      remove: async (id, opts) => {
        await request(`/v1/databases/${id}${opts?.force ? '?force=true' : ''}`, { method: 'DELETE' });
      },
      restart: async (id) => {
        await request(`/v1/databases/${id}/restart`, { method: 'POST' });
      },
      stop: async (id) => {
        await request(`/v1/databases/${id}/stop`, { method: 'POST' });
      },
      start: async (id) => {
        await request(`/v1/databases/${id}/start`, { method: 'POST' });
      },
      logs: (id, lines) => get<{ logs: string[] }>(`/v1/databases/${id}/logs${lines ? `?lines=${lines}` : ''}`),
      credentials: (id) => get<DatabaseCredentialsWithPublic>(`/v1/databases/${id}/credentials`),
      setLimits: (id, input) => send<{ cpuShares: number | null; cpuLimitMilli: number | null; memLimitMb: number | null }>('PATCH', `/v1/databases/${id}/limits`, input),
      // Allow bounded image preparation and keep the path-scoped browser cookie.
      startStudio: (id, port) => request<{ ok: boolean; port: number | null; url: string; serverId?: number }>(`/v1/databases/${id}/studio`, { method: 'POST', body: { port }, credentials: 'include' }, 240_000),
      stopStudio: async (id) => {
        await request(`/v1/databases/${id}/studio`, { method: 'DELETE', credentials: 'include' }, 270_000);
        return { ok: true };
      },
      drillBackup: (id, input) =>
        send<BackupDrillResult>('POST', `/v1/databases/${id}/backups/drill`, input),
      drills: (id) => get<BackupDrillEntry[]>(`/v1/databases/${id}/drills`),
      drill: (id, drillId) => get<BackupDrillEntry>(`/v1/databases/${id}/drills/${drillId}`),
      pitr: {
        remote: {
          get: (id) => get<RemotePitrStatus>(`/v1/databases/${id}/pitr/remote`),
          set: (id, input) => send<RemotePitrStatus>('PUT', `/v1/databases/${id}/pitr/remote`, input),
          checkpoint: (id) => send<{ started: true }>('POST', `/v1/databases/${id}/pitr/remote/checkpoint`, {}),
        },
        get: (id) => get<PitrStatus>(`/v1/databases/${id}/pitr`),
        set: (id, input) => send<PitrStatus>('PUT', `/v1/databases/${id}/pitr`, input),
        baseBackup: (id) => send<{ started: true }>('POST', `/v1/databases/${id}/pitr/base-backup`, {}),
        recover: (id, input) =>
          send<PitrRecoveryAdmission>('POST', `/v1/databases/${id}/pitr/recover`, {
            name: input.name,
            targetTime: input.targetTime instanceof Date ? input.targetTime.toISOString() : (input.targetTime ?? null),
          }),
        recoveries: (id) => get<PitrRecovery[]>(`/v1/databases/${id}/pitr/recoveries`),
        recovery: (id, recoveryId) => get<PitrRecovery>(`/v1/databases/${id}/pitr/recoveries/${recoveryId}`),
      },
      upgrades: {
        list: (id) => get<DatabaseUpgrade[]>(`/v1/databases/${id}/upgrades`),
        options: (id) => get<DatabaseUpgradeOptions>(`/v1/databases/${id}/upgrades/options`),
        start: (id, input) => send<DatabaseUpgrade>('POST', `/v1/databases/${id}/upgrades`, input),
        rollback: (id, upgradeId) => send<DatabaseUpgrade>('POST', `/v1/databases/${id}/upgrades/${upgradeId}/rollback`, {}),
        finalize: (id, upgradeId) => send<DatabaseUpgrade & { removedVolume: string }>('POST', `/v1/databases/${id}/upgrades/${upgradeId}/finalize`, {}),
        wait: async (id, upgradeId, opts = {}) => {
          const interval = opts.intervalMs ?? 2_000;
          const deadline = Date.now() + (opts.timeoutMs ?? 2 * 60 * 60 * 1000);
          for (;;) {
            const row = (await get<DatabaseUpgrade[]>(`/v1/databases/${id}/upgrades`)).find((u) => u.id === upgradeId);
            if (!row) throw new Error(`upgrade ${upgradeId} of database ${id} not found`);
            if (row.status !== 'running') return row;
            if (Date.now() >= deadline) throw new Error(`upgrade ${upgradeId} is still running (phase ${row.phase ?? 'unknown'})`);
            await new Promise<void>((resolve) => (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }).setTimeout(resolve, interval));
          }
        },
      },
      version: {
        get: (id) => get<LegacyVersionStatus>(`/v1/databases/${id}/version`),
        set: (id, input) => send<LegacyVersionStatus>('PUT', `/v1/databases/${id}/version`, input),
      },
      standby: {
        status: (id) => get<StandbyStatus>(`/v1/databases/${id}/standby`),
        create: async (id, input = {}) => (await send<{ databaseId: number; standby: DatabaseStandbyInfo }>('POST', `/v1/databases/${id}/standby`, input)).standby,
        setAutoFailover: async (id, input) =>
          (await send<{ databaseId: number; standby: DatabaseStandbyInfo }>('PUT', `/v1/databases/${id}/standby`, typeof input === 'boolean' ? { autoFailover: input } : input)).standby,
        remove: (id) => send<{ ok: true }>('DELETE', `/v1/databases/${id}/standby`),
        promote: async (id, input = {}) =>
          (await send<{ databaseId: number; standby: DatabaseStandbyInfo }>('POST', `/v1/databases/${id}/standby/promote`, input)).standby,
        rewind: async (id) => (await send<{ databaseId: number; standby: DatabaseStandbyInfo }>('POST', `/v1/databases/${id}/standby/rewind`, {})).standby,
        finalize: (id) => send<{ ok: true }>('POST', `/v1/databases/${id}/standby/finalize`, {}),
      },
      pgbouncerStatus: (id) => get<PgbouncerStatus>(`/v1/databases/${id}/pgbouncer`),
      enablePgbouncer: (id, input) =>
        send<PgbouncerStatus>('POST', `/v1/databases/${id}/pgbouncer/enable`, input ?? {}),
      disablePgbouncer: (id) =>
        send<PgbouncerStatus>('POST', `/v1/databases/${id}/pgbouncer/disable`, {}),
      publicAccess: {
        get: (id) => get<PublicAccessStatus>(`/v1/databases/${id}/public-access`),
        set: (id, input) => send<PublicAccessStatus>('PUT', `/v1/databases/${id}/public-access`, input),
        disable: (id) => send<{ ok: boolean }>('DELETE', `/v1/databases/${id}/public-access`),
      },
      imports: {
        create: (id, input) => send<DatabaseImport>('POST', importPath(id), input),
        uploadChunk,
        start: startImport,
        list: (id) => get<DatabaseImport[]>(importPath(id)),
        get: getImport,
        cancel: (id, importId) => send<DatabaseImport>('DELETE', importPath(id, importId)),
        wait: waitForImport,
      },
      importFile,
    },
    backups: {
      storage: (databaseId) => get<{ sizeBytes: number }>(`/v1/databases/${databaseId}/storage`),
      backupNow: (databaseId) => send<Backup>('POST', `/v1/databases/${databaseId}/backups`),
      listForDb: (databaseId) => get<Backup[]>(`/v1/databases/${databaseId}/backups`),
      restore: (databaseId, backupId) => send<{ ok: boolean }>('POST', `/v1/databases/${databaseId}/backups/${backupId}/restore`),
      list: () => get<BackupWithDb[]>('/v1/backups'),
      remove: async (backupId) => {
        await request(`/v1/backups/${backupId}`, { method: 'DELETE' });
      },
      downloadUrl: (backupId) => `/v1/backups/${backupId}/download`,
      getPolicy: (databaseId) => get<BackupPolicy>(`/v1/databases/${databaseId}/backup-policy`),
      setPolicy: (databaseId, input) => send<BackupPolicy>('PUT', `/v1/databases/${databaseId}/backup-policy`, input),
      replicas: {
        get: (databaseId) => get<BackupReplicasView>(`/v1/databases/${databaseId}/backup-replicas`),
        set: (databaseId, replicas) => send<BackupReplicasView>('PUT', `/v1/databases/${databaseId}/backup-replicas`, { replicas }),
      },
    },
    backupDestinations: {
      list: () => get('/v1/backup-destinations'),
      create: (input) => send<{ id: number }>('POST', '/v1/backup-destinations', input),
      update: (id, input) => send<{ ok: boolean }>('PATCH', `/v1/backup-destinations/${id}`, input),
      remove: (id) => send<{ ok: boolean }>('DELETE', `/v1/backup-destinations/${id}`),
      test: (id) => send<{ ok: boolean }>('POST', `/v1/backup-destinations/${id}/test`),
      objects: (id, prefix) =>
        get<BackupDestinationObject[]>(
          `/v1/backup-destinations/${id}/objects${prefix === undefined ? '' : `?prefix=${encodeURIComponent(prefix)}`}`,
        ),
    },
    volumeBackups: {
      // Path segments are user-visible names: encode them like the rest of
      // the client does, or '?'/'#'/'%' in a volume name rewrite the URL.
      list: (volumeName) => get<Backup[]>(`/v1/volumes/${encodeURIComponent(volumeName)}/backups`),
      create: (volumeName, input) =>
        send<Backup>('POST', `/v1/volumes/${encodeURIComponent(volumeName)}/backups`, input),
      restore: (volumeName, backupId) =>
        send<{ ok: boolean }>('POST', `/v1/volumes/${encodeURIComponent(volumeName)}/backups/${backupId}/restore`),
      downloadUrl: (volumeName, backupId) =>
        `/v1/volumes/${encodeURIComponent(volumeName)}/backups/${backupId}/download`,
    },
  };
}
