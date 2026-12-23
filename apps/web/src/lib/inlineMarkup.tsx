import type { ReactNode } from 'react';

/** `**bold**` and `` `code` `` of a changelog line as elements; everything else stays plain text. */
export function inlineMarkup(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) => {
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
      return <strong key={i} className="font-semibold text-slate-200">{part.slice(2, -2)}</strong>;
    }
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code key={i} className="rounded bg-white/[0.06] px-1 py-0.5 font-mono text-[0.85em] text-slate-300">{part.slice(1, -1)}</code>;
    }
    return part;
  });
}
