import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity, Building2, Cloud, Container, Database, FileCode, FolderKanban, GitBranch, Globe, HardDrive, HelpCircle, KeyRound,
  Layers, LayoutDashboard, type LucideIcon, Network, Plus, Rocket, Search, Server,
  Settings as SettingsIcon, Shield, Sparkles, Tag, Users,
} from 'lucide-react';
import { useLocation, useNavigate } from 'react-router';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { menuTarget, usePluginMenus } from '../lib/pluginMenus.js';
import { deployHref } from '../lib/deployLauncher.js';
import { msg, useT } from '../lib/i18n.js';
import { ICON_MAP } from './nav.js';
import { cn, useDialogFocus } from './ui.js';

interface Cmd {
  type: string;
  label: string;
  sub: string;
  to: string;
  icon: LucideIcon;
  /** r472: pages whose backing APIs are operator-only — don't offer members a
   * navigation that can only land on a 403 error card (Layout parity). */
  operatorOnly?: boolean;
}

const NAV_COMMANDS: Cmd[] = [
  { type: msg('Navigate'), label: msg('Hub'), sub: msg('Template gallery'), to: '/hub', icon: Sparkles },
  { type: msg('Navigate'), label: msg('Dashboard'), sub: msg('Overview & health'), to: '/', icon: LayoutDashboard },
  { type: msg('Navigate'), label: msg('Services'), sub: msg('All services'), to: '/services', icon: Server },
  { type: msg('Navigate'), label: msg('Manifest Creator'), sub: msg('Build a .ninedeploy manifest'), to: '/manifest-creator', icon: FileCode },
  { type: msg('Navigate'), label: msg('Workspaces'), sub: msg('Tenants, members & invitations'), to: '/workspaces', icon: Building2 },
  { type: msg('Navigate'), label: msg('Projects'), sub: msg('Group services by purpose'), to: '/projects', icon: FolderKanban },
  { type: msg('Navigate'), label: msg('Labels'), sub: msg('Free-form service tags'), to: '/labels', icon: Tag },
  { type: msg('Navigate'), label: msg('Databases'), sub: msg('Managed databases'), to: '/databases', icon: Database },
  { type: msg('Navigate'), label: msg('Domains'), sub: msg('Domain routing & SSL'), to: '/domains', icon: Globe },
  { type: msg('Navigate'), label: msg('Tunnels'), sub: msg('Cloudflare tunnels'), to: '/tunnels', icon: Cloud },
  { type: msg('Navigate'), label: msg('Volumes'), sub: msg('Persistent storage'), to: '/volumes', icon: Layers, operatorOnly: true },
  { type: msg('Navigate'), label: msg('Networks'), sub: msg('Docker networks'), to: '/networks', icon: Network },
  { type: msg('Navigate'), label: msg('Traefik'), sub: msg('Ingress, routers & middlewares'), to: '/traefik', icon: Shield },
  { type: msg('Navigate'), label: msg('Docker'), sub: msg('Containers, images & system'), to: '/docker', icon: Container, operatorOnly: true },
  { type: msg('Navigate'), label: msg('Topology'), sub: msg('Service graph'), to: '/topology', icon: Network },
  { type: msg('Navigate'), label: msg('Backups'), sub: msg('Database snapshots'), to: '/backups', icon: HardDrive },
  { type: msg('Navigate'), label: msg('Sources'), sub: msg('Private repo credentials'), to: '/sources', icon: KeyRound, operatorOnly: true },
  { type: msg('Navigate'), label: msg('Users'), sub: msg('Team management'), to: '/users', icon: Users, operatorOnly: true },
  { type: msg('Navigate'), label: msg('Monitoring'), sub: msg('Resource metrics'), to: '/monitoring', icon: Activity },
  { type: msg('Navigate'), label: msg('Activity'), sub: msg('Audit logs & platform events'), to: '/activity', icon: Activity, operatorOnly: true },
  { type: msg('Navigate'), label: msg('Servers'), sub: msg('Remote hosts running the agent'), to: '/servers', icon: HardDrive, operatorOnly: true },
  { type: msg('Navigate'), label: msg('About'), sub: msg('System information'), to: '/about', icon: HelpCircle },
  { type: msg('Navigate'), label: msg('Settings'), sub: msg('System info'), to: '/settings', icon: SettingsIcon },
];

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const { user } = useAuth();
  // r564: a real modal — role=dialog + aria-modal, focus trapped inside and
  // returned to the opener, Escape closes (useDialogFocus) — and a combobox
  // whose active option screen readers can follow.
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useDialogFocus(panelRef, true, onClose, inputRef);
  const listboxId = useId();
  const optionId = (i: number) => `${listboxId}-opt-${i}`;

  const services = useQuery({ queryKey: ['services'], queryFn: () => api.services.list() });
  const databases = useQuery({ queryKey: ['databases'], queryFn: () => api.databases.list() });
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => api.templates.list() });
  const plugins = useQuery({
    queryKey: ['plugins'],
    queryFn: async () => {
      const res = await api.plugins.list();
      return res.plugins;
    },
  });
  // A list that did not load is not "no results".
  const unsearched = [
    { query: services, name: t('Services') },
    { query: databases, name: t('Databases') },
    { query: templates, name: t('Templates') },
    { query: plugins, name: t('Plugins') },
  ].filter((s) => s.query.isError && !s.query.data).map((s) => s.name);
  // r566: the shared menus query (one fetch for sidebar, palette and slots).
  const menus = usePluginMenus();

  const results = useMemo<Cmd[]>(() => {
    const dynamic: Cmd[] = [
      ...(services.data ?? []).map((s) => ({
        type: t('Service'), label: s.name, sub: `${s.type} · ${s.status}`, to: `/services/${s.id}`, icon: Server,
      })),
      ...(databases.data ?? []).map((d) => ({
        type: t('Database'), label: d.name, sub: `${d.engine} · ${d.status}`, to: `/databases/${d.id}`, icon: Database,
      })),
      ...(templates.data ?? []).map((tpl) => ({
        type: t('Template'), label: t('Deploy {name}', { name: tpl.name }), sub: tpl.tagline, to: '/hub', icon: Sparkles,
      })),
      ...(plugins.data ?? []).map((p) => ({
        type: t('Plugin'), label: p.name, sub: `v${p.version} · ${p.status}`, to: '/settings', icon: Layers,
      })),
      // r566: the palette navigates in-app, so only same-origin plugin paths
      // are offered (no javascript:, data:, //host).
      ...(menus.data ?? []).flatMap((m) => {
        const target = menuTarget(m.route);
        if (target?.kind !== 'internal') return [];
        return [{
          type: t('Extension'), label: m.label, sub: target.to, to: target.to, icon: m.icon && ICON_MAP[m.icon.toLowerCase()] ? ICON_MAP[m.icon.toLowerCase()]! : Globe,
        }];
      }),
    ];

    // First in the list: opening the palette is the fastest way to start a
    // deploy, and "deploy" / "new" / "create" should all find it.
    const newService: Cmd = {
      type: t('Action'), label: t('Deploy new service'), sub: t('New resource: Git repo, Docker image, Compose, database or one-click app'),
      to: '/new', icon: Plus,
    };
    // Straight into the wizard for one source; still found by "deploy"/"new".
    const quickActions: Cmd[] = [
      { type: t('Action'), label: t('Deploy a Git repository'), sub: t('Nixpacks, Railpack, buildpacks, Dockerfile or static'), to: deployHref(location.pathname, location.search, 'git'), icon: GitBranch },
      { type: t('Action'), label: t('Deploy a Docker image'), sub: t('From Docker Hub, GHCR or a private registry'), to: deployHref(location.pathname, location.search, 'image'), icon: Container },
      { type: t('Action'), label: t('Deploy a Compose stack'), sub: t('Paste a docker-compose.yml'), to: deployHref(location.pathname, location.search, 'compose'), icon: Layers, operatorOnly: true },
      { type: t('Action'), label: t('Create a database'), sub: t('PostgreSQL, MySQL, Redis, MongoDB and more'), to: '/new', icon: Database },
    ];
    const all = [
      newService,
      ...NAV_COMMANDS.filter((c) => !c.operatorOnly || user?.isOperator === true)
        .map((c) => ({ ...c, type: t(c.type), label: t(c.label), sub: t(c.sub) })),
      ...quickActions.filter((c) => !c.operatorOnly || user?.isOperator === true),
      ...dynamic,
    ];
    // The deploy action plus the first 8 navigations.
    if (!query.trim()) return all.slice(0, 9);
    const q = query.toLowerCase();

    // Rank before truncating. Every nav entry carries the type 'Navigate', so
    // a bare type match makes single letters like "n" or "a" hit all of them
    // at once — enough to fill the result cap and starve the service or
    // template the operator was actually looking for. A label match therefore
    // always outranks a description match, which outranks a type match.
    const rank = (c: Cmd): number => {
      const label = c.label.toLowerCase();
      if (label.startsWith(q)) return 0;
      if (label.includes(q)) return 1;
      if (c.sub.toLowerCase().includes(q)) return 2;
      if (c.type.toLowerCase().includes(q)) return 3;
      return -1;
    };
    return all
      .map((c) => ({ c, r: rank(c) }))
      .filter((e) => e.r >= 0)
      // Array.prototype.sort is stable, so entries of equal rank keep their
      // declaration order (nav first, then services, databases, templates).
      .sort((a, b) => a.r - b.r)
      .slice(0, 24)
      .map((e) => e.c);
  }, [t, query, location.pathname, location.search, user?.isOperator, services.data, databases.data, templates.data, plugins.data, menus.data]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on query — the selection must reset whenever the search text changes, even though the body only touches the setter.
  useEffect(() => {
    setSelected(0);
  }, [query]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSelected((s) => Math.min(s + 1, results.length - 1)); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); }
      else if (e.key === 'Enter') { e.preventDefault(); const r = results[selected]; if (r) { navigate(r.to); onClose(); } }
      // Escape is handled by useDialogFocus (it also restores focus).
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [results, selected, navigate, onClose]);

  const activate = (cmd: Cmd) => { navigate(cmd.to); onClose(); };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <button type="button" aria-label={t('Close palette')} tabIndex={-1} aria-hidden="true" onClick={onClose} className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('Command palette')}
        className="nd-fade relative w-full max-w-xl overflow-hidden rounded-2xl border border-white/10 bg-slate-950 shadow-2xl"
      >
        {/* Search input */}
        <div className="flex items-center gap-3 border-b border-white/5 px-4 py-3">
          <Search size={18} className="shrink-0 text-slate-500" />
          <input
            ref={inputRef}
            // biome-ignore lint/a11y/noAutofocus: command-palette search should grab focus on open (the palette is modal; the user just pressed ⌘K).
            autoFocus
            role="combobox"
            aria-label={t('Search commands')}
            aria-autocomplete="list"
            aria-expanded={results.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={results.length > 0 ? optionId(selected) : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('Search services, databases, templates, or jump to…')}
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none"
          />
          <kbd className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-500">ESC</kbd>
        </div>

        {/* Results */}
        <div id={listboxId} role="listbox" aria-label={t('Results')} className="max-h-[50vh] overflow-auto p-2">
          {results.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-600">{t('No results for "{query}"', { query })}</p>
          ) : (
            results.map((cmd, i) => {
              const Icon = cmd.icon;
              return (
                <button
                  type="button"
                  key={`${cmd.type}-${cmd.label}-${i}`}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === selected}
                  // Options are reached with the arrow keys from the input,
                  // not as separate Tab stops.
                  tabIndex={-1}
                  onClick={() => activate(cmd)}
                  onMouseEnter={() => setSelected(i)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition',
                    i === selected ? 'bg-indigo-500/15' : 'hover:bg-white/[0.03]',
                  )}
                >
                  <span className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-lg', i === selected ? 'bg-indigo-500/20 text-indigo-300' : 'bg-white/[0.04] text-slate-500')}>
                    <Icon size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-slate-200">{cmd.label}</div>
                    <div className="truncate text-xs text-slate-500">{cmd.sub}</div>
                  </div>
                  <span className="shrink-0 rounded bg-white/[0.04] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-slate-600">
                    {cmd.type}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {unsearched.length > 0 && (
          <p role="status" className="border-t border-white/5 px-4 py-2 text-xs text-amber-300">{t('Not searched, because it could not be loaded: {names}', { names: unsearched.join(', ') })}</p>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/5 px-4 py-2 text-[10px] text-slate-600">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1"><kbd className="rounded bg-white/[0.06] px-1 py-0.5">↑↓</kbd> {t('navigate')}</span>
            <span className="flex items-center gap-1"><kbd className="rounded bg-white/[0.06] px-1 py-0.5">↵</kbd> {t('select')}</span>
          </div>
          <span className="flex items-center gap-1"><Rocket size={10} /> NineDeploy</span>
        </div>
      </div>
    </div>
  );
}
