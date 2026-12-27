import { type ReactNode, useContext } from 'react';
import { InCardGroup } from '../service/SettingsParts.js';

/** The heading of a settings card. Inside a CardGroup the line that opens the group names it. */
export function CardTitle({ children }: { children: ReactNode }) {
  if (useContext(InCardGroup)) return null;
  return <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">{children}</h2>;
}
