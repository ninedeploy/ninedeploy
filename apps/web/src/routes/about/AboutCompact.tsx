import { ExternalLink, RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { api } from '../../lib/api.js';
import type { usePanelUpdate } from '../../lib/usePanelUpdate.js';
import { CardFold } from '../../components/CardFold.js';
import { PRIMARY_ACTION, SECOND_ACTION } from '../../components/PageActions.js';
import { LAMP } from '../../components/RowList.js';
import { Card, PageHeader, Skeleton, cn } from '../../components/ui.js';
import { formatDateTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { inlineMarkup } from '../../lib/inlineMarkup.js';

type AboutData = Awaited<ReturnType<typeof api.about.get>>;
type UpdateCheck = Awaited<ReturnType<typeof api.system.updateCheck>>;

/** Changes shown before "Show all": a release can carry twenty long ones. */
const FIRST_CHANGES = 3;

/** About in the Compact layout: is this panel up to date comes first, then what is new; the rest is folded. */
export function AboutCompact({ member = false, data, check, checking, rechecking, recheck, upd, askUpdate, command }: {
  data: AboutData;
  check: UpdateCheck | undefined;
  checking: boolean;
  rechecking: boolean;
  recheck: () => void;
  upd: ReturnType<typeof usePanelUpdate>;
  askUpdate: () => void;
  /** Not an operator: no look-up and no update. */
  member?: boolean;
  /** The installer line for a server's own shell. */
  command: ReactNode;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const latest = data.changelog[0]!;
  const out = check?.updateAvailable ? check.latest : null;
  const known = check != null && check.updateAvailable != null;
  const oneClick = out != null && upd.supported && upd.available;
  const [lamp, state] = upd.phase === 'updating'
    ? [LAMP.busy, t('Updating — the panel rebuilds and restarts itself; this page reconnects automatically.')]
    : upd.phase === 'failed'
      ? [LAMP.bad, t('The last attempt failed mid-way; the previous release keeps running.')]
      : out
        ? [LAMP.busy.split(' ')[0], t('{version} is out.', { version: out })]
        : member
          ? [LAMP.off, t('An operator of this server installs new releases.')]
        : known
          ? [LAMP.live, t('This is the latest release.')]
          : [LAMP.off, check?.reason === 'disabled'
            ? t('Update checks are switched off on this instance (NINEDEPLOY_UPDATE_CHECK_URL=disabled).')
            : t('Could not reach GitHub from this server to look up the latest release.')];

  return (
    <div className="max-w-3xl space-y-10">
      <PageHeader title={data.name} subtitle={t('The release this panel runs, and what came with it.')} />

      <section aria-label={t('Updates')}>
        <h2 className="mb-3 font-display text-xl font-semibold">{t('Updates')}</h2>
        <Card className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5 p-6">
          <div className="min-w-0 flex-1 basis-72">
            <p className="font-display text-3xl font-bold tabular-nums">v{data.version}</p>
            {checking ? <Skeleton className="mt-2 h-5 w-48" /> : (
              <p className="mt-2 flex items-start gap-2.5">
                <span aria-hidden="true" className={cn('mt-[.45rem] h-2.5 w-2.5 shrink-0 rounded-full', lamp)} />
                <span className="min-w-0">{state}</span>
              </p>
            )}
            {check?.stale && <p className="mt-1.5 text-sm text-dim">{t('The latest check could not reach GitHub, so this is the last release seen.')}</p>}
            {check?.detail && check.reason !== 'disabled' && <p className="mt-1.5 break-words font-mono text-xs text-dim">{check.detail}</p>}
            <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-dim">
              {known && <span>{t('Checked {time}', { time: formatDateTime(check.checkedAt) })}</span>}
              {!member && <button type="button" onClick={recheck} disabled={rechecking} className="inline-flex min-h-6 items-center gap-1.5 font-medium text-ink underline-offset-4 hover:underline disabled:opacity-45">
                <RefreshCw size={14} aria-hidden="true" className={cn(rechecking && 'animate-spin')} /> {t('Check now')}
              </button>}
            </p>
          </div>
          {out && (
            <div className="flex w-full flex-wrap gap-2 sm:w-auto">
              {check?.notesUrl && <a href={check.notesUrl} target="_blank" rel="noreferrer" className={SECOND_ACTION}>{t('Release notes')}</a>}
              {oneClick && (
                <button type="button" onClick={askUpdate} disabled={upd.starting || upd.phase === 'updating'} className={PRIMARY_ACTION}>{t('Update & Restart')}</button>
              )}
            </div>
          )}
          {/* Without the button the command is the way to update, so it is in sight. */}
          {out && upd.ready && !upd.supported && (
            <div className="w-full">
              {upd.supportReason && <p className="mb-3 text-sm text-dim">{upd.supportReason}</p>}
              {command}
            </div>
          )}
        </Card>
      </section>

      <section>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6">
          <h2 className="font-display text-xl font-semibold">{t("What's New — v{version}", { version: latest.version })}</h2>
          <span className="text-sm tabular-nums text-dim">{latest.date}</span>
        </div>
        <p className="text-pretty font-medium">{inlineMarkup(latest.title)}</p>
        <ul className="mt-4 divide-y divide-line border-y border-line">
          {(all ? latest.changes : latest.changes.slice(0, FIRST_CHANGES)).map((change, i) => (
            <li key={`${i}-${change.slice(0, 12)}`} className="py-3 leading-relaxed text-dim">{inlineMarkup(change)}</li>
          ))}
        </ul>
        {latest.changes.length > FIRST_CHANGES && (
          <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className={cn(SECOND_ACTION, 'mt-4')}>
            {all ? t('Show fewer') : t('Show all {n}', { n: latest.changes.length })}
          </button>
        )}
      </section>

      <div className="space-y-3">
        {!(out && upd.ready && !upd.supported) && (
          <CardFold id="about-command" title={t('Update from the command line')} hint={t('On the server itself')}>
            <div>{command}</div>
          </CardFold>
        )}
        <CardFold id="about-stack" title={t('Tech Stack')} hint={t('What the panel is built with')}>
          <dl className="grid gap-x-8 gap-y-4 px-1 sm:grid-cols-2">
            {data.techStack.map((group) => (
              <div key={group.category}>
                <dt className="font-medium">{group.category}</dt>
                <dd className="text-sm text-dim">{group.items.join(', ')}</dd>
              </div>
            ))}
          </dl>
        </CardFold>
      </div>

      <p className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-dim">
        <span>{t('{license} license', { license: data.license })}</span>
        <a href={data.repo} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center gap-1.5 font-medium text-ink underline-offset-4 hover:underline">GitHub <ExternalLink size={14} aria-hidden="true" /></a>
        <a href={data.docs} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center gap-1.5 font-medium text-ink underline-offset-4 hover:underline">{t('Docs')} <ExternalLink size={14} aria-hidden="true" /></a>
      </p>
    </div>
  );
}
