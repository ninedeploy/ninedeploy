import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { BarChart3, Download } from 'lucide-react';
import type { UsageFigures, WorkspaceUsage } from '@ninedeploy/sdk';
import { api, authedFetch } from '../../lib/api.js';
import { downloadBlob } from '../../lib/format.js';
import { answerError } from '../../lib/failureReason.js';
import { useT } from '../../lib/i18n.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, Select } from '../../components/ui.js';

const WINDOWS = [7, 30, 90] as const;
const num = (n: number, digits = 2) => n.toLocaleString(undefined, { maximumFractionDigits: digits });

/**
 * N17 (workspaces): what this workspace's services used in a window — the
 * usage report's figures for the workspace — for a member to read and for an
 * agency to bill by (Export CSV). The cost is the instance's, so it shows for
 * an instance operator only.
 */
export function WorkspaceUsageCard({ workspaceId }: { workspaceId: number }) {
  const t = useT();
  const { toast } = useToast();
  const [days, setDays] = useState<number>(30);
  const q = useQuery({
    queryKey: ['workspace-usage', workspaceId, days],
    queryFn: () => api.workspaces.usage.get(workspaceId, { days }),
    // A report reads every sample kept: it is not read again on every focus.
    staleTime: 60_000,
    retry: false,
    // Another window keeps the last one on screen while it is read.
    placeholderData: keepPreviousData,
  });

  // A plain link would send no Authorization header (the session is a bearer
  // token): fetch the file with the session and save it, as the backup downloads do.
  const exportCsv = async (usage: WorkspaceUsage) => {
    try {
      const res = await authedFetch(`/v1/workspaces/${workspaceId}/usage/download?days=${days}`);
      if (!res.ok) {
        toast(t('Export failed'), 'error', await answerError(res));
        return;
      }
      downloadBlob(await res.text(), `workspace-${usage.slug}-usage-${days}d.csv`, 'text/csv');
    } catch (err) {
      toast(t('Export failed'), 'error', err);
    }
  };
  if (q.isError || !q.data) return null;
  const usage = q.data;
  const costs = usage.currency !== null;
  const money = (v: number | null) => (v === null ? '—' : `${num(v)} ${usage.currency}`);
  const cells = (f: Pick<UsageFigures, 'cpuCoreHours' | 'memoryGbHours' | 'diskGbHours' | 'egressGb' | 'requests' | 'cost'>, deploys?: number) => (
    <>
      {deploys !== undefined && <td className="py-1.5 pr-3 text-right font-mono">{num(deploys, 0)}</td>}
      <td className="py-1.5 pr-3 text-right font-mono">{num(f.cpuCoreHours)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{num(f.memoryGbHours)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{num(f.diskGbHours)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{num(f.egressGb, 3)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{num(f.requests, 0)}</td>
      {costs && <td className="py-1.5 text-right font-mono">{money(f.cost)}</td>}
    </>
  );

  return (
    <Card className="mt-6" data-testid="workspace-usage">
      <CardBody className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
            <BarChart3 size={14} /> {t('Usage')}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label={t('Window')} className="w-auto min-w-36" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
              {WINDOWS.map((d) => (
                <option key={d} value={d}>
                  {t('Last {days} days', { days: d })}
                </option>
              ))}
            </Select>
            <Button variant="secondary" size="sm" onClick={() => void exportCsv(usage)}>
              <Download size={13} /> {t('Export CSV')}
            </Button>
          </div>
        </div>
        {usage.services.length === 0 ? (
          <p className="text-xs text-slate-500">{t('No service is in this workspace yet.')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="whitespace-nowrap py-1 pr-3 font-medium">{t('Name')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('Deploys')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('CPU (core-hours)')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('Memory (GiB-hours)')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('Disk (GB-hours)')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('Egress (GB)')}</th>
                  <th className="py-1 pr-3 text-right font-medium">{t('Requests')}</th>
                  {costs && <th className="py-1 text-right font-medium">{t('Cost')}</th>}
                </tr>
              </thead>
              <tbody className="text-slate-300">
                {usage.services.map((s) => (
                  <tr key={s.serviceId} className="border-t border-white/5">
                    <td className="whitespace-nowrap py-1.5 pr-3 font-medium text-slate-200">{s.name}</td>
                    {cells(s, s.deploys)}
                  </tr>
                ))}
              </tbody>
              <tfoot className="text-slate-200">
                <tr className="border-t border-white/10">
                  <td className="py-1.5 pr-3 font-medium">{t('Total')}</td>
                  {cells(usage.totals, usage.services.reduce((sum, s) => sum + s.deploys, 0))}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {usage.days > usage.historyDays && (
          <p className="text-xs text-amber-300">
            {t('CPU and memory are kept for {kept} days, so the rest of this window does not count them.', { kept: usage.historyDays })}
          </p>
        )}
        {!usage.trafficAnalytics && <p className="text-xs text-slate-500">{t('Traffic analytics is off: bandwidth and requests are not counted.')}</p>}
        <p className="text-xs text-slate-500">{t('A service in several workspaces counts in each.')}</p>
        {!costs && <p className="text-xs text-slate-500">{t('Costs are shown to instance operators only.')}</p>}
      </CardBody>
    </Card>
  );
}
