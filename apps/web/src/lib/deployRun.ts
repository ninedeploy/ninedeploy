import type { CreateServiceInput, UpdateServiceInput } from '@ninedeploy/schemas';
import { api } from './api.js';
import type { Translate } from './i18n.js';

export interface EnvRow { key: string; value: string; secret: boolean }

/**
 * r208: what a failed deploy already created. Create, variables and trigger
 * are separate requests; a retry resumes from here instead of creating the
 * service a second time and failing on `slug_taken`.
 */
export interface DeployProgress {
  serviceId: number;
  sent: CreateServiceInput;
  envDone: Map<string, string>;
  githubLinked?: string;
  domainDone?: string;
}

export interface DeployPlan {
  wanted: CreateServiceInput;
  env: EnvRow[];
  /** The person's own domain, as typed; empty for none. */
  domain: string;
  /** Set when a GitHub App credential and one of its repositories are picked. */
  githubApp: { sourceId: number; repoId?: number } | null;
}

/**
 * Create (or correct) the service, give it its domain and variables, and
 * start the first deploy. Shared by the wizard and the one-page deploy, so
 * both resume the same way after a failed step.
 */
export async function runServiceDeploy(
  ref: { current: DeployProgress | null },
  plan: DeployPlan,
  { t, toast }: { t: Translate; toast: (message: string, tone: 'info' | 'error') => void },
): Promise<{ serviceId: number; deploymentId: number }> {
  const { wanted } = plan;
  if (ref.current && JSON.stringify(wanted) !== JSON.stringify(ref.current.sent)) {
    // The form was corrected after the service was made: it gets the correction before it is deployed.
    const { serviceId, sent } = ref.current;
    await api.services.update(serviceId, correction(sent, wanted));
    if (JSON.stringify(sent.tagProjectIds) !== JSON.stringify(wanted.tagProjectIds)) {
      // Best effort, like the domain below: a member may not retag a service, and the deploy does not depend on it.
      try {
        const tags = await api.serviceTags.get(serviceId);
        await api.serviceTags.set(serviceId, {
          projectIds: wanted.tagProjectIds ?? [],
          workspaceIds: tags.workspaces.map((w) => w.id),
          labelIds: tags.labels.map((l) => l.id),
        });
      } catch (err) {
        toast(t('Project not changed: {error}', { error: err instanceof Error ? err.message : String(err) }), 'error');
      }
    }
    ref.current.sent = wanted;
  }
  const svc = ref.current ? { id: ref.current.serviceId } : await api.services.create(wanted);
  ref.current ??= { serviceId: svc.id, sent: wanted, envDone: new Map() };
  const progress = ref.current;
  // The user's own domain. Best effort, like the GitHub link below: the
  // service exists either way, and the Network tab can add it later. A
  // member's name outside the instance zone comes back pending a TXT proof.
  const host = cleanHost(plan.domain);
  if (host && progress.domainDone !== host) {
    try {
      const created = await api.domains.create(svc.id, { hostname: host });
      if (created.status === 'pending') toast(t("{host} needs a DNS TXT proof — see the service's Network tab", { host }), 'info');
    } catch (err) {
      toast(t('Domain {host} skipped: {error}', { host, error: err instanceof Error ? err.message : String(err) }), 'error');
    }
    progress.domainDone = host;
  }
  // 0.13: a GitHub App source links the service to the picked repository
  // by its numeric id, so App webhooks route to it from the first push.
  // Best effort: the first clone links it lazily anyway, so a refusal
  // here (installation lost the repo, operator-only route) is a warning.
  const appRepo = plan.githubApp;
  if (appRepo && progress.githubLinked !== JSON.stringify(appRepo)) {
    try {
      await api.services.github.link(svc.id, appRepo);
    } catch (err) {
      toast(t('GitHub App link skipped: {error}', { error: err instanceof Error ? err.message : String(err) }), 'error');
    }
    progress.githubLinked = JSON.stringify(appRepo);
  }
  for (const e of plan.env) {
    // An existing variable is replaced, so a corrected value is sent again.
    const sent = JSON.stringify([e.value, e.secret]);
    if (e.key.trim() && progress.envDone.get(e.key) !== sent) {
      await api.env.create(svc.id, {
        key: e.key,
        value: e.value,
        isSecret: e.secret,
      });
      progress.envDone.set(e.key, sent);
    }
  }
  const deployment = await api.deploys.trigger(svc.id);
  return { serviceId: svc.id, deploymentId: deployment.deploymentId };
}

/** What a service made from `sent` needs to become the one `wanted` describes; a field that was emptied since is cleared. */
export function correction(sent: CreateServiceInput, wanted: CreateServiceInput): UpdateServiceInput {
  const { tagProjectIds: _t, tagWorkspaceIds: _w, tagLabelIds: _l, templateId: _i, reuseExisting: _r, build, ...now } = wanted;
  const emptied: UpdateServiceInput = {
    ...(sent.sourceId != null && now.sourceId == null ? { sourceId: null } : {}),
    ...(sent.serverId != null && now.serverId == null ? { serverId: null } : {}),
    ...(sent.publishedPort != null && now.publishedPort == null ? { publishedPort: null } : {}),
    ...(sent.environmentId != null && now.environmentId == null ? { environmentId: null } : {}),
    ...(sent.volumeMount && !now.volumeMount ? { volumeMount: '' } : {}),
    ...(sent.cpuShares && now.cpuShares == null ? { cpuShares: 0 } : {}),
    ...(sent.memLimitMb && now.memLimitMb == null ? { memLimitMb: 0 } : {}),
  };
  const patch = Object.fromEntries(Object.entries(now).filter(([key, value]) => value !== undefined && value !== sent[key as keyof CreateServiceInput]));
  const { buildPack = 'auto', baseDir = '/', installCmd = '', buildCmd = '', startCmd = '', ...paths } = build ?? {};
  return {
    ...patch,
    ...emptied,
    ...(JSON.stringify(build) === JSON.stringify(sent.build) ? {} : { build: { buildPack, baseDir, installCmd, buildCmd, startCmd, ...paths } }),
  };
}

/** A pasted URL or `host:port` reduced to the hostname the domains API takes. */
export function cleanHost(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (!value) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      // Malformed URL: fall through to the scheme-less cleanup below.
    }
  }
  value = value.split(/[/?#]/)[0] ?? '';
  return value.replace(/:\d+$/, '').replace(/\.$/, '');
}
