import {
  createContext,
  useContext,
  type ButtonHTMLAttributes,
  cloneElement,
  type InputHTMLAttributes,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { usePanelLayout } from '../lib/layout.js';
import { Plus, X } from 'lucide-react';
import { rejectPanelAutofill } from '../lib/autofill.js';
import { msg, useT } from '../lib/i18n.js';

export const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

// ── Brand ─────────────────────────────────────────────────────────────────
export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <span
      className="grid place-items-center rounded-xl font-bold text-white shadow-lg shadow-indigo-500/30"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.5,
        background: 'linear-gradient(135deg, var(--nd-accent) 0%, var(--nd-accent-strong) 100%)',
      }}
    >
      9
    </span>
  );
}

// ── Button ────────────────────────────────────────────────────────────────
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

const VARIANTS: Record<Variant, string> = {
  primary:
    'nd-primary text-white shadow-lg shadow-indigo-500/25 hover:shadow-indigo-500/40 hover:brightness-110 [background-image:linear-gradient(135deg,var(--nd-accent),var(--nd-accent-strong))]',
  secondary: 'bg-white/[0.06] hover:bg-white/[0.1] text-slate-100 ring-1 ring-inset ring-white/10',
  ghost: 'hover:bg-white/[0.08] text-slate-300',
  danger: 'bg-rose-500/90 hover:bg-rose-500 text-white',
};
const SIZES: Record<Size, string> = { sm: 'h-8 px-3 text-xs', md: 'h-10 px-4 text-sm', lg: 'h-11 px-5 text-sm' };

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }
>(function Button({ variant = 'primary', size = 'md', className, ...props }, ref) {
  return (
    <button
      ref={ref}
      className={fieldClass(
        cn(
          // A label never wraps: a squeezed "Delete service" read as two buttons.
          'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg font-medium transition-all duration-150',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 focus-visible:ring-offset-1 focus-visible:ring-offset-slate-950',
          'disabled:opacity-50 disabled:pointer-events-none active:scale-[0.98]',
          VARIANTS[variant],
          SIZES[size],
        ),
        className,
      )}
      {...props}
    />
  );
});

// ── Card ──────────────────────────────────────────────────────────────────
export function Card({
  className,
  children,
  interactive,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { interactive?: boolean }) {
  return (
    <div
      className={fieldClass(
        cn(
          'nd-card rounded-2xl border border-white/[0.08] bg-white/[0.025] backdrop-blur-sm',
          interactive &&
            'cursor-pointer transition-all duration-200 hover:border-white/15 hover:bg-white/[0.04] hover:shadow-xl hover:shadow-black/40',
        ),
        className ?? undefined,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function CardBody({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('p-5', className)}>{children}</div>;
}

// ── Inputs ────────────────────────────────────────────────────────────────
const fieldBase =
  'w-full rounded-lg bg-black/30 px-3 text-sm text-slate-100 ring-1 ring-inset ring-white/10 placeholder:text-slate-500 transition focus:outline-none focus:ring-2 focus:ring-indigo-400/60 focus:bg-black/40';

const COLOR =
  '(?:white|black|transparent|current|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\\d{2,3})?(?:/\\S+)?';

/**
 * Utility groups where a component's caller overrides the default. `cn`
 * only joins, and between two classes of one group the stylesheet's order
 * wins, not the caller: `w-28` lost to an input's `w-full` (a path box took
 * the whole row and pushed the Add button out of its card), `h-9` to
 * `h-10`, and an icon button's `p-0` to the button's `px-3` (its icon
 * shrank to a dot). Each entry: the caller's classes that override, and the
 * defaults they replace.
 */
const OVERRIDE_GROUPS: ReadonlyArray<readonly [own: RegExp, base: RegExp]> = [
  [/^w-/, /^w-/],
  [/^h-/, /^h-/],
  // `p-*` sets every side, so it replaces the axis and side defaults too.
  [/^p-/, /^p[xytblr]?-/],
  [/^px-/, /^px-/],
  [/^py-/, /^py-/],
  [/^pl-/, /^pl-/],
  [/^pr-/, /^pr-/],
  [/^text-(?:xs|sm|base|lg|[2-9]?xl|\[[^\]]+\])$/, /^text-(?:xs|sm|base|lg|[2-9]?xl|\[[^\]]+\])$/],
  [new RegExp(`^text-${COLOR}$`), new RegExp(`^text-${COLOR}$`)],
  [new RegExp(`^border-${COLOR}$`), new RegExp(`^border-${COLOR}$`)],
  [new RegExp(`^ring-${COLOR}$`), new RegExp(`^ring-${COLOR}$`)],
  [/^rounded(?:-|$)/, /^rounded(?:-|$)/],
  [/^bg-/, /^bg-/],
];

/** `base` then `extra`, minus every unprefixed `base` class whose group `extra` sets itself. */
export function fieldClass(base: string, extra?: string): string {
  if (!extra) return base;
  const own = extra.split(/\s+/).filter(Boolean);
  const replaced = OVERRIDE_GROUPS.filter(([mine]) => own.some((c) => mine.test(c))).map(([, theirs]) => theirs);
  const kept = base.split(/\s+/).filter((c) => c && !replaced.some((g) => g.test(c)));
  return [...kept, ...own].join(' ');
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      data-1p-ignore="true"
      data-lpignore="true"
      data-bwignore="true"
      data-form-type="other"
      className={fieldClass(`${fieldBase} h-10`, className)}
      {...props}
    />
  );
});

type AutofillRejectingInputProps = InputHTMLAttributes<HTMLInputElement> & {
  onAutofillRejected?: () => void;
};

/** Blocks browser restoration/autofill until the user deliberately interacts. */
export const AutofillRejectingInput = forwardRef<HTMLInputElement, AutofillRejectingInputProps>(
  function AutofillRejectingInput(
    { onAutofillRejected, onPointerDown, onKeyDown, onAnimationStart, ...props },
    ref,
  ) {
    const [unlocked, setUnlocked] = useState(false);
    const unlock = useCallback(() => setUnlocked(true), []);

    return (
      <Input
        {...props}
        ref={ref}
        readOnly={!unlocked}
        data-nd-reject-autofill="true"
        onPointerDown={(event) => {
          unlock();
          onPointerDown?.(event);
        }}
        onKeyDown={(event) => {
          unlock();
          onKeyDown?.(event);
        }}
        // React only registers animation-event delegation when the host
        // supports the event; jsdom does not, so this browser-only autofill
        // guard cannot be exercised in unit tests.
        onAnimationStart={/* v8 ignore next 10 */ (event) => {
          const animationName = event.animationName || (event.nativeEvent as AnimationEvent).animationName;
          if (animationName === 'nd-autofill-detected') {
            rejectPanelAutofill(event.currentTarget, onAutofillRejected);
          }
          onAnimationStart?.(event);
        }}
      />
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        data-1p-ignore="true"
        data-lpignore="true"
        data-bwignore="true"
        data-form-type="other"
        className={fieldClass(`${fieldBase} py-2`, className)}
        {...props}
      />
    );
  },
);

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...props },
  ref,
) {
  return (
    <select ref={ref} className={fieldClass(`${fieldBase} h-10 nd-select appearance-none pr-8`, className)} {...props} />
  );
});

/** Set by the pages before the panel, which look the same in both layouts. */
export const QuietLabels = createContext(false);

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  /** Inline validation message rendered in rose below the control. */
  error?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  // Associate the visible label with the control when the Field wraps a
  // single form control (the overwhelmingly common shape) so screen readers
  // announce the field name. Button groups, multi-control rows and fragments
  // keep the previous unnamed behavior — a wrapping label would leak its
  // whole text into every descendant button's accessible name.
  const control =
    isValidElement(children) &&
    (children.type === Input || children.type === Textarea || children.type === Select ||
      children.type === 'input' || children.type === 'textarea' || children.type === 'select')
      ? children
      : null;
  const { isCompact } = usePanelLayout();
  const quiet = useContext(QuietLabels) || isCompact;
  // Classic keeps its small capitals. Same line height: forms line their buttons up by it.
  const labelClass = quiet ? 'block text-sm leading-4 font-medium text-slate-300' : 'block text-xs font-semibold uppercase tracking-wide text-slate-400';
  // The label must point at the id the control will ACTUALLY carry: a
  // caller-provided id wins over the generated one.
  const controlId = control ? ((control.props as { id?: string }).id ?? id) : id;
  // The hint sits under the control: beside the label it squeezed the label
  // onto three lines ("HEALTHCHECK / TIMEOUT / (SECONDS)") and, in a row of
  // fields, the control itself down to a sliver.
  return (
    <div className="min-w-0">
      {control ? (
        <label htmlFor={controlId} className={cn(labelClass, 'mb-1.5')}>
          {label}
        </label>
      ) : (
        <span className={cn(labelClass, 'mb-1.5')}>{label}</span>
      )}
      {control
        ? cloneElement(control as ReactElement<{ id?: string }>, { id: controlId })
        : children}
      {hint && <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">{hint}</p>}
      {error != null && <p className="mt-1.5 text-[11px] leading-relaxed text-rose-300">{error}</p>}
    </div>
  );
}

// ── Tabs ───────────────────────────────────────────────────────────────────
export function Tabs({
  tabs,
  active,
  onChange,
  className,
}: {
  tabs: Array<{ id: string; label: string; count?: number }>;
  active: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  const { isCompact } = usePanelLayout();
  const activeTab = useRef<HTMLButtonElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the tab changes; the ref itself is stable.
  useEffect(() => {
    if (isCompact) activeTab.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active, isCompact]);
  // Compact: the service page's strip. On a phone it scrolls instead of wrapping.
  if (isCompact) {
    return (
      <div className={cn('border-b border-line', className)}>
        <div className="-ml-3 flex overflow-x-auto [scrollbar-width:none]">
          {tabs.map((t) => (
            <button
              type="button"
              key={t.id}
              ref={t.id === active ? activeTab : undefined}
              onClick={() => onChange(t.id)}
              className={cn(
                'relative shrink-0 whitespace-nowrap px-3 py-2.5 text-sm font-medium transition-colors after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full',
                t.id === active ? 'text-ink after:bg-accent' : 'text-dim hover:text-ink',
              )}
              role="tab"
              aria-selected={t.id === active}
            >
              {t.label}
              {t.count != null && <span className="ml-1.5 text-faint">{t.count}</span>}
            </button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className={cn('flex flex-wrap items-center gap-1 rounded-xl bg-white/[0.03] p-1 ring-1 ring-inset ring-white/[0.06]', className)}>
      {tabs.map((t) => (
        <button
          type="button"
          key={t.id}
          onClick={() => onChange(t.id)}
          className={cn(
            'rounded-lg px-3 py-1.5 text-xs font-medium transition',
            t.id === active ? 'bg-white/[0.1] text-slate-100 shadow-sm' : 'text-slate-400 hover:text-slate-200',
          )}
          role="tab"
          aria-selected={t.id === active}
        >
          {t.label}
          {t.count != null && <span className="ml-1.5 text-[10px] text-slate-500">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ── Badge ─────────────────────────────────────────────────────────────────
const STATUS_TONES: Record<string, string> = {
  running: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20',
  idle: 'bg-slate-500/15 text-slate-300 ring-slate-500/20',
  superseded: 'bg-slate-500/10 text-slate-400 ring-slate-500/15',
  deploying: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  error: 'bg-rose-500/15 text-rose-300 ring-rose-500/20',
  stopped: 'bg-slate-500/15 text-slate-400 ring-slate-500/20',
  deleting: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  queued: 'bg-sky-500/15 text-sky-300 ring-sky-500/20',
  building: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  failed: 'bg-rose-500/15 text-rose-300 ring-rose-500/20',
  active: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20',
  pending: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  // 0.16.11 scale to zero: a running service whose containers sleep until a request.
  asleep: 'bg-sky-500/15 text-sky-300 ring-sky-500/20',
  // 0.16.13: a deploy into an approval-gated lane, waiting for an admin.
  awaiting_approval: 'bg-violet-500/15 text-violet-300 ring-violet-500/20',
  awaiting_ci: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  // G1.5: backup drill verdicts.
  passed: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20',
  unverifiable: 'bg-slate-500/15 text-slate-300 ring-slate-500/20',
};

/**
 * The words shown for each known status (the wire name, unless it reads
 * badly). An unknown status renders as sent, untranslated.
 */
const STATUS_LABELS: Record<string, string> = {
  running: msg('running'),
  idle: msg('idle'),
  superseded: msg('superseded'),
  deploying: msg('deploying'),
  error: msg('error'),
  stopped: msg('stopped'),
  deleting: msg('deleting'),
  queued: msg('queued'),
  building: msg('building'),
  failed: msg('failed'),
  active: msg('active'),
  pending: msg('pending'),
  asleep: msg('asleep'),
  awaiting_approval: msg('awaiting approval'),
  awaiting_ci: msg('waiting for CI'),
  passed: msg('passed'),
  unverifiable: msg('unverifiable'),
  completed: msg('completed'),
  off: msg('off'),
};

/** States with work in flight: their dot pulses. */
const BUSY_STATUSES = new Set(['deploying', 'building', 'queued', 'pending', 'deleting']);

export function StatusBadge({ status, title }: { status: string; title?: string }) {
  const t = useT();
  const label = Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : undefined;
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset',
        STATUS_TONES[status] ?? 'bg-slate-500/15 text-slate-300 ring-slate-500/20',
      )}
    >
      <span
        className={cn(
          'h-1.5 w-1.5 rounded-full bg-current',
          BUSY_STATUSES.has(status) && 'nd-dot-busy',
          (status === 'running' || status === 'active') && 'nd-dot-live',
        )}
      />
      {label !== undefined ? t(label) : status}
    </span>
  );
}

// ── Spinner ───────────────────────────────────────────────────────────────
export function Spinner({ className }: { className?: string }) {
  const t = useT();
  return (
    <svg className={cn('animate-spin', className)} viewBox="0 0 24 24" fill="none" width="1em" height="1em" role="status">
      <title>{t('Loading')}</title>
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  );
}

export function FullScreenSpinner() {
  return (
    <div className="grid h-screen place-items-center text-slate-400">
      <Spinner className="h-6 w-6" />
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('nd-shimmer rounded-md bg-white/[0.06]', className)} />;
}

/**
 * The art behind an empty state's icon: a soft accent glow, two slow
 * orbits with a satellite each and a few twinkling sparks. Decorative only
 * (aria-hidden); the motion stops under prefers-reduced-motion.
 */
export function EmptyStateArt({ children }: { children?: ReactNode }) {
  const id = useId().replace(/:/g, '');
  return (
    <div className="relative mb-3 grid h-28 w-36 place-items-center">
      <svg viewBox="0 0 144 112" className="absolute inset-0 h-full w-full text-indigo-400" aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`nd-glow-${id}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx="72" cy="56" r="54" fill={`url(#nd-glow-${id})`} />
        <g className="nd-orbit">
          <ellipse cx="72" cy="56" rx="58" ry="40" fill="none" stroke="currentColor" strokeOpacity="0.18" strokeDasharray="2 7" />
          <circle cx="130" cy="56" r="3" fill="currentColor" fillOpacity="0.8" />
        </g>
        <g className="nd-orbit-rev">
          <circle cx="72" cy="56" r="34" fill="none" stroke="currentColor" strokeOpacity="0.14" />
          <circle cx="72" cy="22" r="2" fill="currentColor" fillOpacity="0.6" />
        </g>
        <g fill="currentColor">
          <path className="nd-twinkle" d="M22 24l1.5 3.5L27 29l-3.5 1.5L22 34l-1.5-3.5L17 29l3.5-1.5z" />
          <path className="nd-twinkle" style={{ animationDelay: '0.9s' }} d="M120 84l1.2 2.8L124 88l-2.8 1.2L120 92l-1.2-2.8L116 88l2.8-1.2z" />
          <circle className="nd-twinkle" style={{ animationDelay: '1.6s' }} cx="116" cy="18" r="1.5" />
        </g>
      </svg>
      {children && (
        <div className="nd-float relative grid h-14 w-14 place-items-center rounded-2xl bg-slate-950/80 text-indigo-300 shadow-lg shadow-black/20 ring-1 ring-inset ring-white/10 backdrop-blur-sm">
          {children}
        </div>
      )}
    </div>
  );
}

export function EmptyState({ icon, title, hint, action }: { icon?: ReactNode; title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="nd-rise flex flex-col items-center justify-center px-6 py-14 text-center">
      {icon && <EmptyStateArt>{icon}</EmptyStateArt>}
      <p className="text-sm font-medium text-slate-200">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-sm text-slate-500">{hint}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

// ── Error state ───────────────────────────────────────────────────────────
export function ErrorCard({ title, error, onRetry }: { title?: string; error?: unknown; onRetry?: () => void }) {
  const t = useT();
  return (
    <Card className="border-rose-500/20 bg-rose-500/[0.04]">
      <CardBody className="flex flex-col items-start gap-3">
        <div>
          <p className="text-sm font-medium text-rose-200">{title ?? t('Something went wrong')}</p>
          <p className="mt-1 text-xs text-rose-300/70">{error instanceof Error ? error.message : t('Unexpected error')}</p>
        </div>
        {onRetry && (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            {t('Try again')}
          </Button>
        )}
      </CardBody>
    </Card>
  );
}

/** One line for a part that could not be loaded, where the rest of the page still works without it. */
export function LoadNote({ children, onRetry, className }: { children: ReactNode; onRetry: () => void; className?: string }) {
  const t = useT();
  return (
    <p role="status" className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-300/90', className)}>
      <span>{children}</span>
      <button type="button" onClick={onRetry} className="font-medium underline underline-offset-2 hover:text-amber-200">{t('Try again')}</button>
    </p>
  );
}

// ── Modal ─────────────────────────────────────────────────────────────────
/**
 * Escape-to-close for the few hand-rolled overlays that do not (yet) use
 * Modal (r294). Keyed on nothing the caller re-creates per render, so an
 * inline `onClose` arrow does not reinstall the listener every keystroke.
 */
export function useEscapeToClose(onClose: () => void, enabled = true): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

/**
 * Focus management for anything modal: scroll lock, initial focus on the
 * first focusable element (or `initialFocusRef`), a Tab/Shift+Tab trap,
 * Escape-to-close, and focus handed back to the opener on close. r564:
 * extracted from Modal so the hand-rolled overlays (command palette, events
 * drawer) get the same guarantees instead of leaking focus to the page
 * behind them.
 */
export function useDialogFocus(
  panelRef: React.RefObject<HTMLElement | null>,
  isOpen: boolean,
  onClose: () => void,
  initialFocusRef?: React.RefObject<HTMLElement | null>,
): void {
  // The scroll lock, key trap and initial focus must depend on whether the
  // dialog IS open — not on whether the caller re-created its callbacks this
  // render. Every page passes `onClose` as a fresh inline arrow, so keying
  // this effect on it used to reinstall everything on every keystroke in a
  // controlled input, and the "focus first element" step yanked the caret
  // out of whatever field the user was typing in. Read callbacks through
  // refs so the listener always sees the latest closure while the effect
  // itself only runs on open/close transitions.
  const onCloseRef = useRef(onClose);
  const initialFocusRefSnapshot = useRef(initialFocusRef);

  useEffect(() => {
    onCloseRef.current = onClose;
    initialFocusRefSnapshot.current = initialFocusRef;
  });

  // r293: remember what had focus when the dialog opened so closing it hands
  // focus back (keyboard users were dropped at the top of the page). Read at
  // render time on the closed→open transition: by the time any effect runs,
  // an autoFocus field inside the dialog has already taken focus.
  const returnFocusRef = useRef<Element | null>(null);
  const wasOpenRef = useRef(false);
  if (isOpen && !wasOpenRef.current) returnFocusRef.current = document.activeElement;
  wasOpenRef.current = isOpen;

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the open transition only — callbacks are read through refs (see above) and the panel ref is stable.
  useEffect(() => {
    // The panel only mounts when isOpen; skip side-effects when closed.
    if (!isOpen) return;
    const returnFocus = returnFocusRef.current;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // The panel ref is always attached before this effect runs (refs bind
    // during commit, effects after), so the element is safe to assert.
    const panel = panelRef.current!;
    // Count real Tab stops when the wizard hides Back or disables Continue.
    const focusables = () =>
      Array.from(panel.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, summary, [tabindex]')).filter((el) => {
        if (el.tabIndex < 0 || el.matches(':disabled, input[type="hidden"]') || el.closest('[inert], [hidden]')) return false;
        return el.checkVisibility?.({ visibilityProperty: true }) ?? getComputedStyle(el).visibility === 'visible';
      });

    const target = initialFocusRefSnapshot.current?.current ?? focusables()[0];
    target?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
      } else if (e.key === 'Tab') {
        // Every caller renders at least one tabbable control (a close button
        // or the search input), so the list is never empty.
        const els = focusables();
        const first = els[0]!;
        const last = els[els.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
      // Skip an opener that has since left the DOM (a row deleted by the
      // dialog's own action) — focusing a detached node is a no-op at best.
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected && returnFocus !== document.body) {
        returnFocus.focus();
      }
    };
  }, [isOpen]);
}

/**
 * Shared modal chrome: backdrop click + Escape close, scroll lock, focus
 * trap and initial focus on the first focusable element (or `initialFocusRef`).
 * Extracted from the DeployWizard's hand-rolled implementation so every
 * dialog in the app gets the same accessibility guarantees.
 */
export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
  initialFocusRef,
  open = true,
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** Defaults to true; set false to hide without unmounting. */
  open?: boolean;
}) {
  // Hooks must be called unconditionally — the early return for `!open`
  // would violate the rules of hooks (and is also why we keep the open
  // check at the JSX level further down).
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const isOpen = open !== false;
  useDialogFocus(panelRef, isOpen, onClose, initialFocusRef);

  const modalContent = (
    <div className="fixed inset-0 z-[9999] flex items-end justify-center sm:items-center p-4 sm:p-6">
      <button
        type="button"
        aria-label={t('Close dialog')}
        tabIndex={-1}
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-sm transition-opacity"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        className={cn(
          'nd-fade relative flex max-h-[90vh] w-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-slate-950 shadow-2xl z-10',
          wide ? 'max-w-3xl' : 'max-w-xl',
        )}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-100">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Close dialog')}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-slate-200 transition"
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-white/10 px-5 py-4 bg-slate-950/50">
            {footer}
          </div>
        )}
      </div>
    </div>
  );

  // When `!open`, render nothing — the hooks above already ran, so
  // rules of hooks is satisfied, and the early return prevents the
  // portal from being created (which would otherwise stay in the DOM
  // and interfere with focus order).
  if (!isOpen) return null;

  // SSR guard: document always exists in the browser (and in jsdom tests).
  /* v8 ignore start */
  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }

  return modalContent;
  /* v8 ignore stop */
}

// ── Confirm dialog ────────────────────────────────────────────────────────
/**
 * The single destructive-action pattern for the whole app:
 * - confirm = 'dialog' (default): small danger modal with a Cancel/Confirm pair.
 * - confirm = 'type': type-the-name confirmation for irreversible damage
 *   (deleting services, volumes).
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  confirmWord,
  confirmDisabled = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  confirmWord?: string;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [word, setWord] = useState('');
  // A double-click on Confirm fires onConfirm twice before React re-renders
  // — for mutations like Update & Restart, each click spawns its own updater.
  const [fired, setFired] = useState(false);
  // Reset the typed confirmation whenever the dialog reopens.
  useEffect(() => {
    if (open) {
      setWord('');
      setFired(false);
    }
  }, [open]);
  if (!open) return null;

  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button variant="danger" disabled={confirmDisabled || fired || (confirmWord != null && word !== confirmWord)} onClick={() => { setFired(true); onConfirm(); onClose(); }}>
            {confirmLabel ?? t('Delete')}
          </Button>
        </>
      }
    >
      <div className="text-sm text-slate-300">{message}</div>
      {confirmWord != null && (
        <div className="mt-4">
          <Field label={t('Type "{word}" to confirm', { word: confirmWord })}>
            <Input value={word} onChange={(e) => setWord(e.target.value)} placeholder={confirmWord} autoComplete="off" />
          </Field>
        </div>
      )}
    </Modal>
  );
}

// ── Switch ────────────────────────────────────────────────────────────────
export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 focus-visible:ring-offset-1 focus-visible:ring-offset-slate-950',
        'disabled:opacity-50 disabled:pointer-events-none',
        checked ? 'bg-indigo-500' : 'nd-switch-off bg-white/15',
      )}
    >
      <span className={cn('h-5 w-5 rounded-full bg-white shadow transition-transform', checked && 'translate-x-5')} />
    </button>
  );
}

// ── Page header ───────────────────────────────────────────────────────────
/**
 * Standard page chrome: icon + title + subtitle on the left, primary action
 * on the right. Every route uses this so margins and rhythm stay identical.
 */
export function PageHeader({ icon, title, subtitle, actions }: { icon?: ReactNode; title: string; subtitle?: string; actions?: ReactNode }) {
  const { isCompact } = usePanelLayout();
  // Compact: the menu already shows this page's icon; the title carries the page.
  if (isCompact) {
    return (
      <div className="mb-8 flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
        <div className="min-w-0 flex-1 basis-80">
          <h1 className="text-balance font-display text-3xl font-bold tracking-tight md:text-[2.5rem] md:leading-[1.1]">{title}</h1>
          {subtitle && <p className="mt-2 max-w-[70ch] text-dim">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    );
  }
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      {/* The title gives way to the actions down to 20rem; below that they wrap. */}
      <div className="flex min-w-0 flex-1 basis-80 items-center gap-3">
        {icon && (
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/[0.05] text-indigo-300 ring-1 ring-inset ring-white/10">{icon}</div>
        )}
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="mt-0.5 max-w-3xl text-sm text-slate-400">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ── Table ─────────────────────────────────────────────────────────────────
export function Table({ columns, children, className }: { columns: string[]; children: ReactNode; className?: string }) {
  return (
    <div className={cn('overflow-x-auto rounded-xl border border-white/[0.08]', className)}>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-white/[0.08] bg-white/[0.03]">
            {columns.map((c) => (
              <th key={c} className="px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-slate-400">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.05]">{children}</tbody>
      </table>
    </div>
  );
}

// ── Badge ─────────────────────────────────────────────────────────────────
const TONES = {
  neutral: 'bg-white/[0.07] text-slate-300 ring-white/10',
  indigo: 'bg-indigo-500/15 text-indigo-300 ring-indigo-500/20',
  emerald: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20',
  amber: 'bg-amber-500/15 text-amber-300 ring-amber-500/20',
  rose: 'bg-rose-500/15 text-rose-300 ring-rose-500/20',
  sky: 'bg-sky-500/15 text-sky-300 ring-sky-500/20',
} as const;

export function Badge({ tone = 'neutral', className, children }: { tone?: keyof typeof TONES; className?: string; children: ReactNode }) {
  return <span className={cn('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', TONES[tone], className)}>{children}</span>;
}

// ── Stat card ─────────────────────────────────────────────────────────────
export function StatCard({ icon, label, value, hint }: { icon?: ReactNode; label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <Card>
      <CardBody className="p-4">
        <div className="flex items-center gap-2 text-slate-400">
          {icon}
          <span className="text-xs font-medium uppercase tracking-wide">{label}</span>
        </div>
        <p className="mt-2 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
        {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
      </CardBody>
    </Card>
  );
}

// ── Tooltip ───────────────────────────────────────────────────────────────
/** Minimal CSS-only tooltip: wraps children, shows `content` on hover/focus. */
export function Tooltip({ content, children }: { content: string; children: ReactNode }) {
  return (
    <span className="group relative inline-flex">
      {children}
      <span
        role="tooltip"
        className="pointer-events-none absolute -top-2 left-1/2 z-40 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs text-slate-200 opacity-0 shadow-lg ring-1 ring-white/10 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
      >
        {content}
      </span>
    </span>
  );
}

// ── ChipInput — array of strings edited as removable chips ──────────────
/**
 * Compact editor for `string[]` values: env.required, watch.paths,
 * network.aliases. Each value renders as a chip with a remove button; the
 * trailing input adds a new value on Enter, comma, or blur (when the
 * input is non-empty). Whitespace is trimmed and duplicates are dropped so
 * the form state stays canonical without bothering the caller.
 */
export interface ChipInputProps {
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  /** Hint shown above the input. */
  hint?: string;
  /** Optional explicit label; defaults to a small uppercase label like other fields. */
  label?: string;
  /** Validation: reject chips that don't match this regex. Invalid chips are simply not added. */
  pattern?: RegExp;
  disabled?: boolean;
}

export function ChipInput({
  value,
  onChange,
  placeholder,
  hint,
  label,
  pattern,
  disabled,
}: ChipInputProps) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const id = useId();
  const commit = useCallback(
    (raw: string) => {
      const next = raw.trim();
      if (!next) return;
      if (pattern && !pattern.test(next)) {
        setDraft('');
        return;
      }
      if (value.includes(next)) {
        setDraft('');
        return;
      }
      onChange([...value, next]);
      setDraft('');
    },
    [onChange, pattern, value],
  );

  return (
    <div>
      {label && (
        <div className="mb-1.5 flex items-center justify-between">
          <label htmlFor={id} className="block text-xs font-semibold uppercase tracking-wide text-slate-400">
            {label}
          </label>
          {hint && <span className="text-[11px] text-slate-500">{hint}</span>}
        </div>
      )}
      <div
        className={cn(
          'flex flex-wrap items-center gap-1.5 rounded-lg bg-black/30 px-2 py-1.5 text-sm ring-1 ring-inset ring-white/10',
          'focus-within:ring-2 focus-within:ring-indigo-400/60',
          disabled && 'pointer-events-none opacity-50',
        )}
      >
        {value.map((chip) => (
          <span
            key={chip}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-500/15 px-2 py-0.5 text-xs font-medium text-indigo-200 ring-1 ring-inset ring-indigo-500/30"
          >
            {chip}
            <button
              type="button"
              aria-label={t('Remove {name}', { name: chip })}
              className="rounded-sm p-0.5 text-indigo-300 hover:bg-indigo-500/30 hover:text-indigo-100"
              onClick={() => onChange(value.filter((c) => c !== chip))}
            >
              <X size={11} />
            </button>
          </span>
        ))}
        <input
          id={id}
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              commit(draft);
            } else if (e.key === 'Backspace' && draft === '' && value.length > 0) {
              // Convenient: empty draft + backspace removes the last chip.
              onChange(value.slice(0, -1));
            }
          }}
          onBlur={() => commit(draft)}
          placeholder={value.length === 0 ? placeholder : undefined}
          disabled={disabled}
          className="min-w-[8ch] flex-1 bg-transparent px-1 py-0.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
      </div>
    </div>
  );
}

// ── KeyValueEditor — object editor for env.aliases, route.headers, ... ──
/**
 * Renders a `Record<string, string>` as a list of editable rows. Each row
 * has key and value inputs plus a delete button; an "Add row" button
 * appends a new empty pair. Empty keys are dropped silently on commit
 * so partial input never poisons the value.
 */
export interface KeyValueEditorProps {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  /** Optional key validator; invalid keys are kept in the input but excluded from `onChange`. */
  validateKey?: (key: string) => boolean;
}

export function KeyValueEditor({
  value,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
  validateKey,
}: KeyValueEditorProps) {
  const t = useT();
  const entries = useMemo(() => Object.entries(value), [value]);
  const setRow = (key: string, newKey: string, newValue: string) => {
    const next: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (k === key) {
        if (newKey) next[newKey] = newValue;
      } else {
        next[k] = v;
      }
    }
    onChange(next);
  };
  const deleteRow = (key: string) => {
    const next: Record<string, string> = {};
    for (const [k, v] of entries) if (k !== key) next[k] = v;
    onChange(next);
  };
  const addRow = () => {
    // `Record<string, string>` can hold only ONE empty-key row, so a second
    // "Add" would silently do nothing and the button would look broken.
    // Focus the existing empty row's key input instead — the user clearly
    // wants another row, and the nearest edit point is that one.
    const hadEmpty = '' in value;
    onChange({ ...value, '': '' });
    if (hadEmpty) {
      requestAnimationFrame(() => {
        rootRef.current?.querySelector<HTMLInputElement>('input[aria-label="key (empty)"]')?.focus();
      });
    }
  };
  const rootRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={rootRef} className="space-y-1.5">
      {entries.map(([k, v], i) => (
        // Row index is part of the key so reordering is stable; the value
        // input is identified by `kv-row-{i}-value` for test stability.
        <div key={`${k}:${i}`} className="flex items-center gap-1.5">
          <Input
            aria-label={t('key {name}', { name: k || t('(empty)') })}
            defaultValue={k}
            placeholder={keyPlaceholder ?? t('key')}
            className="h-8 flex-1 font-mono text-xs"
            onBlur={(e) => {
              const next = e.target.value.trim();
              if (validateKey && !validateKey(next)) return;
              setRow(k, next, v);
            }}
          />
          <span className="text-slate-500">=</span>
          <Input
            aria-label={t('value for {name}', { name: k || t('(empty)') })}
            defaultValue={v}
            placeholder={valuePlaceholder ?? t('value')}
            className="h-8 flex-1 font-mono text-xs"
            onBlur={(e) => setRow(k, k, e.target.value)}
          />
          <button
            type="button"
            aria-label={k ? t('Delete {name}', { name: k }) : t('Delete row')}
            onClick={() => deleteRow(k)}
            className="rounded-md p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
          >
            <X size={12} />
          </button>
        </div>
      ))}
      <Button type="button" variant="ghost" size="sm" onClick={addRow}>
        <Plus size={12} /> {addLabel ?? t('Add')}
      </Button>
    </div>
  );
}

// ── ListEditor — array of objects with custom item renderer ──────────────
/**
 * Generic list editor for `T[]` where each item is a complex object
 * (routes, alerts, etc.). The consumer passes `renderItem` to decide how
 * each item looks; the editor owns add / remove / reorder.
 */
export interface ListEditorProps<T> {
  value: T[];
  onChange: (next: T[]) => void;
  /** Builds a fresh item when the user clicks "Add". */
  createNew: () => T;
  /** Renders the body of a single item. The consumer is responsible for any field-level inputs. */
  renderItem: (item: T, update: (next: T) => void, index: number) => ReactNode;
  /** Per-item label shown in the card header. Optional. */
  itemLabel?: (item: T, index: number) => string;
  addLabel?: string;
  emptyMessage?: string;
}

export function ListEditor<T>({
  value,
  onChange,
  createNew,
  renderItem,
  itemLabel,
  addLabel,
  emptyMessage,
}: ListEditorProps<T>) {
  const t = useT();
  const setItem = (index: number, next: T) => {
    const copy = value.slice();
    copy[index] = next;
    onChange(copy);
  };
  const removeItem = (index: number) => {
    onChange(value.filter((_, i) => i !== index));
  };
  const moveItem = (index: number, delta: -1 | 1) => {
    // The disabled buttons on the first/last item already block invalid
    // moves through the UI, so this function is only ever called with a
    // valid target. The disabled attribute on the buttons is the gate.
    const target = index + delta;
    const next = value.slice();
    const [moved] = next.splice(index, 1);
    // `moved` is typed `T | undefined` because splice returns it, but
    // the disabled-button gate guarantees `index` is in range here.
    next.splice(target, 0, moved as T);
    onChange(next);
  };
  return (
    <div className="space-y-2">
      {value.length === 0 ? (
        <div className="rounded-lg border border-dashed border-white/10 bg-white/[0.02] px-3 py-4 text-center text-xs text-slate-500">
          {emptyMessage ?? t('No items yet.')}
        </div>
      ) : (
        value.map((item, i) => (
          <div
            // The index is part of the key so React reuses the card across
            // reorder operations without losing focus.
            key={i}
            className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3"
          >
            <div className="mb-2 flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                {itemLabel ? `${itemLabel(item, i)}` : t('Item {n}', { n: i + 1 })}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={t('Move up')}
                  onClick={() => moveItem(i, -1)}
                  disabled={i === 0}
                  className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-slate-200 disabled:opacity-30"
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t('Move down')}
                  onClick={() => moveItem(i, 1)}
                  disabled={i === value.length - 1}
                  className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-slate-200 disabled:opacity-30"
                >
                  ↓
                </button>
                <button
                  type="button"
                  aria-label={t('Remove')}
                  onClick={() => removeItem(i)}
                  className="rounded-md p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <X size={12} />
                </button>
              </div>
            </div>
            <div>{renderItem(item, (next) => setItem(i, next), i)}</div>
          </div>
        ))
      )}
      <Button type="button" variant="ghost" size="sm" onClick={() => onChange([...value, createNew()])}>
        <Plus size={12} /> {addLabel ?? t('Add')}
      </Button>
    </div>
  );
}

// ── PresetSelector — single-select preset chooser with preview ───────────
/**
 * Renders a labelled preset picker. When the user picks an option, the
 * consumer receives the parsed `NinedeployManifest` (so it can drop it
 * into the form state). The selector is intentionally stateless — the
 * current selection lives in the form, not the component — so the same
 * preset can be re-applied without re-firing `onSelect`.
 */
export interface PresetOption<T> {
  id: string;
  label: string;
  description?: string;
  manifest: T;
  /** Optional icon rendered to the left of the label. */
  icon?: ReactNode;
  /** Short facts (runtime, port, key command) rendered as tiny chips. */
  meta?: readonly string[];
}

export interface PresetSelectorProps<T> {
  options: readonly PresetOption<T>[];
  onSelect: (manifest: T) => void;
  label?: string;
  hint?: string;
  /** ID of the currently-selected preset, used to highlight the active option. */
  value?: string;
}

export function PresetSelector<T>({ options, onSelect, label, hint, value }: PresetSelectorProps<T>) {
  const id = useId();
  return (
    <div>
      {label && (
        <div className="mb-1.5 flex items-center justify-between">
          <label
            htmlFor={id}
            className="block text-xs font-semibold uppercase tracking-wide text-slate-400"
          >
            {label}
          </label>
          {hint && <span className="text-[11px] text-slate-500">{hint}</span>}
        </div>
      )}
      <div id={id} className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {options.map((opt) => {
          const active = opt.id === value;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => onSelect(opt.manifest)}
              aria-pressed={active}
              className={cn(
                'rounded-lg border p-3 text-left transition',
                active
                  ? 'border-indigo-500/60 bg-indigo-500/10 ring-1 ring-indigo-500/30'
                  : 'border-white/10 bg-white/[0.02] hover:border-white/20 hover:bg-white/[0.04]',
              )}
            >
              <div className="flex items-center gap-2">
                {opt.icon && (
                  <span className={cn('shrink-0', active ? 'text-indigo-300' : 'text-slate-400')}>
                    {opt.icon}
                  </span>
                )}
                <div className="text-sm font-medium text-slate-100">{opt.label}</div>
              </div>
              {opt.description && (
                <div className="mt-0.5 text-xs text-slate-500">{opt.description}</div>
              )}
              {opt.meta && opt.meta.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {opt.meta.map((chip) => (
                    <span
                      key={chip}
                      className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-400 ring-1 ring-inset ring-white/[0.06]"
                    >
                      {chip}
                    </span>
                  ))}
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
