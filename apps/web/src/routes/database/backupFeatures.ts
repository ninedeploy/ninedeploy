import { useState } from 'react';
import type { DatabaseStandbyInfo } from '@ninedeploy/sdk';
import { useWatchedQuery } from '../../lib/watchQuery.js';

/**
 * Which cards of the Backups tab are in use. As on a service's settings
 * (SettingsFold), the cards load their own state even while folded; this only
 * watches the same cache entries and never fetches.
 *
 * A card that was on stays on until the page is left. Moving a card loads it
 * again, and a state that cannot be read is "pending" while it loads: without
 * this the card would move in and out for ever.
 */
export function useBackupFeaturesOn(dbId: number): Set<string> {
  const replicas = useWatchedQuery<{ replicas: unknown[] }>(['backup-replicas', dbId]);
  const pitr = useWatchedQuery<{ enabled: boolean }>(['database-pitr', dbId]);
  const remote = useWatchedQuery<{ settings: { enabled?: boolean } | null }>(['database-pitr-remote', dbId]);
  const standby = useWatchedQuery<{ standby: DatabaseStandbyInfo | null }>(['database-standby', dbId]);
  const on = new Set<string>();
  if ((replicas.data?.replicas.length ?? 0) > 0) on.add('replicas');
  // A state that could not be read may be one that is on.
  if (pitr.data?.enabled || pitr.isError) on.add('pitr');
  if (remote.data?.settings?.enabled || remote.isError) on.add('remote-pitr');
  if (standby.data?.standby != null || standby.isError) on.add('standby');
  const [seen, setSeen] = useState(on);
  if ([...on].every((id) => seen.has(id))) return seen;
  const all = new Set([...seen, ...on]);
  setSeen(all);
  return all;
}
