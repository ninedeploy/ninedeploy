/**
 * What a person pasted into the one box: a Git repository, a container image
 * or a Compose file. A guess the page shows and lets them change, never a
 * verdict; the server decides whether it can run.
 */
export type TargetKind = 'repo' | 'image' | 'compose';

export interface DeployTarget {
  kind: TargetKind;
  /** The address or the file, ready to send. */
  value: string;
  /** The branch, when the address named one (…/tree/dev). */
  branch: string | null;
  /** A service name made from it. */
  name: string;
  /** `owner/name` can be a GitHub repository as well as a Docker Hub image. */
  either: boolean;
}

const GIT_HOSTS = /^(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|git\.sr\.ht)\//i;
const IMAGE = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?\/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function serviceNameFrom(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

function repo(address: string): DeployTarget {
  const tree = /^(https?:\/\/[^/]+\/.+?)\/(?:-\/)?tree\/([^?#]+?)\/?(?:[?#].*)?$/i.exec(address);
  const value = (tree?.[1] ?? address).replace(/\/+$/, '');
  const last = value.replace(/\.git$/i, '').split(/[/:]/).pop() ?? '';
  let branch = tree?.[2] ?? null;
  if (branch) {
    try { branch = decodeURIComponent(branch); } catch { /* preserve incomplete text while editing */ }
  }
  return { kind: 'repo', value, branch, name: serviceNameFrom(last), either: false };
}

function image(reference: string, either: boolean): DeployTarget {
  const bare = reference.split('@')[0]!.replace(/:[^:/]*$/, '');
  return { kind: 'image', value: reference, branch: null, name: serviceNameFrom(bare.split('/').pop() ?? ''), either };
}

export function readTarget(raw: string): DeployTarget | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\s*services\s*:/m.test(text)) return { kind: 'compose', value: raw.trimEnd(), branch: null, name: '', either: false };
  if (/\s/.test(text)) {
    // `docker pull nginx:1.27` and `git clone https://…` copied from a README.
    const command = /^(?:\$\s*)?(?:docker\s+(?:image\s+)?pull|git\s+clone)\s+(\S+)$/.exec(text);
    return command ? readTarget(command[1]!) : null;
  }
  if (/^(?:https?|ssh):\/\//i.test(text) || /^git@/i.test(text)) return repo(text);
  if (GIT_HOSTS.test(text)) return repo(`https://${text}`);
  if (/\.git$/i.test(text) && text.includes('/') && text.slice(0, text.indexOf('/')).includes('.')) return repo(`https://${text}`);
  if (!IMAGE.test(text)) return null;
  return image(text, /^[a-z0-9][\w-]*\/[\w.-]+$/.test(text));
}

/** The same text read as the other thing it can be. */
export function readAs(target: DeployTarget, kind: TargetKind): DeployTarget {
  if (!target.either || target.kind === kind) return target;
  if (kind === 'repo') return { ...repo(`https://github.com/${target.value}`), either: true };
  return image(target.value.replace(/^https:\/\/github\.com\//, ''), true);
}

/** Ports well-known images listen on. Anything else starts from the panel's usual 3000 and is asked for. */
const IMAGE_PORTS: Record<string, number> = {
  nginx: 80, httpd: 80, caddy: 80, whoami: 80, apache: 80, wordpress: 80, nextcloud: 80, phpmyadmin: 80, adminer: 8080,
  ghost: 2368, grafana: 3000, 'uptime-kuma': 3001, n8n: 5678, gitea: 3000, jenkins: 8080, metabase: 3000, minio: 9000, vaultwarden: 80,
};
export function knownPort(target: Pick<DeployTarget, 'kind' | 'value'>): number | null {
  if (target.kind !== 'image') return null;
  const last = target.value.split('@')[0]!.replace(/:[^:/]*$/, '').split('/').pop() ?? '';
  return Object.hasOwn(IMAGE_PORTS, last) ? IMAGE_PORTS[last]! : null;
}

const SECRET_KEY = /SECRET|TOKEN|PASS|PRIVATE|CREDENTIAL|API_?KEY|_KEY$|WEBHOOK|DATABASE_URL|_DSN$|_URI$|(?:^|_)AUTH(?:_|$)/i;
/** `scheme://user:password@host`, a PEM block, or one long run of mixed letters and digits. */
const SECRET_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN |^(?=[^\s]*\d)(?=[^\s]*[a-z])[\w+=.-]{24,}$/i;

/**
 * A value a person would not want shown again. When in doubt it is a secret:
 * the app gets the same value either way, the panel just stops showing it.
 */
export const looksSecret = (key: string, value: string): boolean => SECRET_KEY.test(key) || SECRET_VALUE.test(value.trim());
