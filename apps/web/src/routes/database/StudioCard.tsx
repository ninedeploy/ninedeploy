import { Compass, ExternalLink, Play } from 'lucide-react';
import type { DatabaseDetail } from '@ninedeploy/sdk';
import { DATABASE_STUDIO_ENGINES } from '@ninedeploy/schemas';
import { isNodeDatabase } from '../../components/NodeDatabaseBadge.js';
import { Button, Card, cn } from '../../components/ui.js';
import { fill, useT } from '../../lib/i18n.js';

/** The visual browser of a database. The installed Studio images support SQL and Redis-compatible engines. */
export function StudioCard({ db, onStart, onStop, studioUrl, pending }: {
  db: DatabaseDetail; onStart: () => void; onStop: () => void; studioUrl: string | null; pending: boolean;
}) {
  const t = useT();
  const studioPort = db.webGuiPort || (18000 + (db.id % 1000));
  if (!(DATABASE_STUDIO_ENGINES as readonly string[]).includes(db.engine)) {
    return (
      <Card className="p-5 space-y-2">
        <h2 className="text-sm font-semibold text-slate-400">{t('Database Web Studio')}</h2>
        <p className="text-xs text-slate-400">{t('Web Studio supports PostgreSQL, MySQL, MariaDB and Redis-compatible engines.')}</p>
      </Card>
    );
  }
  return (
    <Card className="p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Compass size={16} className="text-amber-400" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">{t('Database Web Studio')}</h2>
        </div>
        <span
          className={cn(
            'rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset',
            db.webGuiEnabled
              ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/20'
              : 'bg-slate-500/15 text-slate-400 ring-slate-500/20',
          )}
        >
          {db.nodeStudioState === 'preparing' ? t('Preparation pending') : db.nodeStudioState === 'cleanup_pending' ? t('Cleanup pending') : db.webGuiEnabled ? (isNodeDatabase(db) ? t('Running on node #{id}', { id: db.serverId ?? '' }) : t('Running on :{port}', { port: studioPort })) : t('Inactive')}
        </span>
      </div>

      <p className="text-xs text-slate-400 leading-relaxed">
        {t('One-click visual database browser (Adminer for SQL / Redis Commander for KV). Inspect tables, execute queries, and view records without leaving your browser.')}
      </p>
      {isNodeDatabase(db) && <p className="text-xs text-slate-500">{t('Runs on node #{node}. Access uses the panel address; no host port is published.', { node: `${db.serverId}${db.serverName ? ` · ${db.serverName}` : ''}` })}</p>}
      {/* r560: why it is a tab and not an embedded window. */}
      <p className="text-xs text-slate-500 leading-relaxed">
        {t('The studio opens in its own browser tab, isolated from the panel. Its session is tied to your login — signing out, or losing operator access, ends it.')}
      </p>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {db.webGuiEnabled ? (
          <>
            {/* r340: the studio port is loopback-bound — the only way in is the
                panel's /studio-proxy/, gated by a cookie that the start
                route mints. Opening therefore re-runs start (idempotent
                while running) so the cookie is fresh in THIS browser. */}
            <button
              type="button"
              onClick={onStart}
              disabled={pending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-500 disabled:opacity-50"
            >
              <ExternalLink size={13} />
              {t('Open studio')}
            </button>

          </>
        ) : (
          <Button
            size="sm"
            onClick={onStart}
            disabled={pending || db.status !== 'running'}
          >
            <Play size={13} className="fill-current text-emerald-400" />
            {pending ? t('Preparing Studio…') : t('Launch Web Studio')}
          </Button>
        )}
        {(db.webGuiEnabled || db.nodeStudioState != null) && (
          <Button variant="secondary" size="sm" onClick={onStop} disabled={pending}>{t('Stop Studio')}</Button>
        )}
      </div>
      {studioUrl && (
        <p className="text-xs text-slate-400">
          {fill(t("Tab didn't open? {link}"), {
            link: (
              <a
                href={studioUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300"
              >
                {t('Open the studio in a new tab')} <ExternalLink size={12} />
              </a>
            ),
          })}
        </p>
      )}
    </Card>
  );
}
