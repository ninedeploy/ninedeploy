import type { z } from '@oxog/vld';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError } from '../lib/errors.js';
import { withNodeDatabaseLifecycle } from '../lib/nodeDatabaseLifecycle.js';
import { spawnValidated, spawnValidatedStream } from '../lib/spawnValidated.js';
import {
  NODE_STANDBY_CAPABILITY, NODE_STANDBY_REPLY, REPLICA_STANDBY_ENGINES, nodeReplicaStandbyIdentity, nodeStandbyRequest, resolveStandbyCommand, resolveStandbyStatement, standbyCliArgs, standbyPsqlArgs,
  standbyReplicationArgs, type NodeReplicaStandbyIdentity, type NodeStandbyIdentity, type StandbyIdentity, type StandbyTarget,
} from '../lib/databaseStandbyNames.js';
import { ENGINES, resolveDataDir, resolveVolumePath } from '../engine/database.js';
import { PITR_ARCHIVE_MOUNT, pitrServerArgs } from '../engine/pitrArchive.js';
import {
  REWIND_HELPER_ROLE, REWIND_TIMEOUT_MS, STANDBY_REWIND_FLAGS, STANDBY_VOLUME_LABEL, cmdStreams, prepareStandbyVolume, previousVolumeOf, standbyCmdAsExpected, standbyContainerName, standbyRewindArgs, standbyVolumeName,
} from '../engine/standbySpec.js';
import type { AgentOpModule } from './index.js';
import { switchedOff } from './operands.js';

/**
 * A standby replica of a node's PostgreSQL database (N12, capability
 * `db.standby`): the hands of lib/databaseStandby.ts on the node. The panel
 * keeps the whole journal — the build, the handover, the promotion, the
 * automatic failover and the standby built again are the same code for the
 * panel host and for a node — and asks this module only for what touches the
 * node's Docker:
 *
 *  - `facts`:  what Docker says of the database's container, or of its
 *              standby's (its state, how often the policy restarted it, when
 *              it last started);
 *  - `sql`:    ONE statement of the fixed catalogue
 *              (lib/databaseStandbyNames.ts), built here from its name: a
 *              request never carries SQL;
 *  - `measure`: the size of the data directory, and the room free where it
 *              lives, read in the database's own container;
 *  - `prepare`: the standby's volume, filled from a base backup of the
 *              archive (engine/standbySpec.ts, the panel host's own helper);
 *  - `rewind`: the previous volume of the database, brought back as a
 *              standby's by the catalogue's `pg_rewind` script against the
 *              database's own container; the helper's env (the database's
 *              password among it) comes in the sealed request and reaches it
 *              as a 0600 env file, never as argv;
 *  - `replicationRule`: the line in the primary's `pg_hba.conf` that admits
 *              its standby's replication connection (the catalogue's own
 *              script: a request never carries a shell command either);
 *  - `stop`:   the database's container, or its standby's; the volumes stay;
 *  - `command`: ONE command of the replica's catalogue
 *              (`STANDBY_COMMANDS`), in a Redis or Valkey database's own
 *              container or its standby's, built here from its name as the
 *              statements are. The database's password comes in the sealed
 *              request and reaches the cli through the docker client's own
 *              environment (`-e REDISCLI_AUTH` with no value): it is on no
 *              command line. A replica's standby has no archive: the request
 *              names the database without one, and says its engine.
 *
 * The rest of a standby's life goes through the ops a node database already
 * uses: `docker.volumeCreate` for its volume, `file.writeEnv` and
 * `docker.runSpec` for its container, `db.pitr` for base backups and the
 * archive's inventory, and the database's own start. A standby that streams
 * from its primary is started with `primary_conninfo` in its command and
 * `PGPASSWORD` in its env file; both come from the panel, as the database's
 * own environment does.
 *
 * Sealed only, and bound to ONE database by its labels
 * (`ninedeploy.database.id` and `.slug`): the data volume, the archive, and
 * every container this op runs a statement in or stops is checked to be this
 * database's before anything runs. A standby's container is recognised by its
 * `ninedeploy.database.standby` label, and must run the way the product
 * starts it (its own volume, the archive, the standby's server flags: on the
 * archive alone, or streaming from the primary — both are accepted, so an
 * agent updated under a running standby does not refuse it). A standby that
 * is the previous volume brought back mounts that volume, names it in its
 * `ninedeploy.database.volume` label, and the volume's own labels must say it
 * is this database's and not the one the database runs on.
 */

/** Most a statement's or a measure's answer may be: the op channel carries lines, a larger answer would be cut. */
const ANSWER_CAP = 1024 * 1024;
const SHORT_MS = 60_000;
/** How long a clean stop may take, as on the panel host (`stopAndRemoveStandby`). */
const STOP_GRACE_SEC = 120;
/** Missing is an answer, not a failure (`No such container`, `No such volume`). */
const MISSING = /No such (container|object|volume)/i;

const refuse = (message: string) => new HttpError(409, 'node_standby_identity', message);
const missing = (message: string) => new HttpError(409, 'node_standby_missing', message);
const failed = (message: string) => new HttpError(502, 'node_standby_failed', message);

/** A standby runs a database, and a PostgreSQL one replays an archive: the node owner's switches apply, the archive's only where there is one. */
function enabled(engine: string): void {
  if (switchedOff(process.env['NINEDEPLOY_AGENT_DATABASES']) || (engine === 'postgres' && switchedOff(process.env['NINEDEPLOY_AGENT_PITR']))) {
    throw new HttpError(403, 'node_standby_disabled', 'Standby replicas of databases are disabled by the node owner');
  }
}

type Labels = Record<string, string>;

async function docker(argv: string[], timeoutMs = SHORT_MS): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await spawnValidated('docker', argv, (l) => lines.push(l), { timeoutMs });
  return { code, lines };
}

/** Run docker or throw with the tail of its output (never the argv: it may hold a statement). */
async function mustDocker(argv: string[], what: string, timeoutMs = SHORT_MS): Promise<string[]> {
  const res = await docker(argv, timeoutMs);
  if (res.code !== 0) throw new Error(`${what} exited with ${res.code}: ${res.lines.join(' ').slice(-500)}`);
  return res.lines;
}

/**
 * Run docker and collect its STDOUT alone, bounded: stderr stays apart, so a
 * warning never lands in an answer the panel parses.
 */
async function collected(argv: string[], opts: { timeoutMs: number; stdin?: string; env?: Readonly<Record<string, string>> }): Promise<{ code: number; out: string; stderr: string }> {
  const child = spawnValidatedStream('docker', argv, { timeoutMs: opts.timeoutMs, stdin: opts.stdin === undefined ? 'ignore' : 'pipe', ...(opts.env ? { env: opts.env } : {}) });
  if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
  const chunks: Buffer[] = [];
  let bytes = 0;
  let cut = false;
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= ANSWER_CAP) chunks.push(chunk);
    else if (!cut) {
      cut = true;
      child.kill();
    }
  });
  const { code, stderr } = await child.exit;
  if (cut) throw failed(`The answer is larger than ${ANSWER_CAP} bytes; the agent channel would cut it`);
  return { code, out: Buffer.concat(chunks).toString('utf8'), stderr };
}

interface Inspected {
  status: string;
  restartCount: number;
  startedAt: string;
  image: string;
  cmd: string[];
  labels: Labels;
  mounts: Array<{ name: string; destination: string; rw: boolean }>;
  /** The networks the container is on: the database answers by its container name on them. */
  networks: string[];
}

/** What Docker says of container `name`: null when there is none. Throws when Docker itself cannot say. */
async function inspected(name: string): Promise<Inspected | null> {
  const { code, out, stderr } = await collected(['inspect', '--type', 'container', name], { timeoutMs: SHORT_MS });
  if (code !== 0) {
    if (MISSING.test(stderr)) return null;
    throw new Error(`Could not inspect container ${name}: ${stderr.trim().slice(-300)}`);
  }
  const c = (
    JSON.parse(out) as Array<{
      State: { Status: string; StartedAt: string };
      RestartCount: number;
      Config: { Image: string; Cmd?: string[] | null; Labels?: Labels | null };
      Mounts?: Array<{ Name?: string; Destination?: string; RW?: boolean }>;
      NetworkSettings?: { Networks?: Record<string, unknown> | null };
    }>
  )[0];
  if (!c?.State) throw new Error(`Could not read the state of container ${name}`);
  return {
    status: c.State.Status, restartCount: c.RestartCount, startedAt: c.State.StartedAt, image: c.Config.Image, cmd: c.Config.Cmd ?? [], labels: c.Config.Labels ?? {},
    mounts: (c.Mounts ?? []).map((m) => ({ name: m.Name ?? '', destination: m.Destination ?? '', rw: m.RW === true })),
    networks: Object.keys(c.NetworkSettings?.Networks ?? {}).sort(),
  };
}

/** The labels of volume `name`; null when there is none; throws when Docker cannot say. */
async function volumeLabels(name: string): Promise<Labels | null> {
  const res = await docker(['volume', 'inspect', '--format', '{{json .Labels}}', name]);
  if (res.code !== 0) {
    if (res.lines.some((l) => MISSING.test(l))) return null;
    throw new Error(`Could not inspect volume ${name}: ${res.lines.join(' ').slice(-300)}`);
  }
  const text = res.lines.find((l) => l.trim() !== '') ?? '';
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Labels) : {};
  } catch {
    throw new Error(`Could not read the labels of volume ${name}`);
  }
}

/** Whether `labels` are the ones this database's `managed` things carry. */
const owned = (labels: Labels | null | undefined, managed: string, id: Pick<StandbyIdentity, 'databaseId' | 'slug'>): labels is Labels =>
  !!labels && labels['ninedeploy.managed'] === managed && labels['ninedeploy.database.id'] === String(id.databaseId) && labels['ninedeploy.database.slug'] === id.slug;

/** Whether a container mounts `volume` at `destination`, read-write. */
const mounts = (c: Inspected, volume: string, destination: string): boolean => c.mounts.some((m) => m.name === volume && m.destination === destination && m.rw);

/** What the database's image, data path and data directory are on this node, and its own container when there is one. */
interface Bound {
  image: string;
  mount: string;
  dataDir: string;
  container: Inspected | null;
}

/**
 * Bind the request to this database: its data volume and its archive are
 * this database's own, and its container — when there is one — runs the way
 * the product starts it (the image of its version, its volume at the data
 * path, the archive, and the server flags that archive to it).
 */
async function bound(id: NodeStandbyIdentity): Promise<Bound> {
  const cfg = ENGINES.postgres!;
  const mount = resolveVolumePath(cfg, id.version);
  const data = await volumeLabels(id.volume);
  if (!data || data['ninedeploy.managed'] !== 'database' || data['ninedeploy.database.id'] !== String(id.databaseId) || data['ninedeploy.database.slug'] !== id.slug || data['ninedeploy.database.engine'] !== 'postgres') {
    throw refuse('The data volume is not this managed PostgreSQL database');
  }
  const archive = await volumeLabels(id.archive);
  if (!archive || archive['ninedeploy.managed'] !== 'pitr-archive' || archive['ninedeploy.database.id'] !== String(id.databaseId) || archive['ninedeploy.database.slug'] !== id.slug) {
    throw refuse(`The WAL archive ${id.archive} is not this database's`);
  }
  const c = await inspected(id.container);
  if (c) {
    if (!owned(c.labels, 'database', id) || c.image !== cfg.image(id.version)) throw refuse('The PostgreSQL container identity or image changed');
    if (!mounts(c, id.volume, mount)) throw refuse('The PostgreSQL data mount changed');
    // The archive the request names, not the one the data volume's name would give: a promoted standby's database keeps the archive its primary wrote.
    if (!mounts(c, id.archive, PITR_ARCHIVE_MOUNT) || JSON.stringify(c.cmd) !== JSON.stringify(pitrServerArgs())) throw refuse('The PostgreSQL container is not running with the expected WAL archive configuration');
  }
  return { image: cfg.image(id.version), mount, dataDir: resolveDataDir(cfg, id.version), container: c };
}

/**
 * Bind the request to a Redis or Valkey database: its data volume is this
 * database's own, of its engine, and its container — when there is one — is
 * this database's, runs the image of its version and mounts the volume at the
 * data path. There is no archive to bind.
 */
async function boundReplica(id: NodeReplicaStandbyIdentity): Promise<{ image: string; mount: string; container: Inspected | null }> {
  const cfg = ENGINES[id.engine];
  if (!cfg) throw refuse(`Unknown engine ${id.engine}`);
  const image = cfg.image(id.version);
  const mount = resolveVolumePath(cfg, id.version);
  const data = await volumeLabels(id.volume);
  if (!data || data['ninedeploy.managed'] !== 'database' || data['ninedeploy.database.id'] !== String(id.databaseId) || data['ninedeploy.database.slug'] !== id.slug || data['ninedeploy.database.engine'] !== id.engine) {
    throw refuse(`The data volume is not this managed ${id.engine} database`);
  }
  const c = await inspected(id.container);
  if (c) {
    if (!owned(c.labels, 'database', id) || c.image !== image) throw refuse(`The ${id.engine} container identity or image changed`);
    if (!mounts(c, id.volume, mount)) throw refuse(`The ${id.engine} data mount changed`);
  }
  return { image, mount, container: c };
}

/** The standby's container of a replica's database: this database's own standby by its labels, on the image, on its own volume or the one it brought back; there has to be one. */
async function replicaContainer(id: NodeReplicaStandbyIdentity, b: { image: string; mount: string }): Promise<string> {
  const c = await containerOf('standby', id);
  if (!c) throw missing(`The standby container of database #${id.databaseId} does not exist on this node`);
  const name = standbyContainerName(id.slug);
  const number = Number(c.labels['ninedeploy.database.standby']);
  // Its own volume at the data path; or the one its labels name, when the previous volume was brought back — then that volume's labels must say it is this database's.
  const named = c.labels[STANDBY_VOLUME_LABEL];
  const broughtBack = named !== undefined && named !== id.volume && mounts(c, named, b.mount) && previousVolumeOf(await volumeLabels(named), { id: id.databaseId, slug: id.slug }, REPLICA_STANDBY_ENGINES);
  if (c.image !== b.image || !(mounts(c, standbyVolumeName(id.slug, number), b.mount) || broughtBack)) throw refuse('The standby container identity, image or data mount changed');
  return name;
}

/** The container of `target`, when there is one: this database's own, or nothing is done to it. */
async function containerOf(target: StandbyTarget, id: StandbyIdentity): Promise<Inspected | null> {
  const name = target === 'database' ? id.container : standbyContainerName(id.slug);
  const c = await inspected(name);
  if (!c) return null;
  if (!owned(c.labels, 'database', id) || (target === 'standby' && !/^[1-9]\d*$/.test(c.labels['ninedeploy.database.standby'] ?? ''))) {
    throw refuse(`Container ${name} does not belong to database #${id.databaseId} on this node; nothing was done to it`);
  }
  return c;
}

/** The standby's container, bound to run the way the product starts it; there has to be one. */
async function standbyContainer(id: NodeStandbyIdentity, b: Bound): Promise<string> {
  const c = await containerOf('standby', id);
  if (!c) throw missing(`The standby container of database #${id.databaseId} does not exist on this node`);
  const name = standbyContainerName(id.slug);
  // Its own volume at the data path; or the one its labels name, when the previous volume was brought back by a rewind —
  // then that volume's own labels must say it is this database's, and it must not be the one the database runs on.
  const named = c.labels[STANDBY_VOLUME_LABEL];
      const broughtBack = named !== undefined && named !== id.volume && mounts(c, named, b.mount) && previousVolumeOf(await volumeLabels(named), { id: id.databaseId, slug: id.slug });
  if (c.image !== b.image || !(mounts(c, standbyVolumeName(id.slug, Number(c.labels['ninedeploy.database.standby'])), b.mount) || broughtBack)) throw refuse('The standby container identity, image or data mount changed');
  // The command the product starts a standby with: on the archive alone, or streaming from this database's container as its user.
  if (!mounts(c, id.archive, PITR_ARCHIVE_MOUNT) || !standbyCmdAsExpected(c.cmd, id.container, id.username)) throw refuse('The standby container is not running with the expected configuration');
  return name;
}

/** Where the agent keeps the env files of the containers and helpers it starts (agent.ts `ENV_DIR`). */
const envRoot = (): string => {
  const root = path.join(process.cwd(), '.agent-env');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
};

async function operation(req: z.infer<typeof nodeStandbyRequest>, onLine: (line: string) => void): Promise<Record<string, unknown>> {
  // A PostgreSQL identity does not say its engine: it is PostgreSQL's.
  enabled('engine' in req.database ? req.database.engine : 'postgres');
  const id = req.database;
  switch (req.action) {
    case 'facts': {
      // Only ownership is asked here: a watcher's look reads the state of a container that may be dying.
      const c = await containerOf(req.target, id);
      return { facts: c ? { status: c.status, restartCount: c.restartCount, startedAt: c.startedAt, streaming: cmdStreams(c.cmd) } : null };
    }
    case 'sql': {
      const statement = resolveStandbyStatement(req.statement, req.target);
      const b = await bound(req.database);
      let name: string;
      if (req.target === 'database') {
        if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
        name = id.container;
      } else name = await standbyContainer(req.database, b);
      const { code, out, stderr } = await collected(standbyPsqlArgs(name, req.database.username, statement), { timeoutMs: statement.timeoutMs, ...(statement.script ? { stdin: statement.text } : {}) });
      if (code !== 0) throw new HttpError(502, 'node_standby_statement_failed', `The statement ${statement.name} failed in ${name}: ${stderr.trim().slice(-300) || `exit ${code}`}`);
      return { out };
    }
    case 'measure': {
      const b = await bound(req.database);
      if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
      const argv = req.what === 'size' ? ['exec', id.container, 'du', '-sb', b.dataDir] : ['exec', id.container, 'df', '-PB1', b.mount];
      const { code, out, stderr } = await collected(argv, { timeoutMs: SHORT_MS });
      if (code !== 0) throw failed(`Could not measure the data directory in ${id.container}: ${stderr.trim().slice(-300) || `exit ${code}`}`);
      return { lines: out.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '') };
    }
    case 'replicationRule': {
      // The user is the script's one argument: it is checked before anything of the database's is touched.
      const argv = standbyReplicationArgs(req.database.container, req.database.username);
      const b = await bound(req.database);
      if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
      // The catalogue's script, in the primary's container: the line is appended once, and the server reads the file again.
      const { code, out, stderr } = await collected(argv, { timeoutMs: SHORT_MS });
      const answer = out.trim();
      if (code !== 0 || (answer !== 'added' && answer !== 'present')) throw failed(`The primary did not say whether it admits a replication connection: ${stderr.trim().slice(-300) || answer.slice(0, 120) || `exit ${code}`}`);
      return { rule: answer };
    }
    case 'rewind': {
      // The volume comes first: it is this database's own previous volume, never the one the database runs on.
      const database = { id: id.databaseId, slug: id.slug };
      if (req.volume === id.volume) throw refuse(`${req.volume} is the volume the database runs on; it cannot be brought back while it does`);
      if (!previousVolumeOf(await volumeLabels(req.volume), database)) throw refuse(`Volume ${req.volume} is not a volume of database #${id.databaseId}; nothing was done to it`);
      // Nothing may mount that volume: the script removes a stale postmaster.pid, which is safe only then. Docker is asked before anything of the database's is touched.
      const users = await docker(['ps', '-aq', '--filter', `volume=${req.volume}`]);
      if (users.code !== 0) throw failed(`Could not say whether a container mounts ${req.volume}: ${users.lines.join(' ').slice(-300)}`);
      if (users.lines.some((l) => l.trim() !== '')) throw refuse(`A container still mounts ${req.volume}: it cannot be brought back while one does`);
      // The helper's words are fixed here, as the prepare's are: checked before anything of the database's is touched.
      const rewindOf = (dataDir: string) => standbyRewindArgs(dataDir, req.database.container, req.database.username);
      const b = await bound(req.database);
      if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
      const network = b.container.networks[0];
      if (!network) throw failed(`Container ${id.container} is on no network; the rewind could not reach it`);
      // The password reaches the helper as a 0600 env file and never as argv; the file is gone whether or not the rewind runs.
      const dir = mkdtempSync(path.join(envRoot(), 'standby-rewind-'));
      try {
        const file = path.join(dir, 'rewind.env');
        writeFileSync(file, `${Object.entries(req.env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
        const argv = [
          'run', '--rm', '-i', ...STANDBY_REWIND_FLAGS, '--label', REWIND_HELPER_ROLE, '--user', 'postgres', '--network', network, '--env-file', file,
          '-v', `${req.volume}:${b.mount}`, '-v', `${req.database.archive}:${PITR_ARCHIVE_MOUNT}:ro`, '--entrypoint', 'sh', b.image, ...rewindOf(b.dataDir),
        ];
        onLine(`Rewinding ${req.volume} to the database as it is now …`);
        const child = spawnValidatedStream('docker', argv, { timeoutMs: REWIND_TIMEOUT_MS, stdin: 'ignore' });
        // The script says everything on stdout (engine/standbySpec.ts), and prints no secret: its connection takes the password from the env file.
        // What it says is the journal's, without pg_rewind's progress; its last words are what a failure says.
        const tail: string[] = [];
        child.stdout.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString('utf8').split('\n').map((l) => l.replace(/\r$/, '').slice(0, 500)).filter((l) => l.trim() !== '' && !/\(\d+%\)/.test(l))) {
            onLine(line);
            tail.push(line);
            if (tail.length > 12) tail.shift();
          }
        });
        const { code, stderr } = await child.exit;
        if (code !== 0) throw failed(`The rewind of ${req.volume} failed (exit ${code}): ${(tail.join(' | ') || stderr.trim()).slice(-400)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      return { rewound: true };
    }
    case 'command': {
      // Checked before anything of the database's is touched: the command is the catalogue's, for this target, with its argument.
      const command = resolveStandbyCommand(req.command, req.target, req.ms);
      const who = nodeReplicaStandbyIdentity.parse(req.database);
      const b = await boundReplica(who);
      let name: string;
      if (req.target === 'database') {
        if (!b.container) throw missing(`Container ${who.container} does not exist on this node`);
        name = who.container;
      } else name = await replicaContainer(who, b);
      // The password is the docker client's to pass on: it reads REDISCLI_AUTH from its own environment, so the value is on no command line. Measured on redis:8.8 (December 1, 2026).
      const { code, out, stderr } = await collected(standbyCliArgs(name, command), { timeoutMs: command.timeoutMs, env: req.env });
      if (code !== 0) throw failed(`The command ${command.name} did not run in ${name} (exit ${code}): ${stderr.trim().slice(-300) || out.trim().slice(-300)}`);
      return { out };
    }
    case 'prepare': {
      const b = await bound(req.database);
      const volume = standbyVolumeName(id.slug, req.standbyId);
      const labels = await volumeLabels(volume);
      if (!labels || !owned(labels, 'database', id) || labels['ninedeploy.database.standby'] !== String(req.standbyId)) throw refuse(`Volume ${volume} is not standby #${req.standbyId} of database #${id.databaseId}`);
      await prepareStandbyVolume({ name: standbyContainerName(id.slug), image: b.image, volume, archive: req.database.archive, mount: b.mount, dataDir: b.dataDir }, req.label, onLine);
      return { prepared: true };
    }
    case 'stop': {
      const name = req.target === 'database' ? id.container : standbyContainerName(id.slug);
      const c = await containerOf(req.target, id);
      if (!c) return { stopped: false };
      onLine(`Stopping ${name} (a clean stop; up to ${STOP_GRACE_SEC} s) …`);
      // The stop is asked for, not insisted on: a server that is already gone is removed just the same.
      await docker(['stop', '--time', String(STOP_GRACE_SEC), name], (STOP_GRACE_SEC + 60) * 1000);
      // The removal has to succeed: the volume must not run under two names at once.
      await mustDocker(['rm', '-f', '-v', name], `removing ${name}`);
      return { stopped: true };
    }
  }
}

async function run(params: Record<string, unknown>, onLine: (line: string) => void): Promise<number> {
  const req = nodeStandbyRequest.parse(params);
  try {
    const ask = () => operation(req, onLine);
    const result = req.action === 'prepare' || req.action === 'stop' || req.action === 'rewind' ? await withNodeDatabaseLifecycle(req.database.databaseId, ask) : await ask();
    onLine(`${NODE_STANDBY_REPLY}${JSON.stringify(result)}`);
    return 0;
  } catch (err) {
    const failure = err instanceof HttpError ? err : failed(((err instanceof Error ? err.message : String(err)) || 'The node could not complete the standby operation').slice(0, 500));
    onLine(`${NODE_STANDBY_REPLY}${JSON.stringify({ error: { status: failure.statusCode, code: failure.code, message: failure.message } })}`);
    return 1;
  }
}

export const databaseStandbyOps: AgentOpModule = {
  name: 'agentOps/databaseStandby.ts',
  caps: [NODE_STANDBY_CAPABILITY],
  ops: {
    'db.standby': { cap: NODE_STANDBY_CAPABILITY, sealedOnly: true, run },
  },
};
