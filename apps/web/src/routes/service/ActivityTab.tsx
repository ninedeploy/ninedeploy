import { useMutation, useQuery } from '@tanstack/react-query';
import { Activity, Download } from 'lucide-react';
import { api, authedFetch } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { downloadBlob, formatDateTime } from '../../lib/format.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, Skeleton } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';
import { auditProblem, auditWords } from '../../lib/auditWords.js';
import { usePanelLayout } from '../../lib/layout.js';
import { useAgo } from '../../lib/useAgo.js';
import { Lamp } from '../../components/RowList.js';

type ActivityRow = { id: number; userId: number | null; action: string; entity: string | null; ts: string };

/** Audit trail for one service (filtered server-side via ?entity=). */
export function ActivityTab({ serviceId, name }: { serviceId: number; name: string }) {
  const t = useT();
  const { toast } = useToast();
  const { isCompact } = usePanelLayout();
  const ago = useAgo();
  // r344: /v1/activity is operator-only (audit rows carry no tenant id). A
  // member's request 403'd and the tab claimed "No recorded activity" —
  // don't ask, and say why instead.
  const isOperator = useAuth().user?.isOperator === true;
  const activity = useQuery({
    queryKey: ['activity', serviceId, name],
    // D3: id-bearing service events (stop/start/restart, deploy.trigger and
    // the deploy outcomes) carry meta.serviceId and an `<name> #<id>` entity;
    // older rows and bare-name events (service.update, ...) only the NAME.
    // `serviceId` makes the server match both — and keeps another service
    // named "<name> #<id>" out of this trail.
    queryFn: async () => (await api.activity.list({ entity: name, serviceId })).entries as ActivityRow[],
    refetchInterval: 10000,
    enabled: isOperator,
  });

  const exportBundle = useMutation({
    mutationFn: async () => {
      const res = await authedFetch(api.services.exportUrl(serviceId));
      if (!res.ok) throw new Error('Export failed');
      downloadBlob(await res.blob(), `${name}-export.json`);
    },
    onSuccess: () => toast(t('Service exported'), 'success'),
    onError: (err) => toast(t('Export failed'), 'error', err),
  });

  return (
    <Card className="mt-5">
      <CardBody>
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
            <Activity size={15} className="text-slate-500" /> {t('Activity')}
          </div>
          <Button size="sm" variant="ghost" onClick={() => exportBundle.mutate()} disabled={exportBundle.isPending}>
            <Download size={13} /> {t('Export bundle')}
          </Button>
        </div>
        {!isOperator ? (
          <p className="py-2 text-xs text-slate-500">{t('The audit trail is visible to instance operators only.')}</p>
        ) : activity.isLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : activity.isError ? (
          <p className="py-2 text-xs text-rose-400">{t('Could not load the audit trail.')}</p>
        ) : !activity.data || activity.data.length === 0 ? (
          <p className="py-2 text-xs text-slate-600">{t('No recorded activity for this service yet.')}</p>
        ) : isCompact ? (
          <ul aria-label={t('Activity')} className="divide-y divide-line">
            {activity.data.map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-2.5 text-sm">
                <Lamp state={auditProblem(r.action) ? 'bad' : r.action === 'deploy.success' ? 'live' : 'off'} />
                <span className="min-w-0 flex-1 truncate" title={r.action}>{t(auditWords(r.action))}</span>
                <time dateTime={r.ts} title={formatDateTime(r.ts)} className="shrink-0 text-dim">{ago(r.ts)}</time>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="space-y-1">
            {activity.data.map((r) => (
              <li
                key={r.id}
                className="flex items-center justify-between rounded-lg bg-white/[0.02] px-3 py-2 text-xs ring-1 ring-inset ring-white/5"
              >
                <span className="font-mono text-slate-300">{r.action}</span>
                <span className="text-slate-500">{formatDateTime(r.ts)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-[11px] text-slate-600">{t('Auto-refreshes every 10s · audit log retained 90 days.')}</p>
      </CardBody>
    </Card>
  );
}
