import { type ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { failureReason } from '../lib/failureReason.js';
import { useT } from '../lib/i18n.js';
import { cn } from './ui.js';

type ToastType = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
  reason?: string;
}

interface ToastContextValue {
  /** `cause` is the error of a failed call: its reason stands under the message. */
  toast: (message: string, type?: ToastType, cause?: unknown) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const STYLES: Record<ToastType, string> = {
  success: 'border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-200',
  error: 'border-rose-500/30 bg-rose-500/[0.08] text-rose-200',
  info: 'border-indigo-500/30 bg-indigo-500/[0.08] text-indigo-200',
};

const ICONS: Record<ToastType, typeof CheckCircle2> = {
  success: CheckCircle2,
  error: AlertCircle,
  info: Info,
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [items, setItems] = useState<ToastItem[]>([]);
  // Auto-dismiss timers, cleared on unmount so none fires into a torn-down tree.
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, type: ToastType = 'info', cause?: unknown) => {
      const reason = failureReason(cause, t);
      const id = Date.now() + Math.random();
      setItems((prev) => [...prev, { id, message, type, ...(reason && reason !== message ? { reason } : {}) }]);
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        dismiss(id);
        // A sentence more to read stays longer.
      }, reason ? 9000 : 4000);
      timers.current.add(timer);
    },
    [dismiss, t],
  );

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      {/* Toaster — aria-live so screen readers announce failures/updates. Above the
          windows (z-9999): a refusal of what a window sent is read there. With a window open,
          and on a phone, it stands at the top, clear of the window's buttons. */}
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed z-[10000] flex flex-col gap-2 max-sm:inset-x-4 max-sm:top-4 sm:bottom-4 sm:right-4 sm:w-80 [body:has([aria-modal=true])_&]:sm:bottom-auto [body:has([aria-modal=true])_&]:sm:right-1/2 [body:has([aria-modal=true])_&]:sm:top-4 [body:has([aria-modal=true])_&]:sm:translate-x-1/2"
      >
        {items.map((item) => {
          const Icon = ICONS[item.type];
          return (
            // The tint is thin; the solid surface under it keeps the text readable over a page or a window.
            <div key={item.id} className="nd-fade pointer-events-auto rounded-xl bg-slate-950 shadow-lg">
            <div
              className={cn(
                'flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5',
                STYLES[item.type],
              )}
            >
              <Icon size={16} className="shrink-0" />
              <div className="min-w-0 flex-1 text-sm">
                <p className="font-medium">{item.message}</p>
                {item.reason && <p className="mt-0.5 break-words text-xs opacity-90">{item.reason}</p>}
              </div>
              <button type="button"
                aria-label={t('Dismiss')}
                onClick={() => dismiss(item.id)}
                className="shrink-0 rounded p-0.5 opacity-50 transition hover:opacity-100"
              >
                <X size={13} />
              </button>
            </div>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

const fallbackToastContext: ToastContextValue = {
  // Defensive no-op: every test tree mounts a ToastProvider, so the fallback
  // toast body never runs under coverage.
  /* v8 ignore next 1 */
  toast: () => {},
};

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  return ctx ?? fallbackToastContext;
}
