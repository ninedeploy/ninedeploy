import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { SquareTerminal } from 'lucide-react';
import type { TerminalSession, TerminalSessionStatus, TerminalTargetKind } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatBytes, formatDateTime } from '../lib/format.js';
import { useToast } from '../components/Toast.js';
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorCard, PageHeader, Select, Skeleton } from '../components/ui.js';
import { stateWord } from '../lib/stateWord.js';
import { msg, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { SECOND_ACTION } from '../components/PageActions.js';
import { Lamp, PlainRow, RowList } from '../components/RowList.js';

const STATUS_TONE: Record<TerminalSessionStatus, 'emerald' | 'amber' | 'neutral' | 'rose'> = {
  active: 'emerald',
  pending: 'amber',
  ended: 'neutral',
  expired: 'neutral',
  failed: 'rose',
};

const TARGETS: Record<TerminalTargetKind, string> = { service: msg('Service'), database: msg('Database'), container: msg('Container'), host: msg('The server itself') };

/** End reasons as an operator reads them. */
const END_REASONS: Record<string, string> = {
  shell_exited: msg('shell exited'),
  client_closed: msg('closed by the user'),
  idle: msg('idle timeout'),
  max_duration: msg('maximum length'),
  terminated: msg('terminated by an operator'),
  revoked: msg('access revoked'),
  too_many_sessions: msg('too many sessions'),
  target_unreachable: msg('target unreachable'),
  frame_too_large: msg('frame too large'),
  panel_restart: msg('panel restarted'),
  context_lost: msg('session context lost'),
};

export const endReasonLabel = (reason: string | null): string => (reason ? (END_REASONS[reason] ?? reason.replace(/_/g, ' ')) : '');

function duration(ms: number | null): string {
  if (ms === null) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

const isLive = (s: TerminalSession) => s.status === 'active' || s.status === 'pending';

/**
 * Terminal sessions (operator only, 0.15): who opened which shell, when, for
 * how long and how many bytes moved. Live sessions can be terminated (the
 * user's socket closes with 4410). No transcript is ever recorded.
 */
export function Terminals() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const qc = useQueryClient();
  const { toast } = useToast();
  const [status, setStatus] = useState<TerminalSessionStatus | ''>('');
  const [targetKind, setTargetKind] = useState<TerminalTargetKind | ''>('');
  const [pendingKill, setPendingKill] = useState<TerminalSession | null>(null);

  const history = useInfiniteQuery({
    queryKey: ['terminal-sessions', status, targetKind],
    queryFn: ({ pageParam }) =>
      api.terminals.list({
        ...(status ? { status } : {}),
        ...(targetKind ? { targetKind } : {}),
        limit: 50,
        ...(pageParam ? { before: pageParam } : {}),
      }),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    enabled: isOperator,
    refetchInterval: 15_000,
  });

  const terminate = useMutation({
    mutationFn: (id: number) => api.terminals.terminate(id),
    onSuccess: (res) => {
      toast(res.wasLive ? t('Session terminated') : t('Pending session revoked'), 'success');
      qc.invalidateQueries({ queryKey: ['terminal-sessions'] });
    },
    onError: (err: unknown) => toast(err instanceof Error ? err.message : t('Could not terminate the session'), 'error'),
  });

  if (!isOperator) {
    return <PageHeader icon={<SquareTerminal size={18} />} title={t('Terminal sessions')} subtitle={t('Operators only.')} />;
  }

  const rows = history.data?.pages.flatMap((p) => p.items) ?? [];
  const live = rows.filter(isLive);

  const filters = (
    <>
      <Select aria-label={t('Status')} value={status} onChange={(e) => setStatus(e.target.value as TerminalSessionStatus | '')} className="w-40">
        <option value="">{t('Any status')}</option>
        <option value="active">{t('Active')}</option>
        <option value="pending">{t('Pending')}</option>
        <option value="ended">{t('Ended')}</option>
        <option value="failed">{t('Failed')}</option>
        <option value="expired">{t('Expired')}</option>
      </Select>
      <Select aria-label={t('Target')} value={targetKind} onChange={(e) => setTargetKind(e.target.value as TerminalTargetKind | '')} className="w-40">
        <option value="">{t('Any target')}</option>
        <option value="service">{t('Service')}</option>
        <option value="database">{t('Database')}</option>
        <option value="container">{t('Container')}</option>
        <option value="host">{t('Host')}</option>
      </Select>
    </>
  );
  const dialogs = (
    <ConfirmDialog
      open={pendingKill !== null}
      title={t('Terminate this session?')}
      message={
        pendingKill
          ? t('{user} loses the shell on {target} immediately.', { user: pendingKill.userEmail ?? t('The user'), target: pendingKill.targetLabel })
          : ''
      }
      confirmLabel={t('Terminate')}
      onConfirm={() => {
        if (pendingKill) terminate.mutate(pendingKill.id);
      }}
      onClose={() => setPendingKill(null)}
    />
  );

  if (isCompact) {
    const groups: Array<[string, TerminalSession[]]> = [[t('Open now'), live], [t('Closed'), rows.filter((s) => !isLive(s))]];
    return (
      <div className="space-y-10">
        <PageHeader
          title={t('Terminal sessions')}
          subtitle={t('Who opened a shell through the panel, where and for how long. What they typed is never recorded.')}
          actions={<Link to="/settings?section=security&open=terminals" className={SECOND_ACTION}>{t('Terminal settings')}</Link>}
        />
        {/* Nothing to narrow down while there is nothing. */}
        {(rows.length > 0 || status || targetKind) && <div className="flex flex-wrap gap-2">{filters}</div>}
        {history.isLoading ? <Skeleton className="h-32 w-full" /> : history.isError ? (
          <ErrorCard title={t("Couldn't load terminal sessions")} error={history.error} onRetry={() => history.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<SquareTerminal size={26} />} title={t('No terminal sessions')} hint={t('Shells opened from a service, database or the Servers page appear here.')} />
        ) : groups.map(([title, group]) => group.length > 0 && (
          <section key={title}>
            <h2 className="mb-3 font-display text-xl font-semibold">{title}</h2>
            <RowList label={title}>
              {group.map((s) => (
                <PlainRow
                  key={s.id}
                  mark={<Lamp state={isLive(s) ? 'live' : s.status === 'failed' ? 'bad' : 'off'} />}
                  name={<span className="break-all">{s.targetLabel}</span>}
                  about={(
                    <>
                      <span className={s.targetKind === 'host' ? 'font-medium text-ink' : undefined}>{t(TARGETS[s.targetKind])}{s.serverId !== null && `, ${t('node #{id}', { id: s.serverId })}`}</span>
                      <span className="break-all">{s.userEmail ?? t('Someone who was deleted')}{s.clientIp && ` (${s.clientIp})`}</span>
                      <span>{formatDateTime(s.startedAt ?? s.createdAt)}</span>
                      {s.durationMs !== null && <span className="tabular-nums">{duration(s.durationMs)}</span>}
                      {s.endReason && <span>{t(endReasonLabel(s.endReason))}</span>}
                    </>
                  )}
                  action={isLive(s) && <Button variant="secondary" onClick={() => setPendingKill(s)}>{t('Terminate')}</Button>}
                />
              ))}
            </RowList>
          </section>
        ))}
        {history.hasNextPage && <Button variant="secondary" disabled={history.isFetchingNextPage} onClick={() => history.fetchNextPage()}>{t('Load older sessions')}</Button>}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<SquareTerminal size={18} />}
        title={t('Terminal sessions')}
        subtitle={t('Every shell opened through the panel: metadata only, never a transcript.')}
        actions={
          <Link to="/settings?section=security&open=terminals" className="text-xs text-indigo-400 hover:text-indigo-300">
            {t('Terminal settings →')}
          </Link>
        }
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="p-4">
          <div className="text-xs text-slate-500">{t('Live in this list')}</div>
          <div className="mt-1 text-2xl font-semibold text-white">{live.length}</div>
        </Card>
      </div>

      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-3">
          {filters}
        </div>
      </Card>

      {history.isLoading ? (
        <Card className="p-5">
          <Skeleton className="h-10 w-full" />
        </Card>
      ) : history.isError ? (
        <ErrorCard title={t("Couldn't load terminal sessions")} error={history.error} onRetry={() => history.refetch()} />
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState icon={<SquareTerminal size={26} />} title={t('No terminal sessions')} hint={t('Shells opened from a service, database or the Servers page appear here.')} />
        </Card>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3 font-medium">{t('Target')}</th>
                <th className="px-4 py-3 font-medium">{t('User')}</th>
                <th className="px-4 py-3 font-medium">{t('Status')}</th>
                <th className="px-4 py-3 font-medium">{t('Started')}</th>
                <th className="px-4 py-3 font-medium">{t('Duration')}</th>
                <th className="px-4 py-3 font-medium">{t('In / out')}</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id} className="border-b border-white/5 last:border-0">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2 text-slate-200">
                      <Badge tone={s.targetKind === 'host' ? 'rose' : 'neutral'}>{s.targetKind}</Badge>
                      <span className="font-mono text-xs">{s.targetLabel}</span>
                    </div>
                    {s.serverId !== null && <div className="mt-0.5 text-[11px] text-slate-500">{t('node #{id}', { id: s.serverId })}</div>}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-400">
                    {s.userEmail ?? '—'}
                    {s.clientIp && <div className="text-[11px] text-slate-600">{s.clientIp}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <Badge tone={STATUS_TONE[s.status]}>{stateWord(s.status, t)}</Badge>
                    {s.endReason && <div className="mt-0.5 text-[11px] text-slate-500">{t(endReasonLabel(s.endReason))}</div>}
                    {s.exitCode !== null && <div className="text-[11px] text-slate-600">{t('exit {code}', { code: s.exitCode })}</div>}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-400">{formatDateTime(s.startedAt ?? s.createdAt)}</td>
                  <td className="px-4 py-3 text-xs text-slate-400">{duration(s.durationMs)}</td>
                  <td className="px-4 py-3 font-mono text-[11px] text-slate-500">
                    {formatBytes(s.bytesIn)} / {formatBytes(s.bytesOut)}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {isLive(s) && (
                      <Button size="sm" variant="danger" onClick={() => setPendingKill(s)}>
                        {t('Terminate')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {history.hasNextPage && (
            <div className="border-t border-white/5 p-3 text-center">
              <Button size="sm" variant="ghost" disabled={history.isFetchingNextPage} onClick={() => history.fetchNextPage()}>
                {t('Load older sessions')}
              </Button>
            </div>
          )}
        </Card>
      )}

      {dialogs}
    </div>
  );
}
