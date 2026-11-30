import type { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import { withNodeDatabaseLifecycle } from '../lib/nodeDatabaseLifecycle.js';
import { spawnValidated, spawnValidatedStream } from '../lib/spawnValidated.js';
import { NODE_STANDBY_CAPABILITY, NODE_STANDBY_REPLY, nodeStandbyRequest, resolveStandbyStatement, standbyPsqlArgs, standbyReplicationArgs, type NodeStandbyIdentity, type StandbyTarget } from '../lib/databaseStandbyNames.js';
import { ENGINES, resolveDataDir, resolveVolumePath } from '../engine/database.js';
import { PITR_ARCHIVE_MOUNT, pitrServerArgs } from '../engine/pitrArchive.js';
import { cmdStreams, prepareStandbyVolume, standbyContainerName, standbyCmdAsExpected, standbyVolumeName } from '../engine/standbySpec.js';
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
 *  - `replicationRule`: the line in the primary's `pg_hba.conf` that admits
 *              its standby's replication connection (the catalogue's own
 *              script: a request never carries a shell command either);
 *  - `stop`:   the database's container, or its standby's; the volumes stay.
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
 * agent updated under a running standby does not refuse it).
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

/** A standby replays an archive and runs a database: the node owner's switches for both apply. */
function enabled(): void {
  if (switchedOff(process.env['NINEDEPLOY_AGENT_DATABASES']) || switchedOff(process.env['NINEDEPLOY_AGENT_PITR'])) {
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
async function collected(argv: string[], opts: { timeoutMs: number; stdin?: string }): Promise<{ code: number; out: string; stderr: string }> {
  const child = spawnValidatedStream('docker', argv, { timeoutMs: opts.timeoutMs, stdin: opts.stdin === undefined ? 'ignore' : 'pipe' });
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
    }>
  )[0];
  if (!c?.State) throw new Error(`Could not read the state of container ${name}`);
  return {
    status: c.State.Status, restartCount: c.RestartCount, startedAt: c.State.StartedAt, image: c.Config.Image, cmd: c.Config.Cmd ?? [], labels: c.Config.Labels ?? {},
    mounts: (c.Mounts ?? []).map((m) => ({ name: m.Name ?? '', destination: m.Destination ?? '', rw: m.RW === true })),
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
const owned = (labels: Labels | null | undefined, managed: string, id: NodeStandbyIdentity): labels is Labels =>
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

/** The container of `target`, when there is one: this database's own, or nothing is done to it. */
async function containerOf(target: StandbyTarget, id: NodeStandbyIdentity): Promise<Inspected | null> {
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
  if (c.image !== b.image || !mounts(c, standbyVolumeName(id.slug, Number(c.labels['ninedeploy.database.standby'])), b.mount)) throw refuse('The standby container identity, image or data mount changed');
  // The command the product starts a standby with: on the archive alone, or streaming from this database's container as its user.
  if (!mounts(c, id.archive, PITR_ARCHIVE_MOUNT) || !standbyCmdAsExpected(c.cmd, id.container, id.username)) throw refuse('The standby container is not running with the expected configuration');
  return name;
}

async function operation(req: z.infer<typeof nodeStandbyRequest>, onLine: (line: string) => void): Promise<Record<string, unknown>> {
  enabled();
  const id = req.database;
  switch (req.action) {
    case 'facts': {
      // Only ownership is asked here: a watcher's look reads the state of a container that may be dying.
      const c = await containerOf(req.target, id);
      return { facts: c ? { status: c.status, restartCount: c.restartCount, startedAt: c.startedAt, streaming: cmdStreams(c.cmd) } : null };
    }
    case 'sql': {
      const statement = resolveStandbyStatement(req.statement, req.target);
      const b = await bound(id);
      let name: string;
      if (req.target === 'database') {
        if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
        name = id.container;
      } else name = await standbyContainer(id, b);
      const { code, out, stderr } = await collected(standbyPsqlArgs(name, id.username, statement), { timeoutMs: statement.timeoutMs, ...(statement.script ? { stdin: statement.text } : {}) });
      if (code !== 0) throw new HttpError(502, 'node_standby_statement_failed', `The statement ${statement.name} failed in ${name}: ${stderr.trim().slice(-300) || `exit ${code}`}`);
      return { out };
    }
    case 'measure': {
      const b = await bound(id);
      if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
      const argv = req.what === 'size' ? ['exec', id.container, 'du', '-sb', b.dataDir] : ['exec', id.container, 'df', '-PB1', b.mount];
      const { code, out, stderr } = await collected(argv, { timeoutMs: SHORT_MS });
      if (code !== 0) throw failed(`Could not measure the data directory in ${id.container}: ${stderr.trim().slice(-300) || `exit ${code}`}`);
      return { lines: out.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '') };
    }
    case 'replicationRule': {
      // The user is the script's one argument: it is checked before anything of the database's is touched.
      const argv = standbyReplicationArgs(id.container, id.username);
      const b = await bound(id);
      if (!b.container) throw missing(`Container ${id.container} does not exist on this node`);
      // The catalogue's script, in the primary's container: the line is appended once, and the server reads the file again.
      const { code, out, stderr } = await collected(argv, { timeoutMs: SHORT_MS });
      const answer = out.trim();
      if (code !== 0 || (answer !== 'added' && answer !== 'present')) throw failed(`The primary did not say whether it admits a replication connection: ${stderr.trim().slice(-300) || answer.slice(0, 120) || `exit ${code}`}`);
      return { rule: answer };
    }
    case 'prepare': {
      const b = await bound(id);
      const volume = standbyVolumeName(id.slug, req.standbyId);
      const labels = await volumeLabels(volume);
      if (!labels || !owned(labels, 'database', id) || labels['ninedeploy.database.standby'] !== String(req.standbyId)) throw refuse(`Volume ${volume} is not standby #${req.standbyId} of database #${id.databaseId}`);
      await prepareStandbyVolume({ name: standbyContainerName(id.slug), image: b.image, volume, archive: id.archive, mount: b.mount, dataDir: b.dataDir }, req.label, onLine);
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
    const result = req.action === 'prepare' || req.action === 'stop' ? await withNodeDatabaseLifecycle(req.database.databaseId, ask) : await ask();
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
