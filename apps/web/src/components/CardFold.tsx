import { ChevronDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { cn } from './ui.js';

/**
 * Cards a page rarely needs, behind one line that says what they are. They stay
 * mounted while closed, so what they load can move one out of here once it is on.
 */
export function CardFold({ id, title, hint, children }: { id: string; title: string; hint: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    // Cards that have nothing for this person or engine render nothing; then the line goes too.
    <section className="has-[>div:empty]:hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3 text-left text-sm font-medium text-slate-300 transition hover:bg-white/[0.04]"
      >
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span>{title}</span>
          <span className="text-xs font-normal text-slate-500">{hint}</span>
        </span>
        <ChevronDown size={15} className={cn('ml-auto shrink-0 opacity-60 transition-transform', open && 'rotate-180')} />
      </button>
      <div id={id} hidden={!open} className="mt-5 space-y-5">
        {children}
      </div>
    </section>
  );
}
