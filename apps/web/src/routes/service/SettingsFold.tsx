import type { ServiceDetail } from '@ninedeploy/sdk';
import { msg } from '../../lib/i18n.js';
import { useWatchedQuery, useWatchedSome } from '../../lib/watchQuery.js';

/**
 * Compact layout: the Settings cards stand in groups that start closed, and the
 * line of a closed group names every feature in it that is ON. Maintenance, a
 * restart limit, Git polling, a canary or a Swarm placement change what the
 * service does, and a person looking for why must not find it hidden.
 *
 * The cards stay mounted while their group is closed, so their queries run
 * exactly as in the classic layout; this hook only watches the same cache
 * entries (lib/watchQuery.ts: it never fetches).
 */
export type Feature =
  | 'target' | 'buildPlacement' | 'orchestrator' | 'inlineDockerfile' | 'containerOptions' | 'canary'
  | 'statusBadge' | 'registryHook' | 'commitStatus' | 'restartLimit' | 'gitPoll' | 'maintenance'
  | 'previews' | 'deployHook' | 'autoscale' | 'sleep' | 'signIn';

/** What a closed group calls a feature that is on: the name on its card. */
export const FEATURE_NAME: Record<Feature, string> = {
  target: msg('Target node'),
  buildPlacement: msg('Build placement'),
  orchestrator: msg('Swarm'),
  inlineDockerfile: msg('Dockerfile'),
  containerOptions: msg('Container options'),
  canary: msg('Canary releases'),
  statusBadge: msg('Status badge'),
  registryHook: msg('Registry webhook'),
  commitStatus: msg('Commit status'),
  restartLimit: msg('Restart limit'),
  gitPoll: msg('Git polling'),
  maintenance: msg('Maintenance or error pages'),
  previews: msg('PR previews'),
  deployHook: msg('Deploy hook'),
  autoscale: msg('Autoscaling'),
  sleep: msg('Sleep when idle'),
  signIn: msg('Panel sign-in'),
};

export function useFeaturesOn(svc: ServiceDetail): Set<Feature> {
  const maintenance = useWatchedQuery<{ maintenance: unknown }>(['maintenance', svc.id]).data;
  const pages = useWatchedQuery<{ pages: Record<string, unknown> }>(['error-pages', svc.id]).data;
  const restart = useWatchedQuery<{ limit: unknown }>(['restart-limit', svc.id]).data;
  const poll = useWatchedQuery<{ poll: unknown }>(['git-poll', svc.id]).data;
  const dockerfile = useWatchedQuery<{ content: string | null }>(['inline-dockerfile', svc.id]).data;
  const registry = useWatchedQuery<{ enabled: boolean }>(['registry-hook', svc.id]).data;
  const hook = useWatchedQuery<{ enabled: boolean }>(['deploy-hook', svc.id]).data;
  const badge = useWatchedQuery<{ enabled: boolean }>(['badge', svc.id]).data;
  const commits = useWatchedQuery<{ enabled: boolean }>(['commit-status', svc.id]).data;
  const domains = useWatchedQuery<{ id: number }[]>(['domains', svc.id]).data;
  const signIn = useWatchedSome<{ forwardAuth: unknown }>((domains ?? []).map((d) => ['forward-auth', d.id]), (view) => view.forwardAuth != null);

  const on = new Set<Feature>();
  if (svc.serverId != null) on.add('target');
  const p = svc.placement;
  if (p && ((p.buildOn ?? 'target') !== 'target' || p.buildServerId != null || p.pushRegistrySourceId != null)) on.add('buildPlacement');
  if (svc.orchestrator === 'swarm' || p?.orchestrator === 'swarm') on.add('orchestrator');
  const o = svc.runtimeOptions;
  if (o && (o.gpus != null || o.shmSizeMb != null || o.init === true || o.ulimitNofile != null || (o.capAdd?.length ?? 0) > 0)) on.add('containerOptions');
  if (svc.canary != null) on.add('canary');
  if (maintenance?.maintenance != null || Object.keys(pages?.pages ?? {}).length > 0) on.add('maintenance');
  if (restart?.limit != null) on.add('restartLimit');
  if (poll?.poll != null) on.add('gitPoll');
  if (dockerfile?.content) on.add('inlineDockerfile');
  if (registry?.enabled) on.add('registryHook');
  if (hook?.enabled) on.add('deployHook');
  if (badge?.enabled) on.add('statusBadge');
  if (commits?.enabled) on.add('commitStatus');
  if (svc.previewDeploymentsEnabled) on.add('previews');
  if (svc.autoscale != null) on.add('autoscale');
  if (svc.sleepAfterMinutes != null) on.add('sleep');
  if (signIn) on.add('signIn');
  return on;
}
