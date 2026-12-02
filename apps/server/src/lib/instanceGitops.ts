import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync, type Dirent } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { and, eq, isNull, isNotNull } from 'drizzle-orm';
import { accessGrants, databaseAttachments, databases, domains, projects, servers, serviceProjects, services, settings, users, workspaces, type DB } from '@ninedeploy/db';
import {
  instanceSpec,
  scanForSecrets,
  type GitopsCheck,
  type GitopsConfig,
  type GitopsDriftItem,
  type InstanceSpec,
  type InstanceSpecDatabase,
  type InstanceSpecProject,
  type InstanceSpecService,
} from '@ninedeploy/schemas';
import { config } from '../config.js';
import { aliasFor } from './databaseAlias.js';
import { classifyCloneFailure, displayRepoUrl, redactGitOutput } from './cloneFailure.js';
import { checkoutCommit, type CloneCreds } from './git.js';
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
}

export async function loadLive(db: DB): Promise<LiveInstance> {
  const [ws, projectRows, tags, serviceRows, domainRows, grantRows, databaseRows, attachmentRows, nodeRows] = await Promise.all([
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
  ]);
  const wsSlug = new Map(ws.map((w) => [w.id, w.slug]));
  const svcById = new Map(serviceRows.map((s) => [s.id, s]));
  const nodeNames = new Map(nodeRows.map((n) => [n.id, n.name]));
  const live: LiveInstance = {
    spec: { version: '1', projects: [] },
    projectIds: new Map(),
    serviceIds: new Map(serviceRows.map((s) => [s.slug, s.id])),
    grantIds: new Map(),
    workspaceIds: new Map(ws.map((w) => [w.slug, w.id])),
    databaseIds: new Map(databaseRows.map((d) => [d.slug, { id: d.id, projectId: d.projectId, engine: d.engine }])),
    attachmentIds: new Map(
      attachmentRows
        .filter((a) => svcById.has(a.serviceId) && databaseRows.some((d) => d.id === a.databaseId))
        .map((a) => [`${svcById.get(a.serviceId)!.slug}/${databaseRows.find((d) => d.id === a.databaseId)!.slug}`, { id: a.id, alias: a.alias }]),
    ),
    nodeNames,
  };
  for (const p of [...projectRows].sort((a, b) => a.slug.localeCompare(b.slug))) {
    live.projectIds.set(p.slug, { id: p.id, workspaceId: p.workspaceId ?? null });
    const svcs: InstanceSpecService[] = tags
      .filter((t) => t.projectId === p.id)
      .map((t) => svcById.get(t.serviceId))
      .filter((s): s is NonNullable<typeof s> => !!s && (s.type === 'docker' || s.type === 'compose'))
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((s) => {
        const attached = attachmentRows
          .filter((a) => a.serviceId === s.id)
          .map((a) => ({ slug: databaseRows.find((d) => d.id === a.databaseId)!.slug, alias: a.alias }))
          .sort((a, b) => a.slug.localeCompare(b.slug));
        return {
          slug: s.slug,
          name: s.name,
          type: s.type as 'docker' | 'compose',
          ...(s.image ? { image: s.image } : {}),
          ...(s.repoUrl ? { repoUrl: s.repoUrl } : {}),
          ...(s.repoUrl && s.branch ? { branch: s.branch } : {}),
          ...(s.port ? { port: s.port } : {}),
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

/** The live instance as the file, to commit (the write-back of UI edits). */
export function renderInstanceSpec(spec: InstanceSpec): string {
  return `# NineDeploy instance file (G5.3). Secrets stay in the panel.\n${yaml.dump(spec, { noRefs: true, lineWidth: 120, sortKeys: false })}`;
}

const SERVICE_FIELDS = ['name', 'type', 'image', 'repoUrl', 'branch', 'port'] as const;
/** What is compared on a database. `name` is not among them: it is what a database is created with, never what renames it. */
const DATABASE_FIELDS = ['engine', 'version', 'node'] as const;

function changedFields<T extends object>(desired: T, actual: T, fields: ReadonlyArray<keyof T>) {
  const out: Array<{ field: string; desired: unknown; actual: unknown }> = [];
  for (const f of fields) {
    const want = desired[f];
    if (want === undefined) continue; // not managed by the file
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
  const liveServiceSlugs = new Map<string, InstanceSpecService>();
  for (const p of live.projects) for (const s of p.services) liveServiceSlugs.set(s.slug, s);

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
        continue;
      }
      const fields = changedFields<InstanceSpecService>(s, hs, SERVICE_FIELDS);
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
    }
    for (const hs of have?.services ?? []) {
      if (!want.services.some((s) => s.slug === hs.slug)) drift.push({ kind: 'service', key: `${want.slug}/${hs.slug}`, change: 'extra' });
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
