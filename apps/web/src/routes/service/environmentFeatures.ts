import { useState } from 'react';
import { useWatchedQuery } from '../../lib/watchQuery.js';

/**
 * Which of the tab's extra cards this service uses, by the first answer of
 * each. The cards load their own state even while folded; this only watches
 * the same cache entries and never fetches.
 *
 * Decided once, unlike on the Backups tab: a new webhook shows its secret one
 * time only, and a card that moved because it is now in use would lose it.
 */
export function useEnvironmentFeaturesOn(serviceId: number, previewsEnabled: boolean): Set<string> {
  const hooks = useWatchedQuery<unknown[]>(['webhooks', serviceId]);
  const jobs = useWatchedQuery<unknown[]>(['jobs', serviceId]);
  const preview = useWatchedQuery<unknown[]>(['preview-env', serviceId]);
  const [decided, setDecided] = useState<Record<string, boolean>>({});
  const fresh: Record<string, boolean> = {};
  for (const [id, q, extra] of [['hooks', hooks, false], ['jobs', jobs, false], ['preview', preview, previewsEnabled]] as const) {
    // One that could not be read may be in use.
    if (decided[id] === undefined && (q.data !== undefined || q.isError)) fresh[id] = extra || q.isError || (q.data?.length ?? 0) > 0;
  }
  const all = { ...decided, ...fresh };
  if (Object.keys(fresh).length > 0) setDecided(all);
  return new Set(Object.keys(all).filter((id) => all[id]));
}
