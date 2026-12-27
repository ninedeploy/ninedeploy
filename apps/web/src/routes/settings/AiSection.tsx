import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ANTHROPIC_DEFAULT_BASE_URL, ANTHROPIC_DEFAULT_MODEL, type AiProvider } from '@ninedeploy/schemas';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { useToast } from '../../components/Toast.js';
import { usePanelLayout } from '../../lib/layout.js';
import { Button, Card, CardBody, ErrorCard, Field, Input, Skeleton } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

/**
 * AI (BYO-key): one provider + model + API key for the whole instance —
 * an OpenAI-compatible endpoint or (0.16.15) Claude through the Anthropic
 * API. Operator-only to change — the key is sent once and sealed
 * server-side; this form never receives it back.
 */
const OPENAI_DEFAULTS = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
export function AiSection() {
  const { user } = useAuth();
  const isOperator = user?.isOperator === true;
  const { toast } = useToast();
  const t = useT();
  const { isCompact } = usePanelLayout();
  const qc = useQueryClient();

  const [provider, setProvider] = useState<AiProvider>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [investigate, setInvestigate] = useState(false);

  const config = useQuery({
    queryKey: ['ai-config'],
    queryFn: () => api.ai.getConfig(),
  });

  // 0.16.15: a panel that reports `provider` knows Claude; an older one only
  // speaks OpenAI-compatible, so the selector stays hidden there.
  const knowsProviders = config.data?.provider !== undefined;
  const anthropic = provider === 'anthropic';

  useEffect(() => {
    if (config.data) {
      const stored = config.data.provider ?? 'openai';
      setProvider(stored);
      const defaults = stored === 'anthropic' ? { baseUrl: '', model: ANTHROPIC_DEFAULT_MODEL } : OPENAI_DEFAULTS;
      setBaseUrl(stored === 'anthropic' && config.data.baseUrl === ANTHROPIC_DEFAULT_BASE_URL ? '' : (config.data.baseUrl ?? defaults.baseUrl));
      setModel(config.data.model ?? defaults.model);
      setInvestigate(config.data.alertInvestigation === true);
    }
  }, [config.data]);

  // Switching provider swaps in that provider's defaults, so a Claude model
  // name is never sent to an OpenAI endpoint by accident.
  const chooseProvider = (next: AiProvider) => {
    setProvider(next);
    setBaseUrl(next === 'anthropic' ? '' : OPENAI_DEFAULTS.baseUrl);
    setModel(next === 'anthropic' ? ANTHROPIC_DEFAULT_MODEL : OPENAI_DEFAULTS.model);
  };

  const save = useMutation({
    mutationFn: () => {
      const payload: { provider?: AiProvider; baseUrl?: string; model: string; apiKey?: string; alertInvestigation?: boolean } = { model: model.trim() };
      if (knowsProviders) payload.provider = provider;
      // A panel that does not report the switch would refuse the field.
      if (config.data?.alertInvestigation !== undefined) payload.alertInvestigation = investigate;
      if (baseUrl.trim()) payload.baseUrl = baseUrl.trim();
      if (apiKey.trim()) payload.apiKey = apiKey.trim();
      return api.ai.updateConfig(payload as Parameters<typeof api.ai.updateConfig>[0]);
    },
    onSuccess: () => {
      setApiKey('');
      // r342: the "configured" banner here and the deploy page's Diagnose
      // card both read ['ai-config'] — without this they stayed stale.
      qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast(t('AI diagnosis settings saved'), 'info');
    },
    onError: (err: unknown) => toast(err instanceof Error ? err.message : t('Failed to save'), 'error'),
  });

  // A failed load is not "Not configured", and a Save over it would replace the stored provider.
  if (config.isError && !config.data) return <ErrorCard title={t('Could not load the AI settings')} error={config.error} onRetry={() => void config.refetch()} />;

  return (
    <div className="space-y-4">
      <div>
        {/* Compact: the page title already says it. */}
        {!isCompact && (
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-200">
            <Bot size={16} className="text-indigo-400" /> {t('AI assistant')}
          </h2>
        )}
        <p className="mt-1 text-xs text-slate-500">
          {t('With a key of your own, Claude or another AI explains why a build failed and reads the logs of a running service. The end of the log is sent to that provider, with known secrets removed, so pick one you trust. The key pays for it, so only operators and members of a workspace an operator owns can use it.')}
        </p>
      </div>

      <Card>
        <CardBody className="space-y-4">
          {config.isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            <>
              <div
                className={
                  config.data?.configured
                    ? 'rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300'
                    : 'rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-300'
                }
              >
                {config.data?.configured
                  ? t('Configured — {model} via {url}', { model: config.data.model ?? '', url: config.data.baseUrl ?? '' })
                  : t('Not configured — failed deploys offer no diagnosis button yet.')}
                {config.data?.hasApiKey && ` ${t('An API key is stored.')}`}
              </div>
              {knowsProviders && (
                <Field label={t('Provider')} hint={t('Claude through the Anthropic API, or any OpenAI-compatible endpoint.')}>
                  <select
                    value={provider}
                    onChange={(e) => chooseProvider(e.target.value as AiProvider)}
                    aria-label={t('Provider')}
                    disabled={!isOperator}
                    className="h-9 w-full rounded-lg bg-black/30 px-2 text-sm text-slate-100 ring-1 ring-inset ring-white/10"
                  >
                    <option value="anthropic">Claude (Anthropic)</option>
                    <option value="openai">{t('OpenAI-compatible')}</option>
                  </select>
                </Field>
              )}
              <Field
                label={t('Base URL')}
                hint={
                  anthropic
                    ? t('Optional — leave empty for {url}, or name a gateway that speaks the Messages API.', { url: ANTHROPIC_DEFAULT_BASE_URL })
                    : t('OpenAI-compatible chat-completions endpoint (local Ollama/LM Studio works too).')
                }
              >
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={anthropic ? ANTHROPIC_DEFAULT_BASE_URL : OPENAI_DEFAULTS.baseUrl}
                  aria-label={t('Base URL')}
                  disabled={!isOperator}
                />
              </Field>
              <Field
                label={t('Model')}
                hint={anthropic ? t('e.g. {model}, claude-opus-5-5 or claude-haiku-5-5.', { model: ANTHROPIC_DEFAULT_MODEL }) : t('As the provider expects it, e.g. gpt-4o-mini or llama3.1.')}
              >
                <Input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={anthropic ? ANTHROPIC_DEFAULT_MODEL : OPENAI_DEFAULTS.model}
                  aria-label={t('Model')}
                  disabled={!isOperator}
                />
              </Field>
              <Field
                label={t('API key')}
                hint={
                  config.data?.hasApiKey
                    ? t('A key is stored. Leave empty to keep it — type to replace.')
                    : t('Stored encrypted at rest; never returned by the API.')
                }
              >
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={config.data?.hasApiKey ? t('•••••••• (stored)') : anthropic ? 'sk-ant-…' : 'sk-…'}
                  aria-label={t('API key')}
                  disabled={!isOperator}
                  autoComplete="off"
                />
              </Field>
              {config.data?.alertInvestigation !== undefined && (
                <label className="flex items-start gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={investigate}
                    onChange={(e) => setInvestigate(e.target.checked)}
                    disabled={!isOperator}
                    aria-label={t('Investigate firing alerts')}
                    className="mt-0.5"
                  />
                  <span>
                    {t('Investigate firing alerts')}
                    <span className="block text-slate-500">
                      {t("When a service's alert rule fires, send its newest runtime logs to the provider and show the answer under the rule in Monitoring. At most 12 an hour; never for a protected lane; the answer is not put into notifications.")}
                    </span>
                  </span>
                </label>
              )}
              {isOperator ? (
                <div className="flex items-center gap-2">
                  <Button onClick={() => save.mutate()} disabled={save.isPending || (!anthropic && !baseUrl.trim()) || !model.trim()}>
                    {save.isPending ? t('Saving…') : t('Save AI settings')}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-slate-500">{t('Only the instance operator can change these settings.')}</p>
              )}
            </>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
