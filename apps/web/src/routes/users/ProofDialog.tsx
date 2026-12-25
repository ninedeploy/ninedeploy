import { useMutation } from '@tanstack/react-query';
import type { StepUpWithCode } from '@ninedeploy/schemas';
import type { ReactNode } from 'react';
import { StepUpModal } from '../../components/StepUpModal.js';
import { useT } from '../../lib/i18n.js';
import { SecondProofField, useSecondProof } from '../settings/SecondProof.js';

/** A change to someone's account that needs the operator's own password, and with two-factor on a code of their app. */
export function ProofDialog({ title, warning, confirmLabel, hasCode, run, onDone, onClose }: {
  title: string;
  warning: ReactNode;
  confirmLabel: string;
  /** Whether the operator who asks has two-factor on. */
  hasCode: boolean | undefined;
  run: (proof: StepUpWithCode) => Promise<unknown>;
  onDone?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const proof = useSecondProof(hasCode);
  const act = useMutation({
    mutationFn: (password: string | undefined) => run({ ...(password ? { password } : {}), ...proof.body() }),
    onSuccess: () => { onDone?.(); onClose(); },
    onError: (err) => { proof.refused(err); },
  });
  const code = (act.error as { code?: string } | null)?.code;
  const told = code === 'totp_required' || code === 'totp_invalid' || code === 'recovery_code_invalid' || code === 'second_factor_locked';
  return (
    <StepUpModal
      title={title}
      warning={warning}
      confirmLabel={confirmLabel}
      pending={act.isPending || !proof.ready}
      error={act.error && !told ? (code === 'invalid_password' ? t('That password is wrong.') : act.error.message) : null}
      onConfirm={(password) => act.mutate(password)}
      onClose={onClose}
    >
      <SecondProofField proof={proof} label={t('Code from your authenticator app')} />
    </StepUpModal>
  );
}
