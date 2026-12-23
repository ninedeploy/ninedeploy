import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, HelpCircle, Lightbulb, Search, X } from 'lucide-react';
import { Link, useLocation } from 'react-router';
import { useHelp } from '../help/HelpContext.js';
import { useT } from '../lib/i18n.js';
import { useMediaQuery } from '../lib/useMediaQuery.js';
import { helpKeyForLocation } from '../help/keys.js';
import { searchHelp } from '../help/search.js';
import { useHelpTopics } from '../help/useHelpTopics.js';
import type { HelpSection, HelpTopic } from '../help/types.js';
import { cn, Input, Skeleton, useDialogFocus } from './ui.js';

/** Wide enough for the menu, a page and the help side by side. */
const BESIDE_QUERY = '(min-width: 1360px)';

/**
 * The header button that opens contextual help for the current page. Rendered
 * inside <HelpProvider> (see Layout).
 */
export function HelpButton() {
  const t = useT();
  const { open, openHelp, closeHelp } = useHelp();
  return (
    <button
      type="button"
      onClick={() => (open ? closeHelp() : openHelp())}
      aria-expanded={open}
      className={cn(
        'flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium ring-1 ring-inset transition',
        open
          ? 'bg-indigo-500/20 text-indigo-200 ring-indigo-500/40'
          : 'bg-indigo-500/10 text-indigo-300 ring-indigo-500/25 hover:bg-indigo-500/20 hover:text-indigo-200',
      )}
      title={t('Help for this page (?)')}
      aria-label={t('Help')}
    >
      <HelpCircle size={15} />
      <span className="hidden sm:inline">{t('Help')}</span>
    </button>
  );
}

/**
 * Right-side help for the page the user is on. On a wide screen it sits beside
 * the page, which stays usable, so steps can be followed while they are read;
 * on a narrower one it is a dialog over the page. Always mounted inside the
 * layout; renders nothing while closed. Owns the global "?" / F1 hotkey.
 */
export function HelpDrawer() {
  const { open, openHelp, closeHelp } = useHelp();
  const beside = useMediaQuery(BESIDE_QUERY);

  // F1 toggles the drawer from anywhere; "?" too, except while typing, where
  // it is a character (the New page starts with its search box focused).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== '?' && e.key !== 'F1') return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (e.key === '?' && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable)) return;
      e.preventDefault();
      if (open) closeHelp();
      else openHelp();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, openHelp, closeHelp]);

  if (!open) return null;
  return beside ? <HelpBeside /> : <HelpDialog />;
}

/** Beside the page: no backdrop, no focus trap; Escape closes it only from inside. */
function HelpBeside() {
  const t = useT();
  const { closeHelp } = useHelp();
  return (
    <aside
      aria-label={t('Help')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') closeHelp();
      }}
      className="nd-fade flex h-full w-96 shrink-0 flex-col border-l border-white/10 bg-slate-950"
    >
      <HelpContent />
    </aside>
  );
}

function HelpDialog() {
  const t = useT();
  const { closeHelp } = useHelp();
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef, true, closeHelp);
  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label={t('Close help panel')}
        tabIndex={-1}
        aria-hidden="true"
        onClick={closeHelp}
        className="absolute inset-0 bg-black/40 backdrop-blur-sm"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('Help')}
        className="nd-fade relative flex h-full w-96 max-w-[92vw] flex-col border-l border-white/10 bg-slate-950 shadow-2xl"
      >
        <HelpContent />
      </div>
    </div>
  );
}

function HelpContent() {
  const t = useT();
  const { topicId, openHelp, closeHelp } = useHelp();
  const location = useLocation();
  const topics = useHelpTopics(true);
  const [query, setQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);

  // The explicitly requested topic wins; otherwise follow the current page.
  const pageId = helpKeyForLocation(location.pathname, location.search);
  const shownId = topicId ?? pageId;
  const topic = topics ? topics[shownId] ?? topics['general'] : undefined;
  const searching = query.trim() !== '';

  // A new topic starts at its top, and ends a search.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the shown topic changes.
  useEffect(() => {
    setQuery('');
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [shownId]);

  const show = (id: string) => {
    setQuery('');
    openHelp(id);
  };

  return (
    <>
      <div className="flex items-center justify-between border-b border-white/5 px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <HelpCircle size={15} className="text-indigo-400" /> {t('Help')}
        </h2>
        <button
          type="button"
          onClick={closeHelp}
          aria-label={t('Close help panel')}
          className="rounded-lg p-1 text-slate-400 hover:bg-white/5 hover:text-slate-200"
        >
          <X size={16} />
        </button>
      </div>

      <div className="relative border-b border-white/5 px-4 py-2.5">
        <Search size={14} className="pointer-events-none absolute left-7 top-1/2 -translate-y-1/2 text-slate-500" />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('Search the help…')}
          aria-label={t('Search the help…')}
          className="h-9 pl-9"
        />
      </div>

      <div ref={scrollRef} className="flex-1 overflow-auto px-5 py-4">
        {!topics || !topic ? (
          <div className="space-y-3">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-24" />
          </div>
        ) : searching ? (
          <SearchResults topics={topics} query={query} onPick={show} />
        ) : (
          <>
            {topicId !== null && topicId !== pageId && (
              <button
                type="button"
                onClick={() => openHelp()}
                className="mb-3 flex items-center gap-1.5 text-xs font-medium text-indigo-300 transition hover:text-indigo-200"
              >
                <ArrowLeft size={13} /> {t('Help for this page')}
              </button>
            )}
            <TopicView topic={topic} onPick={show} />
          </>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-white/5 px-4 py-3 text-xs">
        <Link to="/about" onClick={closeHelp} className="font-medium text-slate-400 transition hover:text-white">
          {t('Version, changelog & full docs')}
        </Link>
        <span className="flex shrink-0 items-center gap-1.5 text-slate-500">
          <kbd className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px]">?</kbd> {t('opens and closes this')}
        </span>
      </div>
    </>
  );
}

function SearchResults({ topics, query, onPick }: { topics: Record<string, HelpTopic>; query: string; onPick: (id: string) => void }) {
  const t = useT();
  const results = searchHelp(topics, query);
  if (results.length === 0) {
    return <p className="py-6 text-center text-[13px] text-slate-400">{t('No help topic mentions “{query}”.', { query: query.trim() })}</p>;
  }
  return (
    <ul className="-mx-2 space-y-1">
      {results.map(({ id, topic }) => (
        <li key={id}>
          <button type="button" onClick={() => onPick(id)} className="w-full rounded-lg px-2 py-2 text-left transition hover:bg-white/[0.05]">
            <span className="block text-[13px] font-medium text-indigo-300">{topic.title}</span>
            <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-slate-400">{topic.summary}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function TopicView({ topic, onPick }: { topic: HelpTopic; onPick: (id: string) => void }) {
  const t = useT();
  return (
    <>
      <h3 className="text-[15px] font-semibold text-slate-100">{topic.title}</h3>
      <p className="mt-1.5 text-[13px] leading-relaxed text-slate-300">{topic.summary}</p>

      <div className="mt-5 space-y-6">
        {topic.sections.map((section) => (
          <HelpSectionView key={section.heading} section={section} />
        ))}
      </div>

      {topic.related && topic.related.length > 0 && (
        <section className="mt-7">
          <h4 className="text-[13px] font-semibold text-slate-200">{t('Related')}</h4>
          <ul className="-mx-2 mt-1.5 space-y-0.5">
            {topic.related.map((link) => (
              <li key={link.helpId}>
                <button
                  type="button"
                  onClick={() => onPick(link.helpId)}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[13px] text-indigo-300 transition hover:bg-white/[0.05] hover:text-indigo-200"
                >
                  {link.label}
                  <ChevronRight size={13} className="shrink-0 text-slate-500" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function HelpSectionView({ section }: { section: HelpSection }) {
  return (
    <section>
      <h4 className="text-[13px] font-semibold text-slate-100">{section.heading}</h4>
      {section.body?.map((paragraph) => (
        <p key={paragraph} className="mt-2 text-[13px] leading-relaxed text-slate-300">
          {paragraph}
        </p>
      ))}
      {section.steps && (
        <ol className="mt-2 space-y-2 text-[13px] leading-relaxed text-slate-300">
          {section.steps.map((step, i) => (
            <li key={step} className="flex gap-2.5">
              <span aria-hidden="true" className="mt-px grid h-5 w-5 shrink-0 place-items-center rounded-full bg-indigo-500/15 text-[11px] font-semibold tabular-nums text-indigo-300">
                {i + 1}
              </span>
              <span className="min-w-0">{step}</span>
            </li>
          ))}
        </ol>
      )}
      {section.bullets && (
        <ul className="mt-2 list-disc space-y-1.5 pl-4 text-[13px] leading-relaxed text-slate-300 marker:text-slate-500">
          {section.bullets.map((bullet) => (
            <li key={bullet}>{bullet}</li>
          ))}
        </ul>
      )}
      {section.tip && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/[0.07] px-3 py-2">
          <Lightbulb size={13} className="mt-0.5 shrink-0 text-amber-300" />
          <p className="text-xs leading-relaxed text-amber-200/90">{section.tip}</p>
        </div>
      )}
    </section>
  );
}
