import { z } from '@oxog/vld';
import type { Database, DB } from '@ninedeploy/db';
import { agentOp, agentRequestTimeoutMs } from './agentClient.js';
import { AGENT_STANDBY_STREAMING_VERSION, agentVersionAtLeast, assertNodeCapability } from './agentCapabilities.js';
import { NODE_STANDBY_CAPABILITY, NODE_STANDBY_FEATURE, NODE_STANDBY_REPLY, nodeReplicaStandbyIdentity, type NodeReplicaStandbyIdentity, type StandbyCommandName, type StandbyTarget } from './databaseStandbyNames.js';
import { decrypt } from './crypto.js';
import { HttpError } from './errors.js';
import { nodeContainerOf, nodeDatabaseNetwork, nodeDatabaseRuntime, nodeDatabaseVolumeLabels, nodeVolumeOf, type NodeDatabaseAgent, type NodeDatabaseDeps } from './nodeDatabase.js';
import { heardAgentVersion } from './nodeDatabaseStandby.js';
import { agentReplyOf } from './nodeAgentReply.js';
import { ENGINES, resolveVolumePath, withDatabaseOperationLock } from '../engine/database.js';
import { PAUSE_MS, infoOf, minReplicasOf, offsetOf, readReply, replicaArgs, replicaStateOf, persistWith, saveIsRunning, type ReplicaState } from '../engine/redisStandby.js';
import { standbyContainerName, standbyLabels, standbyVolumeName } from '../engine/standbySpec.js';
import type { WatchedContainer } from './standbyJournal.js';
import type { CacheStandbyDeps } from './cacheStandby.js';

/**
 * N12: {@link CacheStandbyDeps} for a Redis or Valkey database that lives on
 * a NODE — the hands of the replica's journal (lib/cacheStandby.ts) on the
 * node's Docker. The journal itself does not know the difference, as with a
 * PostgreSQL standby (lib/nodeDatabaseStandby.ts): it asks for the same
 * things, and this module performs each through the node's agent.
 *
 * The standby is built where its database is, on the node's own Docker: a
 * replica of the database's own image, command and limits, on the database's
 * own bridge, so the promoted volume starts there under the database's name
 * and every service attached to it keeps its hostname.
 *
 * What differs from the panel host, and why:
 *
 *  - A command goes by NAME (lib/databaseStandbyNames.ts `STANDBY_COMMANDS`,
 *    the agent's `db.standby` action `command`): the agent builds the cli's
 *    words from the catalogue it shares with the panel host. A request never
 *    carries a command.
 *  - The database's password reaches the cli through the environment of the
 *    agent's own docker client (`-e REDISCLI_AUTH` with no value): it is on
 *    no command line there. In the replica's own command it is, twice, as the
 *    database's own command carries it (`--requirepass`, `--masterauth`): the
 *    trade-off engine/database.ts makes for every Redis-family database.
 *  - The replica's container is started the way the node starts the database
 *    itself (`docker.runSpec` on the database's bridge), so the promoted
 *    volume later starts exactly as the database does.
 *  - It needs an agent of {@link AGENT_STANDBY_STREAMING_VERSION} or newer,
 *    the release that brings this: an older one is told to update before
 *    anything is built (`assertHost`, asked by the journal before a row is
 *    written, and for the page).
 *  - Services reach a node database through its own bridge by container name,
 *    and the container keeps its name: there are no service bridges to rejoin.
 *
 * Locks: the database's operation lock (`database-<id>`), held across a build
 * or a promotion; the node keeps its own lifecycle lock for what writes.
 */

/** The agent caller (tests inject one): an op with its output lines and its budget. */
export type NodeCacheStandbyAgent = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
  opts?: { tolerateExit?: boolean; timeoutMs?: number },
) => Promise<{ exitCode: number; lines: string[] }>;

export interface NodeCacheStandbyOptions {
  agent?: NodeCacheStandbyAgent;
  /** Capability check (default: the queue-time `assertNodeCapability`, cached 5 min). */
  assertCapable?: NodeDatabaseDeps['assertCapable'];
  /** Whether this node's agent can build the standby at all (default: the capability and the version). */
  assertHost?: (d: Database) => Promise<void>;
  /** The version of the node's agent (default: what the panel last heard from it). Tests inject one. */
  agentVersion?: () => Promise<string | null>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

const quiet = () => undefined;
// `streaming` is the PostgreSQL watcher's: the op says it of any command, and means nothing for a replica.
const factsShape = z.object({ facts: z.object({ status: z.string().min(1).max(32), restartCount: z.number().int().nonnegative(), startedAt: z.string().min(1), streaming: z.boolean().optional() }).strict().nullable() }).strict();
const outShape = z.object({ out: z.string().max(1024 * 1024) }).strict();
const stoppedShape = z.object({ stopped: z.boolean() }).strict();

/** A row the journal hands over in its reading shape, as the node's runtime reads it (the names in the `node_*` columns). */
const nodeRow = (x: Database): Database => ({ ...x, containerName: null, volumeName: null, nodeContainerName: x.containerName || x.nodeContainerName, nodeVolumeName: x.volumeName || x.nodeVolumeName });

/** The journal's deps for `row`, a Redis or Valkey database on a node. */
export function nodeCacheStandbyDeps(db: DB, row: Database, opts: NodeCacheStandbyOptions = {}): CacheStandbyDeps {
  const serverId = row.serverId;
  if (serverId == null) throw new Error('not a node database');
  const agent: NodeCacheStandbyAgent = opts.agent ?? ((op, params, sink, o) => agentOp(db, serverId, op, params, sink, o));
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
  const identity = (): NodeReplicaStandbyIdentity =>
    nodeReplicaStandbyIdentity.parse({ databaseId: latest.id, slug: latest.slug, container: nodeContainerOf(latest), volume: nodeVolumeOf(latest), version: latest.version ?? undefined, engine: latest.engine });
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
  /** One command of the catalogue, in `container`: the node's answer as the cli printed it. */
  const command = async (container: string, name: StandbyCommandName, log: (line: string) => void = quiet, ms?: number): Promise<string> =>
    (await call(log, 'command', { target: targetOf(container), command: name, ...(ms === undefined ? {} : { ms }), env: { REDISCLI_AUTH: decrypt(latest.passwordEncrypted) } }, outShape)).out;
  /** A section of `INFO` as the node's server said it; empty when nothing reads as a field. */
  const section = async (container: string, name: 'replica.state' | 'replica.persistence'): Promise<Record<string, string>> => infoOf(await command(container, name));
  const state = async (container: string): Promise<ReplicaState | null> => {
    let info: Record<string, string>;
    try {
      info = await section(container, 'replica.state');
    } catch {
      return null; // gone, starting, or not a replica
    }
    return Object.keys(info).length > 0 ? replicaStateOf(info) : null;
  };
  const facts = async (container: string): Promise<WatchedContainer | null> => {
    const f = (await call(quiet, 'facts', { target: targetOf(container) }, factsShape)).facts;
    return f ? { status: f.status, restartCount: f.restartCount, startedAt: f.startedAt } : null;
  };
  const held = async (x: Database, name: 'replica.hold' | 'replica.release', ms?: number): Promise<void> => {
    const what = name === 'replica.hold' ? 'CLIENT PAUSE WRITE' : 'CLIENT UNPAUSE';
    const answer = readReply(await command(primaryOf(x), name, quiet, ms), what);
    if (answer !== 'OK') throw new Error(`${name === 'replica.hold' ? 'The primary did not hold its writes' : 'The primary did not let its writes go'}: ${answer ?? 'it does not answer'}`);
  };
  const defaultHost = async (x: Database): Promise<void> => {
    await assertNodeCapability(db, x.serverId!, { cap: [NODE_STANDBY_CAPABILITY], feature: NODE_STANDBY_FEATURE, sealedRequired: true });
    if (!agentVersionAtLeast(await (opts.agentVersion ?? (() => heardAgentVersion(db, serverId)))(), AGENT_STANDBY_STREAMING_VERSION)) {
      throw new HttpError(409, 'standby_agent_replica', `The node's agent is too old to build a standby of a Redis or Valkey database; it needs ${AGENT_STANDBY_STREAMING_VERSION} or newer.`);
    }
  };

  return {
    containerRunning: async (container) => (await facts(container))?.status === 'running',
    containerFacts: (container) => facts(container),
    replicaState: (_x, container) => state(container),
    primaryAnswers: async (x) => {
      primaryOf(x);
      try {
        // An answer with no field in it is no answer, as on the panel host.
        return Object.keys(await section(nodeContainerOf(latest), 'replica.state')).length > 0;
      } catch {
        return false;
      }
    },
    primaryOffset: async (x) => {
      primaryOf(x);
      const info = await section(nodeContainerOf(latest), 'replica.state');
      if (Object.keys(info).length === 0) throw new Error('The primary does not answer.');
      return offsetOf(info);
    },
    pauseWrites: async (x) => held(x, 'replica.hold', PAUSE_MS),
    resumeWrites: async (x) => held(x, 'replica.release'),
    // Synchronous replication: the catalogue's commands by name, read as on the panel host (engine/redisStandby.ts).
    syncState: async (x) => {
      primaryOf(x);
      try {
        const reply = readReply(await command(nodeContainerOf(latest), 'replica.syncState'), 'CONFIG GET min-replicas-to-write');
        if (reply === null) return null;
        return minReplicasOf(reply) > 0;
      } catch {
        return null; // it does not answer
      }
    },
    setSynchronous: async (x, on) => {
      primaryOf(x);
      const answer = readReply(await command(nodeContainerOf(latest), on ? 'replica.syncOn' : 'replica.syncOff'), `CONFIG SET min-replicas-to-write ${on ? 1 : 0}`);
      if (answer !== 'OK') throw new Error(`The database was not told to ${on ? 'refuse writes without its standby' : 'write without its standby'}: ${answer ?? 'it does not answer'}`);
    },
    standbyStreams: async (_x, container) => (await state(container))?.linked === true,
    promote: async (x, container) => {
      primaryOf(x);
      const answer = readReply(await command(container, 'replica.promote'), 'REPLICAOF NO ONE');
      if (answer !== 'OK') throw new Error(`The standby was not promoted: ${answer ?? 'it does not answer'}`);
    },
    persist: async (x, container) => {
      primaryOf(x);
      await persistWith(
        {
          persistence: async () => {
            try {
              const info = await section(container, 'replica.persistence');
              return Object.keys(info).length > 0 ? info : null;
            } catch {
              return null;
            }
          },
          save: async () => {
            try {
              return readReply(await command(container, 'replica.save'), 'BGSAVE');
            } catch (err) {
              if (saveIsRunning(err)) throw err;
              return null;
            }
          },
        },
        wait,
      );
    },
    maintenance: (x, log, op) => {
      primaryOf(x);
      return withDatabaseOperationLock(x.id, log, op);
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
    startReplica: async (x, standbyId, volume, log) => {
      primaryOf(x);
      const cfg = ENGINES[latest.engine];
      if (!cfg) throw new Error(`Unknown engine: ${latest.engine}`);
      const image = cfg.image(latest.version ?? undefined);
      const name = standbyContainerName(latest.slug);
      log(`Pulling database image ${image} on node #${serverId} …`);
      await plain('docker.pull', { image });
      // A leftover (stopped) container of the same name; the volume keeps the data.
      await plain('docker.rm', { name }, { tolerateExit: true });
      // `ninedeploy.managed` is the runSpec's own to set (a reserved label there, set from `managed`): the rest are the standby's, the volume it runs on among them.
      const { 'ninedeploy.managed': _managed, ...standbyOwn } = standbyLabels(latest, standbyId, volume);
      await ask(
        'docker.runSpec',
        {
          name, image, restart: 'unless-stopped', network: nodeDatabaseNetwork(latest.slug),
          volumes: [{ name: volume, mount: resolveVolumePath(cfg, latest.version) }],
          labels: { ...standbyOwn, 'ninedeploy.database.container': name },
          managed: 'database',
          // The database's own command and the replication ones: the password follows the image, as the database's own start puts it there.
          cmd: replicaArgs(nodeContainerOf(latest), decrypt(latest.passwordEncrypted)),
          ...(latest.cpuShares > 0 ? { cpuShares: latest.cpuShares } : {}),
          ...(latest.cpuLimitMilli > 0 ? { cpuLimitMilli: latest.cpuLimitMilli } : {}),
          ...(latest.memLimitMb > 0 ? { memLimitMb: latest.memLimitMb } : {}),
        },
        log,
      );
    },
    stopStandby: (container, log) => call(log, 'stop', { target: targetOf(container) }, stoppedShape).then(() => undefined),
    removePrimary: async (x, log) => {
      primaryOf(x);
      await call(log, 'stop', { target: 'database' }, stoppedShape);
    },
    start: async (x, log) => {
      primaryOf(x);
      await nodeDatabaseRuntime(db, latest, runtimeOpts).start(log);
    },
    probe: (x) => {
      primaryOf(x);
      return nodeDatabaseRuntime(db, latest, runtimeOpts).probeCredentials(45, 2_000);
    },
    // Services join the database's own bridge on the node by container name, which does not change.
    attachBridges: async () => undefined,
    volumeExists: async (name) => (await plain('docker.volumeInspect', { name }, { tolerateExit: true })).exitCode === 0,
    // Resolves only when the volume is gone: a finalize says it deleted the previous volume.
    removeVolume: async (name, log) => {
      await ask('docker.volumeRm', { name }, log, { tolerateExit: true });
      if ((await plain('docker.volumeInspect', { name }, { tolerateExit: true })).exitCode === 0) throw new Error(`Volume ${name} is still on node #${serverId}`);
    },
    sleep: (ms) => wait(ms),
    now: opts.now ?? (() => Date.now()),
    assertHost: async (x) => {
      primaryOf(x);
      await (opts.assertHost ?? defaultHost)(x);
    },
  };
}
