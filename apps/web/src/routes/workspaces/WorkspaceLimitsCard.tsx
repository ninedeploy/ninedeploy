import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gauge } from 'lucide-react';
import type { WorkspaceLimits } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { useT } from '../../lib/i18n.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, Field, Input, Modal } from '../../components/ui.js';

/** The largest value the server accepts for a count limit; deploys at once go up to 64. */
const MAX_COUNT = 1_000_000;
const MAX_DEPLOYS = 64;

/** One limit against what the workspace holds: a label, the figures, and a bar where there is a limit. */
function Meter({ label, held, limit, running }: { label: string; held: number; limit: number; running?: boolean }) {
  const t = useT();
  const over = limit > 0 && held > limit;
  // Each figure is one translated sentence, so a translated word order survives.
  const summary =
    limit > 0
      ? held > limit
        ? running
          ? t('{held} running of {limit} — over the limit', { held, limit })
          : t('{held} of {limit} — over the limit', { held, limit })
        : running
          ? t('{held} running of {limit}', { held, limit })
          : t('{held} of {limit}', { held, limit })
      : running
        ? t('{held} running · no limit', { held })
        : t('{held} · no limit', { held });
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
    </div>
  );
}

/**
 * N17 (workspaces): what the workspace may hold — services, databases, and
 * the deploys it may run at once — against what it holds now. An instance
 * operator edits the limits; everyone else reads them. A limit of 0 is none.
 */
export function WorkspaceLimitsCard({ workspaceId }: { workspaceId: number }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [maxServices, setMaxServices] = useState('');
  const [maxDatabases, setMaxDatabases] = useState('');
  const [maxConcurrentDeploys, setMaxConcurrentDeploys] = useState('');

  const q = useQuery({ queryKey: ['workspace-limits', workspaceId], queryFn: () => api.workspaces.limits.get(workspaceId), retry: false });
  const save = useMutation({
    mutationFn: (input: { maxServices: number; maxDatabases: number; maxConcurrentDeploys: number }) => api.workspaces.limits.set(workspaceId, input),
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

  const openEditor = () => {
    setMaxServices(String(view.maxServices));
    setMaxDatabases(String(view.maxDatabases));
    setMaxConcurrentDeploys(String(view.maxConcurrentDeploys));
    setOpen(true);
  };
  const whole = (value: string, max: number) => /^\d+$/.test(value) && Number(value) <= max;
  const valid = whole(maxServices, MAX_COUNT) && whole(maxDatabases, MAX_COUNT) && whole(maxConcurrentDeploys, MAX_DEPLOYS);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) save.mutate({ maxServices: Number(maxServices), maxDatabases: Number(maxDatabases), maxConcurrentDeploys: Number(maxConcurrentDeploys) });
  };

  return (
    <Card className="mt-6">
      <CardBody className="space-y-4 text-sm">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
            <Gauge size={14} /> {t('Workspace limits')}
          </h2>
          {operator && (
            <Button variant="secondary" size="sm" onClick={openEditor}>
              {t('Edit limits')}
            </Button>
          )}
        </div>
        <Meter label={t('Services')} held={view.services} limit={view.maxServices} />
        <Meter label={t('Databases')} held={view.databases} limit={view.maxDatabases} />
        <Meter label={t('Deploys at once')} held={view.deploys} limit={view.maxConcurrentDeploys} running />
        <p className="text-xs text-slate-500">
          {t('How many services and databases this workspace may hold, and how many of its deploys may run at once. Ephemeral pull-request previews are not counted.')}
          {!operator && <span className="block">{t('An instance operator sets these limits.')}</span>}
        </p>
      </CardBody>

      {open && (
        <Modal onClose={() => setOpen(false)} title={t('Set workspace limits')}>
          <form onSubmit={submit} className="space-y-4">
            <Field label={t('Max services')} hint={t('Whole number; 0 for no limit.')}>
              <Input type="number" min={0} max={MAX_COUNT} value={maxServices} onChange={(e) => setMaxServices(e.target.value)} aria-label={t('Max services')} />
            </Field>
            <Field label={t('Max databases')} hint={t('Whole number; 0 for no limit.')}>
              <Input type="number" min={0} max={MAX_COUNT} value={maxDatabases} onChange={(e) => setMaxDatabases(e.target.value)} aria-label={t('Max databases')} />
            </Field>
            <Field label={t('Max deploys at once')} hint={t('Whole number from 0 to {max}.', { max: MAX_DEPLOYS })}>
              <Input
                type="number"
                min={0}
                max={MAX_DEPLOYS}
                value={maxConcurrentDeploys}
                onChange={(e) => setMaxConcurrentDeploys(e.target.value)}
                aria-label={t('Max deploys at once')}
              />
            </Field>
            <p className="text-xs text-slate-500">
              {t('A limit below what the workspace already holds is allowed: nothing new is added until the workspace is under it.')}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={!valid || save.isPending}>
                {save.isPending ? t('Saving…') : t('Save')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  );
}
