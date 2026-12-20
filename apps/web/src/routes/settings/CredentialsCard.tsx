import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fingerprint } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { CredentialExternal, CredentialKind, CredentialState, CredentialView } from '@ninedeploy/schemas';
import { api } from '../../lib/api.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useToast } from '../../components/Toast.js';
import { Badge, Card, CardBody, cn, ConfirmDialog, Field, Select, Skeleton } from '../../components/ui.js';
import { fill, msg, useT } from '../../lib/i18n.js';

/** What each kind is, for whoever has to decide whether it should still exist, and what withdrawing it means. */
const KINDS = {
  api_token: { label: msg('API token'), hint: msg('For the CLI, CI, scripts and MCP clients; it acts as its owner.'), revoke: msg('Anything using it stops working at once.') },
  scim_token: { label: msg('SCIM token'), hint: msg('An identity provider provisions users with it.'), revoke: msg('The identity provider’s calls are refused from now on.') },
  ci_runner: { label: msg('CI runner'), hint: msg('A machine that runs CI jobs.'), revoke: msg('A job it is on goes back in the queue.') },
  node_agent: { label: msg('Node agent'), hint: msg('The secret the panel and a node’s agent speak with.'), revoke: msg('The node has to be enrolled again.') },
  registry_hook: { label: msg('Registry webhook'), hint: msg('A registry calls it after a push, and the service redeploys.'), revoke: msg('Pushes no longer redeploy the service.') },
  error_ingest: { label: msg('Error-ingest key'), hint: msg('A service’s error tracking sends events with it.'), revoke: msg('Events sent with this key are refused.') },
  deploy_hook: { label: msg('Deploy hook'), hint: msg('A URL that redeploys a service; anyone holding it can trigger a deploy.'), revoke: msg('The URL stops working at once.') },
  status_badge: { label: msg('Status badge'), hint: msg('A public URL that shows a service’s status.'), revoke: msg('The badge shows nothing.') },
  agent_enrolment: { label: msg('Node enrolment'), hint: msg('The secret an operator hands to a node before it may announce itself.'), revoke: msg('No node can enrol until a new secret is made.') },
} satisfies Record<CredentialKind, { label: string; hint: string; revoke: string }>;

/** The service tab a member replaces a service's secret on. */
const SERVICE_TAB = {
  registry_hook: { tab: 'settings', label: msg('Settings') },
  error_ingest: { tab: 'activity', label: msg('Activity Logs') },
  deploy_hook: { tab: 'settings', label: msg('Settings') },
  status_badge: { tab: 'settings', label: msg('Settings') },
} satisfies Record<'registry_hook' | 'error_ingest' | 'deploy_hook' | 'status_badge', { tab: string; label: string }>;

const BY_AN_OPERATOR = msg('An operator, under {page}.');
/** Where an operator replaces each of theirs. */
const OPERATOR_PAGE = {
  scim_token: { to: '/settings?section=sso', label: msg('Settings → SSO & OIDC'), how: BY_AN_OPERATOR },
  ci_runner: { to: '/settings?section=ci-runners', label: msg('Settings → CI runners'), how: BY_AN_OPERATOR },
  // The agent makes its own token, and the registry refuses a second token for a node that exists.
  node_agent: { to: '/servers', label: msg('Servers'), how: msg('Made on the node: remove it under {page} and add it again with the agent’s new token.') },
  agent_enrolment: { to: '/servers', label: msg('Servers → Node enrolment'), how: BY_AN_OPERATOR },
} satisfies Record<'scim_token' | 'ci_runner' | 'node_agent' | 'agent_enrolment', { to: string; label: string; how: string }>;

/** The kinds whose use the panel records; the others answer "not tracked". */
const TRACKS_USE: ReadonlySet<CredentialKind> = new Set(['api_token', 'scim_token', 'ci_runner', 'node_agent', 'registry_hook']);

const STATE_LABEL = {
  active: msg('active'),
  expired: msg('expired'),
  revoked: msg('revoked'),
  pending: msg('awaiting approval'),
} satisfies Record<CredentialState, string>;
const STATES: ReadonlyArray<{ id: CredentialState | 'all'; label: string }> = [
  { id: 'all', label: msg('All') },
  ...Object.entries(STATE_LABEL).map(([id, label]) => ({ id: id as CredentialState, label })),
];
const STATE_TONE = { active: 'emerald', expired: 'rose', revoked: 'neutral', pending: 'amber' } as const;
const scopeTone = (scope: string) => (scope === 'operator' ? 'rose' : scope === 'read' ? 'sky' : 'indigo');

/**
 * Settings → Security → Credentials (N16): every secret the panel issued,
 * across every member and service. Each kind had its own page and nothing
 * listed them together. The answer is metadata only, so no value is ever
 * rendered; the last column says where replacing one starts, since the
 * service routes make the caller the identity a hook deploys as. Withdrawing
 * one is the operator's: the panel removes it and re-issues nothing.
 */
export function CredentialsCard() {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [state, setState] = useState<CredentialState | 'all'>('all');
  const [kind, setKind] = useState<CredentialKind | 'all'>('all');
  const [revoking, setRevoking] = useState<CredentialView | null>(null);
  const credentials = useQuery({ queryKey: ['credentials'], queryFn: () => api.credentials.list() });
  const revoke = useMutation({
    mutationFn: (c: CredentialView) => api.credentials.revoke(c.kind, c.id),
    onSuccess: (_answer, c) => {
      void qc.invalidateQueries({ queryKey: ['credentials'] });
      toast(t('“{name}” is revoked.', { name: c.name }), 'success');
    },
    onError: (err: Error) => toast(err.message || t('Could not revoke the credential'), 'error'),
  });

  const summary = credentials.data?.summary;
  const rows = (credentials.data?.credentials ?? []).filter((c) => (state === 'all' || c.state === state) && (kind === 'all' || c.kind === kind));
  const count = (id: CredentialState | 'all') => (id === 'all' ? (summary?.total ?? 0) : (summary?.[id] ?? 0));

  const page = (to: string, text: string) => <Link to={to} className="text-indigo-300 underline">{text}</Link>;

  const rotation = (c: CredentialView) => {
    if (c.rotation === 'owner') {
      return fill(t('Only {email} can replace it: Settings → Security → API tokens.'), { email: <span className="text-slate-300">{c.owner?.email ?? t('its owner')}</span> });
    }
    if (c.rotation === 'member') {
      const where = SERVICE_TAB[c.kind as keyof typeof SERVICE_TAB];
      return fill(t('A member of the service, under its {tab} tab.'), {
        tab: page(`/services/${c.subject?.id}?tab=${where.tab}`, t(where.label)),
      });
    }
    const where = OPERATOR_PAGE[c.kind as keyof typeof OPERATOR_PAGE];
    return fill(t(where.how), { page: page(where.to, t(where.label)) });
  };

  return (
    <Card className="mb-5">
      <CardBody>
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
          <Fingerprint size={14} /> {t('Credentials')}
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          {t('Every token, key and secret the panel issued, for every member and service. A value is never shown here: who made it, how old it is, when it was last used, how to replace it, and a button to revoke it.')}
        </p>

        <fieldset className="m-0 mb-3 flex min-w-0 flex-wrap gap-2 border-0 p-0">
          <legend className="sr-only">{t('Filter by state')}</legend>
          {STATES.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={state === s.id}
              onClick={() => setState(s.id)}
              className={cn(
                'rounded-full px-2.5 py-1 text-xs ring-1 ring-inset',
                state === s.id ? 'bg-indigo-500/15 text-indigo-200 ring-indigo-500/40' : 'text-slate-400 ring-white/10 hover:text-slate-200',
              )}
            >
              {t(s.label)} <span className="text-slate-500">{count(s.id)}</span>
            </button>
          ))}
        </fieldset>
        <div className="mb-4 max-w-xs">
          <Field label={t('Kind')}>
            <Select value={kind} onChange={(e) => setKind(e.target.value as CredentialKind | 'all')}>
              <option value="all">{t('Every kind')}</option>
              {Object.entries(KINDS).map(([id, k]) => (
                <option key={id} value={id}>
                  {t(k.label)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {credentials.isLoading ? (
          <Skeleton className="h-10 w-full" />
        ) : credentials.isError ? (
          <p className="text-xs text-rose-300">{t('Could not load the credentials.')}</p>
        ) : (
          <>
            {rows.length === 0 && (
              <p className="text-xs text-slate-600">{summary?.total === 0 ? t('The panel has issued no credential.') : t('Nothing matches this filter.')}</p>
            )}
            {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1040px] text-left text-xs">
              <thead>
                <tr className="text-slate-500">
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Credential')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Of')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Owner')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Age')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Last used')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('Expires')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('State')}</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">{t('How to replace it')}</th>
                  <th scope="col" className="pb-2 font-medium">{t('Revoke')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={`${c.kind}:${c.id}`} className="border-t border-white/5 align-top">
                    <td className="py-2 pr-3">
                      <span className="font-medium text-slate-200" title={t(KINDS[c.kind].hint)}>{c.name}</span>
                      <span className="block text-slate-500">{t(KINDS[c.kind].label)}</span>
                      {c.scopes !== undefined && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {c.scopes.map((s) => (
                            <Badge key={s} tone={scopeTone(s)}>{s.replace('nd://scope/', '')}</Badge>
                          ))}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-slate-300">
                      {c.subject === null ? '—' : c.subject.kind === 'service' ? page(`/services/${c.subject.id}`, c.subject.name) : c.subject.name}
                    </td>
                    <td className="py-2 pr-3 text-slate-300">{c.owner?.email ?? '—'}</td>
                    <td className={`py-2 pr-3 ${c.createdAt === null ? 'text-slate-600' : 'text-slate-300'}`}>
                      {c.createdAt === null ? t('unknown') : formatRelative(c.createdAt)}
                    </td>
                    <td className="py-2 pr-3 text-slate-300">
                      {TRACKS_USE.has(c.kind) ? (c.lastUsedAt ? formatRelative(c.lastUsedAt) : t('never')) : t('not tracked')}
                    </td>
                    <td className="py-2 pr-3 text-slate-300">{c.expiresAt ? formatDateTime(c.expiresAt) : '—'}</td>
                    <td className="py-2 pr-3">
                      <Badge tone={STATE_TONE[c.state]}>{t(STATE_LABEL[c.state])}</Badge>
                    </td>
                    <td className="py-2 pr-3 text-slate-400">{rotation(c)}</td>
                    <td className="py-2 text-right">
                      {c.revocable ? (
                        <button type="button" aria-label={t('Revoke {name}', { name: c.name })} onClick={() => setRevoking(c)} className="text-rose-400 hover:text-rose-300">
                          {t('Revoke')}
                        </button>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
            )}
            <details className="mt-4 border-t border-white/5 pt-3">
              <summary className="cursor-pointer text-xs font-medium text-slate-400">{t('Credentials the panel cannot see')}</summary>
              <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                {t('Some credentials live outside the panel: it did not issue them, cannot list or revoke them, and this inventory has no row for them. Its operation depends on them, so this is where each one lives and how its rotation starts.')}
              </p>
              <dl className="mt-3 space-y-2.5">
                {(credentials.data?.external ?? []).map((g: CredentialExternal) => (
                  <div key={g.id} className="rounded-lg bg-white/5 px-3 py-2">
                    <dt className="text-xs font-medium text-slate-200">{t(g.title)}</dt>
                    <dd className="mt-0.5 text-[11px] leading-relaxed text-slate-400">
                      {t(g.lives)}
                      <span className="block mt-0.5 text-slate-300">{t('Rotation:')} {t(g.rotation)}</span>
                      <span className="block mt-0.5 text-amber-300/80">{t(g.caveat)}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
          </>
        )}
      </CardBody>
      <ConfirmDialog
        open={revoking !== null}
        title={t('Revoke this credential?')}
        message={
          <>
            {revoking && t(KINDS[revoking.kind].revoke)} {t('The panel does not re-issue it; the last column says where another is made.')}
          </>
        }
        confirmLabel={t('Revoke')}
        onConfirm={() => {
          if (revoking) revoke.mutate(revoking);
          setRevoking(null);
        }}
        onClose={() => setRevoking(null)}
      />
    </Card>
  );
}
