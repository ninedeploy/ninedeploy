import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import {
  Activity as ActivityIcon,
  Clock,
  Download,
  Eye,
  RefreshCw,
  Search,
  User,
  Zap,
} from 'lucide-react';
import type { ActivityEntry } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import {
  Button,
  Card,
  CardBody,
  EmptyState,
  ErrorCard,
  Input,
  Modal,
  PageHeader,
  Select,
  Skeleton,
  cn,
} from '../components/ui.js';
import { useT } from '../lib/i18n.js';
import { auditWords } from '../lib/auditWords.js';
import { usePanelLayout } from '../lib/layout.js';
import { ActionMenu, SECOND_ACTION } from '../components/PageActions.js';
import { ActivityFeed } from './activity/ActivityFeed.js';
import { formatDateTime } from '../lib/format.js';

const METRIC_RECORD = 'metric.archived';

export function Activity() {
  const t = useT();
  const { user } = useAuth();
  const { isCompact } = usePanelLayout();
  const [entityFilter, setEntityFilter] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [inspectEntry, setInspectEntry] = useState<ActivityEntry | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // r344: the server pages 50 rows at a time and hands back `nextCursor`
  // (the oldest id on the page) to send as `before`. Dropping it capped
  // search and export at the newest 50 rows with no way to see more.
  // maxPages: the 5 s live refresh refetches EVERY loaded page with its stored
  // cursor — a deep scroll turned each tick into an N×50-row refetch and let
  // rows slip through the gap where page 1 slid forward but page 2's cursor
  // did not. Three pages of live window is the honest bound; older history
  // stays reachable by narrowing the filters.
  const activityQuery = useInfiniteQuery({
    queryKey: ['activity-list', entityFilter, actionFilter, userFilter],
    queryFn: ({ pageParam }) =>
      api.activity.list({
        entity: entityFilter || undefined,
        action: actionFilter || undefined,
        userId: userFilter ? Number(userFilter) : undefined,
        before: pageParam,
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    maxPages: 3,
    // r472: the whole /v1/activity module is operator-only — a member landing
    // here must not poll a 403 every 5 s, and an operator during an outage
    // must not see the failure rendered as "No activity recorded" while the
    // interval keeps re-firing it.
    enabled: user?.isOperator === true,
    refetchInterval: autoRefresh
      ? (query) => (query.state.error ? false : 5000)
      : false,
  });

  const entries = useMemo(() => activityQuery.data?.pages.flatMap((p) => p.entries) ?? [], [activityQuery.data]);

  const filteredEntries = useMemo(() => {
    if (!searchQuery.trim()) return entries;
    const q = searchQuery.toLowerCase();
    return entries.filter((e) => {
      const matchAction = `${e.action} ${t(auditWords(e.action))}`.toLowerCase().includes(q);
      const matchEntity = e.entity ? e.entity.toLowerCase().includes(q) : false;
      const matchUser = (e.userName ?? '').toLowerCase().includes(q) || (e.userEmail ?? '').toLowerCase().includes(q);
      const matchMeta = e.meta ? JSON.stringify(e.meta).toLowerCase().includes(q) : false;
      return matchAction || matchEntity || matchUser || matchMeta;
    });
  }, [entries, searchQuery, t]);

  const uniqueEntities = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) {
      if (e.entity) set.add(e.entity);
    }
    return Array.from(set);
  }, [entries]);

  const uniqueActions = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) {
      set.add(e.action);
    }
    return Array.from(set);
  }, [entries]);

  // The metric-history plugin files a copy of every event here. In the diary
  // those rows only repeat the row above them, so they wait behind a button.
  const [showRecords, setShowRecords] = useState(false);
  const records = actionFilter === METRIC_RECORD || showRecords ? 0 : filteredEntries.filter((e) => e.action === METRIC_RECORD).length;
  const diary = records > 0 ? filteredEntries.filter((e) => e.action !== METRIC_RECORD) : filteredEntries;

  const people = useMemo(() => new Map(entries.filter((e) => e.userId != null).map((e) => [String(e.userId), e.userName ?? e.userEmail ?? `#${e.userId}`])), [entries]);

  const exportAsJson = () => {
    const blob = new Blob([JSON.stringify(filteredEntries, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ninedeploy-audit-log-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportAsCsv = () => {
    const headers = ['ID', 'Timestamp', 'User', 'Email', 'Entity', 'Action', 'Metadata'];
    const rows = filteredEntries.map((e) => [
      e.id,
      `"${e.ts}"`,
      `"${(e.userName ?? '').replace(/"/g, '""')}"`,
      `"${(e.userEmail ?? '').replace(/"/g, '""')}"`,
      `"${(e.entity ?? '').replace(/"/g, '""')}"`,
      `"${e.action.replace(/"/g, '""')}"`,
      `"${(e.meta ? JSON.stringify(e.meta) : '').replace(/"/g, '""')}"`,
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ninedeploy-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const actionLabel = (action: string) => t(auditWords(action));

  const getActionTone = (action: string) => {
    if (action.startsWith('alert.') || action.includes('oom')) {
      return 'text-rose-400 bg-rose-500/10 border-rose-500/20';
    }
    // N15: a log destination that keeps failing, a capture that paused.
    if (action === 'logdrain.failing') return 'text-rose-400 bg-rose-500/10 border-rose-500/20';
    if (action === 'logdrain.capture_paused') return 'text-amber-400 bg-amber-500/10 border-amber-500/20';
    if (action.includes('delete') || action.includes('destroy') || action.includes('remove') || action.includes('error')) {
      return 'text-rose-400 bg-rose-500/10 border-rose-500/20';
    }
    if (action.includes('rollback') || action.includes('warn')) {
      return 'text-amber-400 bg-amber-500/10 border-amber-500/20';
    }
    if (action.includes('create') || action.includes('install') || action.includes('enable')) {
      return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20';
    }
    if (action.includes('deploy') || action.includes('restart') || action.includes('start')) {
      return 'text-indigo-400 bg-indigo-500/10 border-indigo-500/20';
    }
    return 'text-slate-300 bg-slate-800/60 border-slate-700/50';
  };

  // After every hook: a member reaching /activity directly gets the honest
  // one-liner, not a fabricated "No activity recorded" over a hidden 403.
  if (!user?.isOperator) {
    return <PageHeader title={t('Activity')} subtitle={t('The audit ledger — operators only.')} />;
  }

  const inspector = inspectEntry && (
        <Modal
          title={t('Audit Payload #{id}', { id: inspectEntry.id })}
          wide
          onClose={() => setInspectEntry(null)}
          footer={
            <Button variant="secondary" size="sm" onClick={() => setInspectEntry(null)}>
              {t('Dismiss')}
            </Button>
          }
        >
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-xs">
              <div>
                <span className="text-slate-500">{t('Action:')}</span>
                <p className="font-mono font-medium text-slate-200 mt-0.5">{inspectEntry.action}</p>
              </div>
              <div>
                <span className="text-slate-500">{t('Target Entity:')}</span>
                <p className="font-mono font-medium text-slate-200 mt-0.5">{inspectEntry.entity ?? t('None')}</p>
              </div>
              <div>
                <span className="text-slate-500">{t('Timestamp:')}</span>
                <p className="font-mono text-slate-300 mt-0.5">{new Date(inspectEntry.ts).toISOString()}</p>
              </div>
              <div>
                <span className="text-slate-500">{t('Actor:')}</span>
                <p className="text-slate-300 mt-0.5">
                  {inspectEntry.userName ? `${inspectEntry.userName} (${inspectEntry.userEmail})` : inspectEntry.userId ? t('User #{id}', { id: inspectEntry.userId }) : t('System')}
                </p>
              </div>
            </div>

            <div>
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-slate-400">
                {t('JSON Metadata & Parameters')}
              </span>
              <pre className="max-h-72 overflow-auto rounded-xl border border-white/[0.08] bg-black/40 p-3 font-mono text-xs text-indigo-200">
                {JSON.stringify(inspectEntry.meta, null, 2)}
              </pre>
            </div>
          </div>
        </Modal>
      );
  const filtered = Boolean(searchQuery || entityFilter || actionFilter || userFilter);
  const clearFilters = () => {
    setSearchQuery('');
    setEntityFilter('');
    setActionFilter('');
    setUserFilter('');
  };

  if (isCompact) {
    return (
      <div className="space-y-8">
        <PageHeader
          title={t('Activity')}
          subtitle={t('Everything that happened on this server, and who did it.')}
          actions={
            <>
              <button type="button" aria-pressed={autoRefresh} onClick={() => setAutoRefresh(!autoRefresh)} className={SECOND_ACTION}>
                <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', autoRefresh ? 'bg-ok' : 'bg-faint')} />
                {autoRefresh ? t('Following live') : t('Follow live')}
              </button>
              <ActionMenu
                label={t('More actions')}
                groups={[
                  [{ icon: RefreshCw, label: t('Refresh'), run: () => void activityQuery.refetch(), disabled: activityQuery.isFetching }],
                  [
                    { icon: Download, label: t('Export CSV'), run: exportAsCsv, disabled: filteredEntries.length === 0 },
                    { icon: Download, label: t('Export JSON'), run: exportAsJson, disabled: filteredEntries.length === 0 },
                  ],
                ]}
              />
            </>
          }
        />
        <div className="flex flex-wrap items-center gap-3">
          <Input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={t('Search what happened')} aria-label={t('Search what happened')} className="w-full sm:w-72" />
          <Select value={actionFilter} onChange={(e) => setActionFilter(e.target.value)} aria-label={t('Action')} className="min-w-0 flex-1 sm:w-52 sm:flex-none">
            <option value="">{t('Every action')}</option>
            {uniqueActions.map((a) => <option key={a} value={a}>{actionLabel(a)}</option>)}
          </Select>
          <Select value={entityFilter} onChange={(e) => setEntityFilter(e.target.value)} aria-label={t('Entity')} className="min-w-0 flex-1 sm:w-52 sm:flex-none">
            <option value="">{t('Everything they touched')}</option>
            {uniqueEntities.map((x) => <option key={x} value={x}>{x}</option>)}
          </Select>
          <Select value={userFilter} onChange={(e) => setUserFilter(e.target.value)} aria-label={t('Actor / User')} className="w-full sm:w-44">
            <option value="">{t('Everyone')}</option>
            {[...people].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
          {filtered && <Button variant="ghost" size="sm" onClick={clearFilters}>{t('Clear filters')}</Button>}
        </div>
        {activityQuery.isLoading ? (
          <div className="space-y-3"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
        ) : activityQuery.isError ? (
          <ErrorCard title={t("Couldn't load the audit ledger")} error={activityQuery.error} onRetry={() => activityQuery.refetch()} />
        ) : filteredEntries.length === 0 ? (
          filtered
            ? <EmptyState icon={<Search size={28} />} title={t('Nothing matches these filters')} hint={t('Change the search or clear the filters.')} />
            : <EmptyState icon={<Clock size={28} />} title={t('No activity recorded')} hint={t('Audit log events and lifecycle updates will appear here automatically.')} />
        ) : (
          <ActivityFeed entries={diary} onOpen={setInspectEntry} />
        )}
        {records > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setShowRecords(true)}>{t('Show {n} metric records too', { n: records })}</Button>
        )}
        {activityQuery.hasNextPage && (
          <div className="flex justify-center">
            <button type="button" className={SECOND_ACTION} onClick={() => activityQuery.fetchNextPage()} disabled={activityQuery.isFetchingNextPage}>
              {activityQuery.isFetchingNextPage ? t('Loading…') : t('Load older entries')}
            </button>
          </div>
        )}
        {inspector}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<ActivityIcon size={20} className="text-indigo-400" />}
        title={t('Activity & Audit Logs')}
        subtitle={t('Full immutable ledger of platform operations, lifecycle events, and user actions.')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={autoRefresh}
              onClick={() => setAutoRefresh(!autoRefresh)}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                autoRefresh
                  ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                  : 'bg-white/[0.04] text-slate-400 hover:text-slate-200'
              }`}
            >
              <Zap size={13} className={autoRefresh ? 'fill-emerald-400' : ''} />
              {autoRefresh ? t('Live Stream On') : t('Paused')}
            </button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => activityQuery.refetch()}
              disabled={activityQuery.isFetching}
              title={t('Refresh audit logs')}
            >
              <RefreshCw size={13} className={activityQuery.isFetching ? 'animate-spin' : ''} />
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={exportAsCsv}
              disabled={filteredEntries.length === 0}
            >
              <Download size={13} className="mr-1.5" />
              {t('Export CSV')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={exportAsJson}
              disabled={filteredEntries.length === 0}
            >
              <Download size={13} className="mr-1.5" />
              {t('Export JSON')}
            </Button>
          </div>
        }
      />

      {/* Filter Toolbar */}
      <Card>
        <CardBody className="p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                placeholder={t('Search audit trail...')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 text-xs"
              />
            </div>
            <div>
              <Select aria-label={t('Entity')}
                value={entityFilter}
                onChange={(e) => setEntityFilter(e.target.value)}
                className="text-xs"
              >
                <option value="">{t('All Entities')}</option>
                {uniqueEntities.map((ent) => (
                  <option key={ent} value={ent}>
                    {ent}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Select aria-label={t('Action')}
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                className="text-xs"
              >
                <option value="">{t('All Actions')}</option>
                {uniqueActions.map((act) => (
                  <option key={act} value={act}>
                    {act}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex items-center gap-2">
              <Input aria-label={t('User ID')}
                placeholder={t('User ID (e.g. 1)')}
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className="text-xs"
              />
              {(searchQuery || entityFilter || actionFilter || userFilter) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSearchQuery('');
                    setEntityFilter('');
                    setActionFilter('');
                    setUserFilter('');
                  }}
                  className="text-xs text-slate-400 hover:text-slate-200 shrink-0"
                >
                  {t('Clear')}
                </Button>
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Audit Log Table */}
      <Card>
        {activityQuery.isLoading ? (
          <CardBody className="space-y-3 p-6">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </CardBody>
        ) : activityQuery.isError ? (
          // A failed load must not fall into the empty-state arm below and
          // claim the ledger is empty (r472 — an outage read as "no activity").
          <CardBody className="p-6">
            <ErrorCard
              title={t("Couldn't load the audit ledger")}
              error={activityQuery.error}
              onRetry={() => activityQuery.refetch()}
            />
          </CardBody>
        ) : filteredEntries.length === 0 ? (
          <CardBody className="p-12">
            <EmptyState
              icon={<Clock size={28} />}
              title={t('No activity recorded')}
              hint={t('Audit log events and lifecycle updates will appear here automatically.')}
            />
          </CardBody>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.06] bg-white/[0.01] text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">{t('Timestamp')}</th>
                  <th className="px-4 py-3">{t('Action')}</th>
                  <th className="px-4 py-3">{t('Entity')}</th>
                  <th className="px-4 py-3">{t('Actor / User')}</th>
                  <th className="px-4 py-3 text-right">{t('Details')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {filteredEntries.map((row) => (
                  <tr key={row.id} className="transition-colors hover:bg-white/[0.02]">
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] text-slate-400">
                      {formatDateTime(row.ts, true)}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${getActionTone(row.action)}`}
                        title={row.action}
                      >
                        {actionLabel(row.action)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {row.entity ? (
                        <span className="font-mono text-slate-300 bg-white/[0.04] px-1.5 py-0.5 rounded text-[11px]">
                          {row.entity}
                        </span>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <User size={12} className="shrink-0 text-slate-500" />
                        {row.userName ? (
                          // The name on one line, the address under it (it split "Ada / Admin" before).
                          <span className="min-w-0 font-medium text-slate-300">
                            <span className="block whitespace-nowrap">{row.userName}</span>
                            {row.userEmail && <span className="block max-w-[14rem] truncate text-[11px] font-normal text-slate-500">({row.userEmail})</span>}
                          </span>
                        ) : row.userId ? (
                          <span className="text-slate-400">{t('User #{id}', { id: row.userId })}</span>
                        ) : (
                          <span className="text-slate-500 italic">{t('System Automation')}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {row.meta ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setInspectEntry(row)}
                          className="h-7 px-2 text-[11px] text-indigo-400 hover:text-indigo-300"
                        >
                          <Eye size={12} className="mr-1" /> {t('Inspect')}
                        </Button>
                      ) : (
                        <span className="text-[11px] text-slate-600">{t('None')}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {activityQuery.hasNextPage && (
          <CardBody className="flex justify-center border-t border-white/[0.04] p-3">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => activityQuery.fetchNextPage()}
              disabled={activityQuery.isFetchingNextPage}
            >
              {activityQuery.isFetchingNextPage ? t('Loading…') : t('Load older entries')}
            </Button>
          </CardBody>
        )}
      </Card>

      {inspector}
    </div>
  );
}
