import { Activity, ChevronRight, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { eventsWsUrl, getToken } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { msg, useT } from '../lib/i18n.js';
import { formatTime } from '../lib/format.js';
import { cn, useDialogFocus } from './ui.js';

// ── Activity drawer (live WebSocket events) ───────────────────────────────
interface AppEvent { id: number; action: string; entity: string | null; ts: string }

export function ActivityDrawer({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  const t = useT();
  // r564: a modal drawer — focus moves in, is trapped, Escape closes, and
  // focus returns to the Events button (it used to stay behind the backdrop).
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(panelRef, true, onClose);
  const [events, setEvents] = useState<AppEvent[]>([]);
  const [filter, setFilter] = useState('all');
  // Socket state drives the "live" badge: a dead socket must never advertise
  // itself as live, or the operator trusts a feed that stopped feeding.
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const token = getToken();
      // eventsWsUrl (not the page origin): in a split deployment the bundle is
      // served from a different host than the API, and every other socket
      // already resolves through VITE_API_URL — a page-origin URL here made
      // the drawer retry a dead endpoint forever.
      // 0.15: `ninedeploy` first, so the server never echoes the bearer back.
      ws = new WebSocket(eventsWsUrl(), token ? ['ninedeploy', `ninedeploy.bearer.${token}`] : ['ninedeploy']);
      ws.onopen = () => {
        attempts = 0;
        setConnected(true);
      };
      ws.onmessage = (e) => {
        try {
          const lines = String(e.data).split('\n').filter(Boolean);
          const parsed = lines.map((l) => JSON.parse(l) as AppEvent);
          // r209: the server replays its recent-event backlog on EVERY connect,
          // so each reconnect used to prepend up to 100 copies of events
          // already shown. Merge by id (ids are unique and increasing), newest first.
          setEvents((prev) => {
            const byId = new Map(prev.map((ev) => [ev.id, ev]));
            for (const ev of parsed) byId.set(ev.id, ev);
            return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, 100);
          });
        } catch { /* ignore */ }
      };
      ws.onclose = () => {
        setConnected(false);
        if (disposed) return;
        // Reconnect with capped exponential backoff (2s → 30s). Without this,
        // a transient drop (sleep/resume, proxy idle timeout) silently freezes
        // the feed forever.
        const delay = Math.min(30_000, 2000 * 2 ** attempts);
        attempts += 1;
        retryTimer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws?.close();
    };
    connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  const filtered = filter === 'all' ? events : events.filter((e) => e.action.startsWith(filter));

  const fmtTime = (ts: string) => {
    const diff = Date.now() - new Date(ts).getTime();
    if (diff < 60000) return t('just now');
    if (diff < 3600000) return t('{n}m ago', { n: Math.floor(diff / 60000) });
    return formatTime(ts);
  };

  const ICONS: Record<string, string> = {
    'service': '🖥️', 'database': '🗄️', 'domain': '🌐', 'deploy': '🚀', 'rollback': '↩️',
    'backup': '💾', 'tunnel': '☁️', 'source': '🔑', 'user': '👤', 'template': '✨',
    'volume': '💾', 'env': '🔐', 'webhook': '🔗', 'logdrain': '📋',
  };
  const COLORS: Record<string, string> = {
    'service': 'text-indigo-300', 'database': 'text-emerald-300', 'domain': 'text-sky-300',
    'deploy': 'text-indigo-300', 'rollback': 'text-amber-300', 'backup': 'text-sky-300',
    'delete': 'text-rose-300', 'create': 'text-emerald-300',
  };
  const iconFor = (action: string) => {
    const prefix = action.split('.')[0]!;
    return ICONS[prefix] ?? '•';
  };
  const colorFor = (action: string) => {
    if (action.includes('delete')) return COLORS['delete']!;
    if (action.includes('create')) return COLORS['create']!;
    const prefix = action.split('.')[0]!;
    return COLORS[prefix] ?? 'text-slate-300';
  };

  const filters = ['all', 'service', 'database', 'domain', 'deploy', 'backup', 'user'];
  const FILTER_LABELS: Record<string, string> = {
    all: msg('all'), service: msg('service'), database: msg('database'), domain: msg('domain'),
    deploy: msg('deploy'), backup: msg('backup'), user: msg('user'),
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button type="button" aria-label={t('Close events drawer')} tabIndex={-1} aria-hidden="true" onClick={onClose} className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="nd-fade relative flex h-full w-80 flex-col border-l border-white/10 bg-slate-950 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/5 px-4 py-3">
          <h2 id={titleId} className="flex items-center gap-2 text-sm font-semibold">
            <Activity size={15} className="text-indigo-400" /> {t('Events')}
            {connected ? (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-300">● {t('live')}</span>
            ) : (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-medium text-amber-300">● {t('reconnecting')}</span>
            )}
          </h2>
          <button type="button" onClick={onClose} aria-label={t('Close events')} className="rounded-lg p-1 text-slate-500 hover:bg-white/5 hover:text-slate-300">
            <X size={16} />
          </button>
        </div>
        {/* Filter chips */}
        <div className="flex gap-1 overflow-x-auto border-b border-white/5 px-3 py-2">
          {filters.map((f) => (
            <button aria-pressed={filter === f} type="button"
              key={f}
              onClick={() => setFilter(f)}
              className={cn('shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium transition capitalize', filter === f ? 'bg-indigo-500 text-white' : 'bg-white/[0.04] text-slate-500 hover:bg-white/[0.08]')}
            >
              {t(FILTER_LABELS[f] ?? f)}
            </button>
          ))}
        </div>
        {/* Events */}
        <div className="flex-1 overflow-auto p-2">
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-600">{t('No events yet.')}</p>
          ) : (
            <ul className="space-y-0.5">
              {filtered.map((e) => (
                <li key={e.id} className="nd-fade flex items-start gap-2.5 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.03]">
                  <span className="mt-0.5 text-sm">{iconFor(e.action)}</span>
                  <div className="min-w-0 flex-1">
                    <div className={cn('text-xs font-medium', colorFor(e.action))}>
                      {e.action.replace(/\./g, ' ')}
                    </div>
                    {e.entity && <div className="truncate text-[11px] text-slate-500">{e.entity}</div>}
                    <div className="text-[9px] text-slate-600">{fmtTime(e.ts)}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="border-t border-white/5 p-3">
          {/* The full ledger page is operator-only (r472) — members use the
              drawer; a CTA to a page that can only refuse them is a dead end. */}
          {user?.isOperator === true && (
            <Link
              to="/activity"
              onClick={onClose}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-white/[0.04] py-2 text-xs font-medium text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
            >
              <span>{t('View Full Audit Ledger')}</span>
              <ChevronRight size={13} />
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
