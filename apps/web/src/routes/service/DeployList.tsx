import { RotateCcw, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { Deployment } from '@ninedeploy/sdk';
import { cn, Skeleton, StatusBadge } from '../../components/ui.js';
import { formatDateTime, formatDuration } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { useAgo } from '../../lib/useAgo.js';

/** What can be done with one deployment; each is left out where it makes no sense. */
export interface DeployActions {
  cancel?: () => void;
  rollback?: () => void;
  remove?: () => void;
}

const FIRST = 6;
const ICON = 'grid h-9 w-9 shrink-0 place-items-center rounded-lg text-dim transition-colors hover:bg-raised';

/**
 * The compact layout's history of a service: the newest releases one under the
 * other, each with its actions in plain sight, beside the output of the chosen one.
 */
export function DeployList({ deploys, activeId, loading, clearable, positions, onSelect, onClearFailed, actionsFor }: {
  deploys: Deployment[];
  activeId: number | null;
  loading: boolean;
  /** How many failed and cancelled ones there are to remove. */
  clearable: number;
  positions: Map<number, { position: number; total: number }>;
  onSelect: (id: number) => void;
  onClearFailed: () => void;
  actionsFor: (deploy: Deployment, index: number) => DeployActions;
}) {
  const t = useT();
  const ago = useAgo();
  const [all, setAll] = useState(false);
  if (loading) return <Skeleton className="h-40 w-full" />;
  if (deploys.length === 0) return <p className="text-dim">{t('No deployments yet.')}</p>;
  // The chosen one stays in the list, however old it is.
  const shown = all ? deploys : deploys.filter((d, i) => i < FIRST || d.id === activeId);
  return (
    <div>
      <ul aria-label={t('Deployments')} className="space-y-1">
        {shown.map((d) => {
          const act = actionsFor(d, deploys.indexOf(d));
          const place = d.status === 'queued' ? positions.get(d.id) : undefined;
          const seconds = d.startedAt && d.finishedAt ? Math.max(1, Math.round((new Date(d.finishedAt).getTime() - new Date(d.startedAt).getTime()) / 1000)) : null;
          const when = d.startedAt ?? d.createdAt;
          return (
            <li key={d.id} className={cn('flex items-start rounded-xl pr-1.5 transition-colors', d.id === activeId ? 'bg-surface ring-1 ring-inset ring-line' : 'hover:bg-surface')}>
              <button type="button" aria-pressed={d.id === activeId} onClick={() => onSelect(d.id)} className="min-w-0 flex-1 rounded-xl py-3 pl-3.5 pr-2 text-left">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold tabular-nums">#{d.id}</span>
                  <StatusBadge status={d.status} />
                  {place && <span className="text-sm text-dim">{t('Position {position} of {total}', place)}</span>}
                </span>
                <span className="mt-1 block truncate text-sm" title={d.message ?? undefined}>{d.message || t('no commit message')}</span>
                <span className="flex flex-wrap gap-x-3 text-sm text-dim">
                  <time dateTime={new Date(when).toISOString()} title={formatDateTime(when)}>{ago(when)}</time>
                  {seconds != null && <span className="tabular-nums">{formatDuration(seconds)}</span>}
                  {d.commitSha && <span className="font-mono">{d.commitSha.slice(0, 7)}</span>}
                </span>
              </button>
              <div className="flex shrink-0 pt-1.5">
                {act.cancel && <button type="button" onClick={act.cancel} className={cn(ICON, 'hover:text-busy')} title={t('Cancel deployment #{id}', { id: d.id })} aria-label={t('Cancel deployment #{id}', { id: d.id })}><X size={16} /></button>}
                {act.rollback && <button type="button" onClick={act.rollback} className={cn(ICON, 'hover:text-ink')} title={t('Rollback to #{id}', { id: d.id })} aria-label={t('Rollback to deployment #{id}', { id: d.id })}><RotateCcw size={16} /></button>}
                {act.remove && <button type="button" onClick={act.remove} className={cn(ICON, 'hover:text-bad')} title={t('Remove deployment #{id} from history', { id: d.id })} aria-label={t('Remove deployment #{id}', { id: d.id })}><Trash2 size={16} /></button>}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="mt-2 flex flex-wrap gap-x-4 px-3.5 text-sm">
        {deploys.length > FIRST && (
          <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className="min-h-9 font-medium text-accent-ink hover:underline">
            {all ? t('Show fewer') : t('Show all {n}', { n: deploys.length })}
          </button>
        )}
        {clearable > 0 && (
          <button type="button" onClick={onClearFailed} title={t('Remove every failed and cancelled deployment from history')} className="min-h-9 text-dim hover:text-bad">
            {t('Remove failed & cancelled ({n})', { n: clearable })}
          </button>
        )}
      </div>
    </div>
  );
}
