import { useQuery } from '@tanstack/react-query';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { DatabaseDetail } from '@ninedeploy/sdk';
import { PluginSlot } from '../../components/PluginSlot.js';
import { Button, cn } from '../../components/ui.js';
import { type YardItem, YardScene } from '../../components/YardScene.js';
import { api } from '../../lib/api.js';
import { databaseAddress } from '../../lib/databaseAddress.js';
import { coverPassword, DOTS } from '../../lib/coverPassword.js';
import { formatDateTime, useCopy } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { useAgo } from '../../lib/useAgo.js';
import { useMediaQuery } from '../../lib/useMediaQuery.js';
import { lamp } from '../../scene/lamp.js';
import { levelsFor } from '../../scene/yardLayout.js';
import { useDatabaseLive } from './useDatabaseLive.js';

/**
 * The compact layout's Overview of a database: when it was last backed up, how
 * to reach it, what it uses now, and which services stand on it.
 */
export function DatabaseOverview({ db, studio }: { db: DatabaseDetail; studio: ReactNode }) {
  const t = useT();
  const roomForYard = useMediaQuery('(min-width: 1024px)');
  const { live, message, stats } = useDatabaseLive(db);
  const running = db.status === 'running';
  return (
    <div className="space-y-10">
      <PluginSlot slot="database:tabs" className="grid grid-cols-1 gap-3 sm:grid-cols-2" />
      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-9">
          <LastBackup db={db} />
          <Connection db={db} />
          {running && (
            <section aria-label={t('Resource use')}>
              {live ? (
                <div className="flex flex-wrap gap-x-14 gap-y-5">
                  <Reading name={t('CPU Load')} value={`${live.cpuPct.toFixed(1)}%`} />
                  <Reading name={t('Memory Usage')} value={`${live.memMb} MB`} note={db.memLimitMb ? t('of {n} MB limit', { n: db.memLimitMb }) : null} />
                </div>
              ) : (
                <p className="text-dim">
                  {message}
                  {stats.isError && <Button size="sm" variant="secondary" className="ml-3" onClick={() => void stats.refetch()}>{t('Retry metrics')}</Button>}
                </p>
              )}
            </section>
          )}
        </div>
        {roomForYard && <Corner db={db} memMb={live?.memMb ?? null} />}
      </div>

      <section aria-labelledby="database-services">
        <h2 id="database-services" className="font-display text-xl font-semibold">{t('Services that use it')}</h2>
        {db.attachedServices.length === 0 ? (
          <p className="mt-2 max-w-[65ch] text-dim">{t("No services are linked to this database yet. You can attach this database in the service's Environment tab.")}</p>
        ) : (
          <ul className="mt-3 flex flex-wrap gap-2">
            {db.attachedServices.map((svc) => (
              <li key={svc.id}>
                <Link to={`/services/${svc.id}`} className="inline-flex h-10 items-center rounded-xl bg-raised px-4 font-medium transition hover:brightness-110">{svc.name}</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {studio}

      <section aria-labelledby="database-details">
        <h2 id="database-details" className="font-display text-xl font-semibold">{t('Details')}</h2>
        <dl className="mt-3 grid border-t border-line sm:grid-cols-2 sm:gap-x-10 xl:grid-cols-3">
          <Row name={t('Container')} value={db.containerName ?? `nd-db-${db.slug}`} />
          <Row name={t('Volume')} value={db.volumeName ?? `nd-db-${db.slug}-data`} />
          <Row name={t('Created')} value={formatDateTime(db.createdAt)} />
          <Row name={t('CPU limit')} value={db.cpuLimitMilli ? t('{n} cores', { n: db.cpuLimitMilli / 1000 }) : db.cpuShares ? t('{n} shares', { n: db.cpuShares }) : t('Unlimited')} />
          <Row name={t('Memory limit')} value={db.memLimitMb ? `${db.memLimitMb} MB` : t('Unlimited')} />
          {db.extensions && db.extensions.length > 0 && <Row name={t('Extensions')} value={db.extensions.join(', ')} />}
        </dl>
      </section>
    </div>
  );
}

/** Reads the list the Backups tab reads, so a backup taken here shows up at once. */
function LastBackup({ db }: { db: DatabaseDetail }) {
  const t = useT();
  const ago = useAgo();
  const backups = useQuery({ queryKey: ['backups'], queryFn: () => api.backups.list() });
  if (!backups.data) return null;
  const last = backups.data.filter((b) => b.databaseId === db.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const failed = last?.status === 'failed';
  return (
    <section aria-label={t('Latest backup')}>
      <p className={cn('text-lg font-medium', failed && 'text-bad')}>
        {!last ? t('This database has no backup yet') : failed ? t('The last backup failed') : last.status === 'running' ? t('A backup is under way') : last.status === 'completed' ? t('Last backed up') : t('Latest backup')}
        {last && <span className="font-normal text-dim"> {ago(last.createdAt)}</span>}
      </p>
      <Link to={`/databases/${db.id}?tab=backups`} className="mt-1 inline-block text-sm text-accent-ink hover:underline">
        {last ? t('See its backups') : t('Set up its backups')}
      </Link>
    </section>
  );
}

function Connection({ db }: { db: DatabaseDetail }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  const uri = useCopy();
  const password = useCopy();
  const creds = useQuery({ queryKey: ['database-credentials', db.id], queryFn: () => api.databases.credentials(db.id) }).data;
  const { host, port } = databaseAddress(db);
  return (
    <section aria-labelledby="database-connection">
      <div className="flex items-center justify-between gap-4">
        <h2 id="database-connection" className="font-display text-xl font-semibold">{t('Connect to it')}</h2>
        {(db.connectionString || creds) && (
          <button type="button" onClick={() => setShown((v) => !v)} className="inline-flex items-center gap-1.5 text-sm text-dim hover:text-ink">
            {shown ? <EyeOff size={15} /> : <Eye size={15} />} {shown ? t('Hide password') : t('Show password')}
          </button>
        )}
      </div>
      {db.connectionString ? (
        <div className="mt-3 flex items-stretch gap-2">
          <code className="min-w-0 flex-1 break-all rounded-xl bg-raised px-4 py-3 text-sm">{shown ? db.connectionString : coverPassword(db.connectionString)}</code>
          <CopyButton label={t('Copy address')} done={uri.copied} onClick={() => void uri.copy(db.connectionString!)} />
        </div>
      ) : (
        <p className="mt-2 max-w-[65ch] text-dim">
          {db.status === 'running' ? t('Connection URI is unavailable for this account. Ask a database administrator for connection details.') : t('Database is stopped. Start database to generate active connection string.')}
        </p>
      )}
      <dl className="mt-4 grid border-t border-line sm:grid-cols-2 sm:gap-x-10">
        <Row name={t('Host (Internal)')} value={host} />
        <Row name={t('Port')} value={port} />
        <Row name={t('Username')} value={db.username} />
        <Row name={t('Database')} value={db.database} />
        {creds && (
          <Row name={t('Password')} value={shown ? creds.password : DOTS}>
            <button type="button" onClick={() => void password.copy(creds.password)} aria-label={t('Copy password')} title={t('Copy password')} className="ml-2 inline-flex align-middle text-dim hover:text-ink">
              {password.copied ? <Check size={15} className="text-ok" /> : <Copy size={15} />}
            </button>
          </Row>
        )}
      </dl>
    </section>
  );
}

function CopyButton({ label, done, onClick }: { label: string; done: boolean; onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" onClick={onClick} className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-raised px-4 text-sm font-medium transition hover:brightness-110">
      {done ? <Check size={16} className="text-ok" /> : <Copy size={16} />}
      <span className="max-sm:sr-only">{done ? t('Copied') : label}</span>
    </button>
  );
}

/** A line of a plain list; a value nobody knows leaves no line. */
function Row({ name, value, children }: { name: string; value: string | null | undefined; children?: ReactNode }) {
  if (!value) return null;
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4 border-b border-line py-2.5 text-sm">
      <dt className="shrink-0 text-dim">{name}</dt>
      <dd className="flex min-w-0 items-center"><span className="truncate tabular-nums" title={value}>{value}</span>{children}</dd>
    </div>
  );
}

function Reading({ name, value, note }: { name: string; value: string; note?: string | null }) {
  return (
    <div>
      <p className="text-sm text-dim">{name}</p>
      <p className="font-display text-3xl font-semibold tabular-nums tracking-tight">{value}</p>
      {note && <p className="mt-1 text-sm text-faint">{note}</p>}
    </div>
  );
}

function Corner({ db, memMb }: { db: DatabaseDetail; memMb: number | null }) {
  const t = useT();
  const graph = useQuery({ queryKey: ['topology'], queryFn: () => api.topology.get(), refetchInterval: 15_000 });
  const items = useMemo<YardItem[]>(() => {
    const status = new Map((graph.data?.services ?? []).map((s) => [s.id, s.status]));
    return [
      ...db.attachedServices.map((s): YardItem => {
        const now = status.get(s.id) ?? 'unknown';
        return { key: `service:${s.id}`, kind: 'service', name: s.name, status: now, state: lamp(now), levels: 1, to: `/services/${s.id}` };
      }),
      { key: 'database', kind: 'database', name: db.name, status: db.status, state: lamp(db.status), levels: levelsFor(memMb) },
    ];
  }, [graph.data, db, memMb]);
  const links = useMemo(() => db.attachedServices.map((s) => ({ from: `service:${s.id}`, to: 'database' })), [db.attachedServices]);
  return <YardScene items={items} links={links} label={t('This database and the services that use it')} className="h-[26rem] self-start" />;
}
