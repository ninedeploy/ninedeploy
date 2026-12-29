import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Play, ScrollText, Square } from 'lucide-react';
import { useNavigate } from 'react-router';
import type { Service, StatsSnapshot } from '@ninedeploy/sdk';
import { ActionMenu } from '../../components/PageActions.js';
import { Row, RowList } from '../../components/RowList.js';
import { LoadNote } from '../../components/ui.js';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { lamp } from '../../scene/lamp.js';
import { isAsleep, ServiceStatusBadge } from './SleepState.js';

/** The compact layout's list of services: where each answers, what it uses and whether it runs. */
export function ServiceRows({ services, stats, togglingId, onToggle }: {
  services: Service[]; stats: StatsSnapshot['containers']; togglingId: number | null; onToggle: (id: number, start: boolean) => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const domains = useQuery({ queryKey: ['domains-all'], queryFn: () => api.domains.all(), staleTime: 15_000 });
  return (
    <>
    {domains.isError && !domains.data && <LoadNote className="mb-3" onRetry={() => void domains.refetch()}>{t('The domains could not be loaded.')}</LoadNote>}
    <RowList label={t('Services')}>
      {services.map((s) => {
        const live = stats.find((c) => c.kind === 'service' && c.refId === s.id);
        const own = (domains.data ?? []).filter((d) => d.serviceId === s.id && !d.hostname.startsWith('*.'));
        const first = own[0];
        const site = first
          ? { href: `${first.ssl ? 'https' : 'http'}://${first.hostname}${first.path && first.path !== '/' ? first.path : ''}`, text: first.hostname }
          : s.autoUrl ? { href: `http://${s.autoUrl}`, text: s.autoUrl } : null;
        const from = s.repoUrl ? s.repoUrl.replace(/^https?:\/\/([^/@]*@)?/, '').replace(/\.git$/, '') : s.image;
        const replicas = s.replicas ?? 1;
        return (
          <Row
            key={s.id}
            to={`/services/${s.id}`}
            name={s.name}
            lamp={isAsleep(s) ? 'asleep' : lamp(s.status)}
            about={(
              <>
                {site && (
                  <a href={site.href} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 text-accent-ink hover:underline">
                    <span className="truncate">{site.text}</span> <ExternalLink size={13} className="shrink-0" />
                  </a>
                )}
                {own.length > 1 && <span>{t('and {n} more', { n: own.length - 1 })}</span>}
                {from && <span className="truncate">{from}</span>}
                {replicas > 1 && <span>{t('{n} replicas', { n: replicas })}</span>}
              </>
            )}
            facts={live && `${live.memMb.toFixed(1)} MB, CPU ${live.cpuPct.toFixed(1)}%`}
            state={<ServiceStatusBadge svc={s} />}
            menu={(
              <ActionMenu
                quiet
                label={t('Actions for {name}', { name: s.name })}
                groups={[[
                  { icon: ScrollText, label: t('See its logs'), run: () => { void navigate(`/services/${s.id}?tab=activity`); } },
                  { icon: Play, label: t('Start service'), run: s.status === 'stopped' ? () => onToggle(s.id, true) : undefined, disabled: togglingId === s.id },
                  { icon: Square, label: t('Stop service'), run: s.status === 'running' ? () => onToggle(s.id, false) : undefined, disabled: togglingId === s.id },
                ]]}
              />
            )}
          />
        );
      })}
    </RowList>
    </>
  );
}
