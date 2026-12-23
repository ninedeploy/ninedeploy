import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ComposePreviewRelease } from '@ninedeploy/schemas';

/** Resolved Compose models contain secrets. Persist only through releaseRecords. */
export interface ComposeRelease {
  version: 1;
  serviceId: number;
  slug: string;
  composeService: string;
  runtimeId: string;
  port: number | null;
  healthPath: string;
  model: Record<string, unknown>;
  /** The files the services read through `secrets` and `configs`, as they were at the deploy, by `<kind>/<name>`. */
  files?: Record<string, ComposeReleaseFile>;
  /**
   * The repository digests of the images the stack pulled from a registry, by the local image ID the model names
   * (`<repository>@sha256:<digest>`). An image a service built, or kept without a pull, has no entry: it restores
   * on its own host only.
   */
  images?: Record<string, string[]>;
}

/** A file a stack reads through `secrets` or `configs`, carried so that a restore needs nothing else of the host. */
export interface ComposeReleaseFile {
  /** Where the deploy read it, as the model names it: kept for the record, read by nothing. */
  path: string;
  sha256: string;
  /** The bytes in base64: a secret may be binary. */
  content: string;
  /** Its owner and mode at the deploy, as the container saw them: a restore gives the file the same. */
  mode: number;
  uid: number;
  gid: number;
}

export const MAX_COMPOSE_RELEASE_BYTES = 1024 * 1024;
/** One carried file: a certificate, a key or a configuration file is small; a data file is not carried. */
export const MAX_COMPOSE_RELEASE_FILE_BYTES = 64 * 1024;
export const MAX_COMPOSE_RELEASE_FILES = 64;
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const NAME = '[a-z0-9]+(?:[._-][a-z0-9]+)*';
/**
 * A registry's host as Docker's grammar tells it from a repository's first path component: a domain or `localhost`,
 * with a port or without; another name only with one, and before a slash.
 */
const HOST = `(?:${NAME}\\.${NAME}|localhost)(?::[0-9]+)?|${NAME}:[0-9]+`;
/**
 * A repository digest as the daemon reports it in `RepoDigests`: `[host/]path@sha256:<digest>`, with no tag and
 * no login. A port belongs to a host: `nginx:1@…` is a tag.
 */
export const REPO_DIGEST = new RegExp(`^(?:(?:${HOST})/)?${NAME}(?:/${NAME})*@sha256:[a-f0-9]{64}$`);
/** Digests carried for one image: the first that pulls restores it. */
export const MAX_COMPOSE_RELEASE_IMAGE_DIGESTS = 8;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Compose's own "declared": a mapping or a list with something in it. */
const declared = (v: unknown): boolean => !!v && typeof v === 'object' && Object.keys(v as object).length > 0;
const FILE_KINDS = ['secrets', 'configs'] as const;
type FileKind = (typeof FILE_KINDS)[number];
const singular = (kind: FileKind): string => (kind === 'secrets' ? 'secret' : 'config');
/** The names Compose takes for a secret or a config, any of them: what the capture writes is what is read back. */
const FILE_KEY = /^(secrets|configs)\/[A-Za-z0-9._-]+$/;
const isFileKey = (key: string): boolean => FILE_KEY.test(key);
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
/** A size as a refusal says it: one decimal, so that a file just over a limit is not called by the limit's name. */
const describeSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

/** What keeps a Compose model from being a restorable release. Names a service and a field, never a value. */
export interface ComposeReleaseBlocker {
  /** The service it is in; null for the model as a whole. */
  service: string | null;
  /** The field of the service, or of the model. */
  field: string;
  message: string;
}

/** A model the capture refuses. The message is the first reason; all of them are listed. */
export class ComposeReleaseRefused extends Error {
  readonly blockers: ComposeReleaseBlocker[];
  constructor(blockers: ComposeReleaseBlocker[]) {
    super(blockers[0]!.message);
    this.blockers = blockers;
  }
}

/** "Declared" on a service, or at the top of the model. */
const declaration = (service: string | null, field: string): ComposeReleaseBlocker => ({
  service,
  field,
  message:
    service === null
      ? `The model declares top-level ${field}: a recorded release is one self-contained model`
      : `Service ${service} declares ${field}: a recorded release is one self-contained model`,
});
const notNamed = (service: string): ComposeReleaseBlocker => ({
  service,
  field: 'volumes',
  message: `Service ${service} mounts a bind or anonymous volume: a recorded release keeps named volumes only`,
});

/** The name a service's entry of `secrets` or `configs` reads: the short syntax `name`, `name:target`, or the long one's `source`. */
const sourceOf = (entry: unknown): string | null =>
  typeof entry === 'string' ? entry.split(':')[0] || null : object(entry) && typeof entry.source === 'string' ? entry.source : null;

/**
 * Where a service reads a secret or config in its container, as Compose mounts it: its `target`, or the usual place.
 * Measured on Compose 5.8.1: the short syntax has no target of its own, a config goes to `/<name>` and a secret to
 * `/run/secrets/<name>`, and a long target is taken as written — one ending in a separator is the file's own path.
 */
function targetOf(kind: FileKind, source: string, entry: unknown): string {
  const written = object(entry) && typeof entry.target === 'string' ? entry.target : '';
  return (written || (kind === 'secrets' ? `/run/secrets/${source}` : `/${source}`)).replace(/\/+$/, '');
}

/** An absolute path in a container, one that goes nowhere else (no empty, `.` or `..` segment) and that an archive entry can name. */
const containerPath = (target: string): boolean =>
  target.startsWith('/') && !target.includes('\0') && splitUstarName(target.slice(1)) !== null && target.split('/').slice(1).every((segment) => segment !== '' && segment !== '.' && segment !== '..');

/** The first mount of a service, or its tmpfs, that covers a place in its container. */
function coveringMount(service: Record<string, unknown>, target: string): string | null {
  const places: string[] = [];
  for (const entry of Array.isArray(service.volumes) ? service.volumes : []) {
    if (object(entry) && typeof entry.target === 'string') places.push(entry.target);
  }
  for (const entry of Array.isArray(service.tmpfs) ? service.tmpfs : []) {
    if (typeof entry === 'string') places.push(entry);
    else if (object(entry) && typeof entry.target === 'string') places.push(entry.target);
  }
  return places.find((place) => place.replace(/\/$/, '') === target || target.startsWith(`${place.replace(/\/$/, '')}/`)) ?? null;
}

/** What keeps a restore from putting a carried file into a service's container. */
function carryBlockers(service: string, def: Record<string, unknown>): ComposeReleaseBlocker[] {
  const out: ComposeReleaseBlocker[] = [];
  let reads = false;
  for (const kind of FILE_KINDS) {
    const list = def[kind];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const source = sourceOf(entry);
      if (!source) continue;
      reads = true;
      const target = targetOf(kind, source, entry);
      if (!containerPath(target)) {
        out.push({ service, field: kind, message: `Service ${service} reads the ${singular(kind)} ${source} at a place a restore could not write to` });
        continue;
      }
      const over = coveringMount(def, target);
      if (over) {
        out.push({ service, field: 'volumes', message: `Service ${service} mounts over the place it reads the ${singular(kind)} ${source}: a restore could not put the file there` });
      }
    }
  }
  if (reads && def.read_only === true) {
    out.push({ service, field: 'read_only', message: `Service ${service} reads a secret or a config from a file with a read-only root filesystem: a restore could not write the file into its container` });
  }
  return out;
}

/** The services that read a top-level secret or config, by the model's own entries. */
function readersOf(model: Record<string, unknown>, kind: FileKind, name: string): string[] {
  const defs = object(model.services) ? model.services : {};
  return Object.keys(defs).filter((service) => {
    const list = defs[service];
    return object(list) && Array.isArray(list[kind]) && list[kind].some((entry: unknown) => sourceOf(entry) === name);
  });
}

/**
 * Every reason a resolved Compose model is not a restorable release, in the order the capture refuses them.
 * Empty when it is one. The capture takes the first as its error and the deploy log lists them all.
 * A secret or config read from a file can be carried (see `carryComposeFiles`); one that is external or read
 * from an environment variable has no file to carry.
 */
export function composeReleaseBlockers(model: Record<string, unknown>): ComposeReleaseBlocker[] {
  const pending: Array<[unknown, number]> = [[model, 0]];
  while (pending.length) {
    const [value, depth] = pending.pop()!;
    if (depth > 64) return [{ service: null, field: 'model', message: 'The model nests deeper than 64 levels' }];
    if (Array.isArray(value) || object(value)) {
      for (const child of Object.values(value)) pending.push([child, depth + 1]);
    }
  }
  if (!object(model.services) || Object.keys(model.services).length === 0) return [{ service: null, field: 'services', message: 'The model declares no services' }];
  const count = Object.keys(model.services).length;
  const out: ComposeReleaseBlocker[] = [];
  if (count > 64) out.push({ service: null, field: 'services', message: `The model declares ${count} services; a recorded release keeps at most 64` });
  if (declared(model.include)) out.push(declaration(null, 'include'));
  for (const kind of FILE_KINDS) {
    if (model[kind] == null) continue;
    if (!object(model[kind])) {
      out.push({ service: null, field: kind, message: `The model declares top-level ${kind} as something other than a mapping` });
      continue;
    }
    for (const [name, def] of Object.entries(model[kind])) {
      const reason =
        object(def) && typeof def.file === 'string' && def.file
          ? null
          : object(def) && typeof def.environment === 'string'
            ? 'is read from an environment variable at the deploy: a recorded release carries files only'
            : object(def) && def.external === true
              ? 'is external: it has no file on this host to carry'
              : 'has no file to carry';
      if (reason) out.push({ service: null, field: kind, message: `The ${singular(kind)} ${name} ${reason}` });
    }
  }
  for (const [name, value] of Object.entries(model.services)) {
    if (!object(value)) {
      out.push({ service: name, field: 'service', message: `Service ${name} is not a mapping` });
      continue;
    }
    for (const key of ['env_file', 'label_file', 'extends', 'develop', 'profiles']) if (declared(value[key])) out.push(declaration(name, key));
    for (const kind of FILE_KINDS) {
      const list = value[kind];
      // Declared but empty is nothing, as Compose sees it.
      if (list == null || (object(list) && Object.keys(list).length === 0)) continue;
      if (!Array.isArray(list)) {
        out.push({ service: name, field: kind, message: `Service ${name} declares ${kind} as something other than a list` });
        continue;
      }
      for (const entry of list) {
        const source = sourceOf(entry);
        if (!source || !object(model[kind]) || !object(model[kind][source])) {
          out.push({ service: name, field: kind, message: `Service ${name} reads the ${singular(kind)} ${source || '(unnamed)'}, which the model does not define` });
        }
      }
    }
    out.push(...carryBlockers(name, value));
    if (value.volumes != null && (!Array.isArray(value.volumes) || value.volumes.some(v => !object(v) || v.type !== 'volume' || typeof v.source !== 'string' || !v.source))) {
      out.push(notNamed(name));
    }
    if (value.environment != null && (!object(value.environment) || Object.values(value.environment).some(v => typeof v !== 'string'))) {
      out.push({ service: name, field: 'environment', message: `Service ${name} has a variable with no value: a recorded release keeps resolved values only` });
    }
  }
  return out;
}

function validateModel(model: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const blockers = composeReleaseBlockers(model);
  if (blockers.length) throw new ComposeReleaseRefused(blockers);
  return model.services as Record<string, Record<string, unknown>>;
}

// ── Files a stack reads ──────────────────────────────────────────────────────
//
// Measured on Compose 5.8.1 and Docker 29.10.1: the model names a file secret or config by an absolute path
// of the daemon's host; `config` does not look at the path; and `up` succeeds when the file is missing or has
// gone, mounting an empty folder in its place and making one on the host. So each file is looked at before
// anything is stopped (`composeFileSources`, by the builder through the daemon), and a record carries the bytes
// (`carryComposeFiles`). A restore reads nothing from the host: the builder makes the containers, puts the
// carried files into them, and only then starts them.

/** The bytes of a file the model reads, with its owner and mode; null when the path is not a file. Anything else it throws is "could not be read". */
export type ComposeFileReader = (file: string) => Promise<ComposeFileBytes | null>;

export interface ComposeFileBytes {
  bytes: Buffer;
  mode: number;
  uid: number;
  gid: number;
}

/** Thrown by the reader for a file too large to carry, with its size: the refusal says the size and nothing else. */
export class ComposeReleaseFileTooLarge extends Error {
  constructor(readonly bytes: number) {
    super('too large');
  }
}

/** Every file a resolved model's services read through `secrets` or `configs`, with the services that read it. */
export interface ComposeFileSource {
  kind: FileKind;
  name: string;
  file: string;
  readers: string[];
}

export function composeFileSources(model: Record<string, unknown>): ComposeFileSource[] {
  const out: ComposeFileSource[] = [];
  for (const kind of FILE_KINDS) {
    if (!object(model[kind])) continue;
    for (const [name, def] of Object.entries(model[kind])) {
      if (object(def) && typeof def.file === 'string' && def.file) out.push({ kind, name, file: def.file, readers: readersOf(model, kind, name) });
    }
  }
  return out;
}

/**
 * The files a resolved model reads, to carry in its record. Refuses the record when one of them is not a file,
 * cannot be read or is too large: the reasons name the secret or config and the services that read it, and
 * never a path or a byte.
 */
export async function carryComposeFiles(model: Record<string, unknown>, read: ComposeFileReader): Promise<Record<string, ComposeReleaseFile> | undefined> {
  const files: Record<string, ComposeReleaseFile> = {};
  const blockers: ComposeReleaseBlocker[] = [];
  const sources = composeFileSources(model);
  for (const { kind, name, file, readers } of sources) {
    const who = readers.length ? `read by ${readers.slice(0, 3).join(', ')}${readers.length > 3 ? ` and ${readers.length - 3} more` : ''}` : 'read by no service';
    const said: ComposeReleaseBlocker = { service: readers[0] ?? null, field: kind, message: '' };
    let got: ComposeFileBytes | null;
    try {
      got = await read(file);
    } catch (err) {
      // A file too large to carry is refused by its size, never read; anything else could not be read.
      const tooLarge = err instanceof ComposeReleaseFileTooLarge ? err.bytes : null;
      blockers.push({ ...said, message: tooLarge === null ? `The ${singular(kind)} ${name}, ${who}, could not be read` : `The ${singular(kind)} ${name}, ${who}, is ${describeSize(tooLarge)}: a recorded release carries files of at most 64 KiB` });
      continue;
    }
    if (got === null) {
      blockers.push({ ...said, message: `The ${singular(kind)} ${name}, ${who}, is not a file: it is missing, or a folder was made in its place` });
    } else if (got.bytes.byteLength > MAX_COMPOSE_RELEASE_FILE_BYTES) {
      // A file that grew between its size and its bytes is refused by what was read.
      blockers.push({ ...said, message: `The ${singular(kind)} ${name}, ${who}, is larger than 64 KiB: a recorded release carries files of at most that size` });
    } else if (!ownerFits(got)) {
      blockers.push({ ...said, message: `The ${singular(kind)} ${name}, ${who}, could not be carried: its owner is beyond what a container can be given` });
    } else {
      files[`${kind}/${name}`] = { path: file, sha256: sha256(got.bytes), content: got.bytes.toString('base64'), mode: got.mode, uid: got.uid, gid: got.gid };
    }
  }
  if (sources.length > MAX_COMPOSE_RELEASE_FILES) blockers.unshift({ service: null, field: 'files', message: `The model reads ${sources.length} files; a recorded release carries at most ${MAX_COMPOSE_RELEASE_FILES}` });
  if (blockers.length) throw new ComposeReleaseRefused(blockers);
  return Object.keys(files).length ? files : undefined;
}

/** An owner a tar header has room for (seven octal digits), and a mode a file can have. */
const ownerFits = (got: ComposeFileBytes): boolean =>
  Number.isInteger(got.mode) && got.mode >= 0 && got.mode <= 0o7777 && Number.isInteger(got.uid) && got.uid >= 0 && got.uid <= 0o7777777 && Number.isInteger(got.gid) && got.gid >= 0 && got.gid <= 0o7777777;

/**
 * The repository digests of images as the daemon reports them (`docker image inspect`'s `RepoDigests`), by local
 * image ID.
 */
export type ComposeImageDigestReader = (ids: string[]) => Promise<Record<string, string[]>>;

/** What `docker image inspect --format '{{.Id}} {{json .RepoDigests}}'` says, by image ID: an image with no repository digest is not in it, and neither is a line that is not one. */
export function composeImageDigests(output: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const line of output.trim().split('\n')) {
    const at = line.indexOf(' ');
    const id = line.slice(0, at);
    if (at < 1 || !IMAGE_ID.test(id)) continue;
    try {
      const reported: unknown = JSON.parse(line.slice(at + 1));
      const kept = Array.isArray(reported) ? reported.filter((digest): digest is string => typeof digest === 'string' && REPO_DIGEST.test(digest)) : [];
      if (kept.length > 0) out[id] = kept;
    } catch {
      /* a line that says nothing of digests */
    }
  }
  return out;
}

/**
 * Pin the images actually used by every container, never a mutable tag, and carry the files the services read and
 * the digests of the images that came from a registry.
 */
export async function createComposeRelease(
  identity: Omit<ComposeRelease, 'version' | 'model' | 'files' | 'images'>,
  resolvedJson: string,
  images: Record<string, string>,
  read: ComposeFileReader,
  digests?: ComposeImageDigestReader,
): Promise<ComposeRelease> {
  if (Buffer.byteLength(resolvedJson) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  const model: unknown = JSON.parse(resolvedJson);
  if (!object(model)) throw new Error('Invalid Compose model');
  const definitions = validateModel(model);
  if (!Object.hasOwn(definitions, identity.composeService)) {
    throw new ComposeReleaseRefused([{ service: null, field: 'services', message: 'Compose release routing service is absent' }]);
  }
  const pulled = new Set<string>();
  const own = new Set<string>();
  for (const [name, definition] of Object.entries(definitions)) {
    const image = images[name];
    if (!image || !IMAGE_ID.test(image)) throw new ComposeReleaseRefused([{ service: name, field: 'image', message: 'Compose release is missing a container image' }]);
    // An image this deploy pulled from a registry can be had again on another host. One a service built, or kept
    // without a pull, is this host's own: the daemon's `RepoDigests` cannot tell them apart (on the containerd
    // image store an image built here has a digest of its own), the model can — measured on Compose 5.8.1, `pull`
    // skips a service whose `pull_policy` is `never`. An image one service builds is the image of every service
    // that names it, so it is asked for only when no service made it its own.
    if (declared(definition.build) || definition.pull_policy === 'never' || definition.pull_policy === 'build') own.add(image);
    else pulled.add(image);
    definition.image = image;
    definition.pull_policy = 'never';
    const deploy = definition.deploy;
    if (!definition.restart && !(object(deploy) && deploy.restart_policy)) definition.restart = 'unless-stopped';
    // Builds are artifacts now: no checkout, rebuild, watch or mutable tag on restore.
    delete definition.build;
  }
  const files = await carryComposeFiles(model, read);
  const asked = [...pulled].filter((id) => !own.has(id)).sort();
  const reported = digests && asked.length > 0 ? await digests(asked) : {};
  const carried: Record<string, string[]> = {};
  for (const id of asked) {
    // The daemon's own writing of a repository digest, eight to an image.
    const kept = Array.isArray(reported[id]) ? reported[id].filter((digest) => REPO_DIGEST.test(digest)).slice(0, MAX_COMPOSE_RELEASE_IMAGE_DIGESTS) : [];
    if (kept.length > 0) carried[id] = kept;
  }
  const record: ComposeRelease = { ...identity, version: 1, model, ...(files ? { files } : {}), ...(Object.keys(carried).length ? { images: carried } : {}) };
  if (Buffer.byteLength(JSON.stringify(record)) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  return record;
}

const invalidRecord = (): Error => new Error('Invalid Compose release record');

/** A carried file, checked: its name is a path segment, its bytes are what its digest says and no longer than a carried file may be, and its owner and mode are ones a file can have. */
function validFile(file: unknown): file is ComposeReleaseFile {
  if (!object(file) || typeof file.path !== 'string' || !file.path || file.path.length > 4096) return false;
  if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) return false;
  if (typeof file.content !== 'string' || file.content.length > 4 * Math.ceil(MAX_COMPOSE_RELEASE_FILE_BYTES / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content)) return false;
  const bytes = Buffer.from(file.content, 'base64');
  return ownerFits({ bytes, mode: file.mode, uid: file.uid, gid: file.gid } as ComposeFileBytes) && bytes.byteLength <= MAX_COMPOSE_RELEASE_FILE_BYTES && bytes.toString('base64') === file.content && sha256(bytes) === file.sha256;
}

export function parseComposeRelease(json: string): ComposeRelease {
  if (Buffer.byteLength(json) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  const r: unknown = JSON.parse(json);
  if (!object(r) || r.version !== 1 || !Number.isSafeInteger(r.serviceId) || (r.serviceId as number) < 1 ||
      typeof r.slug !== 'string' || !r.slug || typeof r.composeService !== 'string' || !r.composeService || typeof r.runtimeId !== 'string' || !r.runtimeId ||
      typeof r.healthPath !== 'string' || !(r.port === null || (Number.isInteger(r.port) && (r.port as number) > 0 && (r.port as number) <= 65535)) || !object(r.model)) {
    throw invalidRecord();
  }
  const definitions = validateModel(r.model);
  if (!Object.hasOwn(definitions, r.composeService)) throw new Error('Compose release routing service is absent');
  for (const d of Object.values(definitions)) {
    if (typeof d.image !== 'string' || !IMAGE_ID.test(d.image) || d.build != null || d.pull_policy !== 'never') throw new Error('Compose release image is not pinned');
  }
  // Only an image the model names is given digests, and only such as a repository answers to.
  if (r.images !== undefined) {
    if (!object(r.images)) throw invalidRecord();
    const named = new Set(Object.values(definitions).map((d) => d.image));
    const entries = Object.entries(r.images);
    if (entries.length === 0 || entries.length > MAX_COMPOSE_RELEASE_FILES) throw invalidRecord();
    for (const [id, digests] of entries) {
      if (!IMAGE_ID.test(id) || !named.has(id) || !Array.isArray(digests) || digests.length === 0 || digests.length > MAX_COMPOSE_RELEASE_IMAGE_DIGESTS || digests.some((d) => typeof d !== 'string' || !REPO_DIGEST.test(d))) throw invalidRecord();
    }
  }
  // Every file the model reads is carried, and nothing else is: a record built by any other hand is not one.
  if (r.files !== undefined) {
    const expected = composeFileSources(r.model).map(({ kind, name }) => `${kind}/${name}`).sort();
    if (!object(r.files) || expected.length > MAX_COMPOSE_RELEASE_FILES) throw invalidRecord();
    const keys = Object.keys(r.files).sort();
    if (keys.length !== expected.length || keys.some((key, at) => key !== expected[at])) throw invalidRecord();
    for (const key of keys) {
      if (!isFileKey(key) || !validFile((r.files as Record<string, unknown>)[key])) throw invalidRecord();
    }
    const record = r as unknown as ComposeRelease;
    // What a restore does with them is decided here, not while a stack is down.
    carriedFilesOf(record);
    return record;
  }
  return r as unknown as ComposeRelease;
}

/**
 * The model as a restore runs it. `compose config` already escapes dollars for replay; never escape twice.
 * A record that carries its files reads nothing from the host: the builder puts them into the containers.
 */
export function renderComposeRelease(record: ComposeRelease): string {
  return JSON.stringify(record.files ? withoutHostFiles(record.model) : record.model);
}

/**
 * The record as the daemon that pulled its images runs it: each image a pull gave in place of the one the record
 * named, in the services and beside the digests. The same object when nothing moved.
 */
export function composeReleaseWithImages(record: ComposeRelease, local: ReadonlyMap<string, string>): ComposeRelease {
  if (![...local].some(([from, to]) => from !== to)) return record;
  const swap = (id: string): string => local.get(id) ?? id;
  const services = Object.fromEntries(
    Object.entries(record.model.services as Record<string, Record<string, unknown>>).map(([name, definition]) => [name, { ...definition, image: swap(definition.image as string) }]),
  );
  const images: Record<string, string[]> = {};
  for (const id of Object.keys(record.images ?? {}).sort()) images[swap(id)] = record.images![id]!;
  return { ...record, model: { ...record.model, services }, ...(record.images ? { images } : {}) };
}

/** The model with nothing read from the host: the services' `secrets` and `configs` are gone, and their definitions with them. */
function withoutHostFiles(model: Record<string, unknown>): Record<string, unknown> {
  const rest = (def: Record<string, unknown>): Record<string, unknown> => {
    const { secrets: _secrets, configs: _configs, ...others } = def;
    return others;
  };
  const { secrets: _secrets, configs: _configs, services, ...top } = model;
  return { ...top, services: Object.fromEntries(Object.entries(services as Record<string, Record<string, unknown>>).map(([name, def]) => [name, rest(def)])) };
}

// ── A restore puts the carried files into the containers ────────────────────
//
// Measured on Docker 29.10.1: `compose up -d --no-start` makes the containers; `docker cp -` extracts an
// archive at the root of a container that was made and not started, making the folders on the way (755,
// root) and giving each file the owner and mode of its header; a second `up -d` then starts the same
// containers. Nothing is written on the host, wherever the panel runs.

/** A carried file with the place it goes in a service's container. */
export interface CarriedFileAt {
  key: string;
  file: ComposeReleaseFile;
  target: string;
}

export interface CarriedFilesOf {
  service: string;
  files: CarriedFileAt[];
}

/** The carried files each service reads, with where they go in its container. A record that cannot be replayed is refused here. */
export function carriedFilesOf(record: ComposeRelease): CarriedFilesOf[] {
  const out: CarriedFilesOf[] = [];
  for (const [service, def] of Object.entries(record.model.services as Record<string, Record<string, unknown>>)) {
    const files: CarriedFileAt[] = [];
    for (const kind of FILE_KINDS) {
      if (!Array.isArray(def[kind])) continue;
      for (const entry of def[kind]) {
        const source = sourceOf(entry);
        const file = source ? record.files?.[`${kind}/${source}`] : undefined;
        if (!source || !file) throw invalidRecord();
        const target = targetOf(kind, source, entry);
        if (!containerPath(target)) throw invalidRecord();
        files.push({ key: `${kind}/${source}`, file, target });
      }
    }
    if (files.length) out.push({ service, files });
  }
  return out;
}

/**
 * An archive for `docker cp -` at the root of one container: the carried files it reads, each with its owner
 * and mode. Throws before anything is written when a file is not what its digest says.
 */
export function tarOfCarriedFiles(files: CarriedFileAt[]): Buffer {
  const parts: Buffer[] = [];
  for (const { file, target } of files) {
    const bytes = Buffer.from(file.content, 'base64');
    if (sha256(bytes) !== file.sha256) throw new Error('Compose release file does not match its record');
    parts.push(tarEntry(target.slice(1), file, bytes));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** One ustar entry of a regular file. */
function tarEntry(name: string, file: ComposeReleaseFile, bytes: Buffer): Buffer {
  const { prefix, base } = ustarName(name);
  const header = Buffer.alloc(512);
  const octal = (n: number, width: number): string => `${n.toString(8).padStart(width - 1, '0')}\0`;
  header.write(base, 0, 'utf8');
  header.write(octal(file.mode, 8), 100);
  header.write(octal(file.uid, 8), 108);
  header.write(octal(file.gid, 8), 116);
  header.write(octal(bytes.byteLength, 12), 124);
  header.write(octal(0, 12), 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write('ninedeploy', 265);
  header.write('ninedeploy', 297);
  header.write(prefix, 345, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = (512 - (bytes.byteLength % 512)) % 512;
  return Buffer.concat([header, bytes, Buffer.alloc(pad)]);
}

/** A ustar name: up to 100 bytes, or a prefix of up to 155 and a name of up to 100, split at a separator. */
function ustarName(name: string): { prefix: string; base: string } {
  const split = splitUstarName(name);
  if (!split) throw invalidRecord();
  return split;
}

/** {@link ustarName}'s split; null when no entry can carry the name. */
function splitUstarName(name: string): { prefix: string; base: string } | null {
  if (Buffer.byteLength(name) <= 100) return { prefix: '', base: name };
  for (let at = name.length - 1; at > 0; at--) {
    if (name[at] !== '/') continue;
    const prefix = name.slice(0, at);
    const base = name.slice(at + 1);
    if (Buffer.byteLength(base) <= 100 && Buffer.byteLength(prefix) <= 155) return { prefix, base };
  }
  return null;
}

// ── Before the deploy: the same rules, read from the file as written ────────
//
// `docker compose config` inlines env files, flattens `include` and drops the
// services behind a profile, so none of them reaches the capture; what it keeps
// is what refuses a record. The outlook follows `extends` within the file the
// way Compose merges it (mounts by target, variables by name), reads a mount
// from either syntax, and names the variables the file passes through without
// a value, since one that has none at the deploy resolves to no value.
//
// A secret or config read from a file is carried when the file is on the host
// (an absolute path). One written next to the Compose file cannot exist for a
// stack in the panel, which writes that one file and no other: the outlook
// says so, and the preview refuses the deploy.

/** A mount as the file writes it: its target (a service that extends another replaces the base's mount there) and whether it is a named volume. */
function mountOf(entry: unknown): { target: string | null; named: boolean } {
  if (typeof entry === 'string') {
    // Short syntax `SOURCE:TARGET:MODE`, `TARGET` for an anonymous one; a drive keeps its own colon.
    const parts = entry.split(':');
    const drive = parts.length > 1 && /^[A-Za-z]$/.test(parts[0]!) && /^[/\\]/.test(parts[1]!);
    const source = drive ? `${parts[0]}:${parts[1]}` : parts.length > 1 ? parts[0]! : null;
    const target = drive ? (parts[2] ?? null) : parts[1] ?? parts[0]!;
    return { target, named: source !== null && !isHostPath(source) };
  }
  if (!object(entry)) return { target: null, named: false };
  const target = typeof entry.target === 'string' ? entry.target : null;
  if (entry.type != null) return { target, named: entry.type === 'volume' && typeof entry.source === 'string' && entry.source !== '' };
  return { target, named: typeof entry.source === 'string' && entry.source !== '' && !isHostPath(entry.source) };
}

/** The root of a drive, as Windows writes it: `C:\` or `C:/`. */
const DRIVE = /^[A-Za-z]:[\\/]/;

/** A path on the host, not a volume's name: relative, absolute, a home directory or a drive. */
const isHostPath = (source: string): boolean => /^[.~/\\]/.test(source) || DRIVE.test(source) || source.includes('/') || source.includes('\\');
/**
 * An absolute path on every platform: from the root, or from a drive's. `path.isAbsolute` follows the platform it
 * runs on, and says no of a drive's path on Linux: measured on December 10, 2026, when the hosted unit job of the
 * first commit of the Compose half's second part took `C:\certs\key.pem` for a file beside the Compose file.
 */
const isAbsoluteEverywhere = (file: string): boolean => path.isAbsolute(file) || DRIVE.test(file);

/** The service and those it extends in the same file, the base first; null when a profile keeps it out of the resolved model. */
function chainOf(services: Record<string, unknown>, name: string): Array<Record<string, unknown>> | null {
  const chain: Array<Record<string, unknown>> = [];
  const seen = new Set<string>([name]);
  let current: unknown = services[name];
  while (object(current) && chain.length < 16) {
    if (declared(current.profiles)) return null;
    chain.push(current);
    const ext = current.extends;
    // A base named for another file is not in this one.
    const base = typeof ext === 'string' ? ext : object(ext) && ext.file == null && typeof ext.service === 'string' ? ext.service : null;
    if (!base || seen.has(base)) break;
    seen.add(base);
    current = services[base];
  }
  return chain.reverse();
}

const none = (): ComposePreviewRelease => ({ recordable: false, blockers: [], dependsOn: [], carries: 0 });

/** What the file as written says of one secret or config a service reads: carried, a reason of the record, a reason of the deploy, or nothing (left for `docker compose config` to refuse). */
function inputVerdict(file: Record<string, unknown>, service: string, kind: FileKind, name: string): { carried: boolean; beside: boolean; blocker: ComposeReleaseBlocker | null } {
  const defs = object(file[kind]) ? file[kind] : undefined;
  const def = defs?.[name];
  const none = { carried: false, beside: false, blocker: null };
  if (!object(def)) return none; // `docker compose config` refuses a secret that is not defined: nothing to say of the record
  if (typeof def.file === 'string' && def.file) {
    if (isAbsoluteEverywhere(def.file)) return { carried: true, beside: false, blocker: null };
    // A path written with a variable is not known before the deploy: the gate looks at the resolved path there.
    if (def.file.includes('$')) return none;
    return {
      carried: false,
      beside: true,
      blocker: { service, field: kind, message: `Service ${service} reads the ${singular(kind)} ${name} from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute` },
    };
  }
  // Read from an environment variable, or external: the deploy can run; the record is not made.
  if (typeof def.environment === 'string') return { carried: false, beside: false, blocker: { service, field: kind, message: `Service ${service} reads the ${singular(kind)} ${name} from an environment variable: a recorded release does not carry it` } };
  if (def.external === true) return { carried: false, beside: false, blocker: { service, field: kind, message: `Service ${service} reads the ${singular(kind)} ${name}, which is external: it has no file on this host to carry` } };
  return { carried: false, beside: false, blocker: { service, field: kind, message: `Service ${service} reads the ${singular(kind)} ${name}, which has no file to carry` } };
}

function inspect(file: { services?: unknown }): { outlook: ComposePreviewRelease; beside: ComposeReleaseBlocker[] } {
  if (!object(file.services)) return { outlook: none(), beside: [] };
  const services = file.services;
  const blockers: ComposeReleaseBlocker[] = [];
  const beside: ComposeReleaseBlocker[] = [];
  const besideSeen = new Set<string>();
  const dependsOn = new Set<string>();
  const carried = new Set<string>();
  let deployed = 0;
  for (const name of Object.keys(services)) {
    const chain = chainOf(services, name);
    if (!chain) continue;
    deployed++;
    const mounts: boolean[] = [];
    const byTarget = new Map<string, boolean>();
    const places: string[] = [];
    const develop = chain.some((def) => declared(def.develop));
    const readOnly = chain.some((def) => def.read_only === true);
    const variables = new Map<string, { value: unknown; passThrough: boolean }>();
    const inputs = new Set<string>();
    const targets = new Map<string, string>();
    for (const def of chain) {
      for (const kind of FILE_KINDS) {
        const list = def[kind];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          const source = sourceOf(entry);
          // The long syntax names the same file under another target: said once.
          if (source && !inputs.has(`${kind}/${source}`)) {
            inputs.add(`${kind}/${source}`);
            targets.set(`${kind}/${source}`, targetOf(kind, source, entry));
          }
        }
      }
      if (Array.isArray(def.volumes)) {
        for (const entry of def.volumes) {
          const mount = mountOf(entry);
          if (mount.target !== null) places.push(mount.target);
          if (mount.target === null) mounts.push(mount.named);
          else byTarget.set(mount.target, mount.named);
        }
      }
      for (const entry of Array.isArray(def.tmpfs) ? def.tmpfs : [def.tmpfs]) {
        if (typeof entry === 'string') places.push(entry);
        else if (object(entry) && typeof entry.target === 'string') places.push(entry.target);
      }
      const env = def.environment;
      if (Array.isArray(env)) {
        for (const entry of env) {
          if (typeof entry !== 'string') continue;
          const at = entry.indexOf('=');
          if (at < 0) variables.set(entry.trim(), { value: undefined, passThrough: true });
          else variables.set(entry.slice(0, at).trim(), { value: entry.slice(at + 1), passThrough: false });
        }
      } else if (object(env)) {
        for (const [key, value] of Object.entries(env)) variables.set(key, { value, passThrough: false });
      }
    }
    if (develop) blockers.push(declaration(name, 'develop'));
    for (const input of inputs) {
      const slash = input.indexOf('/');
      const verdict = inputVerdict(file as Record<string, unknown>, name, input.slice(0, slash) as FileKind, input.slice(slash + 1));
      if (verdict.carried) carried.add(input);
      if (verdict.blocker) blockers.push(verdict.blocker);
      // The preview says each file once, though two services read it.
      if (verdict.beside && !besideSeen.has(input)) {
        besideSeen.add(input);
        beside.push(verdict.blocker!);
      }
      // A restore puts a carried file into the container: a mount over its place would hide it.
      const kind = input.slice(0, slash);
      const source = input.slice(slash + 1);
      // A target that holds a variable is known at the deploy only.
      const place = targets.get(input) ?? '';
      if (verdict.carried && !place.includes('$') && !containerPath(place)) {
        blockers.push({ service: name, field: kind, message: `Service ${name} reads the ${singular(kind as FileKind)} ${source} at a place a restore could not write to` });
        continue;
      }
      const over = places.find((place) => place.replace(/\/$/, '') === targets.get(input) || (targets.get(input) ?? '').startsWith(`${place.replace(/\/$/, '')}/`));
      if (verdict.carried && over) blockers.push({ service: name, field: 'volumes', message: `Service ${name} mounts over the place it reads the ${singular(kind as FileKind)} ${source}: a restore could not put the file there` });
    }
    if (inputs.size && readOnly) blockers.push({ service: name, field: 'read_only', message: `Service ${name} reads a secret or a config from a file with a read-only root filesystem: a restore could not write the file into its container` });
    if (mounts.some(named => !named) || [...byTarget.values()].some(named => !named)) blockers.push(notNamed(name));
    for (const [key, variable] of variables) {
      if (variable.passThrough) dependsOn.add(key);
      else if (variable.value == null) {
        blockers.push({ service: name, field: 'environment', message: `Service ${name} sets the variable ${key} with no value: a recorded release keeps resolved values only` });
      }
    }
  }
  if (deployed === 0) {
    return { outlook: { recordable: false, blockers: [{ service: null, field: 'services', message: 'The file deploys no service: every one is behind a profile' }], dependsOn: [], carries: 0 }, beside: [] };
  }
  if (deployed > 64) blockers.unshift({ service: null, field: 'services', message: `The file declares ${deployed} services; a recorded release keeps at most 64` });
  return { outlook: { recordable: blockers.length === 0, blockers, dependsOn: [...dependsOn].sort(), carries: carried.size }, beside };
}

/**
 * What a Compose file as written says about the record of its next deploy, before anything runs.
 * `recordable` is false for what the capture would refuse; `dependsOn` names the variables that
 * must have a value at the deploy, an empty one included, for the record to be made; `carries` counts
 * the files the record would carry.
 */
export function composeReleaseOutlook(file: { services?: unknown }): ComposePreviewRelease {
  return inspect(file).outlook;
}

/**
 * Why the file cannot deploy here as written, for the same reason: a secret or config read from a file next to
 * the Compose file. The panel writes that one file into the stack's workspace and no other, so the path would
 * not be a file at the deploy, where a folder is mounted in its place (measured on Docker 29.10.1).
 */
export function composeBesideFileReasons(file: { services?: unknown }): string[] {
  return inspect(file).beside.map((blocker) => blocker.message);
}
