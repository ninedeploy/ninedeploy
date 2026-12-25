import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { YardState } from '../scene/yardLayout.js';
import { cn } from './ui.js';

/** A state's colour as a small lamp; the state is always said in words beside it. */
export const LAMP: Record<YardState, string> = { live: 'bg-ok', busy: 'bg-busy nd-dot-busy', bad: 'bg-bad', asleep: 'bg-sleep', off: 'bg-faint' };

export function RowList({ label, children }: { label: string; children: ReactNode }) {
  return <ul aria-label={label} className="divide-y divide-line border-y border-line">{children}</ul>;
}

/**
 * One thing of a list: its lamp and name, a line on what it is, what it uses,
 * its state, and a menu. The whole row opens it; links and buttons inside keep
 * their own work, because they lie above the name's link.
 */
export function Row({ to, name, lamp, about, facts, state, menu }: {
  to: string; name: string; lamp: YardState; about: ReactNode; facts?: ReactNode; state: ReactNode; menu?: ReactNode;
}) {
  return (
    <li className="group relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 px-2 py-3.5 transition-colors hover:bg-surface lg:grid-cols-[auto_minmax(0,1fr)_12rem_9rem_2.75rem]">
      <span aria-hidden="true" className={cn('h-2.5 w-2.5 rounded-full', LAMP[lamp])} />
      <div className="min-w-0">
        <Link to={to} className="block truncate text-lg font-semibold leading-snug after:absolute after:inset-0">{name}</Link>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-0.5 text-sm text-dim [&_a]:relative [&_a]:z-10">{about}</div>
      </div>
      <div className="hidden min-w-0 truncate text-right text-sm tabular-nums text-dim lg:block">{facts}</div>
      {/* On a narrow screen the state goes under the name: a colour alone says nothing to some people. */}
      <div className="max-lg:col-start-2 max-lg:row-start-2 max-lg:mt-1.5 lg:justify-self-end">{state}</div>
      {/* Only an open menu may lie over the rows below. */}
      <div className="relative z-10 justify-self-end max-lg:col-start-3 max-lg:row-start-1 has-[[aria-expanded=true]]:z-30">{menu}</div>
    </li>
  );
}

/**
 * One thing that has no page of its own: a mark, its name, a line on what it
 * is, and what can be done with it. What opens under it goes in `children`.
 */
export function PlainRow({ mark, name, about, action, children }: { mark: ReactNode; name: ReactNode; about?: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return (
    <li className="px-2 py-3.5">
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4">
        {mark}
        <div className="min-w-0">
          <div className="text-lg font-semibold leading-snug">{name}</div>
          {about && <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-sm text-dim">{about}</div>}
        </div>
        {action && <div className="relative has-[[aria-expanded=true]]:z-30">{action}</div>}
      </div>
      {children}
    </li>
  );
}

/** A lamp as a row's mark. */
export function Lamp({ state }: { state: YardState }) {
  return <span aria-hidden="true" className={cn('h-2.5 w-2.5 rounded-full', LAMP[state])} />;
}
