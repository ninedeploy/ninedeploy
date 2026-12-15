import { useState, type FormEvent } from 'react';
import { useT } from '../../lib/i18n.js';
import { Button, Field, Input, Modal } from '../../components/ui.js';

/** The largest value the server accepts for a count limit; deploys at once go up to 64. */
const MAX_COUNT = 1_000_000;
const MAX_DEPLOYS = 64;

export interface LimitsInput {
  maxServices: number;
  maxDatabases: number;
  maxConcurrentDeploys: number;
}

/**
 * N17: the three limits as fields — the same form sets a workspace's limits
 * and the limits new workspaces start with. Whole numbers; 0 is no limit.
 */
export function LimitsEditorModal({
  title,
  initial,
  hint,
  busy,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: LimitsInput;
  hint?: string;
  busy: boolean;
  onSubmit: (input: LimitsInput) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [maxServices, setMaxServices] = useState(String(initial.maxServices));
  const [maxDatabases, setMaxDatabases] = useState(String(initial.maxDatabases));
  const [maxConcurrentDeploys, setMaxConcurrentDeploys] = useState(String(initial.maxConcurrentDeploys));

  const whole = (value: string, max: number) => /^\d+$/.test(value) && Number(value) <= max;
  const valid = whole(maxServices, MAX_COUNT) && whole(maxDatabases, MAX_COUNT) && whole(maxConcurrentDeploys, MAX_DEPLOYS);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) onSubmit({ maxServices: Number(maxServices), maxDatabases: Number(maxDatabases), maxConcurrentDeploys: Number(maxConcurrentDeploys) });
  };

  return (
    <Modal onClose={onClose} title={title}>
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
        {hint && <p className="text-xs text-slate-500">{hint}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button type="submit" disabled={!valid || busy}>
            {busy ? t('Saving…') : t('Save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
