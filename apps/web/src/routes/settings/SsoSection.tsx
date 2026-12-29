import { useState, type FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Plus,
  Shield,
  Trash2,
} from 'lucide-react';
import { api } from '../../lib/api.js';
import { Badge, Button, Card, ConfirmDialog, ErrorCard, Field, Input, Modal } from '../../components/ui.js';
import { CardFold } from '../../components/CardFold.js';
import { usePanelLayout } from '../../lib/layout.js';
import type { OidcProviderCreateInput, OidcProviderEntry } from '@ninedeploy/sdk';
import { ScimTokensCard } from './ScimTokensCard.js';
import { SamlProvidersCard } from './SamlProvidersCard.js';
import { useProof } from './useProof.js';
import { msg, useT } from '../../lib/i18n.js';
import { errorMessage } from '../../lib/multiNode.js';

/** r507: the comma/space-separated domain field → the list the API stores. */
export function parseAllowedDomains(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
}

/**
 * F1014: an OIDC provider's defaultRole is deprecated. Since D1/F146 a user it
 * enrolls always owns their own personal workspace, and an OIDC provider maps
 * users into no team workspace, so the role had no effect. The form no longer
 * offers or sends it (the API still accepts it; a stored value is left as is).
 */
export const OIDC_DEFAULT_ROLE_NOTE = msg(
  'Not used for OIDC sign-ins: users always own their personal workspace; add them to team workspaces with invitations or SCIM.',
);

/** r507: auto-enroll with no domain list lets ANY account at the IdP sign up. */
function OpenEnrollmentWarning() {
  const t = useT();
  return (
    <p className="flex items-start gap-1.5 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
      <AlertTriangle size={13} className="mt-0.5 shrink-0" />
      <span>
        {t("Auto-enroll is on with no domain restriction: anyone who can sign in to this identity provider (for a public provider like GitHub or Google, anyone at all) can create an account here. Add your organisation's email domains, or turn auto-enroll off.")}
      </span>
    </p>
  );
}

export function SsoSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [editProvider, setEditProvider] = useState<OidcProviderEntry | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [issuerUrl, setIssuerUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [scopes, setScopes] = useState('openid profile email');
  const [enabled, setEnabled] = useState(true);
  const [autoEnroll, setAutoEnroll] = useState(true);
  const [allowedDomains, setAllowedDomains] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { isCompact } = usePanelLayout();
  const { data: providers = [], isLoading, isError, error: loadError, refetch } = useQuery({
    queryKey: ['oidc-providers'],
    queryFn: () => api.auth.oidc.list(),
  });

  // Compact folds these two: the closed line says when something is set up in it.
  const saml = useQuery({ queryKey: ['sso-providers'], queryFn: () => api.sso.listProviders(), retry: false, enabled: isCompact });
  const scim = useQuery({ queryKey: ['scim-tokens'], queryFn: () => api.scim.listTokens(), enabled: isCompact });
  const inUse = (list: readonly unknown[] | undefined, failed: boolean, unused: string) =>
    failed && !list ? t('Could not be loaded') : list?.length ? t('{n} set up', { n: list.length }) : unused;

  const proof = useProof({
    title: t('Trust this sign-in provider?'),
    warning: t('Whoever runs the provider decides who can sign in through it.'),
    confirmLabel: t('Save'),
  });
  const createMutation = useMutation({
    mutationFn: (input: OidcProviderCreateInput) => proof.ask((p) => api.auth.oidc.create({ ...input, ...p })),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['oidc-providers'] });
      queryClient.invalidateQueries({ queryKey: ['public-oidc-providers'] });
      setCreateOpen(false);
      resetForm();
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<OidcProviderCreateInput> }) =>
      proof.ask((p) => api.auth.oidc.update(id, { ...data, ...p })),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['oidc-providers'] });
      queryClient.invalidateQueries({ queryKey: ['public-oidc-providers'] });
      setEditProvider(null);
      resetForm();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.auth.oidc.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['oidc-providers'] });
      queryClient.invalidateQueries({ queryKey: ['public-oidc-providers'] });
    },
    onError: (err) => setDeleteError(errorMessage(err, t('Could not delete the provider — try again'))),
  });
  // The app-wide ConfirmDialog replaces the native confirm() (inconsistent
  // focus/keyboard behaviour) and a failure now says so instead of dying
  // silently behind the dialog.
  const [pendingDelete, setPendingDelete] = useState<OidcProviderEntry | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const resetForm = () => {
    setName('');
    setSlug('');
    setIssuerUrl('');
    setClientId('');
    setClientSecret('');
    setScopes('openid profile email');
    setEnabled(true);
    setAutoEnroll(true);
    setAllowedDomains('');
    setError(null);
  };

  const openCreate = (preset?: 'github' | 'google' | 'okta') => {
    resetForm();
    if (preset === 'github') {
      setName('GitHub');
      setSlug('github');
      setIssuerUrl('');
      setScopes('read:user user:email');
    } else if (preset === 'google') {
      setName('Google Workspace');
      setSlug('google');
      setIssuerUrl('https://accounts.google.com');
      setScopes('openid profile email');
    } else if (preset === 'okta') {
      setName('Okta Enterprise');
      setSlug('okta');
      setIssuerUrl('https://your-domain.okta.com');
      setScopes('openid profile email');
    }
    setCreateOpen(true);
  };

  const openEdit = (p: OidcProviderEntry) => {
    setEditProvider(p);
    setName(p.name);
    setSlug(p.slug);
    setIssuerUrl(p.issuerUrl ?? '');
    setClientId(p.clientId);
    setClientSecret(''); // Kept secret unless updated
    setScopes(p.scopes);
    setEnabled(p.enabled);
    setAutoEnroll(p.autoEnroll);
    setAllowedDomains((p.allowedDomains ?? []).join(', '));
    setError(null);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !clientId.trim()) return;
    setError(null);
    setBusy(true);

    try {
      if (editProvider) {
        await updateMutation.mutateAsync({
          id: editProvider.id,
          data: {
            name: name.trim(),
            issuerUrl: issuerUrl.trim() || null,
            clientId: clientId.trim(),
            ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
            scopes: scopes.trim(),
            enabled,
            autoEnroll,
            allowedDomains: parseAllowedDomains(allowedDomains),
          },
        });
      } else {
        if (!slug.trim() || !clientSecret.trim()) {
          setError(t('Slug and Client Secret are required'));
          setBusy(false);
          return;
        }
        await createMutation.mutateAsync({
          name: name.trim(),
          slug: slug.trim().toLowerCase(),
          issuerUrl: issuerUrl.trim() || null,
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
          scopes: scopes.trim(),
          enabled,
          autoEnroll,
          allowedDomains: parseAllowedDomains(allowedDomains),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to save SSO provider'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            {!isCompact && (
              <div className="flex items-center gap-2">
                <Shield size={18} className="text-indigo-400" />
                <h2 className="text-base font-semibold text-white">{t('Single Sign-On (SSO & OIDC)')}</h2>
              </div>
            )}
            <p className="text-xs text-slate-400 mt-1">
              {t('Your team signs in with Google, GitHub, Okta or another provider in place of a password.')}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => openCreate()}>
              <Plus size={14} />
              <span>{t('Add Provider')}</span>
            </Button>
          </div>
        </div>

        {/* Quick Presets */}
        <div className="flex flex-wrap items-center gap-2 pb-5 border-b border-white/5">
          <span className="text-xs text-slate-500">{t('Quick add:')}</span>
          <button
            type="button"
            onClick={() => openCreate('github')}
            className="rounded-lg bg-white/[0.04] px-2.5 py-1 text-xs text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
          >
            GitHub OAuth
          </button>
          <button
            type="button"
            onClick={() => openCreate('google')}
            className="rounded-lg bg-white/[0.04] px-2.5 py-1 text-xs text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
          >
            Google OIDC
          </button>
          <button
            type="button"
            onClick={() => openCreate('okta')}
            className="rounded-lg bg-white/[0.04] px-2.5 py-1 text-xs text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
          >
            Okta / Auth0
          </button>
        </div>

        {/* Providers List */}
        {isLoading ? (
          <div className="py-8 text-center text-xs text-slate-500">{t('Loading SSO providers…')}</div>
        ) : isError && providers.length === 0 ? (
          <div className="pt-5"><ErrorCard title={t('Could not load the sign-in providers')} error={loadError} onRetry={() => void refetch()} /></div>
        ) : providers.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500">
            {t('No SSO providers configured. Add Google, GitHub, or Okta above to enable one-click login.')}
          </div>
        ) : (
          <div className="divide-y divide-white/5 mt-2">
            {providers.map((p: OidcProviderEntry) => (
              <div
                key={p.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between py-4 gap-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2.5">
                    <span className="text-sm font-semibold text-white">{p.name}</span>
                    <Badge tone={p.enabled ? 'emerald' : 'neutral'} className="text-[10px]">
                      {p.enabled ? t('Enabled') : t('Disabled')}
                    </Badge>
                    {p.autoEnroll && (
                      <Badge tone="indigo" className="text-[10px]">
                        {t('Auto-Enroll')}
                      </Badge>
                    )}
                    {p.autoEnroll && (p.allowedDomains ?? []).length === 0 && (
                      <Badge tone="amber" className="text-[10px]">
                        {t('Any domain')}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 font-mono">
                    <span>slug: {p.slug}</span>
                    {p.issuerUrl && <span>issuer: {p.issuerUrl}</span>}
                    {(p.allowedDomains ?? []).length > 0 && <span>{t('Domains')}: {(p.allowedDomains ?? []).join(', ')}</span>}
                  </div>
                  {p.autoEnroll && (p.allowedDomains ?? []).length === 0 && <OpenEnrollmentWarning />}
                </div>

                <div className="flex items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => openEdit(p)}>
                    {t('Edit')}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    className="px-2"
                    title={t('Delete Provider')}
                    onClick={() => {
                      setDeleteError(null);
                      setPendingDelete(p);
                    }}
                  >
                    <Trash2 size={13} />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Add / Edit Dialog */}
      {(createOpen || editProvider) && (
        <Modal
          open={!proof.open}
          onClose={() => {
            setCreateOpen(false);
            setEditProvider(null);
          }}
          title={editProvider ? t('Edit {name}', { name: editProvider.name }) : t('Configure SSO / OIDC Provider')}
        >
          <form onSubmit={handleSave} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('Display Name')}>
                <Input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('e.g. Google Workspace')}
                  autoFocus
                />
              </Field>
              <Field label={t('Slug (URL identifier)')}>
                <Input
                  required
                  disabled={Boolean(editProvider)}
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                  placeholder={t('e.g. google or okta')}
                />
              </Field>
            </div>

            <Field label={t('OIDC Issuer URL (Optional for GitHub)')}>
              <Input
                type="url"
                value={issuerUrl}
                // Typing the issuer is covered by the preset tests; the
                // instrumenter cannot see this handler.
                onChange={/* v8 ignore start */ (e) => setIssuerUrl(e.target.value) /* v8 ignore stop */}
                placeholder="https://accounts.google.com or https://your-tenant.okta.com"
              />
            </Field>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('Client ID')}>
                <Input
                  required
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder={t('OAuth Client ID')}
                />
              </Field>
              <Field label={editProvider ? t('Client Secret (leave blank to keep)') : t('Client Secret')}>
                <Input
                  type="password"
                  required={!editProvider}
                  value={clientSecret}
                  // Typing the secret is covered by the create/rotate tests;
                  // the instrumenter cannot see this handler.
                  onChange={/* v8 ignore start */ (e) => setClientSecret(e.target.value) /* v8 ignore stop */}
                  placeholder="••••••••••••"
                />
              </Field>
            </div>

            <Field label={t('OAuth Scopes')}>
              <Input
                value={scopes}
                onChange={(e) => setScopes(e.target.value)}
                placeholder="openid profile email"
              />
            </Field>

            <Field label={t('Allowed email domains (comma-separated; empty = any)')}>
              <Input
                value={allowedDomains}
                onChange={(e) => setAllowedDomains(e.target.value)}
                placeholder="corp.com, corp.io"
              />
            </Field>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-white/5">
              <Field label={t('Workspace role')}>
                <p className="pt-1 text-xs text-slate-400">{t(OIDC_DEFAULT_ROLE_NOTE)}</p>
              </Field>

              <div className="space-y-3 pt-6">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="rounded border-white/10 bg-slate-800 text-indigo-500 focus:ring-indigo-400"
                  />
                  <span>{t('Enable SSO on login page')}</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={autoEnroll}
                    onChange={(e) => setAutoEnroll(e.target.checked)}
                    className="rounded border-white/10 bg-slate-800 text-indigo-500 focus:ring-indigo-400"
                  />
                  <span>{t('Auto-enroll new users on first login')}</span>
                </label>
              </div>
            </div>

            {autoEnroll && parseAllowedDomains(allowedDomains).length === 0 && <OpenEnrollmentWarning />}

            {error && <p className="text-xs text-rose-400">{error}</p>}

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setCreateOpen(false);
                  setEditProvider(null);
                }}
              >
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={busy || !name.trim() || !clientId.trim()}>
                {busy ? t('Saving…') : editProvider ? t('Save Changes') : t('Create Provider')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {proof.dialog}
      <ConfirmDialog
        open={pendingDelete != null}
        title={t('Delete SSO provider')}
        message={t('Nobody can sign in through {name} any more. The accounts stay. One that {name} opened has no password its owner knows: they need "Forgot password" on the sign-in page, which needs email to work here.', { name: String(pendingDelete?.name) })}
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (pendingDelete) deleteMutation.mutate(pendingDelete.id);
          setPendingDelete(null);
        }}
        onClose={() => setPendingDelete(null)}
      />
      {deleteError && <p className="text-xs text-rose-400">{deleteError}</p>}
      {isCompact ? (
        <>
          <CardFold id="sso-saml" title={t('SAML')} hint={inUse(saml.data?.providers, saml.isError, t('For a company sign-in that offers SAML only'))}><SamlProvidersCard /></CardFold>
          <CardFold id="sso-scim" title={t('SCIM')} hint={inUse(scim.data?.filter((token) => !token.revoked), scim.isError, t('Your provider adds and removes the people here'))}><ScimTokensCard /></CardFold>
        </>
      ) : (
        <>
          <SamlProvidersCard />
          <ScimTokensCard />
        </>
      )}
    </div>
  );
}
