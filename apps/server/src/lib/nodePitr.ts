/** Panel adapter for node archives. The agent supplies verified source bytes; remote keys and S3 secrets stay here. */
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from '@oxog/vld';
import type { Database, DB } from '@ninedeploy/db';
import { agentReplyCall } from './nodeAgentReply.js';
import { assertNodeCapability } from './agentCapabilities.js';
import { openAgentStream } from './agentStream.js';
import { NODE_PITR_CAPABILITY, NODE_PITR_RECOVER_CAPABILITY, NODE_PITR_RECOVER_FEATURE, NODE_PITR_REPLY, nodePitrTarget, type NodePitrRecoveryTarget } from './nodePitrContract.js';
import { withNodeDatabaseLifecycle } from './nodeDatabaseLifecycle.js';
import { agentOp } from './agentClient.js';
import { decrypt } from './crypto.js';
import { HttpError } from './errors.js';
import { sleep } from './exec.js';
import { databaseRuntime } from './databaseRuntime.js';
import { nodeContainerOf, nodeDatabaseNetwork, nodeDatabaseVolumeLabels, nodeVolumeOf } from './nodeDatabase.js';
import { withDatabaseOperationLock } from '../engine/database.js';
import { checkpointManifest, checkpointSystemIdentifier, unpackCheckpoint, walFileDigest, type createPitrCheckpoint } from '../engine/pitrCheckpoint.js';
import { unpackPitrWal } from '../engine/pitrWalTransfer.js';
import { parseSegment, PitrRefusal, type PitrInventory, type PitrRecoveryOutcome } from '../engine/postgresPitr.js';
import type { PitrDeps } from './pitr.js';

const iso = z.string().datetime();
const segment = z.string().regex(/^[0-9A-F]{24}$/);
const baseLabel = z.string().regex(/^nd-[0-9TZ]{16,24}$/);
const inventory = z.object({
  segments: z.array(z.object({ name: segment, timeline: z.number().int().positive(), ordinal: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), sizeBytes: z.number().int().nonnegative(), archivedAt: iso }).strict()).max(200_000),
  baseBackups: z.array(checkpointManifest.shape.base).max(10_000),
  pendingBaseDirs: z.array(z.object({ label: z.string().regex(/^nd-[0-9TZ]{16,24}$/), modifiedAt: iso }).strict()),
  partialFiles: z.array(z.object({ name: z.string().max(128), modifiedAt: iso }).strict()),
  archiveBytes: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict().transform((v): PitrInventory => ({ ...v,
  segments: v.segments.map((s) => { const parsed = parseSegment(s.name); if (!parsed || parsed.timeline !== s.timeline || parsed.ordinal !== s.ordinal) throw new Error('Invalid node archive segment identity'); return { ...s, archivedAt: new Date(s.archivedAt) }; }),
  baseBackups: v.baseBackups.map((b) => ({ ...b, startedAt: new Date(b.startedAt), finishedAt: new Date(b.finishedAt) })),
  pendingBaseDirs: v.pendingBaseDirs.map((b) => ({ ...b, modifiedAt: new Date(b.modifiedAt) })),
  partialFiles: v.partialFiles.map((b) => ({ ...b, modifiedAt: new Date(b.modifiedAt) })),
}));
const archiver = z.object({ archivedCount: z.number().nonnegative(), failedCount: z.number().nonnegative(), lastArchivedAt: iso.nullable(), lastFailedAt: iso.nullable() }).strict().nullable().transform((s) => s && ({ ...s, lastArchivedAt: s.lastArchivedAt ? new Date(s.lastArchivedAt) : null, lastFailedAt: s.lastFailedAt ? new Date(s.lastFailedAt) : null }));

/** What `db.pitr inventory` answers inside its reply: the archive's segments and base backups. Shared with the standby's hands (lib/nodeDatabaseStandby.ts). */
export const nodePitrInventoryShape = inventory;
/** What `db.pitr baseBackup` answers inside its reply: the label of the base backup taken. */
export const nodePitrBaseBackupShape = z.object({ label: baseLabel });
/** How long the panel waits for a `db.pitr` action: a base backup's own bound (six hours), a prune's, and a short one for the rest. */
export const nodePitrTimeoutMs = (action: string): number => (action === 'baseBackup' ? 6 * 60 * 60_000 + 240_000 : action === 'prune' ? 13 * 60_000 : 11 * 60_000);

export async function assertNodePitrCapable(db: DB, d: Database) {
  if (d.serverId == null) return;
  await assertNodeCapability(db, d.serverId, { cap: ['db.manage', 'stream', NODE_PITR_CAPABILITY], feature: 'archive PostgreSQL WAL on a node', sealedRequired: true });
}
async function call<T>(db: DB, d: Database, action: string, shape: z.ZodType<T>, extra: Record<string, unknown> = {}) {
  await assertNodePitrCapable(db, d);
  return agentReplyCall(db, d.serverId!, 'db.pitr', { database: nodePitrTarget(d), action, ...extra }, { prefix: NODE_PITR_REPLY, shape,
    timeoutMs: nodePitrTimeoutMs(action),
    unconfirmed: { code: 'node_pitr_unconfirmed', message: 'The node did not confirm the PostgreSQL archive operation' } });
}
export const nodePitrInventory = async (db: DB, d: Database) => (await call(db, d, 'inventory', z.object({ inventory }))).inventory;

async function receive(db: DB, d: Database, selection: Record<string, unknown>, file: string) {
  await assertNodePitrCapable(db, d);
  const stream = await openAgentStream(db, d.serverId!, 'db.pitr.export', { database: nodePitrTarget(d), selection });
  stream.done.catch(() => undefined);
  if (stream.direction !== 'agent-to-panel') { stream.abort('wrong archive direction'); throw new Error('Wrong node archive stream direction'); }
  try { await Promise.all([pipeline(stream.readable, createWriteStream(file, { mode: 0o600, flags: 'wx' })), stream.done]); }
  catch (err) { stream.abort('archive copy failed'); throw err; }
}
export async function nodePitrCheckpoint(db: DB, d: Database, dir: string, _log: (line: string) => void, snapshot?: { throughSegment: string }): ReturnType<typeof createPitrCheckpoint> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'checkpoint');
  await receive(db, d, { kind: 'checkpoint', ...snapshot }, file);
  const unpacked = await unpackCheckpoint(file, path.join(dir, 'node-anchor-files'));
  const expected = { slug: d.slug, version: d.version ?? '18', username: d.username ?? 'nine', dbName: d.dbName ?? 'app' };
  if (JSON.stringify(unpacked.manifest.source) !== JSON.stringify(expected)) throw new Error('The node checkpoint belongs to a different database');
  if (snapshot && unpacked.manifest.segments.at(-1)!.name !== snapshot.throughSegment) throw new Error('The node checkpoint boundary changed');
  const rawWalHashes: Record<string, string> = {};
  for (const [i, s] of unpacked.manifest.segments.entries()) rawWalHashes[s.name] = await walFileDigest(unpacked.files[i + 3]!);
  return { file, manifest: unpacked.manifest, systemIdentifier: await checkpointSystemIdentifier(unpacked.files[1]!), rawWalHashes };
}
export async function nodePitrWal(db: DB, d: Database, names: string[], dir: string, _log: (line: string) => void, identityBase: string) {
  const file = path.join(dir, 'node-wal-transfer');
  await receive(db, d, { kind: 'wal', names, identityBase }, file);
  return unpackPitrWal(file, path.join(dir, 'node-wal-files'), names);
}

// ── O1: recovery on the node ─────────────────────────────────────────────

/** Refuse a node that cannot replay its own archive into a new database there (an older agent is told to update). */
export async function assertNodePitrRecoverable(db: DB, d: Database): Promise<void> {
  await assertNodeCapability(db, d.serverId!, { cap: ['db.manage', 'docker.runSpec', 'volume.manage', NODE_PITR_CAPABILITY, NODE_PITR_RECOVER_CAPABILITY], feature: NODE_PITR_RECOVER_FEATURE, sealedRequired: true });
}
const recoveryTarget = (d: Database): NodePitrRecoveryTarget => ({ databaseId: d.id, slug: d.slug, volume: nodeVolumeOf(d) });
const recoverCall = <T>(db: DB, d: Database, params: Record<string, unknown>, shape: z.ZodType<T>, timeoutMs: number) =>
  agentReplyCall(db, d.serverId!, 'db.pitr.recover', params, { prefix: NODE_PITR_REPLY, shape, timeoutMs, unconfirmed: { code: 'node_pitr_unconfirmed', message: 'The node did not confirm the PostgreSQL recovery operation' } });
const recoveryStatus = z.object({
  state: z.enum(['running', 'completed', 'refused', 'failed', 'unknown']),
  lines: z.array(z.string().max(500)).max(500),
  next: z.number().int().min(0),
  refusal: z.string().min(1).max(600).optional(),
  outcome: z.object({ baseBackup: baseLabel, recoveredTo: z.string().min(1).max(300), restoreMs: z.number().nonnegative() }).optional(),
});

export interface NodePitrWatch {
  pollMs?: number;
  /** A node that answers nothing for this long ends the recovery. */
  silenceMs?: number;
}
const WATCH_POLL_MS = 5_000;
const WATCH_SILENCE_MS = 10 * 60_000;

/** Replay `source`'s archive on its node into `target`'s new volume there, and wait for the end. */
export async function recoverOnNode(db: DB, source: Database, target: Database, targetTime: Date | null, log: (line: string) => void, watch: NodePitrWatch = {}): Promise<PitrRecoveryOutcome> {
  const into = recoveryTarget(target);
  const made = await agentOp(db, target.serverId!, 'docker.volumeCreate', { name: into.volume, labels: nodeDatabaseVolumeLabels(target, { 'ninedeploy.database.recovered-from': source.slug }), ifExists: 'fail' }, log, { tolerateExit: true });
  if (made.lines.some((l) => l.startsWith('ND-VOLUME-EXISTS'))) throw new PitrRefusal(`A volume named ${into.volume} already exists on the node; pick another name.`);
  if (made.exitCode !== 0) throw new Error('The node could not create the new data volume');
  await recoverCall(db, source, { action: 'start', source: nodePitrTarget(source), target: into, targetTime: targetTime?.toISOString() ?? null, password: decrypt(target.passwordEncrypted), memLimitMb: source.memLimitMb, cpuLimitMilli: source.cpuLimitMilli }, z.object({ started: z.literal(true) }), 2 * 60_000);
  let after = 0;
  let heard = Date.now();
  for (;;) {
    await sleep(watch.pollMs ?? WATCH_POLL_MS);
    let now: z.infer<typeof recoveryStatus>;
    try {
      now = await recoverCall(db, source, { action: 'status', target: into, after }, recoveryStatus, 30_000);
    } catch (err) {
      // The replay does not need this connection: only a long silence ends it.
      if (Date.now() - heard >= (watch.silenceMs ?? WATCH_SILENCE_MS)) throw err;
      continue;
    }
    heard = Date.now();
    after = now.next;
    for (const line of now.lines) log(line);
    if (now.state === 'completed' && now.outcome) return now.outcome;
    if (now.state === 'refused' && now.refusal) throw new PitrRefusal(now.refusal);
    if (now.state !== 'running') throw new Error(now.state === 'unknown' ? 'The node agent restarted during the recovery' : 'The recovery failed on the node');
  }
}

/** Remove everything a recovery that failed made on the node: the container, its bridge, the replay and the volume. Throws when the node did not confirm it. */
export async function discardOnNode(db: DB, target: Database, log: (line: string) => void): Promise<void> {
  const serverId = target.serverId!;
  const gone = await agentOp(db, serverId, 'docker.inspect', { name: nodeContainerOf(target) }, () => undefined, { tolerateExit: true });
  if (gone.exitCode === 0) await agentOp(db, serverId, 'docker.rm', { name: nodeContainerOf(target) }, () => undefined);
  await agentOp(db, serverId, 'docker.networkRm', { name: nodeDatabaseNetwork(target.slug) }, () => undefined, { tolerateExit: true });
  const { removed } = await recoverCall(db, target, { action: 'discard', target: recoveryTarget(target) }, z.object({ removed: z.boolean() }), 3 * 60_000);
  log(removed ? `Removed ${nodeVolumeOf(target)} from node #${serverId}` : `${nodeVolumeOf(target)} on node #${serverId} belongs to another database and was left alone`);
}

export function nodePitrDeps(db: DB, d: Database, watch: NodePitrWatch = {}): PitrDeps {
  const mutate = <T>(fn: () => Promise<T>) => withNodeDatabaseLifecycle(d.id, () => withDatabaseOperationLock(d.id, () => undefined, fn));
  return {
    start: (row, log) => databaseRuntime(db, row).start(log), stop: (row, log) => databaseRuntime(db, row).stop(log), probe: (row) => databaseRuntime(db, row).probeCredentials(45, 2000),
    preflight: async () => (await call(db, d, 'preflight', z.object({ refusal: z.string().nullable() }))).refusal,
    archiveExists: async () => (await call(db, d, 'archiveExists', z.object({ exists: z.boolean() }))).exists,
    removeArchive: async () => { await call(db, d, 'removeArchive', z.object({ removed: z.literal(true) })); },
    baseBackup: () => mutate(async () => (await call(db, d, 'baseBackup', nodePitrBaseBackupShape)).label),
    // N12: what a live standby still replays from stays, with the WAL after it, as on the panel host. An agent older than N12 takes no `keepBases`, so it is sent only when there is one.
    prune: (_d, days, _log, keepBases = []) => mutate(() => call(db, d, 'prune', z.object({ removedBases: z.array(z.string()) }), { retentionDays: days, ...(keepBases.length > 0 ? { keepBases: [...keepBases] } : {}) })),
    inventory: () => nodePitrInventory(db, d), archiver: async () => (await call(db, d, 'archiver', z.object({ archiver }))).archiver,
    volumeExists: async (name) => (await agentOp(db, d.serverId!, 'docker.volumeInspect', { name }, () => undefined, { tolerateExit: true })).exitCode === 0,
    // A failed recovery goes through `discard`, which checks whose volume it is.
    removeVolume: async () => { throw new HttpError(500, 'node_pitr_volume', 'A node volume is removed by discarding its recovery'); },
    assertRecoverable: () => assertNodePitrRecoverable(db, d),
    recover: (source, target, at, log) => recoverOnNode(db, source, target, at, log, watch),
    discard: (target, log) => discardOnNode(db, target, log),
  };
}
