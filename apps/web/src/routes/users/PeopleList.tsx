import { KeyRound, Link2, ShieldCheck, ShieldOff, Smartphone, Trash2 } from 'lucide-react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import type { api } from '../../lib/api.js';
import { ActionMenu } from '../../components/PageActions.js';
import { Button, Field, Input } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

export type Person = Awaited<ReturnType<typeof api.users.list>>[number];

/** The accounts of this panel in the Compact layout: who it is and what they can reach in sight, what can be done to them in a menu. */
export function PeopleList({ people, meId, reset, onOperator, onLink, onTwoFactor, onDelete }: {
  people: Person[];
  meId: number;
  /** The one open "new password" form, and its value. */
  reset: { id: number | null; value: string; busy: boolean; open: (id: number | null) => void; change: (value: string) => void; submit: () => void };
  onOperator: (person: Person) => void;
  onLink: (person: Person) => void;
  onTwoFactor: (person: Person) => void;
  onDelete: (person: Person) => void;
}) {
  const t = useT();
  return (
    <ul aria-label={t('Users')} className="divide-y divide-line border-y border-line">
      {people.map((person) => (
        <li key={person.id} className="px-2 py-3.5">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_2.75rem] items-center gap-x-4">
            <span aria-hidden="true" className="grid h-10 w-10 place-items-center rounded-full bg-raised font-semibold text-ink">
              {(person.name || person.email)[0]?.toUpperCase()}
            </span>
            <div className="min-w-0">
              <p className="break-words text-lg font-semibold leading-snug">
                {person.name || person.email} {person.id === meId && <span className="text-sm font-normal text-dim">{t('(you)')}</span>}
              </p>
              <p className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-sm text-dim">
                {person.name && <span className="break-all">{person.email}</span>}
                {person.isOperator && (
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink"><ShieldCheck size={14} aria-hidden="true" /> {t('Operator')}</span>
                )}
                {person.totpEnabled && <span>{t('Two-factor on')}</span>}
                {person.workspaceCount > 0
                  ? <span>{person.workspaceCount === 1 ? t('{n} workspace', { n: 1 }) : t('{n} workspaces', { n: person.workspaceCount })}</span>
                  // An operator reaches everything; anyone else can do nothing yet.
                  : !person.isOperator && <Link to="/workspaces" className="font-medium text-busy underline-offset-4 hover:underline">{t('In no workspace yet: invite them')}</Link>}
              </p>
            </div>
            {person.id !== meId && (
              <ActionMenu
                quiet
                label={t('Actions for {name}', { name: person.name || person.email })}
                groups={[
                  [
                    { icon: KeyRound, label: t('Set a new password'), run: () => reset.open(person.id) },
                    { icon: Link2, label: t('Get a one-time reset link'), run: () => onLink(person) },
                    // For someone who lost the app and the recovery codes.
                    { icon: Smartphone, label: t('Turn off two-factor'), run: person.totpEnabled ? () => onTwoFactor(person) : undefined },
                  ],
                  [person.isOperator
                    ? { icon: ShieldOff, label: t('Revoke operator access'), run: () => onOperator(person) }
                    : { icon: ShieldCheck, label: t('Make operator'), run: () => onOperator(person) }],
                  [{ icon: Trash2, label: t('Delete user'), run: () => onDelete(person), danger: true }],
                ]}
              />
            )}
          </div>
          {reset.id === person.id && (
            <form
              className="mt-4 flex flex-wrap items-end gap-3 sm:pl-14"
              onSubmit={(e: FormEvent) => { e.preventDefault(); reset.submit(); }}
            >
              <div className="w-full max-w-xs">
                <Field label={t('New password for {name}', { name: person.name || person.email })} hint={t('At least 8 characters. They are signed out everywhere.')}>
                  <Input type="password" autoFocus autoComplete="new-password" value={reset.value} onChange={(e) => reset.change(e.target.value)} />
                </Field>
              </div>
              <div className="flex gap-2 sm:pb-[1.7rem]">
                <Button type="submit" disabled={reset.busy || reset.value.length < 8}>{reset.busy ? t('Saving…') : t('Save')}</Button>
                <Button type="button" variant="ghost" onClick={() => reset.open(null)}>{t('Cancel')}</Button>
              </div>
            </form>
          )}
        </li>
      ))}
    </ul>
  );
}
