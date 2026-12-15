import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers } from 'lucide-react';
import type { WorkspaceDefaultLimits } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { useT } from '../../lib/i18n.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody } from '../../components/ui.js';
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
 * N17 (workspaces): the limits every workspace made afterwards starts with.
 * An instance operator sets them here; they change no workspace that exists,
 * whose limits are on the card above.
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
  if (!operator || q.isError || !q.data) return null;
  const view = q.data;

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
        </dl>
        <p className="text-xs text-slate-500">
          {t('Every workspace made from now on starts with these limits, the personal one of a new sign-in included. Workspaces that exist keep their own.')}
        </p>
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
