import type { StepUpWithCode } from '@ninedeploy/schemas';
import { type ReactNode, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { ProofDialog } from '../users/ProofDialog.js';

interface Waiting {
  hasCode: true | undefined;
  run: (proof: StepUpWithCode) => Promise<unknown>;
  cancel: () => void;
}

/** The dialog was closed: the call was not made. */
export const isCancelled = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'proof_cancelled';

/**
 * Make a call that may need the caller's own proof. The server decides: only
 * when it asks for the password or a code does the dialog open, and the call is
 * made again with them. Hide a surrounding dialog while `open`, or Escape
 * closes both, and put `dialog` outside any form.
 */
export function useProof({ title, warning, confirmLabel }: { title: string; warning: ReactNode; confirmLabel: string }) {
  const t = useT();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const ask = async <T,>(call: (proof: StepUpWithCode) => Promise<T>): Promise<T> => {
    try {
      return await call({});
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'reauth_required' && code !== 'totp_required') throw err;
      return new Promise<T>((resolve, reject) => {
        setWaiting({
          hasCode: code === 'totp_required' || undefined,
          run: async (proof) => resolve(await call(proof)),
          cancel: () => reject(Object.assign(new Error(t('Nothing was changed.')), { code: 'proof_cancelled' })),
        });
      });
    }
  };
  const dialog = waiting && (
    <ProofDialog
      title={title}
      warning={warning}
      confirmLabel={confirmLabel}
      hasCode={waiting.hasCode}
      run={waiting.run}
      onClose={() => {
        // After a call that went through this does nothing: it is settled.
        waiting.cancel();
        setWaiting(null);
      }}
    />
  );
  return { ask, dialog, open: waiting !== null };
}
