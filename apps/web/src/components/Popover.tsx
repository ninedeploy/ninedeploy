import { type ReactNode, useEffect, useRef, useState } from 'react';
import { cn } from './ui.js';

/** A small panel under (or over) its button; `menu` is a narrow list of actions. Escape and a click elsewhere close it. */
export function Popover({ label, button, children, side = 'below', buttonClass }: {
  label: string; button: ReactNode; children: (close: () => void) => ReactNode; side?: 'below' | 'above' | 'menu'; buttonClass: string;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // What was pressed inside goes away with the panel. Its button takes the
  // focus, so a dialog that opens next has somewhere to hand it back to.
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return (
    <div ref={box} className="relative min-w-0">
      <button ref={trigger} type="button" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen((v) => !v)} className={buttonClass}>
        {button}
      </button>
      {open && (
        <div className={cn('nd-fade absolute z-40 rounded-xl border border-line bg-surface p-3 shadow-2xl shadow-black/30', side === 'above' ? 'bottom-full left-0 mb-2 w-56' : side === 'menu' ? 'right-0 top-full mt-2 w-60' : 'right-0 top-full mt-2 w-[min(26rem,calc(100vw-1.5rem))] max-md:fixed max-md:inset-x-3 max-md:top-14 max-md:w-auto')}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
