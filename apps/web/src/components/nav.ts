import {
  Activity, Building2, Clock, Cloud, Container, Database, FileCode, FolderKanban, Globe, HardDrive, Info, KeyRound, Layers, LayoutDashboard, ListOrdered,
  type LucideIcon, Network, Plus, Rocket, Server, Settings as SettingsIcon, Shield, Sparkles, SquareTerminal, Stethoscope, Tag, Users,
} from 'lucide-react';
import { useMemo } from 'react';
import { useAuth } from '../lib/auth.js';
import { msg } from '../lib/i18n.js';
import { useExperienceMode } from '../lib/mode.js';
import { menuTarget, usePluginMenus } from '../lib/pluginMenus.js';

export interface NavItem {
  to: string; label: string; icon: LucideIcon; advancedOnly?: boolean; operatorOnly?: boolean;
  /** Other path prefixes this item stands for (a page merged into it). */
  also?: string[];
}

export interface NavGroup { id: string; label: string; icon: LucideIcon; items: NavItem[] }

export const ICON_MAP: Record<string, LucideIcon> = {
  server: Server,
  activity: Activity,
  building: Building2,
  database: Database,
  shield: Shield,
  harddrive: HardDrive,
  container: Container,
  globe: Globe,
  network: Network,
  cloud: Cloud,
  key: KeyRound,
  sparkles: Sparkles,
  layers: Layers,
  users: Users,
  tag: Tag,
  folder: FolderKanban,
};

export const GROUPS: NavGroup[] = [
  {
    id: 'deploy', label: msg('Deploy'), icon: Rocket, items: [
      { to: '/hub', label: msg('Hub'), icon: Sparkles },
      { to: '/manifest-creator', label: msg('Manifest Creator'), icon: FileCode },
      { to: '/dashboard', label: msg('Dashboard'), icon: LayoutDashboard },
      { to: '/services', label: msg('Services'), icon: Server },
      // Global queue view: every in-flight (queued / building / deploying)
      // deploy across every service the caller can see, with one-click
      // cancel + remove. Sits in the Deploy group because that is what the
      // page is for; the per-service Deploys tab still owns the per-row
      // log and config diff.
      { to: '/deploys', label: msg('Queue'), icon: ListOrdered },
    ],
  },
  {
    // The three tag dimensions a service can belong to. Projects and labels
    // used to have no navigation entry at all — projects were reachable only
    // by typing the URL, and labels only as a side effect of the top-bar
    // filter, which offered no way to rename, recolour or delete one.
    id: 'organize', label: msg('Organize'), icon: FolderKanban, items: [
      { to: '/workspaces', label: msg('Workspaces'), icon: Building2 },
      { to: '/projects', label: msg('Projects'), icon: FolderKanban },
      { to: '/labels', label: msg('Labels'), icon: Tag },
    ],
  },
  {
    id: 'data', label: msg('Data'), icon: Database, items: [
      { to: '/databases', label: msg('Databases'), icon: Database },
      // Instance-wide volume inventory is admin-only server-side (L-12) —
      // linking members to it only ever produced a 403 error card.
      { to: '/volumes', label: msg('Volumes'), icon: Layers, operatorOnly: true },
      { to: '/backups', label: msg('Backups'), icon: HardDrive },
    ],
  },
  {
    id: 'network', label: msg('Network'), icon: Globe, items: [
      { to: '/domains', label: msg('Domains'), icon: Globe },
      { to: '/traefik', label: msg('Traefik'), icon: Shield },
      { to: '/networks', label: msg('Networks'), icon: Network, advancedOnly: true },
      { to: '/tunnels', label: msg('Tunnels'), icon: Cloud, advancedOnly: true },
      { to: '/topology', label: msg('Topology'), icon: Network },
    ],
  },
  {
    id: 'system', label: msg('System'), icon: SettingsIcon, items: [
      // r472: these pages are operator-only server-side; the sidebar used to
      // show them to members anyway, and every one of them answered a 403
      // error card (Activity's even masqueraded as "No activity recorded").
      { to: '/activity', label: msg('Activity'), icon: Clock, operatorOnly: true },
      { to: '/monitoring', label: msg('Monitoring'), icon: Activity },
      // Host-wide analysis + guarded cleanup (dead containers, orphan volumes,
      // row/runtime desync, reclaimable bloat). Operator-gated server-side, so
      // members don't get a sidebar link to a page that can only refuse them.
      { to: '/doctor', label: msg('Doctor'), icon: Stethoscope, operatorOnly: true },
      { to: '/docker', label: msg('Docker'), icon: Container, advancedOnly: true, operatorOnly: true },
      { to: '/sources', label: msg('Sources'), icon: KeyRound, operatorOnly: true },
      { to: '/servers', label: msg('Servers'), icon: HardDrive, advancedOnly: true, operatorOnly: true },
      // 0.15: terminal session history (every terminal route is operator-only).
      { to: '/terminals', label: msg('Terminals'), icon: SquareTerminal, operatorOnly: true },
      { to: '/users', label: msg('Users'), icon: Users, operatorOnly: true },
      { to: '/settings', label: msg('Settings'), icon: SettingsIcon },
      { to: '/about', label: msg('About'), icon: Info },
    ],
  },
];

/**
 * A3 compact layout: the classic groups with two overlapping pairs merged.
 * Hub becomes "New" (the resource picker, which links to the Hub), and
 * Networks moves inside Topology (its page links there, Advanced mode only).
 * Each merged page still lights up the item that took it over. The Queue
 * item stays: /deploys is the only list of deploys waiting for approval
 * across services, and the top-bar badge hides itself with nothing in flight.
 */
export const COMPACT_GROUPS: NavGroup[] = GROUPS.map((g) => ({
  ...g,
  items: g.items.flatMap((i): NavItem[] => {
    if (i.to === '/hub') return [{ to: '/new', label: msg('New'), icon: Plus, also: ['/hub'] }];
    if (i.to === '/networks') return [];
    if (i.to === '/topology') return [{ ...i, also: ['/networks'] }];
    return [i];
  }),
}));

/** The longest prefix of `pathname` the item answers to, or 0. */
function matchLength(item: NavItem, pathname: string): number {
  // '/services' must not light up on '/services/new' for a DIFFERENT item —
  // prefix matching is fine because group items have distinct prefixes.
  return Math.max(0, ...[item.to, ...(item.also ?? [])].filter((p) => pathname.startsWith(p)).map((p) => p.length));
}

/** Whether the item is the page that is open. The dashboard's own address leads on to `/`. */
export function matchItem(item: NavItem, pathname: string): boolean {
  if (item.to === '/dashboard' && pathname === '/') return true;
  return matchLength(item, pathname) > 0;
}

/**
 * Resolve the active sidebar group for a given path.
 *
 * Iterates every group/item and returns the group whose item is the
 * LONGEST prefix match, not the first one declared. Plugin-contributed
 * menu items register with routes like `/settings/extensions/foo` and
 * those routes also start with the built-in `/settings` (System group)
 * — without a longest-match rule, the System group would always win
 * because the static GROUPS are declared before the dynamic
 * extensions group, and the user would land in the wrong panel
 * every time they clicked an extension link. The longest-match
 * strategy still keeps the simple "this route maps to that group"
 * behaviour for every built-in nav item; it just prefers the more
 * specific item when two groups both match.
 */
export function findGroup(pathname: string, groups: NavGroup[] = GROUPS): string | null {
  let best: { groupId: string; prefixLen: number } | null = null;
  for (const g of groups) {
    for (const i of g.items) {
      const len = matchLength(i, pathname);
      if (len === 0) continue;
      if (best === null || len > best.prefixLen) {
        best = { groupId: g.id, prefixLen: len };
      }
    }
  }
  return best?.groupId ?? null;
}

/** The groups this person sees: filtered by mode and role, with the plugins' own links added. */
export function useNavGroups(baseGroups: NavGroup[]): NavGroup[] {
  const { user } = useAuth();
  const { isSimple } = useExperienceMode();
  // r566: the one shared menus query (PluginSlot and the palette read it too).
  const menus = usePluginMenus();

  return useMemo(() => {
    const visible = (item: NavItem) =>
      (!item.advancedOnly || !isSimple) && (!item.operatorOnly || user?.isOperator === true);
    const rawGroups = baseGroups.map((g) => ({
      ...g,
      items: g.items.filter(visible),
    }));

    // Only the items the plugin authors want in the secondary sidebar
    // end up here. `command:palette` items show in the Cmd+K palette
    // only, `service:tabs` and `database:tabs` belong to their parent
    // pages, `settings:nav` is rendered inside the settings shell, and
    // `user:menu` is the avatar dropdown. Without this filter every
    // `command:palette` entry would leak into the Extensions group
    // and bloat the sidebar with items the user cannot reach in the
    // rail anyway.
    // r566: only same-origin paths — the rail renders router links, and a
    // plugin route is third-party input (no javascript:, data:, //host).
    const extensionItems: NavItem[] = (menus.data ?? [])
      .filter((m) => m.slot === 'sidebar:secondary')
      .flatMap((m) => {
        const target = menuTarget(m.route);
        if (target?.kind !== 'internal') return [];
        return [{
          to: target.to,
          label: m.label,
          icon: m.icon && ICON_MAP[m.icon.toLowerCase()] ? ICON_MAP[m.icon.toLowerCase()]! : Globe,
        }];
      });

    if (extensionItems.length === 0) return rawGroups;

    return [
      ...rawGroups,
      {
        id: 'extensions',
        label: msg('Extensions'),
        icon: Layers,
        items: extensionItems,
      },
    ];
  }, [menus.data, isSimple, user?.isOperator, baseGroups]);
}
