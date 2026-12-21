import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers } from 'lucide-react';
import type { WorkspaceDefaultLimits } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { useT } from '../../lib/i18n.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, Switch } from '../../components/ui.js';
import { cpuText, memText } from './budgetText.js';
import { LimitsEditorModal, type LimitsInput } from './LimitsEditorModal.js';

/** One limit of a workspace that does not exist yet: a label and the ceiling, or that there is none. `text` turns a budget into what is shown. */
function Ceiling({ label, max, text = String }: { label: string; max: number; text?: (value: number) => string }) {
  const t = useT();
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <dt className="text-slate-400">{label}</dt>
      <dd className="font-medium text-slate-200">{max > 0 ? t('Up to {max}', { max: text(max) }) : t('No limit')}</dd>
    </div>
  );
}

/**
 * N17 (workspaces): the limits every workspace made afterwards starts with,
 * and the one rule that is no workspace's — that a resource belong to one. An
 * instance operator sets them here; the limits change no workspace that
 * exists, whose limits are on the card above.
 */
export function WorkspaceDefaultLimitsCard() {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const operator = user?.isOperator === true;

  const q = useQuery({ queryKey: ['workspace-default-limits'], queryFn: () => api.workspaces.defaultLimits.get(), retry: false, enabled: operator });
  const save = useMutation({
    mutationFn: (input: LimitsInput) => api.workspaces.defaultLimits.set(input),
    onSuccess: (view: WorkspaceDefaultLimits) => {
      qc.setQueryData(['workspace-default-limits'], view);
      setOpen(false);
      toast(t('Default limits saved'), 'success');
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });
  // The switch saves on its own: it is not one of a new workspace's limits.
  const toggle = useMutation({
    mutationFn: (requireWorkspace: boolean) => api.workspaces.defaultLimits.set({ requireWorkspace }),
    onSuccess: (view: WorkspaceDefaultLimits) => {
      qc.setQueryData(['workspace-default-limits'], view);
      toast(
        view.requireWorkspace ? t('Resources outside every workspace are no longer allowed') : t('Resources outside every workspace are allowed again'),
        'success',
      );
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });
  if (!operator || q.isError || !q.data) return null;
  const view = q.data;
  // A panel older than the switch leaves it out.
  const hasSwitch = typeof view.requireWorkspace === 'boolean';

  return (
    <Card className="mt-6" data-testid="workspace-default-limits">
      <CardBody className="space-y-4 text-sm">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
            <Layers size={14} /> {t('New workspaces')}
          </h2>
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            {t('Edit defaults')}
          </Button>
        </div>
        <dl className="space-y-1.5">
          <Ceiling label={t('Services')} max={view.maxServices} />
          <Ceiling label={t('Databases')} max={view.maxDatabases} />
          <Ceiling label={t('Deploys at once')} max={view.maxConcurrentDeploys} />
          <Ceiling label={t('CPU budget')} max={view.maxCpuMilli} text={cpuText} />
          <Ceiling label={t('Memory budget')} max={view.maxMemoryMb} text={memText} />
          <Ceiling label={t('Backup storage budget')} max={view.maxBackupStorageMb} text={memText} />
          <Ceiling label={t('Volume storage budget')} max={view.maxVolumeStorageMb} text={memText} />
        </dl>
        <p className="text-xs text-slate-500">
          {t('Every workspace made from now on starts with these limits, the personal one of a new sign-in included. Workspaces that exist keep their own.')}
        </p>
        {hasSwitch && (
          <div className="flex items-start gap-3 border-t border-white/5 pt-4">
            <Switch checked={view.requireWorkspace} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} label={t('Require a workspace')} />
            <div>
              <div className="text-slate-300">{t('Require a workspace')}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                {t('A service in no workspace and a database in no project are counted by no limit. On, a member makes neither: a service has to be in a workspace, a database in a project. Operators are not bound.')}
              </div>
            </div>
          </div>
        )}
      </CardBody>

      {open && (
        <LimitsEditorModal
          title={t('Set the limits of new workspaces')}
          initial={view}
          busy={save.isPending}
          onSubmit={(input) => save.mutate(input)}
          onClose={() => setOpen(false)}
        />
      )}
    </Card>
  );
}
