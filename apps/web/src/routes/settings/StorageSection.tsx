import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, useEffect } from 'react';
import { HardDrive, Sparkles } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useToast } from '../../components/Toast.js';
import { msg, useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';
import { formatDateTime } from '../../lib/format.js';
import { Button, Card, CardBody, ConfirmDialog, ErrorCard, Input, Switch, cn } from '../../components/ui.js';
import type { AutoPruneConfigUpdateInput } from '@ninedeploy/sdk';

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / k ** i).toFixed(1)} ${sizes[i]}`;
}

interface StorageFormState {
  enabled: boolean;
  thresholdPercent: number;
  pruneImages: boolean;
  pruneBuildCache: boolean;
  pruneContainers: boolean;
  pruneVolumes: boolean;
  maxAgeHours: number;
}

const DEFAULT_CONFIG: StorageFormState = {
  enabled: true,
  thresholdPercent: 85,
  pruneImages: true,
  pruneBuildCache: true,
  pruneContainers: true,
  pruneVolumes: false,
  maxAgeHours: 168,
};

const TARGETS = [
  { key: 'pruneImages', label: msg('Unused Docker images'), note: msg('An image that a stopped service or a recorded release needs stays.') },
  { key: 'pruneBuildCache', label: msg('Build cache'), note: msg('The next build of each service takes longer.') },
  { key: 'pruneContainers', label: msg('Stopped containers'), note: msg('Also those that the panel did not make. A service you stopped here stays.') },
  { key: 'pruneVolumes', label: msg('Unused volumes without a name'), note: msg('Of any age. Their data is gone for good.') },
] as const;

export function StorageSection() {
  const { isCompact } = usePanelLayout();
  const [asking, setAsking] = useState(false);
  const formId = useId();
  const qc = useQueryClient();
  const { toast } = useToast();
  const t = useT();

  const pruneStatus = useQuery({
    queryKey: ['auto-prune-status'],
    queryFn: () => api.housekeeping.getAutoPrune(),
  });

  const [form, setForm] = useState<StorageFormState>(DEFAULT_CONFIG);

  useEffect(() => {
    if (pruneStatus.data) {
      setForm({
        enabled: pruneStatus.data.enabled,
        thresholdPercent: pruneStatus.data.thresholdPercent,
        pruneImages: pruneStatus.data.pruneImages,
        pruneBuildCache: pruneStatus.data.pruneBuildCache,
        pruneContainers: pruneStatus.data.pruneContainers,
        pruneVolumes: pruneStatus.data.pruneVolumes,
        maxAgeHours: pruneStatus.data.maxAgeHours,
      });
    }
  }, [pruneStatus.data]);

  const updateConfig = useMutation({
    mutationFn: (data: AutoPruneConfigUpdateInput) => api.housekeeping.updateAutoPrune(data),
    onSuccess: (updated) => {
      qc.invalidateQueries({ queryKey: ['auto-prune-status'] });
      toast(updated.enabled ? t('Saved: cleans up when the disk is {percent}% full', { percent: updated.thresholdPercent }) : t('Saved: the panel does not clean up by itself'), 'success');
    },
    onError: (err) => toast(t('Could not save the cleanup settings'), 'error', err),
  });

  const runPrune = useMutation({
    mutationFn: () => api.housekeeping.runPrune(),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['auto-prune-status'] });
      setAsking(false);
      const freed = formatBytes(res.freedBytes);
      // The server goes on with the next target when one fails, and says so only here.
      if (Object.values(res.details).some((line) => line?.endsWith('failed or skipped'))) toast(t('Cleaned up {freed}, but not everything could be cleaned', { freed }), 'error');
      else toast(t('Cleaned up {freed}', { freed }), 'success');
    },
    onError: (err) => {
      setAsking(false);
      toast(t('Failed to execute disk cleanup'), 'error', err);
    },
  });

  const data = pruneStatus.data;
  // What a cleanup now would remove: the saved targets, not the unsaved ticks below.
  const saved = TARGETS.filter(({ key }) => data?.[key]);
  const usedPercent = data ? data.diskUsedPercent : 0;
  const totalGb = data ? (data.diskTotalBytes / 1024 / 1024 / 1024).toFixed(1) : '0';
  const freeGb = data ? (data.diskFreeBytes / 1024 / 1024 / 1024).toFixed(1) : '0';

  const gaugeColor =
    usedPercent > 85 ? 'bg-rose-500' : usedPercent > 70 ? 'bg-amber-500' : 'bg-emerald-500';

  // Compact: the page title already says it.
  const header = !isCompact && (
    <div>
      <h2 className="text-lg font-medium text-slate-100">{t('Storage and cleanup')}</h2>
      <p className="text-xs text-slate-400">
        {t('How full the disk is, and what the panel removes when it gets too full.')}
      </p>
    </div>
  );

  // r562: the form starts from DEFAULT_CONFIG and only takes the server's
  // values once they load. On a failed load it showed a 0 GB gauge and a
  // working Save that wrote those defaults over the real configuration.
  if (pruneStatus.isError && !data) {
    return (
      <div className="space-y-6">
        {header}
        <ErrorCard title={t('Could not load the storage settings')} error={pruneStatus.error} onRetry={() => void pruneStatus.refetch()} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}

      {/* Disk Usage Overview */}
      <Card>
        <CardBody className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                <HardDrive size={20} />
              </div>
              <div>
                <span className="text-xs font-medium text-slate-400">{t('Disk of the server')}</span>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-bold text-slate-100">{usedPercent}%</span>
                  <span className="text-xs text-slate-400">{t('used of {total} GB ({free} GB free)', { total: totalGb, free: freeGb })}</span>
                </div>
              </div>
            </div>

            <Button
              size="sm"
              variant="secondary"
              disabled={runPrune.isPending || !data || saved.length === 0}
              onClick={() => setAsking(true)}
              className="gap-1.5"
            >
              <Sparkles size={14} />
              {t('Clean up now')}
            </Button>
          </div>

          <div className="h-3 w-full overflow-hidden rounded-full bg-black/40 border border-white/10 p-0.5">
            <div
              className={cn('h-full rounded-full transition-all duration-500', gaugeColor)}
              style={{ width: `${Math.min(usedPercent, 100)}%` }}
            />
          </div>

          {data && data.lastPrunedAt && (
            <div className="flex items-center justify-between border-t border-white/[0.06] pt-3 text-xs text-slate-400">
              <span>{t('Last cleanup: {when}', { when: formatDateTime(data.lastPrunedAt) })}</span>
              {data.lastFreedBytes != null && (
                <span>{t('Freed:')} <strong className="text-slate-200">{formatBytes(data.lastFreedBytes)}</strong></span>
              )}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Auto-Prune Configuration */}
      <Card>
        <CardBody className="space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-medium text-slate-200">{t('Clean up by itself')}</h3>
              <p className="text-xs text-slate-400">{t('The panel looks at the disk every hour and cleans up when it is fuller than the limit.')}</p>
            </div>
            <Switch checked={form.enabled} disabled={!data} onChange={(enabled) => setForm((prev) => ({ ...prev, enabled }))} label={t('Clean up by itself')} />
          </div>

          <div className="space-y-4 pt-2 border-t border-white/[0.06]">
            <div>
              <div className="flex justify-between text-xs font-medium text-slate-300 mb-1.5">
                <span>{t('Clean up when the disk is this full')}</span>
                <span className="text-indigo-400 font-bold">{form.thresholdPercent}%</span>
              </div>
              <input
                type="range"
                aria-label={t('Clean up when the disk is this full')}
                min={50}
                max={95}
                step={5}
                value={form.thresholdPercent}
                onChange={(e) => {
                  const val = parseInt(e.target.value, 10);
                  setForm((prev) => ({ ...prev, thresholdPercent: val }));
                }}
                className="w-full h-2 rounded-lg bg-black/40 accent-indigo-500 cursor-pointer"
              />
              <div className="flex justify-between text-[10px] text-slate-500 mt-1">
                <span>{t('50%: cleans often')}</span>
                <span>{t('85%: recommended')}</span>
                <span>{t('95%: only when nearly full')}</span>
              </div>
            </div>

            <div>
              <label htmlFor={`${formId}-age`} className="mb-1 block text-xs font-medium text-slate-300">{t('Keep what is newer than (hours)')}</label>
              <Input
                id={`${formId}-age`}
                type="number"
                aria-label={t('Keep what is newer than (hours)')}
                min={1}
                max={720}
                value={form.maxAgeHours}
                onChange={(e) => {
                  const val = e.target.valueAsNumber || 168;
                  setForm((prev) => ({ ...prev, maxAgeHours: val }));
                }}
              />
              <p className="text-[11px] text-slate-500 mt-1">{t('168 hours are 7 days. It holds for images, build cache and stopped containers.')}</p>
            </div>

            <div className="space-y-2 pt-2">
              <span className="block text-xs font-medium text-slate-300">{t('What to remove')}</span>
              <div className="grid gap-3 sm:grid-cols-2">
                {TARGETS.map(({ key, label, note }) => (
                  <label key={key} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/[0.06] bg-black/20 p-3 hover:bg-black/30">
                    <input
                      type="checkbox"
                      checked={form[key]}
                      onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.checked }))}
                      className="mt-0.5 rounded accent-indigo-500"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm text-slate-200">{t(label)}</span>
                      <span className="block text-xs text-slate-500">{t(note)}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="flex justify-end pt-3">
              <Button
                // r562: never before the real config has loaded (see above).
                disabled={updateConfig.isPending || !data}
                onClick={() => updateConfig.mutate(form)}
              >
                {updateConfig.isPending ? t('Saving…') : t('Save cleanup settings')}
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

      <ConfirmDialog
          open={asking}
          title={t('Clean up the disk now?')}
          message={`${t('This removes from the server: {targets}.', { targets: saved.map(({ label }) => t(label)).join(', ') })}${data?.pruneContainers ? ` ${t('Stopped containers of other programs on this server go too.')}` : ''}${data?.pruneVolumes ? ` ${t('Data in volumes without a name cannot be brought back.')}` : ''}`}
          confirmLabel={t('Clean up')}
          confirmDisabled={runPrune.isPending}
          onConfirm={() => runPrune.mutate()}
          onClose={() => setAsking(false)}
      />
    </div>
  );
}
