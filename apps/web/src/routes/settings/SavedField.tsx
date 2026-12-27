import { type FormEvent, useState } from 'react';
import { Button, Field, Input } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

/** One stored text value with its own Save. `ready` stays false until the stored value is known, so nothing overwrites it blindly. */
export function SavedField({ label, hint, value, type = 'text', placeholder, ready, pending, onSave }: {
  label: string;
  hint: string;
  value: string;
  type?: 'text' | 'email';
  placeholder: string;
  ready: boolean;
  pending: boolean;
  onSave: (value: string) => Promise<unknown>;
}) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    // A failed save keeps what was typed; the caller tells why it failed.
    onSave((draft ?? value).trim()).then(() => setDraft(null), () => undefined);
  };
  return (
    <form onSubmit={submit} className="flex max-w-xl items-start gap-2">
      <div className="min-w-0 flex-1">
        <Field label={label} hint={hint}>
          <Input type={type} value={draft ?? value} onChange={(e) => setDraft(e.target.value)} placeholder={placeholder} />
        </Field>
      </div>
      <Button type="submit" className="mt-[1.375rem]" disabled={!ready || pending}>{pending ? t('Saving…') : t('Save')}</Button>
    </form>
  );
}
