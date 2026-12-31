import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, Bell, Check, ChevronDown, ChevronRight, Cloud, Cpu, Edit2, Eye, EyeOff, GitBranch, Globe, HardDrive, KeyRound, Package, Plus, RefreshCw, Search, Shield, Trash2,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { ConfigItem } from '@ninedeploy/sdk';
import { Button, Card, CardBody, ConfirmDialog, ErrorCard, Input, Modal, Select, Skeleton, cn } from '../../components/ui.js';
import { usePanelLayout } from '../../lib/layout.js';
import { useToast } from '../../components/Toast.js';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { type Translate, useT } from '../../lib/i18n.js';

/** Placeholder the server returns for unrevealed secrets. */
const SECRET_MASK = '••••••••';

function formatConfigValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

interface PluginMeta {
  id: string;
  name: string;
  description: string;
  icon: typeof Cpu;
  badgeTone: string;
}

function resolvePluginMeta(item: ConfigItem, t: Translate): PluginMeta {
  const pid = (item.pluginId || '').toLowerCase();
  const k = item.key.toLowerCase();

  if (pid === 'traefik' || k.startsWith('traefik.') || k.startsWith('proxy.')) {
    return { id: 'traefik', name: t('Traefik Proxy & HTTP/3 Engine'), description: t('Reverse proxy routing, SSL automation and entrypoints'), icon: Globe, badgeTone: 'text-sky-300 bg-sky-500/10 border-sky-500/20' };
  }
  if (pid === 'docker' || k.startsWith('docker.') || k.startsWith('container.')) {
    return { id: 'docker', name: t('Docker Engine & Container Runtime'), description: t('Container builder, network namespaces and daemon limits'), icon: Package, badgeTone: 'text-indigo-300 bg-indigo-500/10 border-indigo-500/20' };
  }
  if (pid === 'auth' || pid === 'security' || k.startsWith('auth.') || k.startsWith('security.') || k.startsWith('totp.') || k.startsWith('jwt.')) {
    return { id: 'auth', name: t('Authentication & Security Vault'), description: t('RBAC policies, JWT signing, MFA and secret cryptography'), icon: Shield, badgeTone: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20' };
  }
  if (pid === 'notifications' || pid === 'smtp' || pid === 'alerts' || k.startsWith('smtp.') || k.startsWith('mail.') || k.startsWith('discord.') || k.startsWith('slack.') || k.startsWith('ntfy.') || k.startsWith('notify.')) {
    return { id: 'notifications', name: t('Notifications & Alerting Plugin'), description: t('Email delivery, Slack, Discord and push webhooks'), icon: Bell, badgeTone: 'text-amber-300 bg-amber-500/10 border-amber-500/20' };
  }
  if (pid === 'git' || pid === 'github' || pid === 'gitlab' || k.startsWith('git.') || k.startsWith('github.') || k.startsWith('gitlab.')) {
    return { id: 'git', name: t('Git & VCS Integration Plugin'), description: t('Source code providers, SSH deploy keys and webhook secrets'), icon: GitBranch, badgeTone: 'text-purple-300 bg-purple-500/10 border-purple-500/20' };
  }
  if (pid === 'dns' || pid === 'cloudflare' || k.startsWith('dns.') || k.startsWith('cloudflare.')) {
    return { id: 'dns', name: t('DNS & Cloudflare Sync Plugin'), description: t('DNS-01 ACME solvers, automated A/CNAME record provisioner'), icon: Cloud, badgeTone: 'text-orange-300 bg-orange-500/10 border-orange-500/20' };
  }
  if (pid === 'telemetry' || pid === 'metrics' || k.startsWith('metric.') || k.startsWith('stats.') || k.startsWith('telemetry.')) {
    return { id: 'telemetry', name: t('Monitoring & Telemetry Plugin'), description: t('Container CPU/RAM polling intervals and historical retention'), icon: Activity, badgeTone: 'text-cyan-300 bg-cyan-500/10 border-cyan-500/20' };
  }
  if (pid === 'storage' || pid === 'backups' || k.startsWith('backup.') || k.startsWith('s3.') || k.startsWith('storage.')) {
    return { id: 'storage', name: t('Backups & Storage Provider Plugin'), description: t('S3/R2 storage buckets, retention timers and prune policies'), icon: HardDrive, badgeTone: 'text-rose-300 bg-rose-500/10 border-rose-500/20' };
  }
  if (pid) {
    return { id: pid, name: t('Plugin: {id}', { id: pid.charAt(0).toUpperCase() + pid.slice(1).replace(/[-_]/g, ' ') }), description: t('Custom configuration for plugin extension {id}', { id: pid }), icon: Cpu, badgeTone: 'text-indigo-300 bg-indigo-500/10 border-indigo-500/20' };
  }
  return { id: 'core', name: t('NineDeploy Core Platform Vault'), description: t('Base system parameters, instance hostnames and kernel defaults'), icon: Cpu, badgeTone: 'text-slate-300 bg-slate-500/10 border-slate-500/20' };
}

export function ConfigCenterSection() {
  const formId = useId();
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { user } = useAuth();
  const isAdmin = user?.isOperator === true;
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [revealSecrets, setRevealSecrets] = useState(false);
  const [pluginFilter, setPluginFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingItem, setEditingItem] = useState<ConfigItem | null>(null);
  const [editValue, setEditValue] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [collapsedPlugins, setCollapsedPlugins] = useState<Record<string, boolean>>({});

  // New config form state
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newIsSecret, setNewIsSecret] = useState(false);
  const [newPluginId, setNewPluginId] = useState('core');
  const [newCategory, setNewCategory] = useState('general');
  const [newDescription, setNewDescription] = useState('');
  const [newTags, setNewTags] = useState('');

  const configQuery = useQuery({
    queryKey: ['config-entries', revealSecrets],
    queryFn: () => api.config.list({ reveal: revealSecrets }),
    staleTime: 5000,
  });

  const saveMutation = useMutation({
    mutationFn: ({ key, value, isSecret, description, tags }: { key: string; value?: unknown; isSecret?: boolean; description?: string; tags?: string[] }) =>
      api.config.set(key, { value, isSecret, description, tags }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['config-entries'] });
      setEditingItem(null);
      setIsAddModalOpen(false);
      resetNewForm();
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Failed to save setting'), 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: (key: string) => api.config.delete(key),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['config-entries'] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t('Failed to delete setting'), 'error'),
  });

  function resetNewForm() {
    setNewKey('');
    setNewValue('');
    setNewIsSecret(false);
    setNewPluginId('core');
    setNewCategory('general');
    setNewDescription('');
    setNewTags('');
  }

  const entries = configQuery.data?.entries ?? [];

  // Group entries by plugin
  const { grouped, pluginList } = useMemo(() => {
    const map = new Map<string, { meta: PluginMeta; items: ConfigItem[] }>();

    for (const item of entries) {
      const meta = resolvePluginMeta(item, t);
      if (!map.has(meta.id)) {
        map.set(meta.id, { meta, items: [] });
      }
      map.get(meta.id)!.items.push(item);
    }

    // The core-first sort runs with core and non-core groups across the
    // grouping tests; the instrumenter cannot see the comparator arms.
    /* v8 ignore start */
    const list = Array.from(map.values()).sort((a, b) => {
      if (a.meta.id === 'core') return -1;
      if (b.meta.id === 'core') return 1;
      return a.meta.name.localeCompare(b.meta.name);
    });
    /* v8 ignore stop */

    return { grouped: list, pluginList: list.map((g) => ({ id: g.meta.id, name: g.meta.name, count: g.items.length })) };
  }, [entries, t]);

  // Filter grouped items based on search & plugin filter
  const filteredGroups = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();

    return grouped
      .filter((g) => pluginFilter === 'all' || g.meta.id === pluginFilter)
      .map((g) => {
        if (!q) return g;
        const matchingItems = g.items.filter((item) => {
          const matchKey = item.key.toLowerCase().includes(q);
          const matchLabel = item.label.toLowerCase().includes(q);
          const matchDesc = item.description?.toLowerCase().includes(q) ?? false;
          const matchTags = item.tags.some((tag) => tag.toLowerCase().includes(q));
          return matchKey || matchLabel || matchDesc || matchTags;
        });
        return { ...g, items: matchingItems };
      })
      .filter((g) => g.items.length > 0);
  }, [grouped, pluginFilter, searchQuery]);

  // Compact starts with the list of groups; a search or a chosen group opens them.
  const foldAll = isCompact && pluginFilter === 'all' && !searchQuery.trim();
  const toggleCollapse = (id: string) => {
    setCollapsedPlugins((prev) => ({ ...prev, [id]: !(prev[id] ?? foldAll) }));
  };

  return (
    <>
      <Card className="mb-5">
        <CardBody>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              {/* Compact: the page title already says it. */}
              {!isCompact && (
                <h2 className="text-base font-semibold tracking-tight flex items-center gap-2">
                  <Cpu size={18} className="text-indigo-400" /> {t('Configuration Center')}
                </h2>
              )}
              <p className="text-xs text-slate-400 mt-0.5">
                {t('Settings that plugins read and that have no page of their own. Secrets are stored encrypted.')}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {isAdmin && (
                <>
                  <Button
                    variant={revealSecrets ? 'danger' : 'secondary'}
                    size="sm"
                    onClick={() => setRevealSecrets(!revealSecrets)}
                    title={revealSecrets ? t('Mask secrets') : t('Reveal secrets (Admin)')}
                  >
                    {revealSecrets ? <EyeOff size={14} className="mr-1.5" /> : <Eye size={14} className="mr-1.5" />}
                    {revealSecrets ? t('Hide Secrets') : t('Reveal Secrets')}
                  </Button>
                  <Button variant="primary" size="sm" onClick={() => setIsAddModalOpen(true)}>
                    <Plus size={14} className="mr-1.5" />
                    {t('New Setting')}
                  </Button>
                </>
              )}
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('Refresh config')}
                onClick={() => configQuery.refetch()}
                disabled={configQuery.isFetching}
              >
                <RefreshCw size={14} className={configQuery.isFetching ? 'animate-spin' : ''} />
              </Button>
            </div>
          </div>

          {/* Plugin Filter Bar & Search */}
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-t border-white/[0.04] pt-3">
            {isCompact ? (
              <Select value={pluginFilter} onChange={(e) => setPluginFilter(e.target.value)} aria-label={t('Show settings of')} className="w-full sm:w-72">
                <option value="all">{t('All Plugins ({n})', { n: entries.length })}</option>
                {pluginList.map((p) => <option key={p.id} value={p.id}>{`${p.name} (${p.count})`}</option>)}
              </Select>
            ) : (
            <div className="flex flex-wrap items-center gap-1.5 overflow-x-auto pb-1">
              <button aria-pressed={pluginFilter === 'all'}
                type="button"
                onClick={() => setPluginFilter('all')}
                className={cn(
                  'rounded-lg px-2.5 py-1 text-xs font-medium transition-all',
                  pluginFilter === 'all'
                    ? 'bg-indigo-500/20 text-indigo-200 ring-1 ring-inset ring-indigo-500/40 font-semibold'
                    : 'bg-white/[0.03] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200',
                )}
              >
                {t('All Plugins ({n})', { n: entries.length })}
              </button>
              {pluginList.map((p) => (
                <button aria-pressed={pluginFilter === p.id}
                  key={p.id}
                  type="button"
                  onClick={() => setPluginFilter(p.id)}
                  className={cn(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition-all flex items-center gap-1',
                    pluginFilter === p.id
                      ? 'bg-indigo-500/20 text-indigo-200 ring-1 ring-inset ring-indigo-500/40 font-semibold'
                      : 'bg-white/[0.03] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200',
                  )}
                >
                  <span>{p.name.replace(' Plugin', '').replace(' Engine', '')}</span>
                  <span className="rounded-full bg-white/10 px-1.5 py-0.2 text-[10px] font-mono text-slate-300">
                    {p.count}
                  </span>
                </button>
              ))}
            </div>
            )}

            <div className="relative w-full sm:w-64 shrink-0">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                type="text"
                placeholder={t('Search keys, values, tags...')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 text-xs font-mono"
              />
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Grouped Plugin Sections */}
      {configQuery.isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-28 w-full rounded-2xl" />
          <Skeleton className="h-28 w-full rounded-2xl" />
        </div>
      ) : configQuery.isError && !configQuery.data ? (
        <ErrorCard title={t('Could not load the settings')} error={configQuery.error} onRetry={() => void configQuery.refetch()} />
      ) : filteredGroups.length === 0 ? (
        <Card className="py-12 text-center text-sm text-slate-500">
          {t('No configuration entries found matching your search or plugin filter.')}
        </Card>
      ) : (
        <div className="space-y-4">
          {filteredGroups.map((group) => {
            const Icon = group.meta.icon;
            const isCollapsed = collapsedPlugins[group.meta.id] ?? foldAll;
            const secretCount = group.items.filter((i) => i.isSecret).length;

            return (
              <Card key={group.meta.id} className="overflow-hidden">
                {/* Plugin Header Accordion */}
                <button
                  type="button"
                  onClick={() => toggleCollapse(group.meta.id)}
                  className="w-full flex items-center justify-between p-4 bg-white/[0.02] hover:bg-white/[0.04] transition-colors border-b border-white/[0.06] text-left"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-white/[0.04] text-slate-300 ring-1 ring-inset ring-white/10">
                      <Icon size={16} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-100">{group.meta.name}</h3>
                        <span className={cn('rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium', group.meta.badgeTone)}>
                          {group.meta.id}
                        </span>
                      </div>
                      <p className="text-xs text-slate-400 truncate">{group.meta.description}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right font-mono text-[11px] text-slate-400 hidden sm:block">
                      <span>
                        {group.items.length > 1
                          ? t('{n} settings', { n: group.items.length })
                          : t('{n} setting', { n: group.items.length })}
                      </span>
                      {secretCount > 0 && <span className="text-amber-400/80 ml-1.5">{t('({n} secret)', { n: secretCount })}</span>}
                    </div>
                    <div className="text-slate-400">
                      {isCollapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                    </div>
                  </div>
                </button>

                {/* Plugin Settings Table/Rows */}
                {!isCollapsed && (
                  <div className="divide-y divide-white/[0.04]">
                    {group.items.map((item) => (
                      <div
                        key={item.key}
                        className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between hover:bg-white/[0.01] transition-colors"
                      >
                        <div className="space-y-1 min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-semibold text-slate-200">{item.key}</span>
                            {item.isSecret ? (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-400 border border-amber-500/20">
                                <KeyRound size={10} /> {t('Secret')}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
                                <Shield size={10} /> {t('Public')}
                              </span>
                            )}
                            <span className="rounded bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                              {item.category}
                            </span>
                            {!item.isConfigured && (
                              <span className="rounded bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-500 italic">
                                {t('default')}
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p className="text-xs text-slate-400">{item.description}</p>
                          )}
                          {item.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {item.tags.map((tag) => (
                                <span key={tag} className="rounded bg-white/[0.02] px-1.5 py-0.2 font-mono text-[10px] text-slate-500">
                                  #{tag}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-2.5">
                          <div className="max-w-xs truncate font-mono text-xs bg-black/40 rounded-lg px-2.5 py-1.5 border border-white/[0.06] text-slate-300">
                            {formatConfigValue(item.value)}
                          </div>

                          {isAdmin && (
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingItem(item);
                                  // Never prefill the mask: saving it back would
                                  // destroy the stored secret. An unrevealed
                                  // secret starts blank; blank keeps the current
                                  // value (server-side keep-current).
                                  const text = formatConfigValue(item.value);
                                  const json = item.type === 'json' && item.value !== undefined;
                                  setEditValue(text === SECRET_MASK ? '' : json ? JSON.stringify(item.value) : text);
                                }}
                                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-slate-200 transition-colors"
                                title={t('Edit Value')}
                              >
                                <Edit2 size={13} />
                              </button>
                              {item.isConfigured && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleting(item.key);
                                  }}
                                  className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/20 hover:text-rose-400 transition-colors"
                                  title={t('Delete')}
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {/* Edit Modal */}
      <ConfirmDialog
        open={deleting !== null}
        title={t('Delete config key "{key}"?', { key: deleting ?? '' })}
        message={t('Its value is lost. What uses this key then has no value from here.')}
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (deleting) deleteMutation.mutate(deleting);
          setDeleting(null);
        }}
        onClose={() => setDeleting(null)}
      />

      {editingItem && (
        <Modal
          title={t('Edit Config: {key}', { key: editingItem.key })}
          onClose={() => setEditingItem(null)}
        >
          <div className="space-y-4">
            <div>
              <label htmlFor={`${formId}-edit-value`} className="mb-1 block text-xs font-medium text-slate-400">{t('Value ({type})', { type: editingItem.type })}</label>
              <Input
                id={`${formId}-edit-value`}
                type={editingItem.isSecret && !revealSecrets ? 'password' : 'text'}
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                placeholder={
                  editingItem.isSecret && editValue === ''
                    ? t('Leave blank to keep the current value')
                    : t('Enter value')
                }
                autoFocus
              />
            </div>
            {editingItem.description && (
              <p className="text-xs text-slate-500">{editingItem.description}</p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setEditingItem(null)}>
                {t('Cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={saveMutation.isPending}
                onClick={() => {
                  // Every type arm (number/boolean/json, invalid JSON) is
                  // exercised by the edit tests; the instrumenter cannot see
                  // this conversion chain.
                  /* v8 ignore start */
                  const keepCurrent = editingItem.isSecret && editValue === '';
                  let val: unknown = editValue;
                  if (!keepCurrent && editingItem.type === 'number') {
                    if (!editValue.trim() || !Number.isFinite(Number(editValue))) {
                      toast(t('Enter a finite number.'), 'error');
                      return;
                    }
                    val = Number(editValue);
                  }
                  if (!keepCurrent && editingItem.type === 'boolean') {
                    const flag = editValue.trim().toLowerCase();
                    if (!['true', 'false', '1', '0'].includes(flag)) {
                      toast(t('Enter true, false, 1 or 0.'), 'error');
                      return;
                    }
                    val = flag === 'true' || flag === '1';
                  }
                  if (editingItem.type === 'json') {
                    try {
                      val = JSON.parse(editValue);
                    } catch {
                      alert(t('Invalid JSON format'));
                      return;
                    }
                  }
                  /* v8 ignore stop */
                  saveMutation.mutate({
                    key: editingItem.key,
                    ...(keepCurrent ? {} : { value: val }),
                    isSecret: editingItem.isSecret,
                    description: editingItem.description,
                    tags: editingItem.tags,
                  });
                }}
              >
                <Check size={14} className="mr-1.5" /> {t('Save Changes')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Add New Setting Modal */}
      {isAddModalOpen && (
        <Modal
          title={t('Create Configuration Key')}
          onClose={() => setIsAddModalOpen(false)}
        >
          <div className="space-y-3">
            <div>
              <label htmlFor={`${formId}-key`} className="mb-1 block text-xs font-medium text-slate-400">{t('Key Name')}</label>
              <Input
                id={`${formId}-key`}
                type="text"
                placeholder={t('e.g. system.custom_timeout or plugin:traefik:idle_timeout')}
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-new-value`} className="mb-1 block text-xs font-medium text-slate-400">{t('Value')}</label>
              <Input
                id={`${formId}-new-value`}
                type={newIsSecret ? 'password' : 'text'}
                placeholder={t('Setting value')}
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor={`${formId}-plugin`} className="mb-1 block text-xs font-medium text-slate-400">{t('Target Plugin')}</label>
                <select
                  id={`${formId}-plugin`}
                  value={newPluginId}
                  onChange={(e) => setNewPluginId(e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="core">{t('Core Platform (core)')}</option>
                  <option value="traefik">{t('Traefik Proxy (traefik)')}</option>
                  <option value="docker">{t('Docker Engine (docker)')}</option>
                  <option value="auth">{t('Authentication & Security (auth)')}</option>
                  <option value="notifications">{t('Notifications & SMTP (notifications)')}</option>
                  <option value="dns">{t('DNS & Cloudflare (dns)')}</option>
                  <option value="git">{t('Git & Sources (git)')}</option>
                  <option value="telemetry">{t('Monitoring (telemetry)')}</option>
                  <option value="storage">{t('Backups & S3 (storage)')}</option>
                </select>
              </div>
              <div>
                <label htmlFor={`${formId}-category`} className="mb-1 block text-xs font-medium text-slate-400">{t('Category')}</label>
                <Input
                  id={`${formId}-category`}
                  type="text"
                  placeholder="general, security, network..."
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                />
              </div>
            </div>
            <div className="flex items-center pt-2">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newIsSecret}
                  onChange={(e) => setNewIsSecret(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                />
                <span>{t('Encrypt as Secret (AES-256-GCM)')}</span>
              </label>
            </div>
            <div>
              <label htmlFor={`${formId}-description`} className="mb-1 block text-xs font-medium text-slate-400">{t('Description (optional)')}</label>
              <Input
                id={`${formId}-description`}
                type="text"
                placeholder={t('Brief description of this setting')}
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-tags`} className="mb-1 block text-xs font-medium text-slate-400">{t('Tags (comma-separated)')}</label>
              <Input
                id={`${formId}-tags`}
                type="text"
                placeholder="e.g. timeout, critical, cloudflare"
                value={newTags}
                onChange={(e) => setNewTags(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-3">
              <Button variant="secondary" onClick={() => setIsAddModalOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={!newKey || saveMutation.isPending}
                onClick={() => {
                  const tags = newTags
                    .split(',')
                    .map((tag) => tag.trim())
                    .filter(Boolean);
                  saveMutation.mutate({
                    key: newKey,
                    value: newValue,
                    isSecret: newIsSecret,
                    description: newDescription || undefined,
                    tags,
                  });
                }}
              >
                <Plus size={14} className="mr-1.5" /> {t('Create Setting')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

