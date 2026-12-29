import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LogDrainPausedSource } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { formatBytes, formatDateTime } from '../lib/format.js';
import { useT, type Translate } from '../lib/i18n.js';
import { useToast } from './Toast.js';
import { useState } from 'react';
import { Button, ConfirmDialog } from './ui.js';

const QUEUE_KEY = (id: number) => ['log-drain-queue', id] as const;
const useQueue = (id: number) => useQuery({ queryKey: QUEUE_KEY(id), queryFn: () => api.logDrains.queue(id), refetchInterval: 10000, retry: false });

/** N15: what the shipper writes when a delivery fails, in words an operator can act on. */
function failingText(t: Translate, batches: number, error: string | null): string {
  const status = /^http_(\d{3})$/.exec(error ?? '');
  if (status) return t('Delivery is failing: the destination answered HTTP {status}. {n} batches are kept and retried.', { status: status[1] ?? '', n: batches });
  if (error === 'transport_error') return t('Delivery is failing: the connection to the destination failed. {n} batches are kept and retried.', { n: batches });
  if (error === 'delivery_unavailable') return t('Delivery is failing: the destination could not be reached. {n} batches are kept and retried.', { n: batches });
  if (error === 'key_or_payload_unavailable') return t('Delivery is failing: a queued batch can no longer be decrypted. {n} batches are kept and retried.', { n: batches });
  return t('Delivery is failing: {error}. {n} batches are kept and retried.', { error: error ?? '', n: batches });
}

function retryText(t: Translate, nextRetryAt: string | null): string {
  if (nextRetryAt === null) return '';
  const at = Date.parse(nextRetryAt);
  // The shipper runs every ten seconds: a time already past is tried on its next run.
  if (!Number.isFinite(at) || at <= Date.now()) return t('The next delivery attempt is due now.');
  return t('The next delivery attempt is at {time}.', { time: formatDateTime(at) });
}

function pausedText(t: Translate, source: LogDrainPausedSource): string {
  const name = source.serviceName ?? `#${source.serviceId}`;
  if (source.reason === 'queue_full') return t('Capture for {service} ({runtime}) is paused: the queue is full.', { service: name, runtime: source.runtimeKey });
  if (source.reason === 'line_too_large') return t('Capture for {service} ({runtime}) is paused: a log line exceeds the batch limit.', { service: name, runtime: source.runtimeKey });
  return t('Capture for {service} ({runtime}) is paused: {reason}.', { service: name, runtime: source.runtimeKey, reason: source.reason });
}

/**
 * N15: at a glance, on a drain's card, what its delivery is doing — failing, paused, or holding a queue.
 * Reads the same query the queue below it does, so the card costs no extra request.
 */
export function LogDrainHealth({ id }: { id: number }) {
  const t = useT();
  const data = useQueue(id).data;
  if (!data) return null;
  if (data.failingBatches > 0) return <span className="rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">{t('Delivery failing')}</span>;
  if (data.pausedSources > 0) return <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">{t('Capture paused')}</span>;
  if (data.pendingEntries > 0) return <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">{t('{n} queued lines', { n: data.pendingEntries })}</span>;
  return null;
}

export function LogDrainQueue({ id, enabled }: { id: number; enabled: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const key = QUEUE_KEY(id);
  const queue = useQueue(id);
  const [asking, setAsking] = useState(false);
  const retry = useMutation({
    mutationFn: () => api.logDrains.retryQueue(id),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: key }); toast(t('Delivery will retry on the next cycle'), 'success'); },
    onError: (err) => toast(t('Could not schedule delivery retry'), 'error', err),
  });
  const discard = useMutation({
    mutationFn: () => api.logDrains.discardQueue(id),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: key }); toast(t('Queued log batches discarded'), 'success'); },
    onError: (err) => toast(t('Could not discard queued logs'), 'error', err),
  });
  if (queue.isError) return <p className="border-t border-white/5 px-4 py-3 text-xs text-amber-300">{t('Delivery queue unavailable')}</p>;
  if (!queue.data) return null;
  const data = queue.data;
  const paused = data.paused ?? [];
  return <div className="space-y-2 border-t border-white/5 px-4 py-3 text-xs text-slate-400">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>{t('{lines} queued lines · {batches} batches · {size}', { lines: data.pendingEntries, batches: data.pendingBatches, size: formatBytes(data.payloadBytes) })}</span>
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={!enabled || !data.pendingBatches || data.blockedBatches === data.pendingBatches || retry.isPending} onClick={() => retry.mutate()}>{t('Retry delivery')}</Button>
        <Button size="sm" variant="secondary" disabled={!data.pendingBatches || discard.isPending} onClick={() => setAsking(true)}>{t('Discard queue')}</Button>
      </div>
    </div>
    {data.oldestAt && <p>{t('Oldest queued batch: {time}', { time: formatDateTime(data.oldestAt) })}</p>}
    {data.blockedBatches > 0 && <p className="text-amber-300">{t('{n} batches are bound to previous destination or credential settings. Restore those settings to deliver them, or discard the queue.', { n: data.blockedBatches })}</p>}
    {data.failingBatches > 0 && <p className="text-rose-300">{failingText(t, data.failingBatches, data.lastError)} {retryText(t, data.nextRetryAt)}</p>}
    {data.pausedSources > 0 && <div className="text-amber-300">
      <p>{t('Capture paused for {n} sources because the queue is full or a log line exceeds the batch limit. Uncaptured logs remain subject to container log rotation.', { n: data.pausedSources })}</p>
      {paused.length > 0 && <ul className="list-disc space-y-0.5 pl-4">
        {paused.map((source) => <li key={source.runtimeKey}>{pausedText(t, source)}</li>)}
      </ul>}
    </div>}
    {!enabled && data.pendingBatches > 0 && <p>{t('Delivery is paused while this destination is disabled. Its queue is retained.')}</p>}
    <ConfirmDialog
      open={asking}
      title={t('Discard the logs that wait here?')}
      message={t('{lines} lines were not sent yet. They are deleted and cannot be recovered.', { lines: data.pendingEntries })}
      confirmLabel={t('Discard queue')}
      onConfirm={() => {
        discard.mutate();
        setAsking(false);
      }}
      onClose={() => setAsking(false)}
    />
  </div>;
}
