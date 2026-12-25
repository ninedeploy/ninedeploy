import type { DomainEntry } from '@ninedeploy/sdk';
import { ExternalLink, Lock, LockOpen, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ActionMenu } from '../../components/PageActions.js';
import { LAMP, PlainRow, RowList } from '../../components/RowList.js';
import { cn } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

/** Whole days between now and an ISO expiry timestamp. */
export function daysUntil(iso: string): number {
  return Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
}

/** A certificate is renewed 30 days before its end; closer than this, something keeps it from being renewed. */
const LATE_DAYS = 14;

/** Every address in the Compact layout: does it answer, over HTTPS or not, and which service is behind it. */
export function DomainRows({ domains, open, onOpen, onHttps, onRemove, managed }: {
  domains: DomainEntry[];
  /** The one row whose settings are open. */
  open: { id: number; editing: boolean } | null;
  onOpen: (open: { id: number; editing: boolean } | null) => void;
  onHttps: (domain: DomainEntry) => void;
  onRemove: (domain: DomainEntry) => void;
  managed: (domain: DomainEntry, editing: boolean) => ReactNode;
}) {
  const t = useT();
  return (
    <RowList label={t('Domains')}>
      {domains.map((d) => {
        // Not routed before its owner is proven: a link would only fail.
        const pending = d.status === 'pending';
        const days = d.ssl && d.certExpiresAt ? daysUntil(d.certExpiresAt) : null;
        const expired = days !== null && days < 0;
        const address = `${d.hostname}${d.path !== '/' ? d.path : ''}`;
        const isOpen = open?.id === d.id && d.serviceName != null;
        return (
          <PlainRow
            key={d.id}
            mark={<span aria-hidden="true" className={cn('h-2.5 w-2.5 rounded-full', expired ? LAMP.bad : pending ? 'bg-busy' : LAMP.live)} />}
            name={pending ? <span className="break-all">{address}</span> : (
              <a href={`http${d.ssl ? 's' : ''}://${address}`} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1.5 underline-offset-4 hover:underline">
                <span className="break-all">{address}</span> <ExternalLink size={14} className="shrink-0 text-dim" aria-hidden="true" />
              </a>
            )}
            about={(
              <>
                {d.serviceName
                  ? <Link to={`/services/${d.serviceId}`} className="font-medium text-ink underline-offset-4 hover:underline">{d.serviceName}</Link>
                  : <span>{t('Its service is gone')}</span>}
                {pending ? (
                  <button type="button" onClick={() => onOpen(isOpen ? null : { id: d.id, editing: false })} className="font-medium text-busy underline-offset-4 hover:underline">{t('Waits for its DNS record: show it')}</button>
                ) : expired ? <span className="font-medium text-bad">{t('Certificate ran out {n} days ago. Turn HTTPS off and on again', { n: Math.abs(days) })}</span>
                  : days !== null && days < LATE_DAYS ? <span className="font-medium text-busy">{t('Certificate runs out in {n} days', { n: days })}</span>
                    : d.ssl ? <span className="inline-flex items-center gap-1.5"><Lock size={13} aria-hidden="true" /> HTTPS</span>
                      : <span className="inline-flex items-center gap-1.5"><LockOpen size={13} aria-hidden="true" /> {t('No HTTPS')}</span>}
              </>
            )}
            // Every change goes through the service; without one there is nothing to change.
            action={d.serviceName != null && (
              <ActionMenu
                quiet
                label={t('Actions for {name}', { name: address })}
                groups={[
                  [
                    { icon: Pencil, label: t('Change the address'), run: () => onOpen({ id: d.id, editing: true }) },
                    { icon: d.ssl ? LockOpen : Lock, label: d.ssl ? t('Turn HTTPS off') : t('Turn HTTPS on'), run: () => onHttps(d) },
                    { icon: SlidersHorizontal, label: isOpen ? t('Close its settings') : t('DNS check, redirects and security'), run: () => onOpen(isOpen ? null : { id: d.id, editing: false }) },
                  ],
                  [{ icon: Trash2, label: t('Remove domain'), run: () => onRemove(d), danger: true }],
                ]}
              />
            )}
          >
            {isOpen && <div className="mt-4 rounded-xl bg-surface p-4 sm:ml-6">{managed(d, open.editing)}</div>}
          </PlainRow>
        );
      })}
    </RowList>
  );
}
