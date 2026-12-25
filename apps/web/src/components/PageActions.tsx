import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import { Popover } from './Popover.js';
import { cn } from './ui.js';

/** The one thing people come to a page for, and the button beside it. */
export const PRIMARY_ACTION = 'inline-flex h-11 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-accent px-5 font-semibold text-on-accent transition hover:brightness-110 active:scale-[.99] disabled:pointer-events-none disabled:opacity-45 sm:flex-none';
export const SECOND_ACTION = 'inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-raised px-4 font-medium text-ink transition hover:brightness-110 disabled:pointer-events-none disabled:opacity-45';

export interface MenuAction {
  icon: LucideIcon;
  label: string;
  /** Left out while the thing is in a state that has no use for it; the row goes with it. */
  run: (() => void) | undefined;
  disabled?: boolean;
  /** It takes something away. */
  danger?: boolean;
}

/** The rest of a page's actions, one click away. A line parts the groups; an empty group leaves none. */
export function ActionMenu({ label, groups, quiet = false }: { label: string; groups: MenuAction[][]; /** In a list: no ground of its own. */ quiet?: boolean }) {
  const shown = groups.map((group) => group.filter((action) => action.run)).filter((group) => group.length > 0);
  if (shown.length === 0) return null;
  return (
    <Popover label={label} side="menu" button={<MoreHorizontal size={19} />} buttonClass={quiet ? 'grid h-10 w-10 place-items-center rounded-lg text-dim transition-colors hover:bg-raised hover:text-ink' : 'grid h-11 w-11 place-items-center rounded-xl bg-raised text-ink transition hover:brightness-110'}>
      {(close) => (
        <div className="-m-1">
          {shown.map((group, i) => (
            <div key={group[0]!.label}>
              {i > 0 && <hr className="my-1.5 border-line" />}
              {group.map(({ icon: Icon, label: name, run, disabled, danger }) => (
                <button
                  key={name}
                  type="button"
                  disabled={disabled}
                  onClick={() => { close(); run!(); }}
                  className={cn('flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm leading-snug transition-colors hover:bg-raised disabled:pointer-events-none disabled:opacity-45', danger ? 'text-bad' : 'text-dim hover:text-ink')}
                >
                  <Icon size={16} aria-hidden="true" className="shrink-0" /> {name}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </Popover>
  );
}
