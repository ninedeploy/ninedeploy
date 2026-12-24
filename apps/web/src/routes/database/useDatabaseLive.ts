import { useQuery } from '@tanstack/react-query';
import type { DatabaseDetail } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';

/** What THIS database's container uses now, or why that is not known (polls only while it runs). */
export function useDatabaseLive(db: DatabaseDetail) {
  const t = useT();
  const stats = useQuery({
    queryKey: ['database-live-stats', db.id, db.serverId],
    queryFn: () => api.stats.snapshot({ databaseId: db.id }),
    enabled: db.status === 'running',
    refetchInterval: 3000,
  });
  const resource = stats.data?.resource;
  const live = !stats.isError && resource?.state === 'live' && resource.id === db.id && resource.serverId === (db.serverId ?? null)
    ? stats.data?.containers.find((c) => c.kind === 'database' && c.refId === db.id) : undefined;
  const message = stats.isError ? t('Live metrics could not be loaded. Retry the snapshot.')
    : stats.isLoading || resource?.state === 'pending' ? t('Waiting for the first resource sample…')
    : resource?.state === 'stale' ? t('The last resource sample is out of date. Waiting for a fresh sample…')
    : t('Live metrics are unavailable. Waiting for the next collection.');
  return { stats, resource, live, message };
}
