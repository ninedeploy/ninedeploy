import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync, type Dirent } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { and, eq, isNull, isNotNull } from 'drizzle-orm';
import { accessGrants, buildConfigs, databaseAttachments, databases, domains, envVars, projects, servers, serviceVolumeAttachments, serviceProjects, services, settings, users, workspaces, type DB } from '@ninedeploy/db';
import {
  instanceSpec,
  instanceSpecVolume,
  scanForSecrets,
  type GitopsCheck,
  type GitopsConfig,
  type GitopsDriftItem,
  type InstanceSpec,
  type InstanceSpecBuild,
  type InstanceSpecDatabase,
  type InstanceSpecProject,
  type InstanceSpecService,
  type InstanceSpecVolume,
} from '@ninedeploy/schemas';
import { config } from '../config.js';
import { aliasFor } from './databaseAlias.js';
import { classifyCloneFailure, displayRepoUrl, redactGitOutput, repoAddress } from './cloneFailure.js';
import { decrypt } from './crypto.js';
import { checkoutCommit, type CloneCreds } from './git.js';
import { findSecretRefs } from './secretRefs.js';
import { getSettingJson, setSettingJson } from './settings.js';
import { slugify } from './slug.js';
import { resolveCloneCreds } from './sourceCreds.js';
import { conflict } from './errors.js';

/**
 * G5.3 instance-wide GitOps. One YAML file in a repository describes the
 * instance's projects, their services (identity and source), domains and
 * project grants — N14: their databases, and which service gets which
 * database's connection string. The panel reads it, compares it with the
 * instance and reports the drift; applying goes through the ordinary API (see
 * modules/instanceGitops.ts) and never deletes: what exists here and not in
 * the file is reported as `extra`, nothing more.
 *
 * No migration: the configuration and the last check are settings rows.
 */

const CONFIG_KEY = 'instance_gitops';
const CHECK_KEY = 'instance_gitops_check';
/** The file is configuration, not data. */
export const MAX_SPEC_BYTES = 256 * 1024;

interface GitopsState { revision: number; writing: Promise<void> }
const states = new WeakMap<DB, GitopsState>();
function stateFor(db: DB): GitopsState {
  let state = states.get(db);
  if (!state) { state = { revision: 0, writing: Promise.resolve() }; states.set(db, state); }
  return state;
}
function withGitopsSettings<T>(db: DB, operation: () => Promise<T>): Promise<T> {
  const state = stateFor(db);
  const result = state.writing.then(operation);
  state.writing = result.then(() => undefined, () => undefined);
  return result;
}

export const getGitopsConfig = (db: DB) => getSettingJson<GitopsConfig>(db, CONFIG_KEY, null);
/** null removes the row: settings.value is NOT NULL, so storing null failed (DELETE /v1/gitops answered 500). */
const setOrClear = async <T>(db: DB, key: string, value: T | null): Promise<void> => {
  if (value === null) await db.delete(settings).where(eq(settings.key, key));
  else await setSettingJson(db, key, value);
};
export const setGitopsConfig = (db: DB, cfg: GitopsConfig | null) => withGitopsSettings(db, () => {
  stateFor(db).revision++;
  return setOrClear(db, CONFIG_KEY, cfg);
});
export const getGitopsConfigSnapshot = (db: DB) => withGitopsSettings(db, async () => {
  const revision = stateFor(db).revision;
  return { revision, config: await getGitopsConfig(db) };
});
export const getLastCheck = (db: DB) => getSettingJson<GitopsCheck>(db, CHECK_KEY, null);
export const setLastCheck = (db: DB, check: GitopsCheck | null, revision?: number) => withGitopsSettings(db, async () => {
  if (revision !== undefined && stateFor(db).revision !== revision) return false;
  await setOrClear(db, CHECK_KEY, check);
  return true;
});

/** Parse and validate the file: size, no secrets, the schema, unique names. */
export function parseInstanceSpec(text: string): InstanceSpec {
  if (Buffer.byteLength(text, 'utf8') > MAX_SPEC_BYTES) throw new Error(`The instance file is larger than ${MAX_SPEC_BYTES / 1024} KiB`);
  const hits = scanForSecrets(text);
  if (hits.length) throw new Error(`The instance file contains what looks like a secret (${[...new Set(hits.map((h) => h.patternId))].join(', ')}); keep secrets in the panel`);
  let raw: unknown;
  try {
    raw = yaml.load(text, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    throw new Error(`The instance file is not valid YAML: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
  const parsed = instanceSpec.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`The instance file is invalid at ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'unknown error'}`);
  }
  const spec = parsed.data;
  const seen = new Set<string>();
  const once = (what: string, key: string) => {
    if (seen.has(`${what}:${key}`)) throw new Error(`The instance file names ${what} ${key} twice`);
    seen.add(`${what}:${key}`);
  };
  for (const p of spec.projects) {
    once('project', p.slug);
    for (const s of p.services) {
      once('service', s.slug);
      for (const d of s.domains) once('domain', d.toLowerCase());
      // N14: a database is attached to a service once (the panel's own unique key is the pair).
      const attached = new Set<string>();
      for (const a of s.databases ?? []) {
        if (attached.has(a.slug)) throw new Error(`The instance file attaches database ${a.slug} to service ${s.slug} twice`);
        attached.add(a.slug);
      }
      // N14: a volume once and a path once, as the panel's own unique keys are; never where the
      // service mounts its own data volume (the attach route refuses it).
      const mounted = new Set<string>();
      const paths = new Set<string>();
      for (const v of s.volumes ?? []) {
        const volume = v.create !== undefined ? `label ${v.create}` : `name ${v.name ?? ''}`;
        if (mounted.has(volume)) throw new Error(`The instance file mounts the volume with ${volume} on service ${s.slug} twice`);
        mounted.add(volume);
        if (paths.has(v.path)) throw new Error(`The instance file mounts two volumes at ${v.path} on service ${s.slug}`);
        paths.add(v.path);
        if (v.path === s.volumeMount) throw new Error(`The instance file mounts a volume at ${v.path} on service ${s.slug}, where the service mounts its own data volume`);
      }
      // N14: a variable is the file's only as one whole secret reference. The value is never said back:
      // what was written there may be a secret that belongs in the panel.
      for (const [name, value] of Object.entries(s.secrets ?? {})) {
        if (!isSecretReference(value)) throw new Error(`The instance file gives service ${s.slug} the variable ${name} a value that is not one secret reference: keep values in the panel and write the reference, as \${{vault:path#field}}`);
      }
    }
    // N14: a database's slug is unique across the instance, as the panel's is; and the panel derives
    // the slug from the name, so a name that would make another slug could never match its row.
    for (const d of p.databases ?? []) {
      once('database', d.slug);
      if (d.name !== undefined && slugify(d.name) !== d.slug) {
        throw new Error(`The instance file names database ${d.slug} "${d.name}", which the panel would create as ${slugify(d.name)}: a name must shorten to the slug, or be left out`);
      }
    }
    for (const g of p.grants) once(`a grant in ${p.slug} for`, g.email);
  }
  return spec;
}

export interface GitopsDeps {
  checkout: typeof checkoutCommit;
}
const defaultDeps: GitopsDeps = { checkout: checkoutCommit };

/** Bounds for the checkout, as for a repository inspection. Mutable so a test can shrink them. */
export const GITOPS_CHECKOUT_LIMITS = { timeoutMs: 120_000, maxBytes: 50 * 1024 * 1024, pollMs: 1_000 };

/** Bytes under `dir`, stopping as soon as `cap` is exceeded. Symlinks are not followed. */
function sizeExceeds(dir: string, cap: number): boolean {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    let entries: Dirent[];
    const current = stack.pop()!;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        try {
          total += lstatSync(full).size;
        } catch {
          /* vanished mid-walk */
        }
        if (total > cap) return true;
      }
    }
  }
  return false;
}

/** A clone failure as a message without credentials or git's raw output. */
function cloneError(err: unknown, cfg: GitopsConfig, creds: CloneCreds | undefined): Error {
  const failure = classifyCloneFailure(err, cfg.branch, creds, cfg.repoUrl);
  if (failure) return new Error(`Could not clone ${displayRepoUrl(cfg.repoUrl)} (${failure.reason}): ${failure.advice}`);
  const message = redactGitOutput(err instanceof Error ? err.message : String(err), creds).split('\n')[0]?.slice(0, 300);
  return new Error(`Could not clone ${displayRepoUrl(cfg.repoUrl)}: ${message}`);
}

// One read at a time: each in its own fresh directory, removed afterwards.
let readQueue: Promise<unknown> = Promise.resolve();

/** Check the repository out (shallow, bounded) into a fresh directory and read the file at its path. */
export function readSpecFromRepo(db: DB, cfg: GitopsConfig, deps: GitopsDeps = defaultDeps): Promise<{ spec: InstanceSpec; commit: string | null }> {
  const run = readQueue.then(() => readSpecOnce(db, cfg, deps));
  readQueue = run.catch(() => undefined);
  return run;
}

async function readSpecOnce(db: DB, cfg: GitopsConfig, deps: GitopsDeps): Promise<{ spec: InstanceSpec; commit: string | null }> {
  mkdirSync(config.paths.reposDir, { recursive: true });
  const creds = cfg.sourceId ? await resolveCloneCreds(db, { sourceId: cfg.sourceId, repoUrl: cfg.repoUrl }) : undefined;
  const parent = mkdtempSync(path.join(config.paths.reposDir, '_instance-gitops-'));
  const dir = path.join(parent, 'repo');
  const controller = new AbortController();
  const stop: { reason: 'timeout' | 'size' | null } = { reason: null };
  const timer = setTimeout(() => {
    stop.reason = 'timeout';
    controller.abort();
  }, GITOPS_CHECKOUT_LIMITS.timeoutMs);
  const watcher = setInterval(() => {
    if (sizeExceeds(dir, GITOPS_CHECKOUT_LIMITS.maxBytes)) {
      stop.reason = 'size';
      controller.abort();
    }
  }, GITOPS_CHECKOUT_LIMITS.pollMs);
  try {
    let commit: string;
    try {
      commit = await deps.checkout(cfg.repoUrl, cfg.branch, undefined, dir, () => undefined, creds, { shallow: true, signal: controller.signal });
      if (stop.reason === null && sizeExceeds(dir, GITOPS_CHECKOUT_LIMITS.maxBytes)) stop.reason = 'size';
      if (stop.reason) throw new Error('checkout limit');
    } catch (err) {
      if (stop.reason === 'timeout') throw new Error(`The checkout took longer than ${GITOPS_CHECKOUT_LIMITS.timeoutMs / 1000}s; keep the instance file in a small repository`);
      if (stop.reason === 'size') throw new Error(`The checkout is larger than ${GITOPS_CHECKOUT_LIMITS.maxBytes / (1024 * 1024)} MB; keep the instance file in a small repository`);
      throw cloneError(err, cfg, creds);
    }
    let real: string;
    try {
      real = realpathSync(path.resolve(dir, cfg.path));
    } catch {
      throw new Error(`${cfg.path} is not in the repository on ${cfg.branch}`);
    }
    // A symlink in the repository must not read a file of the panel host.
    if (!real.startsWith(realpathSync(dir) + path.sep)) throw new Error(`${cfg.path} points outside the repository`);
    // Size and type from the open handle, then at most the limit is read.
    const fd = openSync(real, 'r');
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`${cfg.path} is not a file`);
      if (st.size > MAX_SPEC_BYTES) throw new Error(`The instance file is larger than ${MAX_SPEC_BYTES / 1024} KiB`);
      const buf = Buffer.alloc(MAX_SPEC_BYTES + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > MAX_SPEC_BYTES) throw new Error(`The instance file is larger than ${MAX_SPEC_BYTES / 1024} KiB`);
      return { spec: parseInstanceSpec(buf.subarray(0, n).toString('utf8')), commit: commit || null };
    } finally {
      closeSync(fd);
    }
  } finally {
    clearTimeout(timer);
    clearInterval(watcher);
    rmSync(parent, { recursive: true, force: true });
  }
}

/** True when the whole value is one secret reference: all the file may carry of a variable. */
export const isSecretReference = (value: string): boolean => findSecretRefs(value)[0]?.raw === value;

type BuildKey = keyof InstanceSpecBuild;
type BuildValue = string | number | boolean | string[] | null;
const BUILD_KEYS: ReadonlyArray<BuildKey> = ['buildPack', 'baseDir', 'installCmd', 'buildCmd', 'startCmd', 'dockerfilePath', 'outputDir', 'staticSpa', 'buildTarget', 'buildArgs', 'preDeployCmd', 'postDeployCmd', 'preStopCmd', 'restartPolicy', 'stopGraceSeconds'];
/** What a service holds whose build was never set: the values the file leaves out. */
const BUILD_DEFAULTS: Record<BuildKey, BuildValue> = {
  buildPack: 'auto', baseDir: '/', installCmd: null, buildCmd: null, startCmd: null, dockerfilePath: null, outputDir: null, staticSpa: true,
  buildTarget: null, buildArgs: [], preDeployCmd: null, postDeployCmd: null, preStopCmd: null, restartPolicy: 'unless-stopped', stopGraceSeconds: 5,
};

/** What the instance holds for one build key: the row's value, or what an unset one means. */
export function buildValue(build: Partial<Record<BuildKey, unknown>> | undefined, key: BuildKey): BuildValue {
  const value = build?.[key];
  if (value === undefined || value === null || value === '') return BUILD_DEFAULTS[key];
  return value as BuildValue;
}
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(Array.isArray(a) ? [...a].sort() : a) === JSON.stringify(Array.isArray(b) ? [...b].sort() : b);

/** Which build keys the file names with another value than the instance holds, and what to write. */
export function changedBuild(desired: InstanceSpecBuild | undefined, have: InstanceSpecBuild | undefined): Array<{ key: BuildKey; desired: unknown; actual: BuildValue }> {
  const out: Array<{ key: BuildKey; desired: unknown; actual: BuildValue }> = [];
  for (const key of BUILD_KEYS) {
    const want = desired?.[key];
    if (want === undefined) continue; // not managed by the file
    const got = buildValue(have, key);
    // An empty one means the unset one, as the panel stores it.
    if (!sameValue(want === '' ? BUILD_DEFAULTS[key] : want, got)) out.push({ key, desired: want, actual: got });
  }
  return out;
}

/** A build as the file writes it: only what differs from a service that was never set, the build arguments sorted. */
export function exportBuild(build: Partial<Record<BuildKey, unknown>> | undefined): InstanceSpecBuild | undefined {
  const out: Record<string, unknown> = {};
  for (const key of BUILD_KEYS) {
    const value = buildValue(build, key);
    if (sameValue(value, BUILD_DEFAULTS[key])) continue;
    out[key] = Array.isArray(value) ? [...value].sort() : value;
  }
  return Object.keys(out).length ? (out as InstanceSpecBuild) : undefined;
}

/** A build after the given keys are written to it, as the file writes it. */
export function buildAfter(have: InstanceSpecBuild | undefined, written: Partial<Record<BuildKey, unknown>>): InstanceSpecBuild | undefined {
  const merged = {} as Record<BuildKey, unknown>;
  for (const key of BUILD_KEYS) merged[key] = buildValue(have, key);
  return exportBuild({ ...merged, ...written });
}

/** The name a volume of the file means: the service's own is `nd-svc-<slug>-<label>`. */
export const volumeNameOf = (slug: string, v: Pick<InstanceSpecVolume, 'create' | 'name'>): string => (v.create !== undefined ? `nd-svc-${slug}-${v.create}` : v.name!);
/** How the file names a volume on a service: its label, or its name. */
export const volumeLabelOf = (v: Pick<InstanceSpecVolume, 'create' | 'name'>): string => v.create ?? v.name!;

/** A volume as the file writes it: the service's own by its label, any other by its name. */
function volumeAsWritten(volumeName: string, slug: string, slugs: string[], path: string, readOnly: boolean): InstanceSpecVolume {
  // The longest service slug the name could belong to: `nd-svc-shop-api-uploads` is shop-api's, not shop's with the label `api-uploads`.
  const owner = slugs.filter((other) => volumeName.startsWith(`nd-svc-${other}-`)).sort((a, b) => b.length - a.length)[0];
  const rest = { path, ...(readOnly ? { readOnly: true } : {}) };
  const own = owner === slug ? { create: volumeName.slice(`nd-svc-${slug}-`.length), ...rest } : null;
  // One of its own with a name no label makes (`nd-svc-api-user_files`, from the volumes panel) is written by that name.
  return own && instanceSpecVolume.safeParse(own).success ? own : { name: volumeName, ...rest };
}

/** The live instance, with the ids applying needs. */
export interface LiveInstance {
  spec: InstanceSpec;
  projectIds: Map<string, { id: number; workspaceId: number | null }>;
  serviceIds: Map<string, number>;
  grantIds: Map<string, { id: number; workspaceId: number }>;
  workspaceIds: Map<string, number>;
  /**
   * N14: every database that is not a preview copy, by slug (unique across
   * the instance, so one that belongs to no project is found too), its
   * attachments by service and database slug, and the nodes' names.
   */
  databaseIds: Map<string, { id: number; projectId: number | null; engine: string }>;
  attachmentIds: Map<string, { id: number; alias: string }>;
  nodeNames: Map<number, string>;
  /** N14: a service's volume attachments, by service slug and volume name. */
  volumeIds: Map<string, { id: number }>;
}

export async function loadLive(db: DB): Promise<LiveInstance> {
  const [ws, projectRows, tags, serviceRows, domainRows, grantRows, databaseRows, attachmentRows, nodeRows, buildRows, volumeRows, envRows] = await Promise.all([
    db.select({ id: workspaces.id, slug: workspaces.slug }).from(workspaces),
    db.select().from(projects),
    db.select().from(serviceProjects),
    db.select().from(services),
    db.select({ serviceId: domains.serviceId, hostname: domains.hostname, path: domains.path }).from(domains),
    db
      .select({ id: accessGrants.id, workspaceId: accessGrants.workspaceId, projectId: accessGrants.projectId, role: accessGrants.role, email: users.email })
      .from(accessGrants)
      .innerJoin(users, eq(users.id, accessGrants.userId))
      .where(and(isNotNull(accessGrants.projectId), isNull(accessGrants.environmentId), isNull(accessGrants.suspendedAt))),
    // A preview's copy of a database (N13) is made and removed with its preview: not the file's.
    db
      .select({
        id: databases.id,
        projectId: databases.projectId,
        slug: databases.slug,
        name: databases.name,
        engine: databases.engine,
        version: databases.version,
        extensions: databases.extensions,
        serverId: databases.serverId,
      })
      .from(databases)
      .where(and(isNull(databases.previewCopyOf), isNull(databases.previewServiceId))),
    db.select({ id: databaseAttachments.id, serviceId: databaseAttachments.serviceId, databaseId: databaseAttachments.databaseId, alias: databaseAttachments.envAlias }).from(databaseAttachments),
    db.select({ id: servers.id, name: servers.name }).from(servers),
    // N14: every service's build settings, the volumes mounted into services (a service's own data volume is its
    // `volumeMount`), and its variables. Only a variable that is one whole secret reference is the file's.
    db.select().from(buildConfigs),
    db.select({ id: serviceVolumeAttachments.id, serviceId: serviceVolumeAttachments.serviceId, volumeName: serviceVolumeAttachments.volumeName, containerPath: serviceVolumeAttachments.containerPath, readOnly: serviceVolumeAttachments.readOnly }).from(serviceVolumeAttachments),
    db.select({ serviceId: envVars.serviceId, key: envVars.key, valueEncrypted: envVars.valueEncrypted }).from(envVars).where(eq(envVars.scope, 'service')),
  ]);
  const wsSlug = new Map(ws.map((w) => [w.id, w.slug]));
  const svcById = new Map(serviceRows.map((s) => [s.id, s]));
  const nodeNames = new Map(nodeRows.map((n) => [n.id, n.name]));
  const dbSlug = new Map(databaseRows.map((d) => [d.id, d.slug]));
  const live: LiveInstance = {
    spec: { version: '1', projects: [] },
    projectIds: new Map(),
    serviceIds: new Map(serviceRows.map((s) => [s.slug, s.id])),
    grantIds: new Map(),
    workspaceIds: new Map(ws.map((w) => [w.slug, w.id])),
    databaseIds: new Map(databaseRows.map((d) => [d.slug, { id: d.id, projectId: d.projectId, engine: d.engine }])),
    attachmentIds: new Map(
      attachmentRows
        .filter((a) => svcById.has(a.serviceId) && dbSlug.has(a.databaseId))
        .map((a) => [`${svcById.get(a.serviceId)!.slug}/${dbSlug.get(a.databaseId)!}`, { id: a.id, alias: a.alias }]),
    ),
    nodeNames,
    volumeIds: new Map(),
  };
  // N14: build settings by service, and each service's variables that are one whole secret reference.
  // Another variable is read here and written nowhere: its value stays in the panel.
  const buildByService = new Map(buildRows.map((b) => [b.serviceId, b]));
  const secretsByService = new Map<number, Array<[string, string]>>();
  for (const e of envRows) {
    // A variable of no service (project scope) is not a service's own.
    if (e.serviceId === null || !svcById.has(e.serviceId)) continue;
    let value: string;
    try {
      value = decrypt(e.valueEncrypted);
    } catch {
      continue; // a value the panel cannot read today is not the file's
    }
    if (!isSecretReference(value)) continue;
    secretsByService.set(e.serviceId!, [...(secretsByService.get(e.serviceId!) ?? []), [e.key, value]]);
  }
  const slugs = serviceRows.map((s) => s.slug);
  for (const p of [...projectRows].sort((a, b) => a.slug.localeCompare(b.slug))) {
    live.projectIds.set(p.slug, { id: p.id, workspaceId: p.workspaceId ?? null });
    const svcs: InstanceSpecService[] = tags
      .filter((t) => t.projectId === p.id)
      .map((t) => svcById.get(t.serviceId))
      // A preview is made and removed with its pull request: not the file's, like its database copies.
      .filter((s): s is NonNullable<typeof s> => !!s && !s.isEphemeralPreview && (s.type === 'docker' || s.type === 'compose'))
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((s) => {
        const attached = attachmentRows
          .filter((a) => a.serviceId === s.id && dbSlug.has(a.databaseId))
          .map((a) => ({ slug: dbSlug.get(a.databaseId)!, alias: a.alias }))
          .sort((a, b) => a.slug.localeCompare(b.slug));
        const build = exportBuild(buildByService.get(s.id));
        const secretRows = (secretsByService.get(s.id) ?? []).sort((a, b) => a[0].localeCompare(b[0]));
        const mounted = volumeRows
          .filter((a) => a.serviceId === s.id)
          .sort((a, b) => a.volumeName.localeCompare(b.volumeName))
          .map((a) => {
            live.volumeIds.set(`${s.slug}/${a.volumeName}`, { id: a.id });
            return volumeAsWritten(a.volumeName, s.slug, slugs, a.containerPath, a.readOnly);
          });
        return {
          slug: s.slug,
          name: s.name,
          type: s.type as 'docker' | 'compose',
          ...(s.image ? { image: s.image } : {}),
          ...(s.repoUrl ? { repoUrl: repoAddress(s.repoUrl) } : {}),
          ...(s.repoUrl && s.branch ? { branch: s.branch } : {}),
          ...(s.port ? { port: s.port } : {}),
          ...(s.volumeMount ? { volumeMount: s.volumeMount } : {}),
          ...(build ? { build } : {}),
          ...(secretRows.length ? { secrets: Object.fromEntries(secretRows) } : {}),
          ...(mounted.length ? { volumes: mounted } : {}),
          domains: domainRows.filter((d) => d.serviceId === s.id && d.path === '/').map((d) => d.hostname).sort(),
          ...(attached.length ? { databases: attached } : {}),
        };
      });
    const dbs = databaseRows
      .filter((d) => d.projectId === p.id)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((d) => ({
        slug: d.slug,
        // The name only when it says more than the slug and still shortens to it (the panel derives the slug from the name):
        // it is what a database is created with, never what renames it.
        ...(d.name !== d.slug && slugify(d.name) === d.slug ? { name: d.name } : {}),
        engine: d.engine,
        ...(d.version ? { version: d.version } : {}),
        ...(d.serverId != null ? { node: nodeNames.get(d.serverId) ?? `node #${d.serverId}` } : {}),
        extensions: [...d.extensions].sort(),
      }));
    const grants = grantRows
      .filter((g) => g.projectId === p.id)
      .map((g) => {
        live.grantIds.set(`${p.slug}/${g.email.toLowerCase()}`, { id: g.id, workspaceId: g.workspaceId });
        return { email: g.email.toLowerCase(), role: g.role };
      })
      .sort((a, b) => a.email.localeCompare(b.email));
    const workspace = p.workspaceId != null ? wsSlug.get(p.workspaceId) : undefined;
    live.spec.projects.push({
      slug: p.slug,
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      ...(workspace ? { workspace } : {}),
      ...(dbs.length ? { databases: dbs } : {}),
      services: svcs,
      grants,
    });
  }
  return live;
}

/** The live instance as the file, to commit (the write-back of UI edits). A service in several projects is written in the first: the file names a service once. */
export function renderInstanceSpec(spec: InstanceSpec): string {
  const written = new Set<string>();
  const once = (s: InstanceSpecService) => !written.has(s.slug) && !!written.add(s.slug);
  const file = { ...spec, projects: spec.projects.map((p) => ({ ...p, services: p.services.filter(once) })) };
  return `# NineDeploy instance file (G5.3). Secrets stay in the panel.\n${yaml.dump(file, { noRefs: true, lineWidth: 120, sortKeys: false })}`;
}

const SERVICE_FIELDS = ['name', 'type', 'image', 'repoUrl', 'branch', 'port', 'volumeMount'] as const;
/** The service fields a step patches (the name is said as the file says it, not as the route is asked). */
export const SERVICE_PATCH_FIELDS = ['name', 'type', 'image', 'repoUrl', 'branch', 'port', 'volumeMount'] as const;
/** A service's secret references, by name. */
const secretNames = (s: InstanceSpecService): string[] => Object.keys(s.secrets ?? {}).sort((a, b) => a.localeCompare(b));
/** What is compared on a database. `name` is not among them: it is what a database is created with, never what renames it. */
const DATABASE_FIELDS = ['engine', 'version', 'node'] as const;

/** A value of the file as the instance would hold it, to compare and to say: an empty one is none, and a repository URL is its address (a credential in it is the panel's). */
export const fileValue = (field: PropertyKey, value: unknown): unknown => (value === '' ? null : field === 'repoUrl' && typeof value === 'string' ? repoAddress(value) : value);

function changedFields<T extends object>(desired: T, actual: T, fields: ReadonlyArray<keyof T>) {
  const out: Array<{ field: string; desired: unknown; actual: unknown }> = [];
  for (const f of fields) {
    if (desired[f] === undefined) continue; // not managed by the file
    const want = fileValue(f, desired[f]);
    const have = actual[f] ?? null;
    if (want !== have) out.push({ field: String(f), desired: want, actual: have });
  }
  return out;
}

/** The engine a database slug means: the instance's first (a database that exists keeps its engine whatever the file says), else the file's; null when it is in neither. */
function engineOf(slug: string, desired: InstanceSpec, live: InstanceSpec): string | null {
  for (const p of live.projects) if (p.databases?.some((d) => d.slug === slug)) return p.databases!.find((d) => d.slug === slug)!.engine;
  for (const p of desired.projects) if (p.databases?.some((d) => d.slug === slug)) return p.databases!.find((d) => d.slug === slug)!.engine;
  return null;
}

/** What differs between the file and the instance. */
export function computeDrift(desired: InstanceSpec, live: InstanceSpec): GitopsDriftItem[] {
  const drift: GitopsDriftItem[] = [];
  const liveProjects = new Map(live.projects.map((p) => [p.slug, p]));
  const desiredSlugs = new Set(desired.projects.map((p) => p.slug));
  // The services the file names in a project they are in: extra in no other project of theirs.
  const placed = new Set(desired.projects.flatMap((p) => p.services.map((s) => s.slug).filter((slug) => liveProjects.get(p.slug)?.services.some((s) => s.slug === slug))));

  for (const want of desired.projects) {
    const have = liveProjects.get(want.slug);
    if (!have) {
      drift.push({ kind: 'project', key: want.slug, change: 'missing' });
    } else {
      const fields = changedFields<InstanceSpecProject>(want, have, ['name', 'description', 'workspace']);
      if (fields.length) drift.push({ kind: 'project', key: want.slug, change: 'changed', fields });
    }
    const haveServices = new Map((have?.services ?? []).map((s) => [s.slug, s]));
    for (const s of want.services) {
      const key = `${want.slug}/${s.slug}`;
      const hs = haveServices.get(s.slug);
      if (!hs) {
        drift.push({ kind: 'service', key, change: 'missing' });
        for (const d of s.domains) drift.push({ kind: 'domain', key: `${key}/${d.toLowerCase()}`, change: 'missing' });
        for (const a of s.databases ?? []) drift.push({ kind: 'attachment', key: `${key}/${a.slug}`, change: 'missing' });
        for (const v of s.volumes ?? []) drift.push({ kind: 'volume', key: `${key}/${volumeLabelOf(v)}`, change: 'missing' });
        for (const name of secretNames(s)) drift.push({ kind: 'secret', key: `${key}/${name}`, change: 'missing' });
        continue;
      }
      const fields = changedFields<InstanceSpecService>(s, hs, SERVICE_FIELDS);
      // N14: the build keys the file names, each as `build.<key>`.
      fields.push(...changedBuild(s.build, hs.build).map((c) => ({ field: `build.${c.key}`, desired: c.desired, actual: c.actual })));
      if (fields.length) drift.push({ kind: 'service', key, change: 'changed', fields });
      const wantHosts = new Set(s.domains.map((d) => d.toLowerCase()));
      const got = new Set(hs.domains.map((d) => d.toLowerCase()));
      for (const d of wantHosts) if (!got.has(d)) drift.push({ kind: 'domain', key: `${key}/${d}`, change: 'missing' });
      for (const d of got) if (!wantHosts.has(d)) drift.push({ kind: 'domain', key: `${key}/${d}`, change: 'extra' });
      // N14: attachments. An alias left out means the engine's own.
      const gotAttached = new Map((hs.databases ?? []).map((a) => [a.slug, a.alias]));
      const wantAttached = new Set<string>();
      for (const a of s.databases ?? []) {
        wantAttached.add(a.slug);
        const engine = engineOf(a.slug, desired, live);
        const alias = a.alias ?? (engine ? aliasFor(engine) : undefined);
        const has = gotAttached.get(a.slug);
        if (has === undefined) drift.push({ kind: 'attachment', key: `${key}/${a.slug}`, change: 'missing' });
        else if (alias !== undefined && has !== alias) drift.push({ kind: 'attachment', key: `${key}/${a.slug}`, change: 'changed', fields: [{ field: 'alias', desired: alias, actual: has }] });
      }
      for (const slug of gotAttached.keys()) if (!wantAttached.has(slug)) drift.push({ kind: 'attachment', key: `${key}/${slug}`, change: 'extra' });
      // N14: secret references. Only a variable that is one whole reference is the file's, here or in the instance.
      const gotSecrets = hs.secrets ?? {};
      for (const name of secretNames(s)) {
        if (!(name in gotSecrets)) drift.push({ kind: 'secret', key: `${key}/${name}`, change: 'missing' });
        else if (gotSecrets[name] !== s.secrets![name]) {
          // The reference the instance holds is not said back: it is read where a variable is read, not here.
          drift.push({ kind: 'secret', key: `${key}/${name}`, change: 'changed', fields: [{ field: 'reference', desired: s.secrets![name], actual: 'another reference' }] });
        }
      }
      for (const name of Object.keys(gotSecrets).sort()) if (!(name in (s.secrets ?? {}))) drift.push({ kind: 'secret', key: `${key}/${name}`, change: 'extra' });
      // N14: volumes, by the name they mean (the service's own is `nd-svc-<slug>-<label>`).
      const gotVolumes = new Map((hs.volumes ?? []).map((v) => [volumeNameOf(s.slug, v), v]));
      const wanted = new Set<string>();
      for (const v of s.volumes ?? []) {
        const name = volumeNameOf(s.slug, v);
        wanted.add(name);
        const has = gotVolumes.get(name);
        if (!has) {
          drift.push({ kind: 'volume', key: `${key}/${volumeLabelOf(v)}`, change: 'missing' });
          continue;
        }
        const moved: Array<{ field: string; desired: unknown; actual: unknown }> = [];
        if (has.path !== v.path) moved.push({ field: 'path', desired: v.path, actual: has.path });
        if ((v.readOnly ?? false) !== (has.readOnly ?? false)) moved.push({ field: 'readOnly', desired: v.readOnly ?? false, actual: has.readOnly ?? false });
        if (moved.length) drift.push({ kind: 'volume', key: `${key}/${volumeLabelOf(v)}`, change: 'changed', fields: moved });
      }
      for (const [name, v] of gotVolumes) if (!wanted.has(name)) drift.push({ kind: 'volume', key: `${key}/${volumeLabelOf(v)}`, change: 'extra' });
    }
    for (const hs of have?.services ?? []) {
      if (!placed.has(hs.slug)) drift.push({ kind: 'service', key: `${want.slug}/${hs.slug}`, change: 'extra' });
    }
    // N14: the project's databases. Everything compared is set when a database is made.
    const haveDbs = new Map((have?.databases ?? []).map((d) => [d.slug, d]));
    const wantDbSlugs = new Set<string>();
    for (const d of want.databases ?? []) {
      wantDbSlugs.add(d.slug);
      const key = `${want.slug}/${d.slug}`;
      const hd = haveDbs.get(d.slug);
      if (!hd) {
        drift.push({ kind: 'database', key, change: 'missing' });
        continue;
      }
      const fields = changedFields<InstanceSpecDatabase>(d, hd, DATABASE_FIELDS);
      if (d.extensions.length && [...d.extensions].sort().join(',') !== [...hd.extensions].sort().join(',')) {
        fields.push({ field: 'extensions', desired: [...d.extensions].sort(), actual: [...hd.extensions].sort() });
      }
      if (fields.length) drift.push({ kind: 'database', key, change: 'changed', fields });
    }
    for (const hd of have?.databases ?? []) if (!wantDbSlugs.has(hd.slug)) drift.push({ kind: 'database', key: `${want.slug}/${hd.slug}`, change: 'extra' });
    const haveGrants = new Map((have?.grants ?? []).map((g) => [g.email, g]));
    for (const g of want.grants) {
      const hg = haveGrants.get(g.email);
      const key = `${want.slug}/${g.email}`;
      if (!hg) drift.push({ kind: 'grant', key, change: 'missing' });
      else if (hg.role !== g.role) drift.push({ kind: 'grant', key, change: 'changed', fields: [{ field: 'role', desired: g.role, actual: hg.role }] });
    }
    for (const hg of have?.grants ?? []) {
      if (!want.grants.some((g) => g.email === hg.email)) drift.push({ kind: 'grant', key: `${want.slug}/${hg.email}`, change: 'extra' });
    }
  }
  for (const p of live.projects) if (!desiredSlugs.has(p.slug)) drift.push({ kind: 'project', key: p.slug, change: 'extra' });
  return drift;
}

/** A stable fingerprint of the drift, so an unchanged drift alerts once. */
export const driftFingerprint = (drift: GitopsDriftItem[]) => JSON.stringify(drift.map((d) => `${d.change}:${d.kind}:${d.key}`).sort());

let running: Promise<{ check: GitopsCheck; previous: GitopsCheck | null }> | null = null;

/** Read the file, compare, store the result. One check at a time (one checkout directory). */
export function runGitopsCheck(db: DB, deps: GitopsDeps = defaultDeps): Promise<{ check: GitopsCheck; previous: GitopsCheck | null }> {
  running ??= (async () => {
    const previous = await getLastCheck(db);
    const { config: cfg, revision } = await getGitopsConfigSnapshot(db);
    if (!cfg) throw new Error('Instance GitOps is not configured');
    let check: GitopsCheck;
    try {
      const { spec, commit } = await readSpecFromRepo(db, cfg, deps);
      check = { at: new Date().toISOString(), commit, error: null, drift: computeDrift(spec, (await loadLive(db)).spec) };
    } catch (err) {
      check = { at: new Date().toISOString(), commit: null, error: err instanceof Error ? err.message : String(err), drift: [] };
    }
    if (!(await setLastCheck(db, check, revision))) throw conflict('Instance GitOps configuration changed during the check; run it again');
    return { check, previous };
  })().finally(() => {
    running = null;
  });
  return running;
}
