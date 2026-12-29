import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useToast } from '../../components/Toast.js';
import { Badge, Button, Card, CardBody, ConfirmDialog, ErrorCard, Field, Input, Select } from '../../components/ui.js';
import { fill, useT } from '../../lib/i18n.js';
import { formatDateTime } from '../../lib/format.js';

/**
 * SCIM 2.0 provisioning tokens (RFC 7644). Each token lets an identity
 * provider (Okta, Entra ID, …) push users into ONE workspace and — just as
 * importantly — deprovision them: disabling or deleting a user at the IdP
 * revokes their sessions, API tokens and memberships here within one sync
 * cycle. The plaintext token is shown exactly once at creation.
 */
export function ScimTokensCard() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const t = useT();
  const [name, setName] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [minted, setMinted] = useState<string | null>(null);

  const [revoking, setRevoking] = useState<{ id: number; name: string } | null>(null);

  const { data: tokens = [], isError, error, refetch } = useQuery({ queryKey: ['scim-tokens'], queryFn: () => api.scim.listTokens() });
  const { data: workspaces } = useQuery({ queryKey: ['workspaces'], queryFn: () => api.workspaces.list() });

  const create = useMutation({
    mutationFn: () => api.scim.createToken({ name: name.trim() || 'IdP integration', workspaceId: Number(workspaceId) }),
    onSuccess: (res) => {
      setMinted(res.token);
      setName('');
      qc.invalidateQueries({ queryKey: ['scim-tokens'] });
    },
    onError: (err) => toast(t('Could not create the SCIM token'), 'error', err),
  });

  const revoke = useMutation({
    mutationFn: (id: number) => api.scim.revokeToken(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['scim-tokens'] }),
    onError: (err) => toast(t('Could not revoke the token'), 'error', err),
  });

  return (
    <Card>
      <CardBody className="space-y-4">
        <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
          <KeyRound size={15} className="text-slate-500" /> {t('SCIM provisioning')}
        </div>
        <p className="text-xs text-slate-500">
          {fill(
            t("Point your identity provider at {endpoint} with a bearer token below. Provisioned users join the token's workspace as members; deactivating or deleting them at the IdP revokes their access here automatically. An existing account is linked only if it is already a member of that workspace — invite it first. Accounts that also belong to other workspaces lose only their seat in this one."),
            { endpoint: <code className="font-mono text-slate-400">{'{panel}'}/scim/v2</code> },
          )}
        </p>

        <div className="space-y-2">
          {tokens.map((tok) => (
            <div key={tok.id} className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs text-slate-200">
                  {tok.name}
                  {tok.revoked && <Badge>{t('revoked')}</Badge>}
                </div>
                <div className="text-[11px] text-slate-500">
                  {t('workspace #{id}', { id: tok.workspaceId })}
                  {tok.lastUsedAt ? ` · ${t('last used {when}', { when: formatDateTime(tok.lastUsedAt) })}` : ` · ${t('never used')}`}
                </div>
              </div>
              {!tok.revoked && (
                <Button variant="ghost" size="sm" onClick={() => setRevoking(tok)} disabled={revoke.isPending} aria-label={t('Revoke {name}', { name: tok.name })}>
                  <Trash2 size={13} />
                </Button>
              )}
            </div>
          ))}
          {isError && tokens.length === 0 && <ErrorCard title={t('Could not load the SCIM tokens')} error={error} onRetry={() => void refetch()} />}
          {!isError && tokens.length === 0 && <p className="text-xs text-slate-600">{t('No provisioning tokens yet.')}</p>}
        </div>

        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (workspaceId) create.mutate();
          }}
        >
          <Field label={t('Token name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Okta" className="h-9 w-40 text-xs" />
          </Field>
          <Field label={t('Workspace')}>
            <Select
              aria-label={t('SCIM workspace')}
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
              className="h-9 w-44 text-xs"
            >
              <option value="">{t('Choose…')}</option>
              {(workspaces ?? []).map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" size="sm" variant="secondary" disabled={!workspaceId || create.isPending}>
            {create.isPending ? t('Creating…') : t('Create token')}
          </Button>
        </form>

        {minted && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs" role="alert">
            <div className="mb-1 font-semibold uppercase tracking-wide text-emerald-300">{t('Copy this token now')}</div>
            <code className="break-all font-mono text-emerald-200">{minted}</code>
            <p className="mt-1 text-[11px] text-slate-500">{t('It is stored hashed — this is the only time it is shown.')}</p>
            <Button variant="ghost" size="sm" className="mt-1" onClick={() => setMinted(null)}>
              {t('Dismiss')}
            </Button>
          </div>
        )}
      </CardBody>
      <ConfirmDialog
        open={revoking !== null}
        title={t('Revoke {name}?', { name: revoking?.name ?? '' })}
        message={t('Your provider can no longer add or remove people here. Somebody switched off there keeps the access here until you remove it.')}
        confirmLabel={t('Revoke')}
        onConfirm={() => {
          if (revoking) revoke.mutate(revoking.id);
          setRevoking(null);
        }}
        onClose={() => setRevoking(null)}
      />
    </Card>
  );
}
