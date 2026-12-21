import { useState, type FormEvent } from 'react';
import { useT } from '../../lib/i18n.js';
import { Button, Field, Input, Modal } from '../../components/ui.js';

/** The largest value the server accepts for a count limit; deploys at once go up to 64. */
const MAX_COUNT = 1_000_000;
const MAX_DEPLOYS = 64;
/** The largest budgets the server accepts: CPU in cores (the form's unit, the API's is milli-CPU) and memory in MB. */
const MAX_CPU = 100_000;
const MAX_MEMORY = 4_194_304_000;

export interface LimitsInput {
  maxServices: number;
  maxDatabases: number;
  maxConcurrentDeploys: number;
  maxCpuMilli: number;
  maxMemoryMb: number;
  maxBackupStorageMb: number;
  maxVolumeStorageMb: number;
}

/**
 * N17: the limits as fields — the same form sets a workspace's limits and
 * the limits new workspaces start with. Whole numbers; 0 is no limit. A CPU
 * budget is typed in cores with up to three decimals.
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
  const [maxCpu, setMaxCpu] = useState(String(initial.maxCpuMilli / 1000));
  const [maxMemory, setMaxMemory] = useState(String(initial.maxMemoryMb));
  const [maxBackupStorage, setMaxBackupStorage] = useState(String(initial.maxBackupStorageMb));
  const [maxVolumeStorage, setMaxVolumeStorage] = useState(String(initial.maxVolumeStorageMb));

  const whole = (value: string, max: number) => /^\d+$/.test(value) && Number(value) <= max;
  const cores = (value: string) => /^\d+(\.\d{1,3})?$/.test(value) && Number(value) <= MAX_CPU;
  const valid =
    whole(maxServices, MAX_COUNT) &&
    whole(maxDatabases, MAX_COUNT) &&
    whole(maxConcurrentDeploys, MAX_DEPLOYS) &&
    cores(maxCpu) &&
    whole(maxMemory, MAX_MEMORY) &&
    whole(maxBackupStorage, MAX_MEMORY) &&
    whole(maxVolumeStorage, MAX_MEMORY);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    onSubmit({
      maxServices: Number(maxServices),
      maxDatabases: Number(maxDatabases),
      maxConcurrentDeploys: Number(maxConcurrentDeploys),
      maxCpuMilli: Math.round(Number(maxCpu) * 1000),
      maxMemoryMb: Number(maxMemory),
      maxBackupStorageMb: Number(maxBackupStorage),
      maxVolumeStorageMb: Number(maxVolumeStorage),
    });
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
        <Field label={t('Max CPU')} hint={t('Cores, up to three decimals; 0 for no budget.')}>
          <Input type="number" min={0} max={MAX_CPU} step={0.001} value={maxCpu} onChange={(e) => setMaxCpu(e.target.value)} aria-label={t('Max CPU')} />
        </Field>
        <Field label={t('Max memory')} hint={t('Megabytes; 0 for no budget.')}>
          <Input type="number" min={0} max={MAX_MEMORY} value={maxMemory} onChange={(e) => setMaxMemory(e.target.value)} aria-label={t('Max memory')} />
        </Field>
        <Field label={t('Max backup storage')} hint={t('Megabytes; 0 for no budget.')}>
          <Input
            type="number"
            min={0}
            max={MAX_MEMORY}
            value={maxBackupStorage}
            onChange={(e) => setMaxBackupStorage(e.target.value)}
            aria-label={t('Max backup storage')}
          />
        </Field>
        <Field label={t('Max volume storage')} hint={t('Megabytes; 0 for no budget. Soft: nothing is refused, the Doctor reports a workspace over it.')}>
          <Input
            type="number"
            min={0}
            max={MAX_MEMORY}
            value={maxVolumeStorage}
            onChange={(e) => setMaxVolumeStorage(e.target.value)}
            aria-label={t('Max volume storage')}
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
