import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Eye, EyeOff, KeyRound, RefreshCw } from 'lucide-react';
import { api } from '../lib/api.js';
import { useCopy } from '../lib/format.js';
import { useT } from '../lib/i18n.js';
import { useToast } from './Toast.js';
import { Button, ConfirmDialog } from './ui.js';

/** `GET /v1/settings/enrolment` — the secret is returned in clear (operator-only route). */
export interface EnrolmentState {
  enabled: boolean;
  token: string | null;
}

export const ENROLMENT_QUERY_KEY = ['enrolment-token'] as const;

/** r563: through the SDK's `settings.enrolment.*` (it has had them since
 *  r463 — the raw-fetch helper and its "SDK has no methods" note were stale). */
const toState = (body: { enabled?: boolean; token?: string | null }): EnrolmentState => ({
  enabled: body.enabled === true,
  token: body.token ?? null,
});

/** The current enrolment secret; shared by the card and the auto-join command. */
export function useEnrolmentToken(enabled: boolean) {
  return useQuery({
    queryKey: ENROLMENT_QUERY_KEY,
    queryFn: async () => toState(await api.settings.enrolment.get()),
    enabled,
  });
}

/**
 * r359: show, rotate and disable the node-enrolment secret that
 * `POST /v1/servers/announce` demands. The server has served
 * `GET/POST rotate/DELETE /v1/settings/enrolment` since M-6, but nothing in
 * the panel called it — while the Servers page told operators to paste an
 * `<enrolment-token-from-settings>` that no Settings screen showed.
 */
export function EnrolmentTokenCard() {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { copied, copy } = useCopy();
  const [revealed, setRevealed] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const state = useEnrolmentToken(true);

  const rotate = useMutation({
    mutationFn: async () => toState(await api.settings.enrolment.rotate()),
    onSuccess: (next) => {
      qc.setQueryData(ENROLMENT_QUERY_KEY, next);
      setRevealed(true);
      toast(t('New enrolment token generated — agents started with the old one can no longer announce'), 'success');
    },
    onError: (err) => toast(err.message, 'error'),
  });
  const disable = useMutation({
    mutationFn: async () => toState(await api.settings.enrolment.disable()),
    onSuccess: () => {
      qc.setQueryData(ENROLMENT_QUERY_KEY, { enabled: false, token: null });
      setConfirmDisable(false);
      setRevealed(false);
      toast(t('Enrolment disabled — new nodes can no longer announce themselves'), 'success');
    },
    onError: (err) => toast(err.message, 'error'),
  });

  const token = state.data?.token ?? null;

  return (
    <div className="mt-4 rounded-lg border border-white/[0.08] bg-slate-900/60 p-3" data-testid="enrolment-card">
      <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-300">
        <KeyRound size={13} className="text-indigo-400" /> {t('Enrolment token')}
      </div>
      {state.isLoading ? (
        <p className="text-xs text-slate-500">{t('Loading…')}</p>
      ) : state.error ? (
        <p className="text-xs text-rose-300">{t('Could not load the enrolment token: {error}', { error: state.error.message })}</p>
      ) : token ? (
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded bg-black/40 px-2 py-1.5 font-mono text-[11px] text-slate-200">
            {revealed ? token : '•'.repeat(24)}
          </code>
          <Button size="sm" variant="secondary" onClick={() => setRevealed((r) => !r)} className="h-7 text-xs">
            {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
            {revealed ? t('Hide') : t('Reveal')}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void copy(token)} className="h-7 text-xs">
            <Copy size={12} /> {copied ? t('Copied') : t('Copy token')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setConfirmRotate(true)}
            disabled={rotate.isPending}
            className="h-7 text-xs"
          >
            <RefreshCw size={12} /> {t('Rotate')}
          </Button>
          <Button size="sm" variant="danger" onClick={() => setConfirmDisable(true)} className="h-7 text-xs">
            {t('Disable')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-amber-200">
            {t('Enrolment is off: announcing nodes are refused until you generate a token.')}
          </p>
          <Button size="sm" onClick={() => rotate.mutate()} disabled={rotate.isPending} className="h-7 text-xs">
            {t('Generate token')}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={confirmRotate}
        title={t('Make a new enrolment token?')}
        message={t('The old token is refused at once: a script or command that still has it cannot add a node. Nodes that are already registered keep working.')}
        confirmLabel={t('Rotate')}
        onConfirm={() => { rotate.mutate(); setConfirmRotate(false); }}
        onClose={() => setConfirmRotate(false)}
      />
      <ConfirmDialog
        open={confirmDisable}
        title={t('Disable node enrolment?')}
        message={t('New nodes will be refused when they announce themselves. Nodes that are already registered keep working.')}
        confirmLabel={t('Disable')}
        onConfirm={() => disable.mutate()}
        onClose={() => setConfirmDisable(false)}
      />
    </div>
  );
}
