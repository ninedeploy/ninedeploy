import { useState } from 'react';
import { useToast } from '../../components/Toast.js';
import { useT } from '../../lib/i18n.js';

/** The text of a refusal after too many wrong codes, or null for any other error. */
export const lockedText = (err: unknown, t: ReturnType<typeof useT>): string | null =>
  (err as { code?: string } | null)?.code === 'second_factor_locked' ? t('Too many wrong codes. Try again in 15 minutes.') : null;

/**
 * The second proof a change of sign-in methods needs while two-factor is on: a
 * code of the authenticator app, or a recovery code. While it is unknown
 * whether two-factor is on, the server's `totp_required` brings the field up.
 */
export function useSecondProof(isOn: boolean | undefined) {
  const t = useT();
  const { toast } = useToast();
  const [asked, setAsked] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [value, setValue] = useState('');
  const needed = isOn === true || asked;
  return {
    needed,
    recovery,
    value,
    setValue,
    ready: !needed || (recovery ? value.trim() !== '' : value.length === 6),
    /** What goes with the request. */
    body: (): { code?: string; recoveryCode?: string } => (!needed ? {} : recovery ? { recoveryCode: value.trim() } : { code: value }),
    toggle: () => {
      setRecovery((v) => !v);
      setValue('');
    },
    clear: () => {
      setValue('');
      setRecovery(false);
      setAsked(false);
    },
    /** True when the error was about this proof, and has been dealt with. */
    refused: (err: unknown): boolean => {
      const code = (err as { code?: string } | null)?.code;
      const locked = lockedText(err, t);
      if (code === 'totp_required') setAsked(true);
      else if (code === 'totp_invalid') toast(t('That code is wrong or was already used. Wait for the next one.'), 'error');
      else if (code === 'recovery_code_invalid') toast(t('That recovery code is wrong or was already used.'), 'error');
      else if (locked) toast(locked, 'error');
      else return false;
      return true;
    },
  };
}

export function SecondProofField({ proof, label }: { proof: ReturnType<typeof useSecondProof>; label: string }) {
  const t = useT();
  const { recovery } = proof;
  if (!proof.needed) return null;
  return (
    <div>
      <label>
        <span className="mb-1 block text-xs text-slate-400">{recovery ? t('Recovery code') : label}</span>
        <input
          key={recovery ? 'recovery' : 'code'}
          value={proof.value}
          onChange={(e) => proof.setValue(recovery ? e.target.value : e.target.value.replace(/\D/g, '').slice(0, 6))}
          inputMode={recovery ? 'text' : 'numeric'}
          maxLength={recovery ? 40 : undefined}
          placeholder={recovery ? 'xxxx-xxxx-xxxx-xxxx' : '123456'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          spellCheck={false}
          className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2 font-mono text-sm outline-none focus:border-indigo-500"
        />
      </label>
      {recovery && <p className="mt-1 text-xs text-slate-500">{t('It is used up here, even if you do not finish.')}</p>}
      <button type="button" onClick={proof.toggle} className="mt-1.5 text-left text-xs text-slate-400 hover:text-slate-200 hover:underline">
        {recovery ? t('Use the code from your authenticator app') : t('Lost your authenticator? Use a recovery code')}
      </button>
    </div>
  );
}
