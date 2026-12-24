import { ArrowLeft, Download, Play, RotateCcw, Square, SquareTerminal, Terminal } from 'lucide-react';
import { Link } from 'react-router';
import type { DatabaseDetail } from '@ninedeploy/sdk';
import { NodeDatabaseBadge } from '../../components/NodeDatabaseBadge.js';
import { ActionMenu, PRIMARY_ACTION, SECOND_ACTION } from '../../components/PageActions.js';
import { StatusBadge } from '../../components/ui.js';
import { databaseAddress } from '../../lib/databaseAddress.js';
import { useT } from '../../lib/i18n.js';

export interface DatabaseActions {
  backup: () => void;
  backingUp: boolean;
  start: () => void;
  restart: () => void;
  stop: () => void;
  /** Operators only, and only while it runs. */
  shell?: (() => void) | undefined;
  client?: (() => void) | undefined;
  /** A start, stop or restart is on its way. */
  moving: boolean;
}

/** The compact layout's database header: what it is, whether it runs, and a backup one click away. */
export function DatabaseHeader({ db, engine, actions }: { db: DatabaseDetail; engine: string; actions: DatabaseActions }) {
  const t = useT();
  const running = db.status === 'running';
  const { host, port } = databaseAddress(db);
  return (
    <header>
      <Link to="/databases" className="inline-flex items-center gap-1.5 text-sm text-dim hover:text-ink">
        <ArrowLeft size={15} /> {t('Databases')}
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-x-8 gap-y-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="break-words font-display text-3xl font-bold tracking-tight md:text-[2.75rem] md:leading-[1.1]">{db.name}</h1>
            <StatusBadge status={db.status} />
            <NodeDatabaseBadge db={db} />
          </div>
          <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-dim">
            <span>{engine}{db.version ? ` ${db.version}` : ''}</span>
            {host && <span className="break-all">{host}{port ? `:${port}` : ''}</span>}
          </p>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          {/* A stopped database has nothing to back up: starting it comes first. */}
          {!running && (
            <button type="button" onClick={actions.start} disabled={actions.moving} className={PRIMARY_ACTION}>
              <Play size={17} aria-hidden="true" /> {t('Start')}
            </button>
          )}
          <button type="button" onClick={actions.backup} disabled={actions.backingUp || !running} className={running ? PRIMARY_ACTION : SECOND_ACTION}>
            <Download size={17} aria-hidden="true" /> {t('Backup now')}
          </button>
          {running && (
            <ActionMenu
              label={t('Database actions')}
              groups={[
                [
                  { icon: Terminal, label: t('Open its client'), run: actions.client },
                  { icon: SquareTerminal, label: t('Open a shell'), run: actions.shell },
                ],
                [
                  { icon: RotateCcw, label: t('Restart'), run: actions.restart, disabled: actions.moving },
                  { icon: Square, label: t('Stop'), run: actions.stop, disabled: actions.moving },
                ],
              ]}
            />
          )}
        </div>
      </div>
    </header>
  );
}
