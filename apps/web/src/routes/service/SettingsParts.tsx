import { ChevronDown } from 'lucide-react';
import { createContext, type ReactNode, useEffect, useId, useState } from 'react';
import { cn } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

const GRID = 'grid grid-cols-1 gap-4 md:grid-cols-2';

/**
 * A part of the service form in the Compact layout; Classic shows the fields as
 * one list. A part with a `summary` starts closed and says what is set inside,
 * so nothing a deploy uses is out of sight. `blocked` holds it open: a field that
 * keeps Save off must be on the screen. The fields stay mounted while closed.
 */
export function FormPart({ compact, title, summary, blocked = false, children }: {
  compact: boolean; title: string; summary?: string; blocked?: boolean; children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  const id = useId();
  if (!compact) return <>{children}</>;
  if (summary === undefined) {
    return (
      <section aria-labelledby={id} className="col-span-full border-line not-first:border-t not-first:pt-5">
        <h3 id={id} className="mb-3 font-display text-base font-semibold text-ink">{title}</h3>
        <div className={GRID}>{children}</div>
      </section>
    );
  }
  const open = opened || blocked;
  return (
    <section className="col-span-full border-t border-line pt-3">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpened(!open)}
          className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-raised"
        >
          <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-3">
            <span className="shrink-0 font-display text-base font-semibold text-ink">{title}</span>
            {!open && <span className="min-w-0 truncate text-sm font-normal text-dim">{summary}</span>}
          </span>
          <ChevronDown size={16} className={cn('ml-auto shrink-0 text-dim transition-transform', open && 'rotate-180')} />
        </button>
      </h3>
      <div id={id} hidden={!open} className={cn(GRID, 'mt-3')}>{children}</div>
    </section>
  );
}

/** True inside a CardGroup, whose line already names the card. */
export const InCardGroup = createContext(false);

/**
 * Cards about one thing behind one line: what is set in there, and the features
 * that are on. The cards stay mounted while closed (SettingsFold.tsx says why).
 * Gone when none of them has anything to show. `openWhen` opens it once it turns true.
 */
export function CardGroup({ title, summary, on = [], openWhen = false, children }: { title: string; summary: string; on?: string[]; openWhen?: boolean; children: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(openWhen);
  useEffect(() => { if (openWhen) setOpen(true); }, [openWhen]);
  const id = useId();
  return (
    <section className="border-b border-line has-[>div:empty]:hidden">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-4 px-2 py-4 text-left transition-colors hover:bg-surface"
        >
          <span className="min-w-0 flex-1 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:items-baseline md:gap-4">
            <span className="block text-lg font-semibold leading-snug text-ink">{title}</span>
            <span className="block min-w-0 text-sm font-normal text-dim wrap-anywhere">
              {summary}
              {on.length > 0 && <span className="block font-medium text-accent-ink">{t('On: {features}', { features: on.join(', ') })}</span>}
            </span>
          </span>
          <ChevronDown size={18} className={cn('shrink-0 text-dim transition-transform', open && 'rotate-180')} />
        </button>
      </h2>
      <div id={id} hidden={!open} className="space-y-5 pb-6 pt-1"><InCardGroup value={true}>{children}</InCardGroup></div>
    </section>
  );
}

/** "at most 0.5 CPU cores, at most 512 MiB of memory", for a closed group's line. */
export function limitsInWords(limits: { cpuLimitMilli?: number | null; memLimitMb?: number | null }, t: ReturnType<typeof useT>): string {
  const parts = [
    limits.cpuLimitMilli ? t('at most {n} CPU cores', { n: limits.cpuLimitMilli / 1000 }) : null,
    limits.memLimitMb ? t('at most {n} MiB of memory', { n: limits.memLimitMb }) : null,
  ].filter((x) => x !== null);
  return parts.length > 0 ? parts.join(', ') : t('no CPU or memory limit');
}
