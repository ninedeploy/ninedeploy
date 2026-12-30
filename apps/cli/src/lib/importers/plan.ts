/**
 * A1 step 1 (docs/plans/COMPETITIVE_ROADMAP_2026-11.md): a read-only import
 * plan. An adapter reads another platform's API (Coolify, Dokploy, CapRover)
 * and describes, per item, what NineDeploy would create, what it cannot carry,
 * and what needs a person. Nothing is created and the source is not changed.
 *
 * Secret hygiene is part of the type: a plan carries environment variable
 * NAMES only, never values, passwords, tokens or keys, and every URL has its
 * userinfo removed before it enters the plan. Step 2 (`import apply`, in
 * commands/importApply.ts) takes values only from .env files the person passes.
 */
import { multilineDotenvValue } from '@ninedeploy/schemas';
import type { ImportPlan, PlanDomain, PlanIssue, PlanService, SourceKind } from '@ninedeploy/schemas';
export type { ImportPlan, IssueLevel, PlanDatabase, PlanDomain, PlanEngine, PlanIssue, PlanRuntime, PlanService, ServiceCreateFields, SourceKind } from '@ninedeploy/schemas';

/** GET a JSON path on the source panel (auth already applied). */
export type SourceGet = (path: string) => Promise<unknown>;

/** Wildcard-DNS hosts the sources generate (they resolve to an IP in the name, or to the source). */
export function isGeneratedHost(host: string): boolean {
  return /\.(sslip\.io|nip\.io|traefik\.me)$/i.test(host);
}

export function planDomain(host: string, https: boolean, sourceDefault = isGeneratedHost(host)): PlanDomain {
  return sourceDefault ? { host, https, sourceDefault: true } : { host, https };
}

/** Always present: what this plan is and is not. */
export const PLAN_NOTES = [
  'Read-only: nothing was created here and nothing was changed on the source.',
  'Environment variables are listed by name only. Values, passwords, tokens and keys are never written to a plan.',
  'Database contents and volume data are not moved by this step.',
];

/** Remove `user:password@` from a URL; non-URLs pass through unchanged. */
export function stripUserinfo(raw: string): string {
  // Only `scheme://` strings are URLs here: `user:secret@host:repo` would
  // otherwise parse as scheme "user:" and keep its password.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (!u.username && !u.password) return raw;
      u.username = '';
      u.password = '';
      return u.toString();
    } catch {
      // It does not parse (`ssh://user:secret@host:owner/repo`): the userinfo goes by the text, up to the last @ before the path.
      return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/i, '$1');
    }
  }
  // scp-style remotes: `git@host:owner/repo.git` (no password) stays as it is;
  // `user:secret@host…` loses its credentials.
  return raw.replace(/^[^@/\s]+:[^@/\s]*@/, '');
}

/** `KEY=VALUE` lines (Dokploy's env blob) → names only. Comments and blanks skipped. */
export function envNames(blob: string | null | undefined): Array<{ key: string }> {
  const out: Array<{ key: string }> = [];
  const lines = (blob ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    const key = (eq === -1 ? t : t.slice(0, eq)).replace(/^export\s+/, '').trim();
    if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) out.push({ key });
    // The lines inside a quoted value are part of a secret, not names.
    if (eq !== -1) i = multilineDotenvValue(lines, i, t.slice(eq + 1))?.end ?? i;
  }
  return out;
}

/** Each URL or bare host in a list → `{host, https}` (Coolify's comma-separated `fqdn`). */
export function domainsFrom(list: string | null | undefined): PlanDomain[] {
  const out: PlanDomain[] = [];
  for (const part of (list ?? '').split(',')) {
    const t = part.trim();
    if (!t) continue;
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(t) ? t : `http://${t}`);
      if (u.hostname) out.push(planDomain(u.hostname, u.protocol === 'https:'));
    } catch {
      /* not a host */
    }
  }
  return out;
}

/** "512M" / "2g" / "1024" (bytes or MB per source) → megabytes, or undefined. */
export function memToMb(raw: string | number | null | undefined, plainUnit: 'bytes' | 'mb' = 'bytes'): number | undefined {
  if (raw == null || raw === '' || raw === '0' || raw === 0) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)(b?)$/i.exec(String(raw).trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] || m[3] || '').toLowerCase();
  const mb = unit === 'k' ? n / 1024 : unit === 'm' ? n : unit === 'g' ? n * 1024 : unit === 't' ? n * 1024 * 1024 : unit === 'b' ? n / (1024 * 1024) : plainUnit === 'mb' ? n : n / (1024 * 1024);
  return mb >= 1 ? Math.round(mb) : undefined;
}

/** "1.5" cores → 1500 millicores, or undefined. */
export function cpusToMilli(raw: string | number | null | undefined): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : undefined;
}

/** NineDeploy accepts 1..10 replicas. */
export function replicasFor(raw: unknown, issues: PlanIssue[]): number | undefined {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 1) return undefined;
  if (n > 10) {
    issues.push({ level: 'manual', option: 'replicas', detail: `${n} replicas in the source; NineDeploy runs at most 10 per service, so the plan uses 10.` });
    return 10;
  }
  return n;
}

/** The first volume becomes `volumeMount`; any others are listed for a person. */
export function firstVolumeMount(volumes: PlanService['volumes'], issues: PlanIssue[]): string | undefined {
  const named = volumes.filter((v) => v.source !== 'file');
  if (named.length > 1) {
    issues.push({ level: 'manual', option: 'volumes', detail: `${named.length} volumes; a new service gets one at create time (${named[0]!.mountPath}). Attach the others under Volumes & Storage.` });
  }
  for (const f of volumes.filter((v) => v.source === 'file')) {
    issues.push({ level: 'manual', option: 'file mount', detail: `File mount ${f.mountPath}: recreate it under Service → File mounts (its content is not read).` });
  }
  return named[0]?.mountPath;
}

/** The source asked for a password in front of the app: the route NineDeploy adds has none until a person sets it. */
export const HTTP_AUTH_NOT_CARRIED: PlanIssue = { level: 'manual', option: 'httpAuth', detail: 'HTTP basic auth is on in the source and is not carried: set it on the domain in NineDeploy before the cutover, or the app is open to anyone.' };

/** A domain the cutover would route differently than the source does: it stays out of the plan's domains, and is named here. */
export const domainNotCarried = (what: string, why: string): PlanIssue => ({ level: 'manual', option: 'domain', detail: `${what}: ${why}. The plan leaves it out; add it by hand under Service → Domains if you need it.` });

export const DATA_NOT_MOVED: PlanIssue = { level: 'manual', option: 'data', detail: 'Data is not moved by this step: create the database, then restore a dump into it (step 3).' };

export function emptyPlan(kind: SourceKind, url: string, version: string | null, scope: string): ImportPlan {
  return { planVersion: 1, source: { kind, url: stripUserinfo(url), version, scope }, generatedAt: new Date().toISOString(), services: [], databases: [], notes: [...PLAN_NOTES] };
}
