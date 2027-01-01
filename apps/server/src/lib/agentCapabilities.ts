import { eq } from 'drizzle-orm';
import { servers, type DB } from '@ninedeploy/db';
import type { MultiNodeCapability, ServerAgentInfo, ServerFeatures } from '@ninedeploy/schemas';
import { agentOp, agentTransportSealed } from './agentClient.js';
import { nodeSilence } from './nodeSilence.js';
import { HttpError } from './errors.js';

/**
 * r660/r662: what the panel asks of a node's agent beyond the original op
 * table — whether it can build safely, and removing a service's checkout.
 * Policy on top of the transport in agentClient.ts: the build gate runs
 * through whichever caller the builder was given, so it sees exactly the node
 * the build is about to run on.
 */

/** A typed-op caller bound to one node (the builders' and fan-out's `agent`). */
export type AgentCaller = (
  op: string,
  params: Record<string, unknown>,
  sink: (line: string) => void,
) => Promise<{ exitCode: number; lines: string[] }>;

/**
 * r660: how a refusal names a node — `"edge-1" (#4)`. Cosmetic, so a failed
 * lookup degrades to the id instead of failing the deployment.
 */
export async function nodeLabel(db: DB, serverId: number): Promise<string> {
  try {
    const node = await db.query.servers.findFirst({ where: eq(servers.id, serverId) });
    return node ? `"${node.name}" (#${serverId})` : `#${serverId}`;
  } catch {
    return `#${serverId}`;
  }
}

/** r660: the first agent release whose node-side builds refuse symlinked repository paths. */
export const AGENT_BUILD_PATH_GUARD_VERSION = '0.10.42';

/**
 * r660: what an agent reports about itself inside the SEALED `agent.ping`
 * answer (`ND-AGENT {"version","caps"}`). Agents older than
 * {@link AGENT_BUILD_PATH_GUARD_VERSION} answer the ping with no lines, which
 * reads as "no version, no capabilities".
 */
export function parseAgentCapabilities(lines: string[]): { version: string | null; caps: ReadonlySet<string> } {
  for (const line of lines) {
    if (!line.startsWith('ND-AGENT ')) continue;
    try {
      const info = JSON.parse(line.slice('ND-AGENT '.length)) as { version?: unknown; caps?: unknown };
      return {
        version: typeof info.version === 'string' ? info.version : null,
        caps: new Set(Array.isArray(info.caps) ? info.caps.filter((c): c is string => typeof c === 'string') : []),
      };
    } catch {
      break;
    }
  }
  return { version: null, caps: new Set() };
}

/**
 * r660: refuse a SOURCE build on a node whose agent cannot refuse a symlinked
 * build path. An older agent runs `docker build` (as root, in a work root
 * every tenant on the node shares) on whatever context/Dockerfile the
 * repository's symlinks point at, so the panel must not ask it to. Image
 * deploys never take this path and keep working on any agent. The answer is
 * asked for on every source build — agents are updated separately from the
 * panel, so a cached answer could outlive an update either way.
 */
export async function assertAgentGuardsBuildPaths(agent: AgentCaller, nodeLabel: string): Promise<void> {
  let lines: string[];
  try {
    ({ lines } = await agent('agent.ping', {}, () => undefined));
  } catch (err) {
    throw new Error(
      `Could not confirm that the agent on node ${nodeLabel} can build safely: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const { version, caps } = parseAgentCapabilities(lines);
  if (caps.has('build-path-guard')) return;
  throw new Error(
    `The agent on node ${nodeLabel} (${version ? `version ${version}` : 'a release older than 0.10.42'}) cannot refuse ` +
      `symlinked build paths, so source builds on it are blocked. Update the node's agent to ` +
      `v${AGENT_BUILD_PATH_GUARD_VERSION} or newer (re-run the node's bootstrap from the Servers page, or pull and ` +
      'restart the matching ninedeploy agent image on the node). Image deployments to this node keep working.',
  );
}

/** 0.13 (T5): the capability an agent advertises when its git ops accept a per-job credential. */
export const AGENT_CAP_GIT_CREDENTIAL = 'git.credential';
/** 0.13 (T5): the first agent release that advertises {@link AGENT_CAP_GIT_CREDENTIAL}. */
export const AGENT_GIT_CREDENTIAL_VERSION = '0.13.0';

/** 0.13 (T5): whether a parsed `agent.ping` answer advertises the per-job Git credential. */
export function agentAcceptsGitCredential(info: { caps: ReadonlySet<string> }): boolean {
  return info.caps.has(AGENT_CAP_GIT_CREDENTIAL);
}

/**
 * 0.13 (T5): why this node cannot be handed a per-job GitHub App token, or
 * null when it can. Both must hold: the agent advertises `git.credential`
 * inside its SEALED `agent.ping` answer, and the panel reaches it over the
 * sealed transport (`sealed`, from `agentTransportSealed`). An older agent
 * ignores an operand it does not know and would clone anonymously, so a
 * missing capability is a refusal — never a send. Asked on every job: agents
 * are updated separately from the panel.
 */
export async function gitCredentialRefusal(agent: AgentCaller, nodeLabel: string, sealed: boolean): Promise<string | null> {
  const update =
    `Update the node agent to use GitHub App repositories on this node (v${AGENT_GIT_CREDENTIAL_VERSION} or newer: ` +
    "re-run the node's bootstrap from the Servers page, or pull and restart the matching ninedeploy agent image on the node).";
  if (!sealed) {
    return (
      `The panel reaches the agent on node ${nodeLabel} only over the unencrypted transport, and a GitHub App token is ` +
      `never sent in clear, so this repository cannot be cloned there. ${update}`
    );
  }
  let lines: string[];
  try {
    ({ lines } = await agent('agent.ping', {}, () => undefined));
  } catch (err) {
    return `Could not confirm that the agent on node ${nodeLabel} can receive a GitHub App token: ${err instanceof Error ? err.message : String(err)}`;
  }
  const info = parseAgentCapabilities(lines);
  if (agentAcceptsGitCredential(info)) return null;
  return (
    `The agent on node ${nodeLabel} (${info.version ? `version ${info.version}` : 'an older release'}) cannot receive a ` +
    `per-job GitHub App token, so this repository cannot be cloned there. ${update}`
  );
}

/**
 * r662: delete a service's checkout (`.agent-work/<slug>`) on a node it no
 * longer runs on — after a delete, a move away, or a fan-out target removal.
 * Nothing used to, so every service ever built on a node left its source and
 * build context there. Best effort and never throwing: an agent older than
 * the op answers `unknown_op`, which is logged as "update the agent" — the
 * caller's own change has already happened and must not be undone by this.
 */
export async function removeNodeWorkspace(
  db: DB,
  serverId: number,
  workspace: string,
  log: (line: string) => void,
): Promise<void> {
  try {
    await agentOp(db, serverId, 'workspace.remove', { workspace }, () => undefined);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(
      message.includes('unknown_op')
        ? `node #${serverId}: its agent predates workspace removal — .agent-work/${workspace} stays on the node until the agent is updated to v${AGENT_BUILD_PATH_GUARD_VERSION}+`
        : `node #${serverId}: could not remove the workspace .agent-work/${workspace}: ${message}`,
    );
  }
}

// ── 0.15 (T2b): node terminals ──────────────────────────────────────────────

/** 0.15: the capability an agent advertises when it serves `terminal.open` and `/agent/terminal`. */
export const AGENT_CAP_TERMINAL = 'terminal';
/** 0.15: advertised next to it while the node allows host shells (no `NINEDEPLOY_AGENT_HOST_TERMINAL=off`). */
export const AGENT_CAP_TERMINAL_HOST = 'terminal.host';
/** 0.15: the first agent release that advertises {@link AGENT_CAP_TERMINAL}. */
export const AGENT_TERMINAL_VERSION = '0.15.0';

/** Why a node terminal cannot be opened: the HTTP status and code the terminals route answers. */
export interface TerminalRefusal {
  status: number;
  code: 'node_terminal_unsupported' | 'node_unreachable' | 'host_terminal_disabled';
  message: string;
}

/** What a node's agent offers terminals, as `GET /v1/servers` reports it (additive field). */
export interface NodeTerminalCapability {
  host: boolean;
  container: boolean;
  reason?: string;
}

const terminalUpdateHint =
  `Update the node agent to v${AGENT_TERMINAL_VERSION} or newer for terminals on this node ` +
  "(re-run the node's bootstrap from the Servers page, or pull and restart the matching ninedeploy agent image on the node).";

/** The `GET /v1/servers` view of a parsed `agent.ping` answer. */
export function terminalCapabilityView(info: { version: string | null; caps: ReadonlySet<string> }): NodeTerminalCapability {
  if (!info.caps.has(AGENT_CAP_TERMINAL)) {
    return {
      host: false,
      container: false,
      reason: `The agent (${info.version ? `version ${info.version}` : 'an older release'}) has no terminal support. ${terminalUpdateHint}`,
    };
  }
  if (!info.caps.has(AGENT_CAP_TERMINAL_HOST)) {
    return { host: false, container: true, reason: 'Host shells are disabled on this node (NINEDEPLOY_AGENT_HOST_TERMINAL=off on the agent).' };
  }
  return { host: true, container: true };
}

/**
 * 0.15: why a terminal cannot be opened on this node, or null when it can —
 * modelled on {@link gitCredentialRefusal}. All must hold: the panel reaches
 * the agent over the SEALED transport (the channel key's salt travels in the
 * sealed reply, and terminal bytes never cross the network in clear), the
 * agent advertises `terminal` inside its sealed `agent.ping`, and for a host
 * shell also `terminal.host`. Asked on every session: agents are updated
 * separately from the panel. The answer refreshes the `GET /v1/servers` cache.
 */
export async function terminalRefusal(
  agent: AgentCaller,
  nodeLabel: string,
  sealed: boolean,
  opts: { host: boolean; serverId?: number },
): Promise<TerminalRefusal | null> {
  if (!sealed) {
    const silence = nodeSilence(opts.serverId);
    if (silence) return { status: 502, code: 'node_unreachable', message: `Could not reach the agent on node ${nodeLabel}: ${silence}` };
    return {
      status: 422,
      code: 'node_terminal_unsupported',
      message:
        `The panel reaches the agent on node ${nodeLabel} only over the unencrypted transport, and a terminal is never ` +
        `opened in clear. ${terminalUpdateHint}`,
    };
  }
  let lines: string[];
  try {
    ({ lines } = await agent('agent.ping', {}, () => undefined));
  } catch (err) {
    return {
      status: 502,
      code: 'node_unreachable',
      message: `Could not reach the agent on node ${nodeLabel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const info = parseAgentCapabilities(lines);
  if (opts.serverId !== undefined) rememberNodeCapabilities(opts.serverId, info);
  if (!info.caps.has(AGENT_CAP_TERMINAL)) {
    return {
      status: 422,
      code: 'node_terminal_unsupported',
      message: `The agent on node ${nodeLabel} (${info.version ? `version ${info.version}` : 'an older release'}) cannot open terminals. ${terminalUpdateHint}`,
    };
  }
  if (opts.host && !info.caps.has(AGENT_CAP_TERMINAL_HOST)) {
    return {
      status: 403,
      code: 'host_terminal_disabled',
      message: `Host shells are disabled on node ${nodeLabel} by its owner (NINEDEPLOY_AGENT_HOST_TERMINAL=off on the agent).`,
    };
  }
  return null;
}

/** How long a node's advertised capabilities are reused by `GET /v1/servers`. */
export const NODE_CAPABILITY_TTL_MS = 5 * 60 * 1000;
/** How long `GET /v1/servers` waits for one node's refresh before answering without it. */
const NODE_CAPABILITY_WAIT_MS = 3000;

type CachedCapabilities = { at: number; info: { version: string | null; caps: ReadonlySet<string> } | null; error: string | null };
const nodeCapabilities = new Map<number, CachedCapabilities>();

function rememberNodeCapabilities(serverId: number, info: { version: string | null; caps: ReadonlySet<string> }, now = Date.now()): void {
  nodeCapabilities.set(serverId, { at: now, info, error: null });
}

/**
 * A successful sealed ping made outside this module (`POST /v1/servers/:id/test`)
 * refreshes the node's capability cache exactly like the periodic refresh:
 * memory first (what `GET /v1/servers` and the queue-time refusals read for
 * {@link NODE_CAPABILITY_TTL_MS}), then the `servers.agent_*` columns. Only
 * call it with an answer: a failed ping keeps the last good one.
 */
export async function refreshNodeCapabilities(
  db: DB,
  serverId: number,
  info: { version: string | null; caps: ReadonlySet<string> },
  at: Date = new Date(),
): Promise<void> {
  rememberNodeCapabilities(serverId, info, at.getTime());
  await persistAgentCapabilities(db, serverId, info, at);
}

/** Test hook. */
export function resetNodeCapabilityCache(): void {
  nodeCapabilities.clear();
}

/**
 * 0.15: the `terminal` field of one node in `GET /v1/servers`, from the last
 * cached sealed `agent.ping`, refreshed at most every 5 minutes (and only for
 * a node that is online — an offline one answers from the cache or says it is
 * unknown). A refresh slower than a few seconds does not hold the listing up:
 * the node then reads as unknown until it lands.
 */
export async function nodeTerminalCapability(
  db: DB,
  serverId: number,
  opts: { online: boolean; now?: number },
): Promise<NodeTerminalCapability> {
  const now = opts.now ?? Date.now();
  let cached = nodeCapabilities.get(serverId);
  if (opts.online && (!cached || now - cached.at >= NODE_CAPABILITY_TTL_MS)) {
    const refresh = (async (): Promise<CachedCapabilities> => {
      try {
        const res = await agentOp(db, serverId, 'agent.ping', {}, () => undefined);
        const info = parseAgentCapabilities(res.lines);
        // Multi-node (design §1.3): every successful sealed ping refreshes the
        // persisted cache too.
        await persistAgentCapabilities(db, serverId, info, new Date(now));
        return { at: now, info, error: null };
      } catch (err) {
        return { at: now, info: null, error: err instanceof Error ? err.message : String(err) };
      }
    })().then((entry) => {
      nodeCapabilities.set(serverId, entry);
      return entry;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), NODE_CAPABILITY_WAIT_MS);
      timer.unref?.();
    });
    cached = (await Promise.race([refresh, late])) ?? cached;
    clearTimeout(timer);
  }
  if (cached?.info) return terminalCapabilityView(cached.info);
  return {
    host: false,
    container: false,
    reason: cached?.error ? `The node agent did not answer: ${cached.error.slice(0, 200)}` : 'The node agent has not been reached yet.',
  };
}

// ── multi-node (design §1.2, §1.3) ──────────────────────────────────────────

/**
 * The first agent release that advertises each multi-node capability. A
 * capability is advertised only once its op exists on the agent, so each
 * feature names the release that shipped it; the "update the agent" message
 * quotes this version. Each task sets its own capabilities' release.
 */
export const AGENT_MULTI_NODE_VERSION = '0.15.2';
/** 0.16 T6: `db.manage` (node databases) ships in the release after 0.15.2; a 0.15.2 agent lacks it and must be told to update, not that its owner switched it off. */
export const AGENT_DB_MANAGE_VERSION = '0.15.3';
/** 0.16 T7: `swarm` (join/leave through the agent) ships in the release after 0.15.3; an older multi-node agent must be told to update, not that its owner switched it off. */
export const AGENT_SWARM_VERSION = '0.15.4';
/** 0.16.1: `docker.ports` (port mappings on `docker.runSpec`); an older agent refuses the `ports` field, so it is told to update. */
export const AGENT_PORTS_VERSION = '0.16.1';
/** 0.16.4: `docker.userLabels` and `docker.healthCmd` (custom labels and the command healthcheck on `docker.runSpec`). */
export const AGENT_RUN_EXTRAS_VERSION = '0.16.4';
/** 0.16.5: `docker.fileMounts` (file mounts on `docker.runSpec`, written by `file.writeMount`). */
export const AGENT_FILE_MOUNTS_VERSION = '0.16.5';
/** 0.16.6: `docker.runtimeOptions` (container options on `docker.runSpec`). */
export const AGENT_RUNTIME_OPTIONS_VERSION = '0.16.6';
/** X4: `docker.networkAlias` (a container joins a network under a name of the panel's choosing) ships in the release after 0.23.0; an older agent refuses the entry, so the service is not joined and the log says to update. */
export const AGENT_NETWORK_ALIAS_VERSION = '0.24.0';
/** X4: `docker.networkList` (the node's networks, for the Doctor) ships in the release after 0.24.1; the Doctor says nothing about the networks of an older agent's node. */
export const AGENT_NETWORK_LIST_VERSION = '0.24.2';
/** N12: `db.upgrade` (a major upgrade of a node database) ships in the release after 0.20.0; an older agent has no such op and is told to update. */
export const AGENT_DB_UPGRADE_VERSION = '0.21.0';
/** N12: a standby that streams from its primary needs the agent to start it with `primary_conninfo` and to admit the connection on the primary (`db.standby`, `replicationRule`); both ship in 0.21.1, as do the rewind, a standby of a Redis or Valkey database and synchronous replication on a node, which ask for the same release. An older agent gets the standby on the archive alone. */
export const AGENT_STANDBY_STREAMING_VERSION = '0.21.1';
/** N13: a dump of the application database alone over `db.dump` (`scope: 'application'`) ships in the release after 0.21.1; an older agent refuses the param, so it is told to update. */
export const AGENT_DUMP_SCOPE_VERSION = '0.22.0';
/** O1: `db.pitr.recover` (point-in-time recovery replayed on the node) ships in the release after 0.24.20; an older agent keeps archiving and is told to update before a recovery. */
export const AGENT_PITR_RECOVER_VERSION = '0.24.21';
export const AGENT_CAPABILITY_VERSION: Readonly<Record<MultiNodeCapability, string>> = {
  'db.upgrade': AGENT_DB_UPGRADE_VERSION,
  // N12: a standby of a node's database ships in the same release as the upgrade.
  'db.standby': AGENT_DB_UPGRADE_VERSION,
  'db.pitr.archive': '0.18.29',
  'db.pitr.recover': AGENT_PITR_RECOVER_VERSION,
  // ── 0.16 T2 agent transport ──
  stream: AGENT_MULTI_NODE_VERSION,
  'docker.runSpec': AGENT_MULTI_NODE_VERSION,
  'volume.manage': AGENT_MULTI_NODE_VERSION,
  'image.manage': AGENT_MULTI_NODE_VERSION,
  // ── end 0.16 T2 ──
  // ── 0.16 T3 node builds and private clones ──
  'build.nixpacks': AGENT_MULTI_NODE_VERSION,
  'build.railpack': AGENT_MULTI_NODE_VERSION,
  'git.sshkey': AGENT_MULTI_NODE_VERSION,
  // ── end 0.16 T3 ──
  // ── 0.16 T6 node databases ── (first advertised by the release after 0.15.2)
  'db.manage': AGENT_DB_MANAGE_VERSION,
  // ── end 0.16 T6 ──
  // ── 0.16 T7 swarm ── (first advertised by the release after 0.15.3)
  swarm: AGENT_SWARM_VERSION,
  // ── end 0.16 T7 ──
  'docker.ports': AGENT_PORTS_VERSION,
  'docker.userLabels': AGENT_RUN_EXTRAS_VERSION,
  'docker.healthCmd': AGENT_RUN_EXTRAS_VERSION,
  'docker.fileMounts': AGENT_FILE_MOUNTS_VERSION,
  'docker.runtimeOptions': AGENT_RUNTIME_OPTIONS_VERSION,
  'docker.networkAlias': AGENT_NETWORK_ALIAS_VERSION,
  'docker.networkList': AGENT_NETWORK_LIST_VERSION,
  'docker.probe': '0.17.0',
  'docker.readiness': '0.18.0',
  'docker.metrics': '0.18.3',
  'docker.lifecycle': '0.18.3',
  'docker.lifecycle.generations': '0.18.3',
  'docker.lifecycle.creationFence': '0.18.10',
  'docker.lifecycle.retire': '0.18.10',
  'docker.mutations': '0.18.10',
  'docker.prepareAttemptEnv': '0.19.0',
  'docker.retireHandoff': '0.19.0',
  'docker.limits': '0.18.12',
  'docker.startSet': '0.19.0',
  'docker.logsSince': '0.17.0',
  'proxy.routingAck': '0.18.0',
  'proxy.orderedWrite': '0.19.0',
  'docker.recovery': '0.18.0',
  'docker.containerTools': '0.18.0',
  'volume.files': '0.18.0',
  'db.client': '0.18.0',
  'db.studio': '0.18.0',
  'proxy.traffic': '0.18.0',
  'proxy.servingTraffic': '0.19.0',
  'proxy.idleWatch': '0.19.0',
  'wake.catcher': '0.19.0',
  'wake.catcher.prepare': '0.19.0',
  'wake.catcher.inventory': '0.19.0',
  // P2: the node serves maintenance and error pages itself (agentOps/nodePages.ts).
  'proxy.pages': '0.18.27',
  // P2: deploy hooks in a one-off container from the release image (agentOps/deployHooks.ts).
  'docker.hooks': '0.18.27',
  'wake.catcher.retire': '0.19.0',
  // G4.2 OS security updates
  'host.packages': '0.18.6',
  'agent.rekey': '0.18.6',
  // G1.8 backups of node ClickHouse / Meilisearch / RabbitMQ
  'db.dump.extra': '0.18.7',
  // N13: the application database alone over `db.dump` (a preview copy of a node's MySQL or MariaDB database).
  'db.dump.scope': AGENT_DUMP_SCOPE_VERSION,
  // G5.1 image scans of node services
  'image.scan': '0.18.7',
  // G3.1 compose stacks moved with their volumes
  'volume.compose': '0.18.7',
  // G5.8 tunnels to node services
  'tunnel.tcp': '0.18.7',
  // G4.5 GitHub Actions runners on nodes (opt-in)
  'gha.runner': '0.18.7',
  // Dockerfile build stage and build arguments on a node
  'docker.buildOptions': '0.18.10',
  // Public access to a node database
  'db.publicAccess': '0.18.11',
  // PgBouncer for a node database
  'db.pgbouncer': '0.18.12',
};

/**
 * The node owner's switch behind a capability (agentOps/index.ts
 * `AGENT_KILL_SWITCHES`, mirrored here: the panel must not import the agent's
 * op modules). A current agent that does not advertise one of these was
 * switched off by the node's owner, not left outdated.
 */
export const CAPABILITY_SWITCH: Readonly<Partial<Record<MultiNodeCapability, string>>> = {
  'docker.lifecycle': 'NINEDEPLOY_AGENT_CONTAINER_LIFECYCLE',
  'docker.lifecycle.generations': 'NINEDEPLOY_AGENT_CONTAINER_LIFECYCLE',
  'docker.lifecycle.creationFence': 'NINEDEPLOY_AGENT_CONTAINER_LIFECYCLE',
  'docker.lifecycle.retire': 'NINEDEPLOY_AGENT_CONTAINER_LIFECYCLE',
  'docker.mutations': 'NINEDEPLOY_AGENT_CONTAINER_MUTATIONS',
  'docker.prepareAttemptEnv': 'NINEDEPLOY_AGENT_CONTAINER_MUTATIONS',
  'docker.retireHandoff': 'NINEDEPLOY_AGENT_CONTAINER_MUTATIONS',
  'docker.limits': 'NINEDEPLOY_AGENT_CONTAINER_MUTATIONS',
  'docker.startSet': 'NINEDEPLOY_AGENT_CONTAINER_MUTATIONS',
  'docker.metrics': 'NINEDEPLOY_AGENT_CONTAINER_METRICS',
  'proxy.traffic': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'proxy.servingTraffic': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'proxy.idleWatch': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'wake.catcher': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'wake.catcher.prepare': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'wake.catcher.inventory': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'wake.catcher.retire': 'NINEDEPLOY_AGENT_PROXY_TRAFFIC',
  'proxy.orderedWrite': 'NINEDEPLOY_AGENT_ORDERED_PROXY',
  'proxy.pages': 'NINEDEPLOY_AGENT_NODE_PAGES',
  'docker.hooks': 'NINEDEPLOY_AGENT_DEPLOY_HOOKS',
  'docker.containerTools': 'NINEDEPLOY_AGENT_CONTAINER_TOOLS',
  'volume.files': 'NINEDEPLOY_AGENT_VOLUME_FILES',
  'db.client': 'NINEDEPLOY_AGENT_DATABASE_CLIENTS',
  'db.studio': 'NINEDEPLOY_AGENT_DATABASE_STUDIOS',
  'db.publicAccess': 'NINEDEPLOY_AGENT_PUBLIC_DATABASES',
  'db.pgbouncer': 'NINEDEPLOY_AGENT_PGBOUNCER',
  'build.nixpacks': 'NINEDEPLOY_AGENT_BUILDS',
  'build.railpack': 'NINEDEPLOY_AGENT_BUILDS',
  'docker.buildOptions': 'NINEDEPLOY_AGENT_BUILDS',
  'git.sshkey': 'NINEDEPLOY_AGENT_STATIC_CREDENTIALS',
  'db.manage': 'NINEDEPLOY_AGENT_DATABASES',
  'db.upgrade': 'NINEDEPLOY_AGENT_DATABASES',
  // N12: a standby of a node's database is a database operation like the rest (the agent's op refuses the archive's switch too).
  'db.standby': 'NINEDEPLOY_AGENT_DATABASES',
  'db.pitr.archive': 'NINEDEPLOY_AGENT_PITR',
  'db.pitr.recover': 'NINEDEPLOY_AGENT_PITR',
  'db.dump.extra': 'NINEDEPLOY_AGENT_DATABASES',
  'db.dump.scope': 'NINEDEPLOY_AGENT_DATABASES',
  'image.scan': 'NINEDEPLOY_AGENT_IMAGE_SCAN',
  'volume.compose': 'NINEDEPLOY_AGENT_VOLUME_COMPOSE',
  'tunnel.tcp': 'NINEDEPLOY_AGENT_TUNNELS',
  'gha.runner': 'NINEDEPLOY_AGENT_GHA_RUNNERS',
  'docker.runtimeOptions': 'NINEDEPLOY_AGENT_RUNTIME_OPTIONS',
  'host.packages': 'NINEDEPLOY_AGENT_HOST_PACKAGES',
  // ── 0.16 T7 swarm ── opt-in (security review M2): unset means off.
  swarm: 'NINEDEPLOY_AGENT_SWARM_MANAGER',
  // ── end 0.16 T7 ──
};

/** Switches that are opt-in variables (off while unset), mirrored from agentOps/index.ts `AGENT_OPT_IN`. */
export const CAPABILITY_OPT_IN: ReadonlySet<string> = new Set(['NINEDEPLOY_AGENT_SWARM_MANAGER', 'NINEDEPLOY_AGENT_PROXY_TRAFFIC', 'NINEDEPLOY_AGENT_GHA_RUNNERS']);

/** Why a multi-node feature cannot run on a node: the status and code the route answers. */
export interface CapabilityRefusal {
  status: number;
  code: 'node_transport_unsealed' | 'node_unreachable' | 'node_agent_outdated' | 'node_feature_disabled';
  message: string;
}

/** `a.b.c` ≥ `x.y.z`, numerically; an unparsable version is never "new enough". */
export function agentVersionAtLeast(version: string | null, min: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? null;
  const have = version === null ? null : parse(version);
  const want = parse(min);
  if (!have || !want) return false;
  for (let i = 0; i < 3; i++) {
    if ((have[i] as number) !== (want[i] as number)) return (have[i] as number) > (want[i] as number);
  }
  return true;
}

/** The newest of the versions the missing capabilities need (what the agent must reach). */
const newestVersion = (caps: readonly MultiNodeCapability[]): string =>
  caps.map((cap) => AGENT_CAPABILITY_VERSION[cap]).reduce((a, b) => (agentVersionAtLeast(a, b) ? a : b), AGENT_MULTI_NODE_VERSION);

const agentUpdateHint = (version: string) =>
  `Update the node agent to v${version} or newer (re-run the node's bootstrap from the Servers page, or pull and restart ` +
  'the matching ninedeploy agent image on the node).';

/**
 * Why a parsed `agent.ping` answer cannot do `cap`, or null when it can.
 * Pure: the shared core of {@link capabilityRefusal} and the queue-time check.
 */
export function capabilityRefusalFor(
  info: { version: string | null; caps: ReadonlySet<string> },
  nodeLabel: string,
  opts: { cap: MultiNodeCapability | readonly MultiNodeCapability[]; feature: string },
): CapabilityRefusal | null {
  const wanted: readonly MultiNodeCapability[] = typeof opts.cap === 'string' ? [opts.cap] : opts.cap;
  const missing = wanted.filter((cap) => !info.caps.has(cap));
  if (missing.length === 0) return null;
  const min = newestVersion(missing);
  const switched = missing.map((cap) => CAPABILITY_SWITCH[cap]).find((name) => name !== undefined);
  if (switched !== undefined && agentVersionAtLeast(info.version, min)) {
    return {
      status: 403,
      code: 'node_feature_disabled',
      message: CAPABILITY_OPT_IN.has(switched)
        ? `The agent on node ${nodeLabel} (version ${info.version}) cannot ${opts.feature}: it is opt-in on the node, and ${switched} is not set on the agent.`
        : `The agent on node ${nodeLabel} (version ${info.version}) cannot ${opts.feature}: the node's owner turned it off (${switched}=off on the agent).`,
    };
  }
  return {
    status: 422,
    code: 'node_agent_outdated',
    message:
      `The agent on node ${nodeLabel} (${info.version ? `version ${info.version}` : 'an older release'}) cannot ${opts.feature}. ` +
      agentUpdateHint(min),
  };
}

/**
 * Multi-node (design §1.2): why a feature cannot run on this node, or null
 * when it can — modelled on {@link terminalRefusal}, which (like
 * {@link gitCredentialRefusal}) keeps its own messages and codes. Checks, in
 * order: the sealed transport when the feature needs it (the agent is not
 * asked anything otherwise), the agent answering its sealed `agent.ping`, and
 * every capability in `cap`. `feature` completes "cannot …" ("build with
 * Nixpacks"). With `persist`, the ping refreshes the node's capability cache
 * (memory and the `servers.agent_*` columns). Job-time checks call this on
 * every job: agents are updated separately from the panel.
 */
export async function capabilityRefusal(
  agent: AgentCaller,
  nodeLabel: string,
  sealed: boolean,
  opts: {
    cap: MultiNodeCapability | readonly MultiNodeCapability[];
    feature: string;
    sealedRequired: boolean;
    persist?: { db: DB; serverId: number };
  },
): Promise<CapabilityRefusal | null> {
  if (opts.sealedRequired && !sealed) {
    const silence = nodeSilence(opts.persist?.serverId);
    if (silence) return { status: 502, code: 'node_unreachable', message: `Could not reach the agent on node ${nodeLabel}: ${silence}` };
    return {
      status: 422,
      code: 'node_transport_unsealed',
      message: `The panel reaches node ${nodeLabel} only over the unencrypted transport; ${opts.feature} is never sent in clear.`,
    };
  }
  let lines: string[];
  try {
    ({ lines } = await agent('agent.ping', {}, () => undefined));
  } catch (err) {
    return {
      status: 502,
      code: 'node_unreachable',
      message: `Could not reach the agent on node ${nodeLabel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const info = parseAgentCapabilities(lines);
  if (opts.persist) {
    rememberNodeCapabilities(opts.persist.serverId, info);
    await persistAgentCapabilities(opts.persist.db, opts.persist.serverId, info);
  }
  return capabilityRefusalFor(info, nodeLabel, opts);
}

/**
 * Queue-time form (design §1.2): refuses with an {@link HttpError} (the
 * route's status and code) before anything is queued or sent. An in-memory
 * capability answer younger than {@link NODE_CAPABILITY_TTL_MS} that already
 * shows every capability answers without a ping; anything else asks the
 * agent (`agent.ping` only). Advisory: the job re-checks with
 * {@link capabilityRefusal}.
 */
export async function assertNodeCapability(
  db: DB,
  serverId: number,
  opts: { cap: MultiNodeCapability | readonly MultiNodeCapability[]; feature: string; sealedRequired: boolean; now?: number },
): Promise<void> {
  const label = await nodeLabel(db, serverId);
  const sealed = await agentTransportSealed(db, serverId);
  const now = opts.now ?? Date.now();
  if (!opts.sealedRequired || sealed) {
    const cached = nodeCapabilities.get(serverId);
    if (cached?.info && now - cached.at < NODE_CAPABILITY_TTL_MS && capabilityRefusalFor(cached.info, label, opts) === null) return;
  }
  const caller: AgentCaller = (op, params, sink) => agentOp(db, serverId, op, params, sink);
  const refusal = await capabilityRefusal(caller, label, sealed, { ...opts, persist: { db, serverId } });
  if (refusal) throw new HttpError(refusal.status, refusal.code, refusal.message);
}

/**
 * Design §1.3: write a sealed ping's answer into `servers.agent_version`,
 * `agent_caps` and `agent_checked_at`. Best effort: a failed write keeps the
 * previous answer, which is advisory anyway.
 */
export async function persistAgentCapabilities(
  db: DB,
  serverId: number,
  info: { version: string | null; caps: ReadonlySet<string> },
  at: Date = new Date(),
): Promise<void> {
  try {
    await db
      .update(servers)
      .set({ agentVersion: info.version, agentCaps: [...info.caps], agentCheckedAt: at })
      .where(eq(servers.id, serverId));
  } catch {
    /* advisory cache: keep the previous answer */
  }
}

/** The persisted cache of one server row (null: never reached since the upgrade). */
export function serverAgentInfo(row: {
  agentVersion?: string | null;
  agentCaps?: unknown;
  agentCheckedAt?: Date | null;
}): ServerAgentInfo | null {
  if (!(row.agentCheckedAt instanceof Date)) return null;
  return {
    version: row.agentVersion ?? null,
    capabilities: Array.isArray(row.agentCaps) ? row.agentCaps.filter((c): c is string => typeof c === 'string') : [],
    checkedAt: row.agentCheckedAt.toISOString(),
  };
}

/**
 * `GET /v1/servers` → `agent`: the in-memory answer of the last sealed ping
 * when one is cached (it is the fresher), else the persisted columns.
 */
export function nodeAgentInfo(row: {
  id: number;
  agentVersion?: string | null;
  agentCaps?: unknown;
  agentCheckedAt?: Date | null;
}): ServerAgentInfo | null {
  const cached = nodeCapabilities.get(row.id);
  if (cached?.info) {
    return { version: cached.info.version, capabilities: [...cached.info.caps], checkedAt: new Date(cached.at).toISOString() };
  }
  return serverAgentInfo(row);
}

type FeatureName = Exclude<keyof ServerFeatures, 'reason'>;

/** The capabilities each `features` flag needs. */
export const FEATURE_CAPABILITIES: Readonly<Record<FeatureName, readonly MultiNodeCapability[]>> = {
  containerTools: ['docker.containerTools'],
  volumeFiles: ['volume.files'],
  databaseClients: ['db.manage', 'db.client'],
  readinessProbe: ['docker.probe'],
  logDrains: ['docker.logsSince'],
  nixpacks: ['build.nixpacks'],
  railpack: ['build.railpack'],
  privateClones: ['git.sshkey'],
  volumes: ['volume.manage', 'docker.runSpec'],
  databases: ['db.manage', 'stream', 'volume.manage'],
  imageTransfer: ['stream', 'image.manage'],
  swarm: ['swarm'],
};
const FEATURE_LABEL: Readonly<Record<FeatureName, string>> = {
  containerTools: 'container inspection and files',
  volumeFiles: 'volume files',
  databaseClients: 'database client terminals',
  readinessProbe: 'HTTP/TCP readiness probes',
  logDrains: 'node log drains',
  nixpacks: 'Nixpacks builds',
  railpack: 'Railpack builds',
  privateClones: 'private clones with a token or deploy key',
  volumes: 'volumes',
  databases: 'managed databases',
  imageTransfer: 'image transfer',
  swarm: 'Swarm',
};

/** `GET /v1/servers` → `features`: what the node's agent can do, with the update hint when something is off. */
export function serverFeatures(agent: ServerAgentInfo | null): ServerFeatures {
  const caps = new Set(agent?.capabilities ?? []);
  const names = Object.keys(FEATURE_CAPABILITIES) as FeatureName[];
  const flags = Object.fromEntries(names.map((name) => [name, FEATURE_CAPABILITIES[name].every((cap) => caps.has(cap))])) as Record<FeatureName, boolean>;
  const off = names.filter((name) => !flags[name]);
  if (off.length === 0) return flags;
  if (!agent) return { ...flags, reason: 'The node agent has not been reached yet.' };
  const missing = off.flatMap((name) => FEATURE_CAPABILITIES[name]).filter((cap) => !caps.has(cap));
  return {
    ...flags,
    reason:
      `The agent (${agent.version ? `version ${agent.version}` : 'an older release'}) cannot do ${off.map((n) => FEATURE_LABEL[n]).join(', ')}. ` +
      agentUpdateHint(newestVersion(missing)),
  };
}
