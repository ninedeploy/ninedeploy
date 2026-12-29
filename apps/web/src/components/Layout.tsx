import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Activity, ChevronLeft, LifeBuoy, Moon, Plus, Rocket, Search, Sun } from 'lucide-react';
import { Link, Outlet, useLocation } from 'react-router';
import { HelpProvider } from '../help/HelpContext.js';
import { useAuth } from '../lib/auth.js';
import { installPanelAutofillGuard } from '../lib/autofill.js';
import { useBranding } from '../lib/branding.js';
import { DeployLauncher, useNewResource } from '../lib/deployLauncher.js';
import { useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { useTheme } from '../lib/theme.js';
import { NARROW_QUERY, useMediaQuery } from '../lib/useMediaQuery.js';
import { ActivityDrawer } from './ActivityDrawer.js';
import { CommandPalette } from './CommandPalette.js';
import { DeployQueueBadge } from './DeployQueueBadge.js';
import { HelpButton, HelpDrawer } from './HelpDrawer.js';
import { Logo } from './Logo.js';
import { ModeToggle } from './ModeToggle.js';
import { findGroup, GROUPS, matchItem, useNavGroups } from './nav.js';
import { TopBarFilters } from './TopBarFilters.js';
import { cn } from './ui.js';
import { UpdateBanner } from './UpdateBanner.js';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.js';

const Shell = lazy(() => import('./Shell.js').then((m) => ({ default: m.Shell })));

/** The frame around every signed-in page, in the layout this browser chose. */
export function Layout() {
  const { isCompact } = usePanelLayout();
  useLayoutEffect(() => installPanelAutofillGuard(document), []);
  return isCompact ? <Suspense fallback={null}><Shell /></Suspense> : <ClassicLayout />;
}

function ClassicLayout() {
  const { user, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const t = useT();
  const location = useLocation();
  const branding = useBranding();
  // Every "New" entry point leads to the /new resource picker (0.16.1).
  const openDeploy = useNewResource();

  const navGroups = useNavGroups(GROUPS);

  // Below `md` the secondary panel is a drawer over the content: closed on
  // first paint and after every navigation. Open beside the content it left
  // a phone ~170px for the page, and every page overflowed.
  const narrow = useMediaQuery(NARROW_QUERY);
  const [activeGroup, setActiveGroup] = useState<string | null>(() => {
    if (window.matchMedia?.(NARROW_QUERY).matches) return null;
    // On first paint: if the current path matches a known group, open that
    // group; otherwise fall back to the second group ("Organize") so the
    // secondary panel always has something visible on a fresh load (the
    // /nowhere and root paths otherwise render an empty rail and a panel
    // header with no items).
    const fromPath = findGroup(location.pathname);
    if (fromPath) return fromPath;
    return GROUPS[1]?.id ?? null;
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Cmd+K / Ctrl+K to toggle command palette.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Auto-open the correct group when navigating (on a phone: close the drawer).
  // Auto-open the correct group when navigating (on a phone: close the drawer).
  // N10: on a phone only a navigation, or arriving at a phone width, closes
  // it. This effect also runs on mount and again when the plugin menu list
  // arrives after the first paint; both used to close a drawer the person had
  // just opened from the rail.
  const drawerClosedFor = useRef(location.pathname);
  const wasNarrow = useRef(narrow);
  useEffect(() => {
    if (narrow) {
      if (drawerClosedFor.current !== location.pathname || !wasNarrow.current) {
        drawerClosedFor.current = location.pathname;
        setActiveGroup(null);
      }
    } else {
      const g = findGroup(location.pathname, navGroups);
      if (g) setActiveGroup(g);
    }
    wasNarrow.current = narrow;
  }, [location.pathname, navGroups, narrow]);

  const currentGroup = navGroups.find((g) => g.id === activeGroup) ?? null;

  const toggleGroup = (id: string) => setActiveGroup((prev) => (prev === id ? null : id));

  const currentItem = currentGroup?.items.find((i) => matchItem(i, location.pathname));
  const pageTitle = t(currentItem?.label ?? 'Dashboard');

  return (
    <HelpProvider>
    <div className="flex h-screen overflow-hidden">
      {/* ── Activity Bar (far-left rail) ──────────────────── */}
      <div className="relative z-30 flex w-12 shrink-0 flex-col items-center border-r border-white/[0.06] bg-slate-950/70 py-3 backdrop-blur">
        {/* Brand mark */}
        <div className="mb-3 grid h-8 w-8 place-items-center">
          {branding.logoUrl ? (
            <img
              src={branding.logoUrl}
              alt="Logo"
              referrerPolicy="no-referrer"
              className="h-8 w-8 rounded-md object-contain"
            />
          ) : (
            <Logo className="h-8 w-8" />
          )}
        </div>

        {/* New resource — the one action every page offers, so it sits above
            the group icons rather than inside one of them. */}
        <button type="button"
          onClick={openDeploy}
          aria-label={t('New resource')}
          className="group relative mb-3 grid h-10 w-10 place-items-center rounded-xl bg-indigo-500 text-white shadow-lg shadow-indigo-500/25 transition hover:bg-indigo-400"
        >
          <Plus size={19} />
          <span className="pointer-events-none absolute left-full top-1/2 ml-2.5 z-50 -translate-y-1/2 whitespace-nowrap rounded-md border border-slate-700/80 bg-slate-900 px-2 py-1 text-xs font-medium text-slate-100 shadow-2xl opacity-0 transition-all duration-150 group-hover:opacity-100">
            {t('New resource')}
          </span>
        </button>

        {/* Group icons */}
        {navGroups.map((g) => {
          const Icon = g.icon;
          const active = activeGroup === g.id;
          return (
            <button type="button"
              key={g.id}
              aria-pressed={active}
              onClick={() => toggleGroup(g.id)}
              className={cn(
                'group relative mb-1 grid h-10 w-10 place-items-center rounded-xl transition',
                active ? 'bg-indigo-500/20 text-indigo-300 ring-1 ring-inset ring-indigo-500/30'
                  : 'text-slate-500 hover:bg-white/[0.06] hover:text-slate-200',
              )}
            >
              <Icon size={19} />
              {/* Active indicator */}
              {active && <span className="absolute -left-3 top-1/2 h-6 w-1 -translate-y-1/2 rounded-r-full bg-indigo-400" />}
              {/* Tooltip */}
              <span className="pointer-events-none absolute left-full top-1/2 ml-2.5 z-50 -translate-y-1/2 whitespace-nowrap rounded-md border border-slate-700/80 bg-slate-900 px-2 py-1 text-xs font-medium text-slate-100 shadow-2xl opacity-0 transition-all duration-150 group-hover:opacity-100">
                {t(g.label)}
              </span>
            </button>
          );
        })}

        <div className="flex-1" />

        {/* r360: the operator's support contact (`ninedeploy branding set`). */}
        {branding.supportEmail && (
          <a
            href={`mailto:${branding.supportEmail}`}
            title={t('Support: {email}', { email: branding.supportEmail })}
            aria-label={t('Contact support ({email})', { email: branding.supportEmail })}
            className="mb-2 grid h-9 w-9 place-items-center rounded-xl text-slate-500 transition hover:bg-white/[0.06] hover:text-slate-200"
          >
            <LifeBuoy size={17} />
          </a>
        )}

        {/* User avatar */}
        <button type="button"
          onClick={logout}
          className="group relative grid h-9 w-9 place-items-center rounded-full bg-indigo-500/20 text-xs font-semibold text-indigo-300 ring-1 ring-inset ring-indigo-500/30 transition hover:bg-rose-500/20 hover:text-rose-300"
          title={t('Sign out')}
        >
          {(user?.email ?? '?')[0]?.toUpperCase()}
          <span className="pointer-events-none absolute left-full top-1/2 ml-2.5 z-50 -translate-y-1/2 whitespace-nowrap rounded-md border border-slate-700/80 bg-slate-900 px-2 py-1 text-xs font-medium text-slate-100 shadow-2xl opacity-0 transition-all duration-150 group-hover:opacity-100">
            {user?.email} · {t('Sign out')}
          </span>
        </button>
      </div>

      {/* ── Secondary Panel (group items) ────────────────── */}
      {currentGroup && narrow && (
        <button
          type="button"
          aria-label={t('Close the menu')}
          onClick={() => setActiveGroup(null)}
          className="nd-fade fixed inset-y-0 left-12 right-0 z-20 bg-black/50 backdrop-blur-[1px]"
        />
      )}
      {currentGroup && (
        <div
          className={cn(
            'nd-flex nd-fade z-10 flex w-52 shrink-0 flex-col border-r border-white/[0.06] backdrop-blur-sm',
            narrow ? 'fixed inset-y-0 left-12 z-30 bg-slate-950 shadow-2xl shadow-black/50' : 'relative bg-white/[0.015]',
          )}
        >
          {/* Group header */}
          <div className="flex items-center gap-2 px-4 pb-2 pt-4">
            <currentGroup.icon size={14} className="text-indigo-400" />
            <span className="text-xs font-semibold uppercase tracking-widest text-slate-400">{t(currentGroup.label)}</span>
          </div>

          {/* Items */}
          <nav className="flex-1 overflow-y-auto px-2 py-1">
            {currentGroup.id === 'deploy' && (
              <button type="button"
                onClick={openDeploy}
                className="mb-2 flex w-full items-center gap-2.5 rounded-lg bg-indigo-500/15 px-2.5 py-2 text-sm font-medium text-indigo-200 ring-1 ring-inset ring-indigo-500/30 transition hover:bg-indigo-500/25 hover:text-white"
              >
                <Plus size={16} className="text-indigo-300" />
                {t('New resource')}
              </button>
            )}
            {currentGroup.items.map((item) => {
              const active = matchItem(item, location.pathname);
              const Icon = item.icon;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'mb-0.5 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition',
                    active ? 'bg-indigo-500/15 font-medium text-white' : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200',
                  )}
                >
                  <Icon size={16} className={active ? 'text-indigo-400' : 'text-slate-500'} />
                  {t(item.label)}
                </Link>
              );
            })}
          </nav>

          {/* Collapse button */}
          <button type="button"
            onClick={() => setActiveGroup(null)}
            className="flex items-center gap-1.5 px-4 py-2.5 text-xs text-slate-600 transition hover:text-slate-400"
          >
            <ChevronLeft size={13} /> {t('Collapse')}
          </button>
        </div>
      )}

      {/* ── Main ──────────────────────────────────────────── */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar */}
        {/* Two rows: the page title and the actions on top, the workspace /
            project / label scope below — on one row the filters pushed the
            actions off the bar. */}
        <header className="shrink-0 border-b border-white/[0.06]">
          <div className="flex h-12 items-center justify-between gap-3 px-4 md:px-5">
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="truncate font-medium text-slate-300">{currentGroup ? t(currentGroup.label) : 'NineDeploy'}</span>
              {currentItem && (
                <>
                  <span className="text-slate-700">/</span>
                  <span className="text-slate-500">{pageTitle}</span>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={openDeploy}
                className="flex items-center gap-1.5 rounded-lg bg-indigo-500 px-2.5 py-1.5 text-xs font-medium text-white shadow-sm shadow-indigo-500/30 transition hover:bg-indigo-400"
                title={t('New: deploy an app, start a database or install a one-click app')}
                aria-label={t('New resource')}
              >
                <Rocket size={13} />
                <span className="hidden sm:inline">{t('New')}</span>
              </button>
              {/* Room on a phone: the mode switch lives in Settings too. */}
              <div className="hidden sm:block">
                <ModeToggle />
              </div>
              <button type="button"
                onClick={toggleTheme}
                className="rounded-lg p-2 text-slate-500 transition hover:bg-white/[0.06] hover:text-slate-300"
                title={theme === 'dark' ? t('Light mode') : t('Dark mode')}
              >
                {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
              </button>
              <button type="button"
                onClick={() => setPaletteOpen(true)}
                className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-2.5 py-1.5 text-xs text-slate-500 transition hover:bg-white/[0.08] hover:text-slate-300"
                title={t('Search (⌘K)')}
              >
                <Search size={13} />
                <span className="hidden sm:inline">{t('Search')}</span>
                <kbd className="hidden rounded bg-white/[0.06] px-1 py-0.5 text-[9px] sm:inline">⌘K</kbd>
              </button>
              <DeployQueueBadge />
              <button type="button"
                onClick={() => setDrawerOpen(true)}
                className="relative rounded-lg p-2 text-slate-500 transition hover:bg-white/[0.06] hover:text-slate-300"
                title={t('Activity')}
              >
                <Activity size={16} />
              </button>
              <HelpButton />
            </div>
          </div>
          <fieldset className="m-0 flex min-h-10 min-w-0 flex-wrap items-center gap-2 border-t border-white/[0.04] px-4 py-1.5 text-sm md:px-5" aria-label={t('Scope filters')}>
            <WorkspaceSwitcher />
            <TopBarFilters />
          </fieldset>
        </header>

        {/* Self-update availability / progress / result (operators only) */}
        <UpdateBanner />

        {/* Content */}
        <main className="nd-fade flex-1 overflow-auto">
          {/* Keyed by path: each page rises in once; a tab change (?tab=) does not. */}
          <div key={location.pathname} className="nd-rise mx-auto max-w-6xl px-4 py-6 md:px-8 md:py-7">
            <Outlet />
          </div>
        </main>
      </div>

      {/* ── Right drawer (activity) ──────────────────────── */}
      {drawerOpen && <ActivityDrawer onClose={() => setDrawerOpen(false)} />}
      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
      <DeployLauncher />
      {/* Help drawer mounts itself; it reads open state from HelpProvider. */}
      <HelpDrawer />
    </div>
    </HelpProvider>
  );
}
