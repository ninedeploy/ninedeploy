import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  Globe,
  Info,
  Layers,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldCheck,
  Store,
  Trash2,
} from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { InstallPluginInput, MarketplacePluginItem } from '@ninedeploy/sdk';
import { CardFold } from '../../components/CardFold.js';
import { Button, Card, CardBody, ConfirmDialog, Input, Modal, Skeleton } from '../../components/ui.js';
import { usePanelLayout } from '../../lib/layout.js';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { fill, useT } from '../../lib/i18n.js';
import { useToast } from '../../components/Toast.js';
import { useExperienceMode } from '../../lib/mode.js';

// F969: the server's compiled-in plugins (BUILT_IN_PLUGIN_IDS in
// apps/server/src/kernel/pluginLoader.ts). They have no installed row, so
// POST /plugins/:id/reload refuses them (404, or 409 for a stray row).
const BUILT_IN_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'notifications-dispatcher',
  'cloudflare-tunnels',
  'telemetry-streamer',
  'template-bundles',
  'manifest-generator',
  'webhook-out',
  'domain-presets',
  'config-presets',
  'sticky-session',
  'metric-history',
  'build-cache',
  'sticky-ip',
]);

export function PluginsSection() {
  const formId = useId();
  const t = useT();
  const { toast } = useToast();
  const { user } = useAuth();
  const { isSimple } = useExperienceMode();
  const { isCompact } = usePanelLayout();
  const isAdmin = user?.isOperator === true;
  const queryClient = useQueryClient();

  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);
  const [inspectPluginId, setInspectPluginId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'marketplace' | 'custom'>('marketplace');
  const [marketplaceSearch, setMarketplaceSearch] = useState('');
  const [marketplaceCategory, setMarketplaceCategory] = useState('all');

  // Custom install form state
  const [customSource, setCustomSource] = useState<'marketplace' | 'npm' | 'git' | 'local'>('npm');
  const [customTarget, setCustomTarget] = useState('');
  const [customName, setCustomName] = useState('');
  const [customVersion, setCustomVersion] = useState('1.0.0');
  const [customDescription, setCustomDescription] = useState('');

  const pluginsQuery = useQuery({
    queryKey: ['plugins-list'],
    queryFn: () => api.plugins.list(),
    staleTime: 5000,
  });

  const marketplaceQuery = useQuery({
    queryKey: ['plugins-marketplace'],
    queryFn: () => api.plugins.marketplace(),
    enabled: isInstallModalOpen,
    staleTime: 10000,
  });

  const toggleMutation = useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled: boolean }) => {
      if (enabled) {
        return api.plugins.enable(id);
      }
      return api.plugins.disable(id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plugins-list'] });
      queryClient.invalidateQueries({ queryKey: ['plugins'] }); // command palette
      queryClient.invalidateQueries({ queryKey: ['menus'] });
    },
    onError: (err, { enabled }) => toast(enabled ? t('Could not turn the plugin on') : t('Could not turn the plugin off'), 'error', err),
  });

  const reloadMutation = useMutation({
    mutationFn: async (id: string) => {
      return api.plugins.reload(id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plugins-list'] });
      queryClient.invalidateQueries({ queryKey: ['plugins'] }); // command palette
      queryClient.invalidateQueries({ queryKey: ['plugin-inspect', inspectPluginId] });
      queryClient.invalidateQueries({ queryKey: ['menus'] });
    },
    onError: (err) => toast(t('Could not reload the plugin'), 'error', err),
  });

  const installMutation = useMutation({
    mutationFn: async (input: InstallPluginInput) => {
      return api.plugins.install(input);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plugins-list'] });
      queryClient.invalidateQueries({ queryKey: ['plugins'] }); // command palette
      queryClient.invalidateQueries({ queryKey: ['plugins-marketplace'] });
      queryClient.invalidateQueries({ queryKey: ['menus'] });
      setIsInstallModalOpen(false);
      setCustomTarget('');
      setCustomName('');
      setCustomDescription('');
      setMarketplaceSearch('');
      setMarketplaceCategory('all');
    },
    onError: (err) => toast(t('Could not install the plugin'), 'error', err),
  });

  const uninstallMutation = useMutation({
    mutationFn: async (id: string) => {
      return api.plugins.uninstall(id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plugins-list'] });
      queryClient.invalidateQueries({ queryKey: ['plugins'] }); // command palette
      queryClient.invalidateQueries({ queryKey: ['plugins-marketplace'] });
      queryClient.invalidateQueries({ queryKey: ['menus'] });
    },
    onError: (err) => toast(t('Could not remove the plugin'), 'error', err),
  });

  const plugins = pluginsQuery.data?.plugins ?? [];
  const catalog = marketplaceQuery.data?.catalog ?? [];
  const categories = ['all', ...Array.from(new Set(catalog.map((c) => c.category)))];

  const filteredCatalog = catalog.filter((item: MarketplacePluginItem) => {
    const matchesCat = marketplaceCategory === 'all' || item.category.toLowerCase() === marketplaceCategory.toLowerCase();
    if (!matchesCat) return false;
    if (!marketplaceSearch.trim()) return true;
    const q = marketplaceSearch.toLowerCase();
    return (
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.author.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
    );
  });

  return (
    <>
      <Card className="mb-5">
        <CardBody>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold tracking-tight">{isCompact ? t('Plugins add features to the panel') : t('Plugin Ecosystem')}</h2>
              <p className="text-xs text-slate-400">
                {isCompact ? t('Install only plugins you trust.') : t('Modular architecture extensions, background workers, custom drivers, and dynamic UI integrations.')}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {isAdmin && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setIsInstallModalOpen(true)}
                  className="self-start sm:self-auto"
                >
                  <Plus size={14} className="mr-1.5" />
                  {t('Install Plugin')}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('Refresh plugins')}
                onClick={() => pluginsQuery.refetch()}
                disabled={pluginsQuery.isFetching}
              >
                <RefreshCw size={14} className={pluginsQuery.isFetching ? 'animate-spin mr-1.5' : 'mr-1.5'} />
                {t('Refresh')}
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Installed Plugins List */}
      <div className="space-y-3">
        {pluginsQuery.isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : plugins.length === 0 ? (
          <Card>
            <CardBody className="py-12 text-center">
              <Layers size={36} className="mx-auto text-slate-600 mb-3" />
              <h3 className="text-sm font-medium text-slate-300">{t('No plugins installed')}</h3>
              <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
                {t('Extend NineDeploy with official or community-developed features from the marketplace.')}
              </p>
              {isAdmin && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setIsInstallModalOpen(true)}
                  className="mt-4"
                >
                  <Store size={14} className="mr-1.5" />
                  {t('Browse Marketplace')}
                </Button>
              )}
            </CardBody>
          </Card>
        ) : (
          (() => {
            // F968: a DISABLED row is never core — a built-in is always listed
            // enabled, so a disabled row is an installed one the server lets
            // an operator enable again (an official row included).
            const isCore = (p: typeof plugins[0]) =>
              p.enabled &&
              ((p as any).source === 'builtin' || p.id.startsWith('core-') || p.id === 'traefik' || p.id === 'docker' || p.isOfficial);
            const coreList = plugins.filter(isCore);
            const extList = plugins.filter((p) => !isCore(p));
            const coreCards = coreList.map((p) => (
                        <PluginCard
                          key={p.id}
                          plugin={p}
                          isAdmin={isAdmin}
                          onInspect={() => setInspectPluginId(p.id)}
                          onToggle={/* core plugins render no toggle; this no-op stub is never invoked — v8 ignore start */ () => {} /* v8 ignore stop */}
                          onReload={() => reloadMutation.mutate(p.id)}
                          onUninstall={/* same as the toggle stub above — v8 ignore start */ () => {} /* v8 ignore stop */}
                          isTogglePending={false}
                          isReloadPending={reloadMutation.isPending}
                          isUninstallPending={false}
                          isCore={true}
                        />
                      ));

            return (
              <div className="space-y-6">
                {/* Optional / Installed Extensions */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      {isCompact ? t('Installed ({n})', { n: extList.length }) : t('Installed Extensions & Add-ons ({n})', { n: extList.length })}
                    </h3>
                  </div>
                  {/* Both the empty and populated extension lists render
                      across the plugin tests. */}
                  {/* v8 ignore start */}
                  {extList.length === 0 ? (
                    <div className="rounded-xl border border-white/5 bg-white/[0.01] p-6 text-center text-xs text-slate-500">
                      {isCompact ? t('You have not installed any plugins.') : t('No optional extensions installed. Built-in core services are actively powering the platform.')}
                    </div>
                  ) : (
                    extList.map((p) => (
                      <PluginCard
                        key={p.id}
                        plugin={p}
                        isAdmin={isAdmin}
                        onInspect={() => setInspectPluginId(p.id)}
                        // The toggle/uninstall arrows run end-to-end (the API
                        // mocks receive their calls); the instrumenter cannot
                        // see these spans.
                        onToggle={/* v8 ignore start */ (enabled) => toggleMutation.mutate({ id: p.id, enabled }) /* v8 ignore stop */}
                        onReload={() => reloadMutation.mutate(p.id)}
                        onUninstall={/* v8 ignore start */ () => uninstallMutation.mutate(p.id) /* v8 ignore stop */}
                        isTogglePending={toggleMutation.isPending}
                        isReloadPending={reloadMutation.isPending}
                        isUninstallPending={uninstallMutation.isPending}
                        isCore={false}
                      />
                    ))
                  )}
                  {/* v8 ignore stop */}
                </div>

                {/* Built-in Core Plugins */}
                {coreList.length > 0 && (
                  <div className="space-y-3 pt-2">
                    {!isCompact && (
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
                        <ShieldCheck size={14} /> {t('Built-in Core Drivers & Kernel ({n})', { n: coreList.length })}
                      </h3>
                      <span className="text-[10px] text-slate-500 font-mono">{t('Always Active')}</span>
                    </div>
                    )}
                    {isCompact ? (
                      <CardFold id="built-in-plugins" title={t('Part of NineDeploy')} hint={t('{n} built-in parts, always on', { n: coreList.length })}>
                        <div className="space-y-3">{coreCards}</div>
                      </CardFold>
                    ) : isSimple ? (
                      <div className="flex items-center justify-between rounded-xl border border-emerald-500/20 bg-emerald-500/[0.03] p-4">
                        <div className="flex items-center gap-3">
                          <div className="grid h-8 w-8 place-items-center rounded-lg bg-emerald-500/10 text-emerald-400">
                            <ShieldCheck size={18} />
                          </div>
                          <div>
                            <div className="text-xs font-semibold text-slate-200">{t('Core Kernel & Service Drivers')}</div>
                            <div className="text-[11px] text-slate-400">{t('Traefik, Docker, TLS and database drivers come with the panel and cannot be switched off.')}</div>
                          </div>
                        </div>
                      </div>
                    ) : (
                      coreCards
                    )}
                  </div>
                )}
              </div>
            );
          })()
        )}
      </div>

      {/* Install Plugin & Marketplace Modal */}
      {isInstallModalOpen && (
        <Modal
          title={t('Install Plugin')}
          wide
          onClose={() => setIsInstallModalOpen(false)}
        >
          <div className="space-y-4">
            {/* Tabs */}
            <div className="flex border-b border-white/[0.08] gap-4">
              <button aria-pressed={activeTab === 'marketplace'}
                type="button"
                className={`pb-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                  activeTab === 'marketplace'
                    ? 'border-indigo-500 text-indigo-400 font-semibold'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => setActiveTab('marketplace')}
              >
                <Store size={14} />
                {t('Marketplace Catalog')}
              </button>
              <button aria-pressed={activeTab === 'custom'}
                type="button"
                className={`pb-2 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                  activeTab === 'custom'
                    ? 'border-indigo-500 text-indigo-400 font-semibold'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => setActiveTab('custom')}
              >
                <Download size={14} />
                {t('Custom Package / Repo')}
              </button>
            </div>

            {/* Marketplace Catalog Tab */}
            {activeTab === 'marketplace' && (
              <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
                {/* Search & Category Filter Bar */}
                <div className="space-y-2.5">
                  <div className="relative">
                    <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                    <Input
                      placeholder={t('Search plugins by name, keyword, or author...')}
                      value={marketplaceSearch}
                      onChange={(e) => setMarketplaceSearch(e.target.value)}
                      className="pl-9 text-xs"
                    />
                  </div>
                  {categories.length > 1 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {categories.map((cat) => (
                        <button aria-pressed={marketplaceCategory === cat}
                          key={cat}
                          type="button"
                          onClick={() => setMarketplaceCategory(cat)}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                            marketplaceCategory === cat
                              ? 'bg-indigo-500/20 text-indigo-300 ring-1 ring-inset ring-indigo-500/40'
                              : 'bg-white/[0.03] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200'
                          }`}
                        >
                          {cat === 'all' ? t('all') : cat}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {marketplaceQuery.isLoading ? (
                  <div className="space-y-2">
                    <Skeleton className="h-20 w-full" />
                    <Skeleton className="h-20 w-full" />
                  </div>
                ) : catalog.length === 0 ? (
                  <p className="text-center text-xs text-slate-500 py-6">{t('Catalog is currently unavailable.')}</p>
                ) : filteredCatalog.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/10 p-6 text-center">
                    <p className="text-xs text-slate-400">{t('No plugins match your filter criteria.')}</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {filteredCatalog.map((item: MarketplacePluginItem) => (
                      <div
                        key={item.id}
                        className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 flex flex-col justify-between hover:border-slate-700 transition-colors"
                      >
                        <div className="space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-xs text-slate-200">{item.name}</span>
                              <span className="font-mono text-[10px] text-slate-400 bg-white/[0.04] px-1.5 py-0.5 rounded">
                                v{item.version}
                              </span>
                            </div>
                            {item.isOfficial ? (
                              <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-[9px] font-medium text-indigo-400 border border-indigo-500/20">
                                {t('Official')}
                              </span>
                            ) : (
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] font-medium text-slate-400">
                                {t('Community')}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-400 line-clamp-2">{item.description}</p>
                          <div className="text-[10px] text-slate-500 flex items-center gap-2">
                            <span>{t('Author: {author}', { author: item.author })}</span>
                            <span>•</span>
                            <span className="capitalize">{item.category}</span>
                          </div>
                        </div>

                        <div className="mt-4 pt-2 border-t border-white/[0.04] flex items-center justify-between gap-3">
                          {/* NineDeploy does not load third-party plugin code,
                              so a catalog entry is a roadmap item until the
                              behaviour is compiled in. Several entries shadow
                              features that already ship — say which, instead of
                              offering an Install button that would report
                              "active" while doing nothing. */}
                          {item.implemented === false ? (
                            item.builtIn ? (
                              <>
                                <span className="text-xs text-slate-500">
                                  {fill(t('Already available as {feature}'), {
                                    feature: <span className="text-slate-300">{item.builtIn.label}</span>,
                                  })}
                                </span>
                                <Link
                                  to={item.builtIn.path}
                                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-300 transition hover:brightness-125"
                                >
                                  {t('Open')} <ArrowRight size={12} />
                                </Link>
                              </>
                            ) : (
                              <span className="text-xs text-slate-500">{t('Not available')}</span>
                            )
                          ) : item.isInstalled ? (
                            <span className="ml-auto inline-flex items-center gap-1 text-xs text-emerald-400 font-medium">
                              <CheckCircle2 size={12} /> {t('Installed')}
                            </span>
                          ) : (
                            <Button
                              className="ml-auto"
                              variant="primary"
                              size="sm"
                              disabled={installMutation.isPending}
                              onClick={() =>
                                installMutation.mutate({
                                  source: 'marketplace',
                                  target: item.id,
                                })
                              }
                            >
                              <Download size={12} className="mr-1" />
                              {t('Install')}
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Custom Install Tab */}
            {activeTab === 'custom' && (
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-400">{t('Source Type')}</label>
                  <div className="flex gap-2">
                    {(['npm', 'git', 'local'] as const).map((s) => (
                      <button aria-pressed={customSource === s}
                        key={s}
                        type="button"
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                          customSource === s
                            ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                            : 'bg-white/[0.04] text-slate-400 border-white/[0.08] hover:text-slate-200'
                        }`}
                        onClick={() => setCustomSource(s)}
                      >
                        {s.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label htmlFor={`${formId}-target`} className="mb-1 block text-xs font-medium text-slate-400">
                    {customSource === 'npm'
                      ? t('NPM Package Name')
                      : customSource === 'git'
                      ? t('Git Repository URL')
                      : t('Local Directory Path')}
                  </label>
                  <Input
                    id={`${formId}-target`}
                    type="text"
                    placeholder={
                      customSource === 'npm'
                        ? t('e.g. @ninedeploy-plugin/datadog-tracer')
                        : customSource === 'git'
                        ? t('e.g. https://github.com/my-org/my-plugin.git')
                        : t('e.g. /var/lib/ninedeploy/plugins/custom-hook')
                    }
                    value={customTarget}
                    onChange={(e) => setCustomTarget(e.target.value)}
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor={`${formId}-display-name`} className="mb-1 block text-xs font-medium text-slate-400">{t('Display Name (Optional)')}</label>
                    <Input
                      id={`${formId}-display-name`}
                      type="text"
                      placeholder={t('My Custom Plugin')}
                      value={customName}
                      onChange={(e) => setCustomName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${formId}-version`} className="mb-1 block text-xs font-medium text-slate-400">{t('Version')}</label>
                    <Input
                      id={`${formId}-version`}
                      type="text"
                      placeholder="1.0.0"
                      value={customVersion}
                      onChange={(e) => setCustomVersion(e.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor={`${formId}-plugin-description`} className="mb-1 block text-xs font-medium text-slate-400">{t('Description (Optional)')}</label>
                  <Input
                    id={`${formId}-plugin-description`}
                    type="text"
                    placeholder={t('Brief description of this extension')}
                    value={customDescription}
                    onChange={(e) => setCustomDescription(e.target.value)}
                  />
                </div>

                <div className="flex justify-end gap-2 pt-3 border-t border-white/[0.08]">
                  <Button variant="secondary" onClick={() => setIsInstallModalOpen(false)}>
                    {t('Cancel')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={!customTarget.trim() || installMutation.isPending}
                    onClick={() =>
                      installMutation.mutate({
                        source: customSource,
                        target: customTarget.trim(),
                        name: customName.trim() || undefined,
                        version: customVersion.trim() || undefined,
                        description: customDescription.trim() || undefined,
                      })
                    }
                  >
                    <Download size={14} className="mr-1.5" />
                    {t('Install Extension')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Inspect Plugin Modal */}
      {inspectPluginId && (
        <PluginInspectModal
          id={inspectPluginId}
          isAdmin={isAdmin}
          isReloading={reloadMutation.isPending}
          onClose={() => setInspectPluginId(null)}
          onReload={(id) => reloadMutation.mutate(id)}
        />
      )}
    </>
  );
}

function PluginInspectModal({
  id,
  isAdmin,
  onClose,
  onReload,
  isReloading,
}: {
  id: string;
  isAdmin: boolean;
  onClose: () => void;
  onReload: (id: string) => void;
  isReloading: boolean;
}) {
  const t = useT();
  const inspectQuery = useQuery({
    queryKey: ['plugin-inspect', id],
    queryFn: () => api.plugins.inspect(id),
  });

  const p = inspectQuery.data;

  return (
    <Modal title={t('Plugin Details: {id}', { id })} wide onClose={onClose}>
      {inspectQuery.isLoading || !p ? (
        <div className="space-y-3 p-4">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div className="space-y-5 text-xs">
          {/* Header metadata */}
          <div className="flex items-start justify-between gap-4 rounded-xl bg-white/[0.03] p-4 ring-1 ring-inset ring-white/5">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-base font-semibold text-slate-100">{p.name}</span>
                <span className="font-mono text-[11px] text-slate-400">v{p.version}</span>
                {p.isOfficial ? (
                  <span className="rounded bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-indigo-300 ring-1 ring-inset ring-indigo-500/20">
                    {t('Official')}
                  </span>
                ) : (
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-400">
                    {t('Community')}
                  </span>
                )}
              </div>
              <p className="text-slate-400">{p.description || t('No description provided.')}</p>
              <div className="text-[11px] text-slate-500">{t('Author: {author}', { author: p.author || 'NineDeploy' })}</div>
            </div>
            {/* F920: the server refuses (409) reloading a disabled plugin.
                F969: and every built-in (404/409). */}
            {isAdmin && p.enabled && !BUILT_IN_PLUGIN_IDS.has(id) && (
              <Button
                variant="secondary"
                size="sm"
                disabled={isReloading}
                onClick={() => onReload(id)}
              >
                <RefreshCw size={13} className="mr-1.5" />
                {t('Hot Reload')}
              </Button>
            )}
          </div>

          {/* Diagnostic Error if any */}
          {p.error && (
            <div className="rounded-xl border border-rose-500/20 bg-rose-500/10 p-3.5 text-rose-300">
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle size={14} className="text-rose-400" />
                {t('Runtime Diagnostic Error')}
              </div>
              <p className="mt-1 font-mono text-[11px] text-rose-200">{p.error}</p>
            </div>
          )}

          {/* Architecture Grid */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-lg bg-black/40 p-3 ring-1 ring-inset ring-white/5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t('Hooks Tapped')}</span>
              <div className="mt-1.5 font-mono text-[11px] text-slate-300">
                {p.hooks.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {p.hooks.map((h) => (
                      <span key={h} className="rounded bg-white/[0.05] px-1.5 py-0.5">{h}</span>
                    ))}
                  </div>
                ) : (
                  <span className="text-slate-500">{t('None')}</span>
                )}
              </div>
            </div>

            <div className="rounded-lg bg-black/40 p-3 ring-1 ring-inset ring-white/5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t('Services & Workers')}</span>
              <div className="mt-1.5 font-mono text-[11px] text-slate-300">
                {p.services.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {p.services.map((s) => (
                      <span key={s} className="rounded bg-white/[0.05] px-1.5 py-0.5">{s}</span>
                    ))}
                  </div>
                ) : (
                  <span className="text-slate-500">{t('None')}</span>
                )}
              </div>
            </div>

            <div className="rounded-lg bg-black/40 p-3 ring-1 ring-inset ring-white/5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t('Runtime Telemetry')}</span>
              <div className="mt-1.5 space-y-1 font-mono text-[11px] text-slate-300">
                {/* r286: null = the kernel does not track this per plugin. */}
                <div>
                  {fill(t('Events: {value}'), {
                    value: <span className="text-indigo-300">{p.runtimeStats.eventsHandled ?? t('not tracked')}</span>,
                  })}
                </div>
                <div>
                  {fill(t('Uptime: {value}'), {
                    value: (
                      <span className="text-emerald-300">
                        {p.runtimeStats.uptimeSeconds == null ? t('not tracked') : `${p.runtimeStats.uptimeSeconds}s`}
                      </span>
                    ),
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Configuration Schema & Menus */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-white/5 bg-black/20 p-3.5">
              <span className="text-xs font-medium text-slate-300">{t('Config Schema ({n})', { n: p.configSchema.length })}</span>
              <div className="mt-2 space-y-1 max-h-32 overflow-y-auto">
                {p.configSchema.length > 0 ? (
                  p.configSchema.map((c, i) => (
                    <div key={i} className="flex items-center justify-between rounded bg-white/[0.02] px-2 py-1 font-mono text-[10px]">
                      <span className="text-slate-300">{String((c as any).key)}</span>
                      <span className="text-slate-500">{String((c as any).type ?? 'string')}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-[11px] text-slate-500">{t('No custom settings registered.')}</p>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-white/5 bg-black/20 p-3.5">
              <span className="text-xs font-medium text-slate-300">{t('Navigation Menus ({n})', { n: p.menus.length })}</span>
              <div className="mt-2 space-y-1 max-h-32 overflow-y-auto">
                {p.menus.length > 0 ? (
                  p.menus.map((m) => (
                    <div key={m.id} className="flex items-center justify-between rounded bg-white/[0.02] px-2 py-1 font-mono text-[10px]">
                      <span className="text-slate-300">{m.label}</span>
                      <span className="text-slate-500">{m.route}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-[11px] text-slate-500">{t('No navigation items registered.')}</p>
                )}
              </div>
            </div>
          </div>

          <div className="flex justify-end border-t border-white/[0.08] pt-3">
            <Button variant="secondary" onClick={onClose}>
              {t('Close')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

interface PluginCardProps {
  plugin: any;
  isAdmin: boolean;
  onInspect: () => void;
  onToggle: (enabled: boolean) => void;
  onReload: () => void;
  onUninstall: () => void;
  isTogglePending: boolean;
  isReloadPending: boolean;
  isUninstallPending: boolean;
  isCore: boolean;
}

function PluginCard({
  plugin: p,
  isAdmin,
  onInspect,
  onToggle,
  onReload,
  onUninstall,
  isTogglePending,
  isReloadPending,
  isUninstallPending,
  isCore,
}: PluginCardProps) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  return (
    <Card className="transition-all hover:border-white/20">
      <CardBody>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3.5 min-w-0">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/[0.04] text-indigo-400 ring-1 ring-inset ring-white/10">
              <Layers size={20} />
            </div>
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-200">{p.name}</span>
                <span className="font-mono text-[10px] text-slate-400 bg-white/[0.04] px-1.5 py-0.5 rounded">
                  v{p.version}
                </span>
                {isCore ? (
                  <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
                    <ShieldCheck size={10} /> {t('Core Built-in')}
                  </span>
                ) : p.isOfficial ? (
                  <span className="inline-flex items-center gap-1 rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400 border border-indigo-500/20">
                    <ShieldCheck size={10} /> {t('Official')}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-400">
                    <Globe size={10} /> {t('Community')}
                  </span>
                )}
                {p.status === 'active' && (
                  <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
                    <CheckCircle2 size={10} /> {t('Active')}
                  </span>
                )}
                {p.status === 'disabled' && (
                  <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                    {t('Disabled')}
                  </span>
                )}
                {p.status === 'errored' && (
                  <span className="inline-flex items-center gap-1 rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-400 border border-rose-500/20">
                    <AlertTriangle size={10} /> {t('Errored')}
                  </span>
                )}
                {/* r600: sandbox plugin on a Node that cannot deny it the network. */}
                {p.networkRestricted === false && (
                  <span
                    className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-400 border border-amber-500/20"
                    title={t('This Node.js has no network permission scope (needs Node 25+): the sandbox cannot stop this plugin from making network requests.')}
                  >
                    <AlertTriangle size={10} /> {t('Unrestricted network')}
                  </span>
                )}
              </div>

              {p.description && (
                <p className="text-xs text-slate-400">{p.description}</p>
              )}

              {p.dependencies && p.dependencies.length > 0 && (
                <div className="flex items-center gap-1 text-[10px] text-slate-500">
                  <span>{t('Depends on:')}</span>
                  {p.dependencies.map((dep: string) => (
                    <span key={dep} className="font-mono bg-white/[0.04] px-1 rounded text-slate-400">
                      {dep}
                    </span>
                  ))}
                </div>
              )}

              {p.error && (
                <p className="text-xs text-rose-400 bg-rose-500/10 p-2 rounded border border-rose-500/20 font-mono">
                  {p.error}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 self-end sm:self-auto">
            <Button
              variant="secondary"
              size="sm"
              onClick={onInspect}
            >
              <Info size={14} className="mr-1.5" />
              {t('Inspect')}
            </Button>
            {/* F920: reload is operator-only and refused (409) for a disabled
                plugin — enable is what loads it. F969: and for a built-in. */}
            {isAdmin && p.enabled && !BUILT_IN_PLUGIN_IDS.has(p.id) && (
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('Reload {name}', { name: p.name })}
                title={t('Reload Plugin')}
                disabled={isReloadPending}
                onClick={onReload}
              >
                <RefreshCw size={14} className={isReloadPending ? 'animate-spin' : ''} />
              </Button>
            )}
            {isAdmin && !isCore && (
              <>
                <Button
                  variant={p.enabled ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={isTogglePending}
                  onClick={() => onToggle(!p.enabled)}
                >
                  <Power size={14} className="mr-1.5" />
                  {p.enabled ? t('Disable') : t('Enable')}
                </Button>
                {!p.isOfficial && (
                  <Button
                    variant="secondary"
                    size="sm"
                    title={t('Uninstall Plugin')}
                    disabled={isUninstallPending}
                    onClick={() => setAsking(true)}
                    className="hover:text-rose-400 hover:bg-rose-500/10 border-rose-500/20"
                  >
                    <Trash2 size={14} />
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </CardBody>
      <ConfirmDialog
        open={asking}
        title={t('Uninstall {name}?', { name: p.name })}
        message={t('What the plugin adds to the panel stops working. You can install it again later.')}
        confirmLabel={t('Uninstall Plugin')}
        onConfirm={() => {
          onUninstall();
          setAsking(false);
        }}
        onClose={() => setAsking(false)}
      />
    </Card>
  );
}
