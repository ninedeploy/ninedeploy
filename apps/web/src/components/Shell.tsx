import { Activity, ChevronDown, Filter, LifeBuoy, LogOut, Menu, Moon, Plus, Search, Settings2, Sun, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { HelpProvider } from '../help/HelpContext.js';
import { useAuth } from '../lib/auth.js';
import { useBranding } from '../lib/branding.js';
import { DeployLauncher, useNewResource } from '../lib/deployLauncher.js';
import { useT } from '../lib/i18n.js';
import { useTagScope } from '../lib/projects.js';
import { useTheme } from '../lib/theme.js';
import { NARROW_QUERY, useMediaQuery } from '../lib/useMediaQuery.js';
import { ActivityDrawer } from './ActivityDrawer.js';
import { CommandPalette } from './CommandPalette.js';
import { DeployQueueBadge } from './DeployQueueBadge.js';
import { HelpButton, HelpDrawer } from './HelpDrawer.js';
import { Logo } from './Logo.js';
import { ModeToggle } from './ModeToggle.js';
import { COMPACT_GROUPS, findGroup, matchItem, type NavGroup, type NavItem, useNavGroups } from './nav.js';
import { TopBarFilters } from './TopBarFilters.js';
import { cn, useDialogFocus } from './ui.js';
import { UpdateBanner } from './UpdateBanner.js';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.js';

/** The pages people come back to. They stay in sight; everything else is one group away. */
const PINNED = ['/dashboard', '/services', '/databases', '/domains', '/topology'];

const isActive = (item: NavItem, pathname: string) => (item.to === '/dashboard' ? pathname === '/' : matchItem(item, pathname));

/**
 * The compact layout's frame: one menu, one New button, and the page. The
 * scope filters, the theme and the view mode are behind the two buttons that
 * name them, so an empty page shows nothing but itself.
 */
export function Shell() {
  const t = useT();
  const location = useLocation();
  const narrow = useMediaQuery(NARROW_QUERY);
  const openNew = useNewResource();
  const [menuOpen, setMenuOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: arriving anywhere closes the phone's menu.
  useEffect(() => setMenuOpen(false), [location.pathname, narrow]);

  return (
    <HelpProvider>
      <div className="flex h-dvh overflow-hidden bg-page text-ink">
        {!narrow && (
          <div className="flex w-60 shrink-0 flex-col border-r border-line">
            <MenuContent />
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 shrink-0 items-center gap-1.5 px-3 md:px-6">
            {narrow && <Brand short />}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label={t('Search')}
              title={t('Search (⌘K)')}
              className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm text-faint transition-colors hover:bg-raised hover:text-ink max-md:ml-auto md:w-72 md:bg-surface"
            >
              <Search size={16} />
              <span className="hidden truncate md:inline">{t('Go to a page, service or database')}</span>
              <kbd className="ml-auto hidden font-sans text-xs md:inline">⌘K</kbd>
            </button>
            <div className="flex items-center gap-1.5 md:ml-auto">
              <ScopeButton />
              <DeployQueueBadge />
              <button type="button" onClick={() => setEventsOpen(true)} aria-label={t('Activity')} title={t('Activity')} className={ICON_BUTTON}>
                <Activity size={17} />
              </button>
              <HelpButton />
              {!narrow && (
                <button
                  type="button"
                  onClick={openNew}
                  aria-label={t('New resource')}
                  className="ml-1.5 flex h-9 items-center gap-1.5 rounded-lg bg-accent pl-2.5 pr-3.5 text-sm font-semibold text-on-accent transition hover:brightness-110 active:scale-[.98]"
                >
                  <Plus size={17} strokeWidth={2.4} /> {t('New')}
                </button>
              )}
            </div>
          </header>
          <UpdateBanner />
          <main className="flex-1 overflow-auto">
            <div key={location.pathname} className="nd-rise mx-auto max-w-6xl px-4 pb-10 pt-3 md:px-8">
              <Outlet />
            </div>
          </main>
          {narrow && <PhoneBar onMenu={() => setMenuOpen(true)} onNew={openNew} />}
        </div>

        {narrow && menuOpen && <PhoneMenu onClose={() => setMenuOpen(false)} />}
        {eventsOpen && <ActivityDrawer onClose={() => setEventsOpen(false)} />}
        {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
        <DeployLauncher />
        <HelpDrawer />
      </div>
    </HelpProvider>
  );
}

const ICON_BUTTON = 'relative grid h-9 w-9 place-items-center rounded-lg text-faint transition-colors hover:bg-raised hover:text-ink';

function Brand({ short = false }: { short?: boolean }) {
  const branding = useBranding();
  return (
    <Link to="/" className="flex min-w-0 items-center gap-2.5" aria-label="NineDeploy">
      {branding.logoUrl
        ? <img src={branding.logoUrl} alt="Logo" referrerPolicy="no-referrer" className="h-8 w-8 rounded-md object-contain" />
        : <Logo className="h-8 w-8" />}
      <span className={cn('truncate font-display text-lg font-bold tracking-tight', short && 'sr-only')}>NineDeploy</span>
    </Link>
  );
}

/** The whole menu: the same list beside the page and in the phone's drawer. */
function MenuContent() {
  const t = useT();
  const { pathname } = useLocation();
  const branding = useBranding();
  const groups = useNavGroups(COMPACT_GROUPS);
  const everything = groups.flatMap((g) => g.items);
  const pinned = PINNED.flatMap((to) => everything.find((i) => i.to === to) ?? []);
  const rest: NavGroup[] = groups
    .map((g) => ({ ...g, items: g.items.filter((i) => !PINNED.includes(i.to) && i.to !== '/new') }))
    .filter((g) => g.items.length > 0);
  const current = findGroup(pathname, rest);
  const [open, setOpen] = useState<string | null>(current);
  // Arriving at a page inside a group opens the group.
  useEffect(() => { if (current) setOpen(current); }, [current]);

  return (
    <>
      <div className="flex h-14 shrink-0 items-center px-4"><Brand /></div>
      <div className="px-3 pb-3"><WorkspaceSwitcher wide /></div>
      <nav aria-label={t('Main menu')} className="flex-1 overflow-y-auto px-3 pb-4">
        <ul>{pinned.map((item) => <MenuLink key={item.to} item={item} active={isActive(item, pathname)} />)}</ul>
        <div className="mt-5">
          {rest.map((group) => (
            <MenuGroup key={group.id} group={group} open={open === group.id} pathname={pathname} onToggle={() => setOpen((was) => (was === group.id ? null : group.id))} />
          ))}
        </div>
      </nav>
      <div className="flex items-center gap-1 border-t border-line p-3">
        <AccountMenu />
        {branding.supportEmail && (
          <a href={`mailto:${branding.supportEmail}`} title={t('Support: {email}', { email: branding.supportEmail })} aria-label={t('Contact support ({email})', { email: branding.supportEmail })} className={ICON_BUTTON}>
            <LifeBuoy size={17} />
          </a>
        )}
      </div>
    </>
  );
}

function MenuLink({ item, active, inset = false }: { item: NavItem; active: boolean; inset?: boolean }) {
  const t = useT();
  const Icon = item.icon;
  return (
    <li>
      <Link
        to={item.to}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'mb-0.5 flex items-center gap-3 rounded-lg px-3 text-[0.9375rem] transition-colors',
          inset ? 'h-9 pl-9 text-sm' : 'h-10',
          active ? 'bg-raised font-semibold text-ink' : 'text-dim hover:bg-surface hover:text-ink',
        )}
      >
        {!inset && <Icon size={18} className={active ? 'text-accent-ink' : 'text-faint'} />}
        {t(item.label)}
      </Link>
    </li>
  );
}

function MenuGroup({ group, open, pathname, onToggle }: { group: NavGroup; open: boolean; pathname: string; onToggle: () => void }) {
  const t = useT();
  const listId = useId();
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={listId} onClick={onToggle} className="flex h-9 w-full items-center gap-3 rounded-lg px-3 text-sm text-faint transition-colors hover:bg-surface hover:text-ink">
        <ChevronDown size={14} className={cn('transition-transform duration-200', !open && '-rotate-90')} />
        {t(group.label)}
      </button>
      <Fold open={open}>
        <ul id={listId} className="pb-1.5">
          {group.items.map((item) => <MenuLink key={item.to} item={item} active={isActive(item, pathname)} inset />)}
        </ul>
      </Fold>
    </div>
  );
}

/** Opens and closes by height. Closed, its content is out of reach of Tab and of a screen reader. */
export function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={cn('grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none', open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
      <div className={cn('min-h-0', open ? 'overflow-visible' : 'overflow-hidden')} inert={!open}>{children}</div>
    </div>
  );
}

/** A small panel under (or over) its button. Escape and a click elsewhere close it. */
function Popover({ label, button, children, side = 'below', buttonClass }: {
  label: string; button: ReactNode; children: (close: () => void) => ReactNode; side?: 'below' | 'above'; buttonClass?: string;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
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
      <button ref={trigger} type="button" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen((v) => !v)} className={buttonClass ?? ICON_BUTTON}>
        {button}
      </button>
      {open && (
        <div className={cn('nd-fade absolute z-40 rounded-xl border border-line bg-surface p-3 shadow-2xl shadow-black/30', side === 'above' ? 'bottom-full left-0 mb-2 w-56' : 'right-0 top-full mt-2 w-[min(26rem,calc(100vw-1.5rem))] max-md:fixed max-md:inset-x-3 max-md:top-14 max-md:w-auto')}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/** Which workspaces, projects and labels every list shows. A dot says a filter is on. */
function ScopeButton() {
  const t = useT();
  const scope = useTagScope();
  const count = scope.workspaceIds.length + scope.projectIds.length + scope.labelIds.length;
  return (
    <Popover
      label={count > 0 ? t('Filter lists ({n} active)', { n: count }) : t('Filter lists')}
      button={<><Filter size={17} />{count > 0 && <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent ring-2 ring-page" />}</>}
    >
      {() => (
        <fieldset aria-label={t('Scope filters')} className="m-0 min-w-0">
          <p className="mb-3 text-sm text-dim">{t('Lists on every page show only what you pick here.')}</p>
          <TopBarFilters />
        </fieldset>
      )}
    </Popover>
  );
}

function AccountMenu() {
  const t = useT();
  const { user, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const row = 'flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-sm text-dim transition-colors hover:bg-raised hover:text-ink';
  return (
    <div className="min-w-0 flex-1">
      <Popover
        label={t('Your account')}
        side="above"
        buttonClass="flex h-10 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-dim transition-colors hover:bg-surface hover:text-ink"
        button={(
          <>
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-raised text-xs font-semibold text-accent-ink">{(user?.email ?? '?')[0]?.toUpperCase()}</span>
            <span className="truncate">{user?.email}</span>
          </>
        )}
      >
        {(close) => (
          <div className="space-y-1">
            <div className="pb-1"><ModeToggle /></div>
            <button type="button" className={row} onClick={toggleTheme}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />} {theme === 'dark' ? t('Light mode') : t('Dark mode')}
            </button>
            <Link to="/settings" className={row} onClick={close}><Settings2 size={16} /> {t('Settings')}</Link>
            <button type="button" className={row} onClick={() => logout()}><LogOut size={16} /> {t('Sign out')}</button>
          </div>
        )}
      </Popover>
    </div>
  );
}

/** On a phone the three places people go most, New, and the rest behind Menu. */
function PhoneBar({ onMenu, onNew }: { onMenu: () => void; onNew: () => void }) {
  const t = useT();
  const { pathname } = useLocation();
  const groups = useNavGroups(COMPACT_GROUPS);
  const item = (to: string) => groups.flatMap((g) => g.items).find((i) => i.to === to);
  const cell = 'flex h-full flex-col items-center justify-center gap-1 text-[0.6875rem] font-medium';
  const link = (to: string) => {
    const it = item(to);
    if (!it) return <span />;
    const Icon = it.icon;
    const active = isActive(it, pathname);
    return <Link to={to} aria-current={active ? 'page' : undefined} className={cn(cell, active ? 'text-accent-ink' : 'text-faint')}><Icon size={20} /> {t(it.label)}</Link>;
  };
  return (
    <nav aria-label={t('Quick menu')} className="grid h-16 shrink-0 grid-cols-5 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)]">
      {link('/dashboard')}
      {link('/services')}
      <button type="button" onClick={onNew} aria-label={t('New resource')} className="grid place-items-center">
        <span className="grid h-11 w-11 place-items-center rounded-xl bg-accent text-on-accent"><Plus size={22} strokeWidth={2.4} /></span>
      </button>
      {link('/databases')}
      <button type="button" onClick={onMenu} className={cn(cell, 'text-faint')}><Menu size={20} /> {t('Menu')}</button>
    </nav>
  );
}

function PhoneMenu({ onClose }: { onClose: () => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, true, onClose);
  return (
    <div className="fixed inset-0 z-40">
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={onClose} className="nd-fade absolute inset-0 bg-black/50" />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={t('Main menu')} className="nd-slide absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-page shadow-2xl">
        <button type="button" onClick={onClose} aria-label={t('Close the menu')} className={cn(ICON_BUTTON, 'absolute! right-2 top-2.5')}><X size={18} /></button>
        <MenuContent />
      </div>
    </div>
  );
}
