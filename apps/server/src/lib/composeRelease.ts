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
}

export const MAX_COMPOSE_RELEASE_BYTES = 1024 * 1024;
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Compose's own "declared": a mapping or a list with something in it. */
const declared = (v: unknown): boolean => !!v && typeof v === 'object' && Object.keys(v as object).length > 0;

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

/**
 * Every reason a resolved Compose model is not a restorable release, in the order the capture refuses them.
 * Empty when it is one. The capture takes the first as its error and the deploy log lists them all.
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
  for (const key of ['configs', 'secrets', 'include']) if (declared(model[key])) out.push(declaration(null, key));
  for (const [name, value] of Object.entries(model.services)) {
    if (!object(value)) {
      out.push({ service: name, field: 'service', message: `Service ${name} is not a mapping` });
      continue;
    }
    for (const key of ['env_file', 'label_file', 'extends', 'develop', 'profiles', 'configs', 'secrets']) if (declared(value[key])) out.push(declaration(name, key));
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

/** Pin the images actually used by every container, never a mutable tag. */
export function createComposeRelease(
  identity: Omit<ComposeRelease, 'version' | 'model'>,
  resolvedJson: string,
  images: Record<string, string>,
): ComposeRelease {
  if (Buffer.byteLength(resolvedJson) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  const model: unknown = JSON.parse(resolvedJson);
  if (!object(model)) throw new Error('Invalid Compose model');
  const definitions = validateModel(model);
  if (!Object.hasOwn(definitions, identity.composeService)) {
    throw new ComposeReleaseRefused([{ service: null, field: 'services', message: 'Compose release routing service is absent' }]);
  }
  for (const [name, definition] of Object.entries(definitions)) {
    const image = images[name];
    if (!image || !IMAGE_ID.test(image)) throw new ComposeReleaseRefused([{ service: name, field: 'image', message: 'Compose release is missing a container image' }]);
    definition.image = image;
    definition.pull_policy = 'never';
    const deploy = definition.deploy;
    if (!definition.restart && !(object(deploy) && deploy.restart_policy)) definition.restart = 'unless-stopped';
    // Builds are artifacts now: no checkout, rebuild, watch or mutable tag on restore.
    delete definition.build;
  }
  const record: ComposeRelease = { ...identity, version: 1, model };
  if (Buffer.byteLength(JSON.stringify(record)) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  return record;
}

export function parseComposeRelease(json: string): ComposeRelease {
  if (Buffer.byteLength(json) > MAX_COMPOSE_RELEASE_BYTES) throw new Error('Compose release exceeds 1 MiB');
  const r: unknown = JSON.parse(json);
  if (!object(r) || r.version !== 1 || !Number.isSafeInteger(r.serviceId) || (r.serviceId as number) < 1 ||
      typeof r.slug !== 'string' || !r.slug || typeof r.composeService !== 'string' || !r.composeService || typeof r.runtimeId !== 'string' || !r.runtimeId ||
      typeof r.healthPath !== 'string' || !(r.port === null || (Number.isInteger(r.port) && (r.port as number) > 0 && (r.port as number) <= 65535)) || !object(r.model)) {
    throw new Error('Invalid Compose release record');
  }
  const definitions = validateModel(r.model);
  if (!Object.hasOwn(definitions, r.composeService)) throw new Error('Compose release routing service is absent');
  for (const d of Object.values(definitions)) {
    if (typeof d.image !== 'string' || !IMAGE_ID.test(d.image) || d.build != null || d.pull_policy !== 'never') throw new Error('Compose release image is not pinned');
  }
  return r as unknown as ComposeRelease;
}

/** `compose config` already escapes dollars for replay. Never escape twice. */
export function renderComposeRelease(record: ComposeRelease): string {
  return JSON.stringify(record.model);
}

// ── Before the deploy: the same rules, read from the file as written ────────
//
// `docker compose config` inlines env files, flattens `include` and drops the
// services behind a profile, so none of them reaches the capture; what it keeps
// is what refuses a record. The outlook follows `extends` within the file the
// way Compose merges it (mounts by target, variables by name), reads a mount
// from either syntax, and names the variables the file passes through without
// a value, since one that has none at the deploy resolves to no value.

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

/** A path on the host, not a volume's name: relative, absolute, a home directory or a drive. */
const isHostPath = (source: string): boolean => /^[.~/\\]/.test(source) || /^[A-Za-z]:[\\/]/.test(source) || source.includes('/') || source.includes('\\');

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

const none = (): ComposePreviewRelease => ({ recordable: false, blockers: [], dependsOn: [] });

/**
 * What a Compose file as written says about the record of its next deploy, before anything runs.
 * `recordable` is false for what the capture would refuse; `dependsOn` names the variables that
 * must have a value at the deploy, an empty one included, for the record to be made.
 */
export function composeReleaseOutlook(file: { services?: unknown }): ComposePreviewRelease {
  if (!object(file.services)) return none();
  const services = file.services;
  const blockers: ComposeReleaseBlocker[] = [];
  const dependsOn = new Set<string>();
  let deployed = 0;
  for (const name of Object.keys(services)) {
    const chain = chainOf(services, name);
    if (!chain) continue;
    deployed++;
    const mounts: boolean[] = [];
    const byTarget = new Map<string, boolean>();
    const fields = new Set<string>();
    const variables = new Map<string, { value: unknown; passThrough: boolean }>();
    for (const def of chain) {
      for (const key of ['secrets', 'configs', 'develop']) if (declared(def[key])) fields.add(key);
      if (Array.isArray(def.volumes)) {
        for (const entry of def.volumes) {
          const mount = mountOf(entry);
          if (mount.target === null) mounts.push(mount.named);
          else byTarget.set(mount.target, mount.named);
        }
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
    for (const key of fields) blockers.push(declaration(name, key));
    if (mounts.some(named => !named) || [...byTarget.values()].some(named => !named)) blockers.push(notNamed(name));
    for (const [key, variable] of variables) {
      if (variable.passThrough) dependsOn.add(key);
      else if (variable.value == null) {
        blockers.push({ service: name, field: 'environment', message: `Service ${name} sets the variable ${key} with no value: a recorded release keeps resolved values only` });
      }
    }
  }
  if (deployed === 0) {
    return { recordable: false, blockers: [{ service: null, field: 'services', message: 'The file deploys no service: every one is behind a profile' }], dependsOn: [] };
  }
  if (deployed > 64) blockers.unshift({ service: null, field: 'services', message: `The file declares ${deployed} services; a recorded release keeps at most 64` });
  return { recordable: blockers.length === 0, blockers, dependsOn: [...dependsOn].sort() };
}
