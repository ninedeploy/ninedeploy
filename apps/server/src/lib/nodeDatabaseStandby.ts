import { z } from '@oxog/vld';
import { eq } from 'drizzle-orm';
import { servers, type Database, type DB } from '@ninedeploy/db';
import { agentOp, agentRequestTimeoutMs } from './agentClient.js';
import { AGENT_STANDBY_STREAMING_VERSION, agentVersionAtLeast, assertNodeCapability, nodeAgentInfo } from './agentCapabilities.js';
import { NODE_STANDBY_CAPABILITY, NODE_STANDBY_FEATURE, NODE_STANDBY_REPLY, nodeStandbyIdentity, type NodeStandbyIdentity, type StandbyStatementName, type StandbyTarget } from './databaseStandbyNames.js';
import { decrypt } from './crypto.js';
import { HttpError } from './errors.js';
import { agentReplyOf } from './nodeAgentReply.js';
import { nodeContainerOf, nodeDatabaseNetwork, nodeDatabaseRuntime, nodeDatabaseVolumeLabels, type NodeDatabaseAgent, type NodeDatabaseDeps } from './nodeDatabase.js';
import { confirmedNodeEnvFile } from './nodeEnvReceipt.js';
import { nodePitrBaseBackupShape, nodePitrInventoryShape, nodePitrTimeoutMs } from './nodePitr.js';
import { NODE_PITR_CAPABILITY, NODE_PITR_REPLY, nodeArchiveOf, nodePitrTarget } from './nodePitrContract.js';
import { ENGINES, resolveVolumePath, withDatabaseOperationLock } from '../engine/database.js';
import { PITR_ARCHIVE_MOUNT } from '../engine/pitrArchive.js';
import { streamingNow, type ContainerFacts } from '../engine/postgresStandby.js';
import { standbyConninfo, standbyContainerName, standbyLabels, standbyServerArgs, standbyVolumeName } from '../engine/standbySpec.js';
import type { StandbyDeps } from './databaseStandby.js';

/**
 * N12: {@link StandbyDeps} for a database on a NODE — the hands of the
 * standby journal (lib/databaseStandby.ts) on the node's Docker. The journal
 * itself does not know the difference: it asks for the same things it asks of
 * the panel host — a statement, what Docker says of a container, a base
 * backup, a stop, a start — and this module performs each through the node's
 * agent (`db.standby`, capability `db.standby`; an agent too old for it is
 * told to update before anything is built).
 *
 * The standby is built where its primary is, on the node's own Docker: the
 * WAL archive is a volume there, the standby mounts it, and the standby's
 * volume starts under the primary's name after a promotion, on the database's
 * own bridge, so every service attached to it keeps its hostname.
 *
 * What differs from the panel host, and why:
 *
 *  - A statement goes by NAME (lib/databaseStandbyNames.ts): the agent builds
 *    the text from the catalogue it shares with the panel host. A request
 *    never carries SQL.
 *  - The standby's container is started the way the node starts the database
 *    itself (`file.writeEnv`, then `docker.runSpec` on the database's bridge),
 *    so the promoted volume later starts exactly as the standby ran.
 *  - The row's archive is named in every request (`nodeArchiveOf`): a database
 *    promoted from a standby keeps the archive its primary wrote.
 *  - Services reach a node database through its own bridge by container name,
 *    and the container keeps its name: there are no service bridges to rejoin.
 *  - Streaming (lib/databaseStandbyNames.ts `STANDBY_REPLICATION_SCRIPT`,
 *    engine/standbySpec.ts `standbyConninfo`) needs an agent of
 *    {@link AGENT_STANDBY_STREAMING_VERSION} or newer: it admits the standby's
 *    connection on the primary, and accepts the standby's command with
 *    `primary_conninfo` in it. An older agent gets the standby on the archive
 *    alone, as before, and the status says why.
 *
 * Locks: the database's operation lock (`database-<id>`), the one its
 * backups, restores and imports take — held across a build or a promotion.
 * The node keeps its own lifecycle lock for what writes (a base backup, the
 * standby's volume, a stop).
 */

/** The agent caller (tests inject one): an op with its output lines and its budget. */
export type NodeStandbyAgent = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
  opts?: { tolerateExit?: boolean; timeoutMs?: number },
) => Promise<{ exitCode: number; lines: string[] }>;

export interface NodeDatabaseStandbyOptions {
  agent?: NodeStandbyAgent;
  /** Capability check (default: the queue-time `assertNodeCapability`, cached 5 min). */
  assertCapable?: NodeDatabaseDeps['assertCapable'];
  /** Whether the node's agent can build a standby at all (default: the capability check of `db.standby`). */
  assertHost?: (d: Database) => Promise<void>;
  /** The version of the node's agent (default: what the panel last heard from it). Tests inject one. */
  agentVersion?: () => Promise<string | null>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How long `deps.waitReady` waits for a server, as on the panel host (`waitForPostgres(container, 90, 2_000)`). */
export const NODE_READY_ATTEMPTS = 90;
export const NODE_READY_POLL_MS = 2_000;

const quiet = () => undefined;
// `streaming` is optional: an agent of 0.21.0 does not say it (its standbys do not stream).
const factsShape = z.object({ facts: z.object({ status: z.string().min(1).max(32), restartCount: z.number().int().nonnegative(), startedAt: z.string().min(1), streaming: z.boolean().optional() }).strict().nullable() }).strict();
const sqlShape = z.object({ out: z.string().max(4 * 1024 * 1024) }).strict();
const measureShape = z.object({ lines: z.array(z.string().max(4096)).max(16) }).strict();
const preparedShape = z.object({ prepared: z.literal(true) }).strict();
const stoppedShape = z.object({ stopped: z.boolean() }).strict();
const inventoryShape = z.object({ inventory: nodePitrInventoryShape }).strict();
const ruleShape = z.object({ rule: z.enum(['added', 'present']) }).strict();
const rewoundShape = z.object({ rewound: z.literal(true) }).strict();

const defaultAssert: NonNullable<NodeDatabaseDeps['assertCapable']> = (db, serverId, caps, feature) => assertNodeCapability(db, serverId, { cap: caps, feature, sealedRequired: true });

/** A row the journal hands over in its reading shape, as the node's runtime and contract read it (the names in the `node_*` columns). */
const nodeRow = (x: Database): Database => ({ ...x, containerName: null, volumeName: null, nodeContainerName: x.containerName || x.nodeContainerName, nodeVolumeName: x.volumeName || x.nodeVolumeName });

/** The version of node `serverId`'s agent as the panel last heard it: the cached answer of its last sealed ping when there is one, else the server row. */
export async function heardAgentVersion(db: DB, serverId: number): Promise<string | null> {
  const row = await db.query.servers.findFirst({ where: eq(servers.id, serverId), columns: { agentVersion: true, agentCaps: true, agentCheckedAt: true } });
  return row ? (nodeAgentInfo({ id: serverId, ...row })?.version ?? null) : null;
}

/** The journal's deps for `row`, a database on a node. */
export function nodeDatabaseStandbyDeps(db: DB, row: Database, opts: NodeDatabaseStandbyOptions = {}): StandbyDeps {
  const serverId = row.serverId;
  if (serverId == null) throw new Error('not a node database');
  const agent: NodeStandbyAgent = opts.agent ?? ((op, params, sink, o) => agentOp(db, serverId, op, params, sink, o));
  /** The node's answer, or `502 node_unreachable` when it could not be reached: a failure to reach a node is never read as a fact about a container. */
  const ask = async (op: string, params: Record<string, unknown>, sink: (line: string) => void, o?: { tolerateExit?: boolean; timeoutMs?: number }): Promise<{ exitCode: number; lines: string[] }> => {
    try {
      return await agent(op, params, sink, o);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'node_unreachable', `The node could not be reached: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500));
    }
  };
  const plain: NodeDatabaseAgent = (op, params, o) => ask(op, params, quiet, o);
  const runtimeOpts: NodeDatabaseDeps = { agent: plain, assertCapable: opts.assertCapable };
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  // The row as the journal last named it. It changes under a promotion (the row points at the standby's volume), so every request is bound anew.
  let latest = nodeRow(row);
  /** The row's container, once the row is the latest known. */
  const primaryOf = (x: Database): string => {
    latest = nodeRow(x);
    return nodeContainerOf(latest);
  };
  const identity = (): NodeStandbyIdentity => nodeStandbyIdentity.parse({ ...nodePitrTarget(latest), archive: nodeArchiveOf(latest) });
  const targetOf = (container: string): StandbyTarget => {
    if (container === standbyContainerName(latest.slug)) return 'standby';
    if (container === nodeContainerOf(latest)) return 'database';
    throw new Error(`${container} is neither this database's container nor its standby's`);
  };
  const call = async <T>(log: (line: string) => void, action: string, params: Record<string, unknown>, shape: z.ZodType<T>): Promise<T> => {
    const request = { action, ...params };
    const res = await ask('db.standby', { database: identity(), ...request }, log, { tolerateExit: true, timeoutMs: agentRequestTimeoutMs('db.standby', request) });
    return agentReplyOf(res, { prefix: NODE_STANDBY_REPLY, shape, unconfirmed: { code: 'node_standby_unconfirmed', message: 'The node did not confirm the standby operation' } });
  };
  const statement = async (container: string, name: StandbyStatementName, log: (line: string) => void = quiet): Promise<string> =>
    (await call(log, 'sql', { target: targetOf(container), statement: name }, sqlShape)).out;
  const facts = async (container: string): Promise<ContainerFacts | null> => {
    const f = (await call(quiet, 'facts', { target: targetOf(container) }, factsShape)).facts;
    return f ? { status: f.status, restartCount: f.restartCount, startedAt: f.startedAt, streaming: f.streaming === true } : null;
  };
  const measure = async (what: 'size' | 'free'): Promise<string[]> => (await call(quiet, 'measure', { what }, measureShape)).lines;
  /** Whether this node's agent is new enough to stream a standby from its primary. */
  const canStream = async (): Promise<boolean> => agentVersionAtLeast(await (opts.agentVersion ?? (() => heardAgentVersion(db, serverId)))(), AGENT_STANDBY_STREAMING_VERSION);
  /** `db.pitr` on the node: a base backup, or the archive's inventory. */
  const pitr = async <T>(log: (line: string) => void, action: 'baseBackup' | 'inventory', shape: z.ZodType<T>): Promise<T> => {
    await (opts.assertCapable ?? defaultAssert)(db, serverId, ['db.manage', NODE_PITR_CAPABILITY], 'archive PostgreSQL WAL on a node');
    const res = await ask('db.pitr', { database: nodePitrTarget(latest), action }, log, { tolerateExit: true, timeoutMs: nodePitrTimeoutMs(action) });
    return agentReplyOf(res, { prefix: NODE_PITR_REPLY, shape, unconfirmed: { code: 'node_pitr_unconfirmed', message: 'The node did not confirm the PostgreSQL archive operation' } });
  };

  return {
    containerRunning: async (container) => (await facts(container))?.status === 'running',
    containerFacts: (container) => facts(container),
    switchWal: async (x) => (await statement(primaryOf(x), 'standby.switchWal')).trim(),
    primaryLsn: async (x) => (await statement(primaryOf(x), 'standby.currentLsn')).trim(),
    state: async (container) => {
      let out: string;
      try {
        out = await statement(container, 'standby.replayState');
      } catch {
        return null; // starting, or down
      }
      const [inRecovery, replayLsn, receiver] = out.trim().split('|');
      if (inRecovery !== 't' && inRecovery !== 'f') return null;
      return { inRecovery: inRecovery === 't', replayLsn: replayLsn || null, receiver: receiver || null };
    },
    setReadOnly: async (x, readOnly) => {
      await statement(primaryOf(x), readOnly ? 'standby.readOnlyOn' : 'standby.readOnlyOff');
    },
    waitReady: async (container) => {
      for (let i = 0; i < NODE_READY_ATTEMPTS; i++) {
        try {
          if ((await statement(container, 'standby.ping')).trim() === '1') return;
        } catch {
          /* still starting */
        }
        await wait(NODE_READY_POLL_MS);
      }
      throw new Error(`PostgreSQL in ${container} did not accept connections`);
    },
    promote: async (container) => {
      const answer = (await statement(container, 'standby.promote')).trim();
      if (answer !== 't') throw new Error(`pg_promote() answered ${answer || 'nothing'}`);
    },
    removePrimary: async (x, log) => {
      primaryOf(x);
      await call(log, 'stop', { target: 'database' }, stoppedShape);
    },
    stopStandby: (container, log) => call(log, 'stop', { target: targetOf(container) }, stoppedShape).then(() => undefined),
    start: async (x, log) => {
      primaryOf(x);
      await nodeDatabaseRuntime(db, latest, runtimeOpts).start(log);
    },
    resetRestoreSetting: async (x) => {
      await statement(primaryOf(x), 'standby.resetRestoreSetting');
    },
    // Synchronous replication: the catalogue's statements by name, as on the panel host. An agent older than the streaming release knows none of them, and is never asked (lib/databaseStandby.ts refuses first; a question it cannot answer reads as a primary that does not).
    syncState: async (x) => (await statement(primaryOf(x), 'standby.syncState')).trim() !== '',
    setSynchronous: async (x, on) => {
      await statement(primaryOf(x), on ? 'standby.syncOn' : 'standby.syncOff');
    },
    standbyStreams: async (_x, container) => {
      try {
        const receiver = (await statement(container, 'standby.replayState')).trim().split('|')[2] || null;
        return streamingNow({ inRecovery: true, replayLsn: null, receiver });
      } catch {
        return false; // starting, or down
      }
    },
    probe: (x) => {
      primaryOf(x);
      return nodeDatabaseRuntime(db, latest, runtimeOpts).probeCredentials(45, 2_000);
    },
    // Services join the database's own bridge on the node by container name, which does not change.
    attachBridges: async () => undefined,
    maintenance: (x, log, op) => {
      primaryOf(x);
      return withDatabaseOperationLock(x.id, log, op);
    },
    // For a caller that holds the locks: the node's lifecycle lock is the agent's own to take.
    baseBackup: async (x, log) => {
      primaryOf(x);
      return (await pitr(log, 'baseBackup', nodePitrBaseBackupShape)).label;
    },
    inventory: async (x) => {
      primaryOf(x);
      return (await pitr(quiet, 'inventory', inventoryShape)).inventory;
    },
    createVolume: async (x, standbyId) => {
      primaryOf(x);
      const name = standbyVolumeName(latest.slug, standbyId);
      const labels = nodeDatabaseVolumeLabels(latest, { ...standbyLabels(latest, standbyId, name), 'ninedeploy.database.container': standbyContainerName(latest.slug) });
      const res = await plain('docker.volumeCreate', { name, labels, ifExists: 'fail' }, { tolerateExit: true });
      if (res.exitCode === 0) return;
      if (res.lines.some((l) => l.startsWith('ND-VOLUME-EXISTS'))) throw new Error(`A volume named ${name} already exists.`);
      throw new Error(`the node could not create volume ${name}${res.lines.length > 0 ? `: ${res.lines.join(' ').slice(-300)}` : ` (exit ${res.exitCode})`}`);
    },
    prepareVolume: async (x, standbyId, label, log) => {
      primaryOf(x);
      await call(log, 'prepare', { standbyId, label }, preparedShape);
    },
    // Always on `volume`, the one the row names: the standby's own, or the previous volume brought back (then the labels say so, for the agent's own checks).
    startStandby: async (x, standbyId, log, streaming, volume) => {
      primaryOf(x);
      if (streaming && !(await canStream())) throw new HttpError(409, 'standby_agent_streams', `The node's agent is too old to stream a standby from its primary; it needs ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
      const cfg = ENGINES.postgres!;
      const image = cfg.image(latest.version ?? undefined);
      const name = standbyContainerName(latest.slug);
      log(`Pulling database image ${image} on node #${serverId} …`);
      await plain('docker.pull', { image });
      // A leftover (stopped) container of the same name; the volume keeps the data.
      await plain('docker.rm', { name }, { tolerateExit: true });
      // The password reaches the node as a 0600 env file, as the database's own does; when the standby streams, it is PGPASSWORD there too (the WAL receiver's).
      const password = decrypt(latest.passwordEncrypted);
      const env = streaming ? { ...cfg.env(password), PGPASSWORD: password } : cfg.env(password);
      const envFile = confirmedNodeEnvFile(await plain('file.writeEnv', { name, env }), name);
      // `ninedeploy.managed` is the runSpec's own to set (a reserved label there, set from `managed`): the rest are the standby's, the volume it runs on among them.
      const { 'ninedeploy.managed': _managed, ...standbyOwn } = standbyLabels(latest, standbyId, volume);
      try {
        await ask(
          'docker.runSpec',
          {
            name, image, restart: 'unless-stopped', network: nodeDatabaseNetwork(latest.slug),
            volumes: [{ name: volume, mount: resolveVolumePath(cfg, latest.version) }, { name: nodeArchiveOf(latest), mount: PITR_ARCHIVE_MOUNT }],
            labels: { ...standbyOwn, 'ninedeploy.database.container': name },
            managed: 'database', envFile, cmd: standbyServerArgs(streaming ? standbyConninfo(nodeContainerOf(latest), latest.username ?? 'nine') : null),
            ...(latest.cpuShares > 0 ? { cpuShares: latest.cpuShares } : {}),
            ...(latest.cpuLimitMilli > 0 ? { cpuLimitMilli: latest.cpuLimitMilli } : {}),
            ...(latest.memLimitMb > 0 ? { memLimitMb: latest.memLimitMb } : {}),
          },
          log,
        );
      } finally {
        await plain('file.deleteEnv', { name }).catch(() => undefined);
      }
    },
    volumeExists: async (name) => (await plain('docker.volumeInspect', { name }, { tolerateExit: true })).exitCode === 0,
    // Resolves only when the volume is gone: a finalize says it deleted the previous volume.
    removeVolume: async (name, log) => {
      await ask('docker.volumeRm', { name }, log, { tolerateExit: true });
      if ((await plain('docker.volumeInspect', { name }, { tolerateExit: true })).exitCode === 0) throw new Error(`Volume ${name} is still on node #${serverId}`);
    },
    dataDirBytes: async (x) => {
      primaryOf(x);
      const n = Number.parseInt((await measure('size')).join(' ').trim().split(/\s+/)[0] ?? '', 10);
      if (!Number.isFinite(n)) throw new Error(`could not measure the data directory of ${x.name}`);
      return n;
    },
    freeBytes: async (x) => {
      primaryOf(x);
      const n = Number.parseInt(((await measure('free')).at(-1) ?? '').trim().split(/\s+/)[3] ?? '', 10);
      if (!Number.isFinite(n)) throw new Error(`could not read the free space of the data directory of ${x.name}`);
      return n;
    },
    sleep: (ms) => wait(ms),
    now: opts.now ?? (() => Date.now()),
    // The archive's capability is asked for here too: a standby replays one, and a node whose owner turned archiving off says so before a row is written.
    assertHost: opts.assertHost ?? ((x) => assertNodeCapability(db, x.serverId!, { cap: [NODE_STANDBY_CAPABILITY, NODE_PITR_CAPABILITY], feature: NODE_STANDBY_FEATURE, sealedRequired: true })),
    canStream: async (x) => {
      primaryOf(x);
      return canStream();
    },
    // The rewind comes with streaming in the same agent release: an agent too old for one is too old for the other.
    canRewind: async (x) => {
      primaryOf(x);
      return canStream();
    },
    // The previous volume, brought back by the agent's own helper: the catalogue's script, the password in the sealed request.
    rewind: async (x, volume, log) => {
      primaryOf(x);
      if (volume === nodePitrTarget(latest).volume) throw new HttpError(409, 'standby_rewind_volume', `${volume} is the volume the database runs on; it cannot be brought back while it does.`);
      if (!(await canStream())) throw new HttpError(409, 'standby_agent_rewind', `The node's agent is too old to bring the previous volume back; it needs ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
      await call(log, 'rewind', { volume, env: { PGPASSWORD: decrypt(latest.passwordEncrypted) } }, rewoundShape);
    },
    // The rule is the agent's to run, from the catalogue; an agent too old to stream is not asked.
    allowStreaming: async (x, log) => {
      primaryOf(x);
      if (!(await canStream())) return false;
      const { rule } = await call(log, 'replicationRule', {}, ruleShape);
      log(rule === 'added' ? 'The primary admits its standby\u2019s replication connection.' : 'The primary already admits its standby\u2019s replication connection.');
      return true;
    },
  };
}
