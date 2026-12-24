import type { ReactNode } from 'react';
import type { ServiceDetail } from '@ninedeploy/sdk';
import { useT } from '../../lib/i18n.js';
import { useWatchedQuery } from '../../lib/watchQuery.js';
import { CardFold } from '../../components/CardFold.js';

/**
 * A3 compact layout: the Settings cards a service rarely needs, folded under
 * "More settings". A card whose feature is ON never folds: maintenance on, a
 * restart limit, Git polling, a canary or a Swarm placement change what the
 * service does, and a person looking for why must not find it hidden.
 *
 * The cards that load their own state (maintenance, restart limit, inline
 * Dockerfile, registry hook, Git polling) are mounted even while folded, so their queries
 * run exactly as in the classic layout; this hook only watches the same cache
 * entries (lib/watchQuery.ts: it never fetches). Such a card moves out of the fold
 * when its data says it is on.
 *
 * Kept visible in every case: what a person changes often (service fields,
 * limits, scaling, sleep), alerts that render only when there is something
 * to act on (recovery, move), the deploy hook, forward auth (its state is
 * per domain), and the capability limits notice.
 */
export type FoldKey =
  | 'target' | 'buildPlacement' | 'orchestrator' | 'inlineDockerfile' | 'containerOptions' | 'canary'
  | 'statusBadge' | 'registryHook' | 'commitStatus' | 'restartLimit' | 'gitPoll' | 'maintenance';

export function useFeaturesOn(svc: ServiceDetail): Set<FoldKey> {
  const maintenance = useWatchedQuery<{ maintenance: unknown }>(['maintenance', svc.id]).data;
  const pages = useWatchedQuery<{ pages: Record<string, unknown> }>(['error-pages', svc.id]).data;
  const restart = useWatchedQuery<{ limit: unknown }>(['restart-limit', svc.id]).data;
  const poll = useWatchedQuery<{ poll: unknown }>(['git-poll', svc.id]).data;
  const dockerfile = useWatchedQuery<{ content: string | null }>(['inline-dockerfile', svc.id]).data;
  const registry = useWatchedQuery<{ enabled: boolean }>(['registry-hook', svc.id]).data;

  const on = new Set<FoldKey>();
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
  return on;
}

/** The fold itself. Its cards stay mounted while closed (see above). */
export function SettingsFold({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <CardFold id="service-more-settings" title={t('More settings')} hint={t('Placement, container options, canary, hooks, Git polling, maintenance and restart limit')}>
      {children}
    </CardFold>
  );
}
