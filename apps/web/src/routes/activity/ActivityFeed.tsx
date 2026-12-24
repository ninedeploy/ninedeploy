import type { ActivityEntry } from '@ninedeploy/sdk';
import { auditProblem, auditWords } from '../../lib/auditWords.js';
import { formatDate, formatTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { cn } from '../../components/ui.js';

const DAY = 86_400_000;

/** The ledger as a diary: a heading per day, then when, what and who. A row with details opens them. */
export function ActivityFeed({ entries, onOpen }: { entries: ActivityEntry[]; onOpen: (entry: ActivityEntry) => void }) {
  const t = useT();
  const days = new Map<string, ActivityEntry[]>();
  for (const e of entries) {
    const day = formatDate(e.ts);
    days.set(day, [...(days.get(day) ?? []), e]);
  }
  const today = formatDate(Date.now());
  const yesterday = formatDate(Date.now() - DAY);
  return (
    <div className="space-y-10">
      {[...days].map(([day, rows]) => (
        <section key={day}>
          <h2 className="mb-2 font-display text-xl font-semibold">{day === today ? t('Today') : day === yesterday ? t('Yesterday') : day}</h2>
          <ul className="divide-y divide-line border-y border-line">
            {rows.map((e) => {
              const what = t(auditWords(e.action));
              return (
                <li key={e.id} className="relative grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-4 px-2 py-3 transition-colors hover:bg-surface sm:grid-cols-[4.5rem_minmax(0,1fr)_minmax(0,14rem)]">
                  <time dateTime={e.ts} className="text-sm tabular-nums text-faint">{formatTime(e.ts)}</time>
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-baseline gap-x-2" title={e.action}>
                      {auditProblem(e.action) && <span aria-hidden="true" className="h-2 w-2 shrink-0 self-center rounded-full bg-bad" />}
                      {e.meta ? (
                        <button type="button" onClick={() => onOpen(e)} aria-label={t('Details of {what}', { what: e.entity ? `${what} ${e.entity}` : what })} className="text-left font-medium after:absolute after:inset-0">
                          {what}
                        </button>
                      ) : (
                        <span className="font-medium">{what}</span>
                      )}
                      {e.entity && <span className="min-w-0 break-words text-dim">{e.entity}</span>}
                    </p>
                  </div>
                  <p className={cn('truncate text-sm max-sm:col-start-2 sm:text-right', e.userId ? 'text-dim' : 'text-faint')} title={e.userEmail ?? undefined}>
                    {e.userName ?? (e.userId ? t('User #{id}', { id: e.userId }) : t('NineDeploy itself'))}
                  </p>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
