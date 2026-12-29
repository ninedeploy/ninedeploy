import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, ErrorCard, cn } from '../../components/ui.js';
import { useAuth } from '../../lib/auth.js';
import { fill, useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';
import { CardGroup } from '../service/SettingsParts.js';
import { CardFold } from '../../components/CardFold.js';
import { SavedField } from './SavedField.js';
import { TerminalsCard } from './TerminalsCard.js';
import { AutoUrlCard } from './AutoUrlCard.js';
import { HostIpsCard } from './HostIpsCard.js';
import { EgressIpCard } from './EgressIpCard.js';
import { ApiTokensCard } from './ApiTokensCard.js';
import { CredentialsCard } from './CredentialsCard.js';
import { McpRemoteCard } from './McpRemoteCard.js';
import { PanelAccessCard } from './PanelAccessCard.js';

/** Security: open registration, ACME, template source, DNS-01 and wildcard domain. */
export function SecuritySection() {
  const qc = useQueryClient();
  const t = useT();
  // 0.15: the Terminals card is operator-only (every terminal route is).
  const isOperator = useAuth().user?.isOperator === true;
  const { toast } = useToast();
  const instanceSettings = useQuery({ queryKey: ['instance-settings'], queryFn: () => api.settings.get() });
  // Compact: the closed lines say what is set. `?open=` is how another page leads to one of them.
  const { isCompact } = usePanelLayout();
  const open = useSearchParams()[0].get('open');
  const tokens = useQuery({ queryKey: ['api-tokens'], queryFn: () => api.auth.tokens.list(), enabled: isCompact });
  const panelAccess = useQuery({ queryKey: ['panel-access'], queryFn: () => api.settings.panelAccess.get(), enabled: isCompact && isOperator });
  const mcp = useQuery({ queryKey: ['mcp-remote'], queryFn: () => api.mcpRemote.policy(), enabled: isCompact && isOperator });
  const autoUrl = useQuery({ queryKey: ['auto-url'], queryFn: () => api.settings.autoUrl.get(), enabled: isCompact && isOperator });
  // A sign-in provider with auto-enrollment makes accounts whatever the sign-up switch says.
  const sso = useQuery({ queryKey: ['oidc-providers'], queryFn: () => api.auth.oidc.list(), enabled: isCompact && isOperator });
  const terminals = useQuery({ queryKey: ['terminal-settings'], queryFn: () => api.terminals.settings.get(), enabled: isCompact && isOperator });
  const say = <T,>(q: { data: T | undefined; isError: boolean }, words: (data: T) => string) =>
    q.data !== undefined ? words(q.data) : q.isError ? t('Could not be loaded') : t('Loading…');
  // Hoisted so the loading fallback is computed once.
  const allowRegistration = instanceSettings.data?.allowRegistration ?? true;
  // r562: every field below falls back to ''/null until the settings load. A
  // Save before that (or after a failed load) cleared the stored value — a
  // DNS token typed alone sent provider '' + apex '', switching the wildcard
  // DNS-01 challenge off. Nothing writes until the real values are known.
  const loaded = instanceSettings.data !== undefined;
  const setAllowRegistration = useMutation({
    mutationFn: (enabled: boolean) => api.settings.setAllowRegistration(enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['instance-settings'] }),
    onError: (err) => toast(t('Could not update the setting'), 'error', err),
  });
  // ── ACME (Let's Encrypt) email ───────────────────────────────────────────
  const acmeEmail = instanceSettings.data?.acmeEmail ?? null;
  const [acmeInput, setAcmeInput] = useState<string | null>(null);
  // ── Panel Domain & Dashboard SSL ─────────────────────────────────────────
  const panelDomain = instanceSettings.data?.panelDomain ?? null;
  const [panelDomainInput, setPanelDomainInput] = useState<string | null>(null);
  const setPanelDomain = useMutation({
    mutationFn: (domain: string) => api.settings.setPanelDomain(domain),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['instance-settings'] });
      setPanelDomainInput(null);
      toast(t('Panel domain saved — Traefik routing updated'), 'success');
    },
    onError: (err) => toast(t('Could not save the panel domain'), 'error', err),
  });
  // ── Template hub registry source ────────────────────────────────────────
  const templatesSource = instanceSettings.data?.templatesSource ?? null;
  const [tplInput, setTplInput] = useState<string | null>(null);
  // ── DNS-01 challenge (wildcard SSL) ─────────────────────────────────────
  const dnsProvider = instanceSettings.data?.dnsProvider ?? '';
  const hasDnsToken = instanceSettings.data?.hasDnsToken ?? false;
  const wildcardApex = instanceSettings.data?.wildcardApex ?? '';
  const [dnsProviderInput, setDnsProviderInput] = useState<string | null>(null);
  const [dnsTokenInput, setDnsTokenInput] = useState('');
  const [dnsApexInput, setDnsApexInput] = useState<string | null>(null);
  const setAcmeEmail = useMutation({
    mutationFn: (email: string) => api.settings.setAcmeEmail(email),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['instance-settings'] });
      setAcmeInput(null);
      toast(t('ACME email saved — Traefik and certificate routing updated'), 'success');
    },
    onError: (err) => toast(t('Could not save the ACME email'), 'error', err),
  });
  const setTemplatesSource = useMutation({
    mutationFn: (source: string) => api.settings.setTemplatesSource(source),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['instance-settings'] });
      setTplInput(null);
      toast(t('Template registry source saved'), 'success');
    },
    onError: (err) => toast(t('Could not save the template source'), 'error', err),
  });
  const setDns = useMutation({
    mutationFn: (input: { provider: string; token?: string; wildcardApex: string }) => api.settings.setDns(input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['instance-settings'] });
      setDnsProviderInput(null);
      setDnsApexInput(null);
      setDnsTokenInput('');
      toast(t('DNS challenge saved — Traefik updated'), 'success');
    },
    onError: (err) => toast(t('Could not save the DNS challenge settings'), 'error', err),
  });

  const registrationField = (
    <>
          <p className="mb-4 text-xs text-slate-500">
            {t('When disabled, only existing users can sign in — new accounts cannot self-register.')}
          </p>
          <label className="flex max-w-md items-center justify-between gap-4 rounded-lg border border-slate-800 bg-slate-900/40 px-4 py-3">
            <span className="text-sm text-slate-300">{t('Allow open registration')}</span>
            <button type="button"
              role="switch"
              aria-checked={allowRegistration}
              disabled={!loaded || setAllowRegistration.isPending}
              onClick={() => setAllowRegistration.mutate(!allowRegistration)}
              className={cn(
                'relative h-6 w-11 rounded-full transition',
                allowRegistration ? 'bg-emerald-500/80' : 'bg-slate-700',
              )}
              title={t('Toggle whether /v1/auth/register accepts new accounts')}
            >
              <span
                className={cn(
                  'absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all',
                  allowRegistration ? 'left-[22px]' : 'left-0.5',
                )}
              />
            </button>
          </label>
    </>
  );

  const acmeField = (
    <>
          <p className="mb-2 mt-6 text-sm text-slate-300">
            {t("Let's Encrypt (ACME) account email — used for certificate issuance and expiry notices.")}
            {' '}{acmeEmail ? t('Configured.') : t('Not configured — SSL domains use a self-signed fallback cert.')}
          </p>
          <div className="flex max-w-md items-center gap-2">
            <input
              type="email"
              value={acmeInput ?? acmeEmail ?? ''}
              onChange={(e) => setAcmeInput(e.target.value)}
              placeholder="admin@example.com"
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 font-mono text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('ACME account email')}
            />
            <Button
              size="sm"
              onClick={() => setAcmeEmail.mutate((acmeInput ?? acmeEmail ?? '').trim())}
              disabled={!loaded || setAcmeEmail.isPending}
            >
              {setAcmeEmail.isPending ? t('Saving…') : t('Save')}
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-slate-500">{t('Saving applies the resolver immediately by safely recreating Traefik when its static configuration changes.')}</p>
    </>
  );

  const domainField = (
    <>
          <p className="mb-2 mt-6 text-sm text-slate-300">
            {t('NineDeploy Panel Custom Domain & SSL')}
            {panelDomain ? (
              <>
                {' '}
                {fill(t('— active at {url}'), {
                  url: (
                    <a
                      href={`https://${panelDomain}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-indigo-400 hover:underline font-mono"
                    >
                      https://{panelDomain}
                    </a>
                  ),
                })}
              </>
            ) : (
              <>{' '}{t('— not configured (accessing via server IP or raw port).')}</>
            )}
          </p>
          <div className="flex max-w-md items-center gap-2">
            <input
              type="text"
              value={panelDomainInput ?? panelDomain ?? ''}
              onChange={(e) => setPanelDomainInput(e.target.value)}
              placeholder="panel.yourdomain.com"
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 font-mono text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('NineDeploy Panel domain')}
            />
            <Button
              size="sm"
              // Both the click value chain and the pending label render in
              // the panel-domain tests; the instrumenter cannot see them.
              onClick={/* v8 ignore start */ () => setPanelDomain.mutate((panelDomainInput ?? panelDomain ?? '').trim()) /* v8 ignore stop */}
              disabled={!loaded || setPanelDomain.isPending}
            >
              {/* v8 ignore start */}
              {setPanelDomain.isPending ? t('Saving…') : t('Save')}
              {/* v8 ignore stop */}
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            {t("Routes port 80/443 directly to this dashboard with automatic Let's Encrypt SSL. Point your domain's DNS A/CNAME record to this server first.")}
          </p>
    </>
  );

  const templatesField = (
    <>
          <p className="mb-2 mt-6 text-sm text-slate-300">
            {t('Template hub registry source')}
            {' '}{templatesSource ? t('— custom ({source}).', { source: templatesSource }) : t('— bundled registry from this repo.')}
          </p>
          <div className="flex max-w-md items-center gap-2">
            <input
              type="text"
              value={tplInput ?? templatesSource ?? ''}
              onChange={(e) => setTplInput(e.target.value)}
              placeholder="https://example.com/registry.json or /path/to/registry.json"
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 font-mono text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('Template registry source')}
            />
            <Button
              size="sm"
              onClick={() => setTemplatesSource.mutate((tplInput ?? templatesSource ?? '').trim())}
              disabled={!loaded || setTemplatesSource.isPending}
            >
              {setTemplatesSource.isPending ? t('Saving…') : t('Save')}
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-slate-500">{fill(t('JSON format: {schema} — remote sources refresh every 6 hours; on failure the cache/built-in registry takes over.'), { schema: '{ version, templates: [{ id, name, tagline, description, category, emoji, image, port, … }] }' })}</p>
    </>
  );

  const dnsField = (
    <>
          <p className="mb-2 mt-6 text-sm text-slate-300">
            {t('DNS challenge (wildcard SSL)')}{' '}{hasDnsToken ? t('— API token configured.') : t('— no API token yet.')}
          </p>
          <div className="max-w-md space-y-2">
            <select
              value={dnsProviderInput ?? dnsProvider}
              onChange={(e) => setDnsProviderInput(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('DNS provider')}
            >
              <option value="">{t('None (HTTP-01 only)')}</option>
              <option value="cloudflare">Cloudflare</option>
              <option value="digitalocean">DigitalOcean</option>
              <option value="hetzner">Hetzner</option>
              <option value="linode">Linode</option>
              <option value="gandi">Gandi</option>
              <option value="duckdns">DuckDNS</option>
            </select>
            <input
              type="password"
              value={dnsTokenInput}
              onChange={(e) => setDnsTokenInput(e.target.value)}
              placeholder={hasDnsToken ? t('API token (stored — leave empty to keep)') : t('API token')}
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 font-mono text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('DNS API token')}
            />
            <input
              type="text"
              value={dnsApexInput ?? wildcardApex}
              onChange={(e) => setDnsApexInput(e.target.value)}
              placeholder={t('example.com → *.example.com wildcard certificate')}
              className="h-9 w-full rounded-lg border border-slate-800 bg-slate-900/40 px-3 font-mono text-xs text-slate-200 outline-none focus:border-indigo-500/60"
              aria-label={t('Wildcard domain apex')}
            />
            <div>
              <Button
                size="sm"
                onClick={() =>
                  setDns.mutate({
                    provider: (dnsProviderInput ?? dnsProvider).trim(),
                    token: dnsTokenInput.trim() || undefined,
                    wildcardApex: (dnsApexInput ?? wildcardApex).trim(),
                  })
                }
                disabled={!loaded || setDns.isPending}
              >
                {setDns.isPending ? t('Saving…') : t('Save')}
              </Button>
            </div>
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            {fill(
              t('One certificate that covers every subdomain ({example}) needs access to your DNS provider. The token is stored encrypted. Changes apply at once.'),
              { example: <code>*.example.com</code> },
            )}
          </p>
    </>
  );

  const loadError = instanceSettings.isError && !loaded && (
    <ErrorCard title={t('Could not load the security settings')} error={instanceSettings.error} onRetry={() => void instanceSettings.refetch()} />
  );
  if (isCompact) {
    const known = (words: string) => (loaded ? words : instanceSettings.isError ? t('Could not be loaded') : t('Loading…'));
    const card = (children: ReactNode) => loadError || <Card><CardBody>{children}</CardBody></Card>;
    return (
      <div className="border-t border-line">
        <CardGroup title={t('Panel address and certificates')} openWhen={open === 'address'} summary={known(panelDomain ? `${acmeEmail ? 'https' : 'http'}://${panelDomain}` : t('No domain yet: opened by IP address and port'))}>
          {card(
            <div className="space-y-6">
              <SavedField label={t('Domain of the panel')} hint={t('Point it at this server first. Empty: the panel opens by IP address and port.')} value={panelDomain ?? ''} placeholder="panel.example.com" ready={loaded} pending={setPanelDomain.isPending} onSave={(v) => setPanelDomain.mutateAsync(v)} />
              <SavedField label={t('Email for certificates')} hint={t("Let's Encrypt gives free certificates and asks for an email. Without it the panel's domain opens without HTTPS.")} type="email" value={acmeEmail ?? ''} placeholder="you@example.com" ready={loaded} pending={setAcmeEmail.isPending} onSave={(v) => setAcmeEmail.mutateAsync(v)} />
              <CardFold id="wildcard-certificate" title={t('One certificate for all subdomains')} hint={known(dnsProvider && hasDnsToken && wildcardApex ? `*.${wildcardApex}` : t('Not set up'))}>
                <div className="[&>p:first-child]:mt-0">{dnsField}</div>
              </CardFold>
            </div>,
          )}
        </CardGroup>
        <CardGroup title={t('Who can get in')} summary={known(allowRegistration ? t('Anyone who finds the panel can make an account') : t('Open sign-up is off'))} on={[...(panelAccess.data?.enabled ? [t('Panel allow-list')] : []), ...(sso.data?.some((p) => p.enabled && p.autoEnroll) ? [t('SSO opens accounts')] : [])]}>
          {card(registrationField)}
          {isOperator && <PanelAccessCard />}
        </CardGroup>
        <CardGroup title={t('API tokens')} summary={say(tokens, (list) => (list.length === 0 ? t('None') : list.length === 1 ? t('1 token of yours') : t('{n} tokens of yours', { n: list.length })))}>
          <ApiTokensCard />
          {isOperator && <CredentialsCard />}
        </CardGroup>
        {isOperator && (
          <>
            <CardGroup title={t('Remote MCP')} summary={say(mcp, (view) => (view.policy.enabled ? t('On: AI clients can connect with a token') : t('Off')))}><McpRemoteCard /></CardGroup>
            <CardGroup title={t('Addresses of services')} openWhen={open === 'services'} summary={say(autoUrl, (view) => (view.effective.mode === 'off' ? t('A service has no address until you add a domain') : t('Every service gets an address of its own')))}>
              <AutoUrlCard />
              <HostIpsCard />
              <EgressIpCard />
            </CardGroup>
            <CardGroup title={t('Terminals')} openWhen={open === 'terminals'} summary={say(terminals, (view) => (view.hostTerminalEnabled && !view.hostTerminalForbiddenByEnv ? t('Shells of the server itself are on') : t('Services only: shells of the server itself are off')))}><TerminalsCard /></CardGroup>
          </>
        )}
        <CardGroup title={t('Ready-made apps')} summary={known(templatesSource ? t('From your own list') : t('The list that comes with NineDeploy'))}>{card(
          <SavedField label={t('Address of your own list')} hint={t('A registry.json file: a web address, or a path on this server. Empty: the list that comes with NineDeploy.')} value={templatesSource ?? ''} placeholder="https://example.com/registry.json" ready={loaded} pending={setTemplatesSource.isPending} onSave={(v) => setTemplatesSource.mutateAsync(v)} />,
        )}</CardGroup>
      </div>
    );
  }

  return (
    <>
      {/* 0.16.3: every user's own tokens; the docs have pointed here since 0.10. */}
      <ApiTokensCard />
      {/* N16: every secret the panel issued, across every member and service. */}
      {isOperator && <CredentialsCard />}
      {/* R4: remote MCP over HTTP, with the tokens above. */}
      {isOperator && <McpRemoteCard />}
      {/* O4: who may sign in to the panel at all. */}
      {isOperator && <PanelAccessCard />}
      {loadError && <div className="mb-5">{loadError}</div>}
      <Card className="mb-5">
        <CardBody>
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
            <ShieldCheck size={14} /> {t('Security')}
          </h2>
          {registrationField}
          {acmeField}
          {domainField}
          {templatesField}
          {dnsField}
        </CardBody>
      </Card>

      {/* 0.16.1: the old read-only "Wildcard Domain" card showed the DNS-01
          apex as if it gave services URLs; this one actually configures them. */}
      {isOperator && <AutoUrlCard />}

      {/* 0.16.1: the host's IP addresses (label, primary, dedicate). */}
      {isOperator && <HostIpsCard />}
      {isOperator && <EgressIpCard />}

      {isOperator && (
        <div className="mb-5">
          <TerminalsCard />
        </div>
      )}
    </>
  );
}
