import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gauge } from 'lucide-react';
import type { WorkspaceLimits } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody } from '../../components/ui.js';
import { cpuText, memText } from './budgetText.js';
import { LimitsEditorModal, type LimitsInput } from './LimitsEditorModal.js';

/**
 * One limit against what the workspace holds: a label, the figures, a bar
 * where there is a limit, and — for a budget — a line for the services that
 * declare no limit. `format` turns a figure into what is shown.
 */
function Meter({
  label,
  held,
  limit,
  running,
  format = String,
  undeclared = 0,
  undeclaredDatabases = 0,
  note = null,
}: {
  label: string;
  held: number;
  limit: number;
  running?: boolean;
  format?: (value: number) => string;
  /** Services of a budgeted workspace that declare no limit; each keeps the workspace from taking anything new. */
  undeclared?: number;
  /** Databases of a budgeted workspace that declare no limit; same effect. */
  undeclaredDatabases?: number;
  /** A quiet line under the meter: the part of the figure that is not known. */
  note?: string | null;
}) {
  const t = useT();
  const over = limit > 0 && held > limit;
  // Each figure is one translated sentence, so a translated word order survives.
  const summary =
    limit > 0
      ? over
        ? running
          ? t('{held} running of {limit} — over the limit', { held: format(held), limit: format(limit) })
          : t('{held} of {limit} — over the limit', { held: format(held), limit: format(limit) })
        : running
          ? t('{held} running of {limit}', { held: format(held), limit: format(limit) })
          : t('{held} of {limit}', { held: format(held), limit: format(limit) })
      : running
        ? t('{held} running · no limit', { held: format(held) })
        : t('{held} · no limit', { held: format(held) });
  const declared =
    limit > 0 && undeclared > 0
      ? undeclared === 1
        ? t('One service declares no limit — nothing new is added until it has one.')
        : t('{count} services declare no limit — nothing new is added until they have one.', { count: undeclared })
      : null;
  const declaredDatabases =
    limit > 0 && undeclaredDatabases > 0
      ? undeclaredDatabases === 1
        ? t('One database declares no limit — nothing new is added until it has one.')
        : t('{count} databases declare no limit — nothing new is added until they have one.', { count: undeclaredDatabases })
      : null;
  return (
    <div className="space-y-1.5">
      <dl>
        <div className="flex items-center justify-between gap-3 text-xs">
          <dt className="text-slate-400">{label}</dt>
          <dd className={over ? 'font-semibold text-rose-300' : 'font-medium text-slate-200'}>{summary}</dd>
        </div>
      </dl>
      {/* No bar without a limit: a full one would read as a workspace that is full. */}
      {limit > 0 && (
        <div className="h-1 overflow-hidden rounded-full bg-white/5" aria-hidden="true">
          <div className={`h-full rounded-full ${over ? 'bg-rose-500' : 'bg-indigo-500'}`} style={{ width: `${Math.min(100, (held / limit) * 100)}%` }} />
        </div>
      )}
      {declared && <p className="text-right text-xs text-amber-300">{declared}</p>}
      {declaredDatabases && <p className="text-right text-xs text-amber-300">{declaredDatabases}</p>}
      {note && <p className="text-right text-xs text-slate-500">{note}</p>}
    </div>
  );
}

/**
 * N17 (workspaces): what the workspace may hold — services, databases, the
 * deploys it may run at once, and the CPU and memory its Docker services may
 * hold — against what it holds now. An instance operator edits the limits;
 * everyone else reads them. A limit of 0 is none.
 */
export function WorkspaceLimitsCard({ workspaceId }: { workspaceId: number }) {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);

  const q = useQuery({ queryKey: ['workspace-limits', workspaceId], queryFn: () => api.workspaces.limits.get(workspaceId), retry: false });
  const save = useMutation({
    mutationFn: (input: LimitsInput) => api.workspaces.limits.set(workspaceId, input),
    onSuccess: (view: WorkspaceLimits) => {
      qc.setQueryData(['workspace-limits', workspaceId], view);
      setOpen(false);
      toast(t('Workspace limits saved'), 'success');
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });
  if (q.isError || !q.data) return null;
  const view = q.data;
  const operator = user?.isOperator === true;
  // N17: the volume budget's figures are hourly samples — a service whose newest sample is gone makes its share unknown.
  const volumeUnknown =
    view.volumeStorageUnknown > 0
      ? view.volumeStorageUnknown === 1
        ? t('One service has no fresh sample yet — its use is not counted.')
        : t('{count} services have no fresh sample yet — their use is not counted.', { count: view.volumeStorageUnknown })
      : null;

  const explained = (
    <p className="text-xs text-slate-500">
      {t('How many services and databases this workspace may hold, and how many of its deploys may run at once. Ephemeral pull-request previews are not counted.')}
      <span className="block">
        {t('The CPU and memory budgets count what each Docker service declares, times the most containers it can run, and what each database declares. Compose stacks and PM2 services are not counted.')}
      </span>
      <span className="block">
        {t(
          'The backup storage budget counts the completed backups of this workspace\'s databases — their dumps and the backups of their volumes. A backup over it is refused before it is taken; one already taken is never deleted.',
        )}
      </span>
      <span className="block">
        {t(
          'The volume storage budget is soft: nothing is refused. It counts what this workspace\'s services\' volumes occupy at their newest hourly sample; a service whose sample is older or missing is not counted, and the Doctor reports a workspace over it.',
        )}
      </span>
    </p>
  );

  return (
    <Card className="mt-6">
      <CardBody className="space-y-4 text-sm">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
            <Gauge size={14} /> {t('Workspace limits')}
          </h2>
          {operator && (
            <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
              {t('Edit limits')}
            </Button>
          )}
        </div>
        <Meter label={t('Services')} held={view.services} limit={view.maxServices} />
        <Meter label={t('Databases')} held={view.databases} limit={view.maxDatabases} />
        <Meter label={t('Deploys at once')} held={view.deploys} limit={view.maxConcurrentDeploys} running />
        <Meter label={t('CPU budget')} held={view.cpuMilli} limit={view.maxCpuMilli} format={cpuText} undeclared={view.cpuUndeclared} undeclaredDatabases={view.cpuUndeclaredDatabases} />
        <Meter label={t('Memory budget')} held={view.memoryMb} limit={view.maxMemoryMb} format={memText} undeclared={view.memoryUndeclared} undeclaredDatabases={view.memoryUndeclaredDatabases} />
        <Meter label={t('Backup storage')} held={view.backupStorageBytes / (1024 * 1024)} limit={view.maxBackupStorageMb} format={memText} />
        <Meter label={t('Volume storage')} held={(view.volumeStorageBytes ?? 0) / (1024 * 1024)} limit={view.maxVolumeStorageMb} format={memText} note={volumeUnknown} />
        {isCompact ? (
          <details className="text-sm text-dim">
            <summary className="cursor-pointer hover:text-ink">{t('What counts towards these limits')}</summary>
            <div className="mt-2 max-w-[75ch] [&_p]:text-sm [&_span]:mt-2">{explained}</div>
          </details>
        ) : explained}
        {!operator && <p className="text-xs text-slate-500">{t('An instance operator sets these limits.')}</p>}
      </CardBody>

      {open && (
        <LimitsEditorModal
          title={t('Set workspace limits')}
          initial={view}
          hint={t('A limit below what the workspace already holds is allowed: nothing new is added until the workspace is under it.')}
          busy={save.isPending}
          onSubmit={(input) => save.mutate(input)}
          onClose={() => setOpen(false)}
        />
      )}
    </Card>
  );
}
