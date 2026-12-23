import { type InputHTMLAttributes, useState } from 'react';
import { Input } from '../../components/ui.js';

/**
 * A text field over a value that not every text stands for. What was typed
 * stays on screen while it is on its way to a value ("0.", "50/", "0 3 "); the
 * field shows the value again once that is no longer what the text means.
 */
export function DraftInput<T>({
  value,
  parse,
  format,
  onValue,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  value: T | undefined;
  parse: (text: string) => T | undefined;
  format: (value: T | undefined) => string;
  onValue: (value: T | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = format(value);
  return (
    <Input
      {...props}
      value={draft !== null && format(parse(draft)) === shown ? draft : shown}
      onChange={(e) => {
        setDraft(e.target.value);
        const next = parse(e.target.value);
        if (format(next) !== shown) onValue(next);
      }}
    />
  );
}
