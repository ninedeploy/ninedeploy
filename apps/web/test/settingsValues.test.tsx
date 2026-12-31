import { expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { api } from '../src/lib/api.js';
import { mockOf, renderRoute, renderWithProviders } from './helpers.js';
import { DatabaseDetail } from '../src/routes/DatabaseDetail.js';
import { Monitoring } from '../src/routes/Monitoring.js';
import { NetworkTab } from '../src/routes/service/NetworkTab.js';
import { SettingsTab } from '../src/routes/service/SettingsTab.js';
import { StorageSection } from '../src/routes/settings/StorageSection.js';
import { ConfigCenterSection } from '../src/routes/settings/ConfigCenterSection.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', async () => ({
  ...(await import('./apiMock.js')).createAuthMock(),
  useAuth: () => ({ user: { id: 1, name: 'Admin', isOperator: true } }),
}));
vi.mock('../src/lib/uptimeApi.js', async (original) => ({
  ...(await original<typeof import('../src/lib/uptimeApi.js')>()),
  uptimeApi: (await import('./apiMock.js')).createUptimeApiMock(),
}));

const service = {
  id: 1, name: 'demo', slug: 'demo', type: 'docker', port: 3000, status: 'running', branch: 'main',
  repoUrl: 'https://example.com/demo', healthPath: '/', build: { buildPack: 'auto', baseDir: '/' },
  cpuShares: 1024, memLimitMb: 512, cpuLimitMilli: 500, previewDeploymentsEnabled: true, previewMaxActive: 3,
};
const labels = {
  service: ['CPU limit cores (0 = no cap)', 'CPU shares (weight under contention)', 'Memory limit MiB (0 = unlimited)'],
  database: ['CPU Limit (cores, hard cap)', 'CPU Shares (relative weight, e.g. 1024)', 'Memory Limit (MB, no swap allowance)'],
  monitoring: ['CPU cap in cores', 'CPU shares', 'Memory limit in MB'],
};
const keys = ['cpuLimitMilli', 'cpuShares', 'memLimitMb'];

async function save(form: string, key: string, raw: string) {
  vi.clearAllMocks();
  mockOf(api.services.get).mockResolvedValue(service as never);
  mockOf(api.services.list).mockResolvedValue([]);
  mockOf(api.servers.list).mockResolvedValue([]);
  mockOf(api.alerts.list).mockResolvedValue([]);
  mockOf(api.environments.list).mockResolvedValue([]);
  mockOf(api.limits.setService).mockResolvedValue({ liveApplied: true } as never);
  mockOf(api.databases.setLimits).mockResolvedValue({} as never);
  mockOf(api.services.update).mockResolvedValue(service as never);
  let view: ReturnType<typeof renderWithProviders>;
  let input: HTMLElement;
  let button: HTMLElement;
  let calls: unknown[][];
  let arg = 1;

  if (form === 'storage') {
    const status = { enabled: true, thresholdPercent: 85, maxAgeHours: 168, diskUsedPercent: 65,
      diskTotalBytes: 1024, diskFreeBytes: 256, pruneImages: true, pruneBuildCache: true, pruneContainers: false, pruneVolumes: false };
    mockOf(api.housekeeping.getAutoPrune).mockResolvedValue(status as never);
    mockOf(api.housekeeping.updateAutoPrune).mockResolvedValue(status as never);
    view = renderWithProviders(<StorageSection />);
    await screen.findByText('65%');
    input = screen.getByRole('spinbutton');
    button = screen.getByText('Save cleanup settings');
    calls = mockOf(api.housekeeping.updateAutoPrune).mock.calls;
    arg = 0;
  } else if (form === 'network') {
    mockOf(api.domains.list).mockResolvedValue([]);
    view = renderWithProviders(<NetworkTab serviceId={1} svc={service as never} />);
    input = await screen.findByPlaceholderText('e.g. 8080 or 3000');
    button = screen.getByText('Publish Port');
    calls = mockOf(api.services.update).mock.calls;
  } else if (form === 'service' || form === 'preview') {
    view = renderWithProviders(<SettingsTab serviceId={1} svc={service as never} />);
    input = await screen.findByLabelText(form === 'preview' ? 'Max Active Previews' : labels.service[keys.indexOf(key)]!);
    button = screen.getByText(form === 'preview' ? 'Save PR preview settings' : 'Save limits');
    calls = form === 'preview' ? mockOf(api.services.update).mock.calls : mockOf(api.limits.setService).mock.calls;
  } else if (form === 'monitoring') {
    mockOf(api.stats.snapshot).mockResolvedValue({
      host: { cpuCores: 8, load1: 1, memUsedBytes: 512, memTotalBytes: 2048, diskUsedBytes: 512, diskTotalBytes: 4096 },
      containers: [{ kind: 'service', refId: 1, refName: 'demo', name: 'nd-demo', engine: null, cpuPct: 5, memMb: 256, memLimitMb: 512 }],
    } as never);
    view = renderWithProviders(<Monitoring />);
    input = await screen.findByLabelText(labels.monitoring[keys.indexOf(key)]!);
    button = input.closest('form')!.querySelector('button')!;
    calls = mockOf(api.limits.setService).mock.calls;
  } else if (form === 'database') {
    mockOf(api.databases.get).mockResolvedValue({
      ...service, engine: 'postgres', version: '16', projectId: 1, port: 5432, database: 'demo', containerName: 'nd-db-demo',
      attachedServices: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } as never);
    mockOf(api.backups.list).mockResolvedValue([]);
    view = renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=settings' });
    input = await screen.findByLabelText(labels.database[keys.indexOf(key)]!);
    button = screen.getByText('Save resource limits');
    calls = mockOf(api.databases.setLimits).mock.calls;
  } else {
    const value = form === 'number' ? 42 : form === 'boolean' ? true : JSON.parse(raw);
    mockOf(api.config.list).mockResolvedValue({ entries: [{
      key: 'system.example', pluginId: null, type: form, isSecret: false, label: 'Example',
      category: 'general', tags: [], value, isConfigured: true, updatedAt: '2026-01-01T00:00:00Z',
    }] } as never);
    mockOf(api.config.set).mockResolvedValue({ ok: true, key: 'system.example' });
    view = renderWithProviders(<ConfigCenterSection />);
    fireEvent.click(await screen.findByTitle('Edit Value'));
    input = screen.getByLabelText(`Value (${form})`);
    button = screen.getByText('Save Changes');
    calls = mockOf(api.config.set).mock.calls;
  }
  try {
    if (form !== 'json') fireEvent.change(input, { target: { value: raw } });
    await act(async () => { fireEvent.click(button); });
    expect(view.queryClient.isMutating()).toBe(0);
    if (!calls.length) return 'refused';
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(JSON.stringify(calls[0]![arg]));
    expect(payload).toHaveProperty(key);
    return payload[key];
  } finally {
    view.unmount();
  }
}

it('preserves the intended storage maxAgeHours on save', async () => {
  const edit = (value: string) => save('storage', 'maxAgeHours', value);
  expect(await edit("72")).toEqual(72);
  const actual = await edit("1e2");
  expect(actual).toEqual(100);
});

it('preserves the intended network publishedPort on save', async () => {
  const edit = (value: string) => save('network', 'publishedPort', value);
  expect(await edit("8080")).toEqual(8080);
  const actual = await edit("8e3");
  expect(actual).toEqual(8000);
});

it('preserves the intended preview previewMaxActive on save', async () => {
  const edit = (value: string) => save('preview', 'previewMaxActive', value);
  expect(await edit("10")).toEqual(10);
  const actual = await edit("2oops");
  expect(actual).toEqual("refused");
});

it('preserves the intended number value on save', async () => {
  const edit = (value: string) => save('number', 'value', value);
  expect(await edit("12")).toEqual(12);
  const actual = await edit("oops");
  expect(actual).toEqual("refused");
});

it('preserves the intended boolean value on save', async () => {
  const edit = (value: string) => save('boolean', 'value', value);
  expect(await edit("false")).toEqual(false);
  const actual = await edit("tru");
  expect(actual).toEqual("refused");
});

it('preserves the intended json value on save', async () => {
  const edit = (value: string) => save('json', 'value', value);
  expect(await edit("{\"region\":\"test\"}")).toEqual({"region":"test"});
  const actual = await edit("\"true\"");
  expect(actual).toEqual("true");
});

it('preserves the intended service cpuLimitMilli on save', async () => {
  const edit = (value: string) => save('service', 'cpuLimitMilli', value);
  expect(await edit("2")).toEqual(2000);
  const actual = await edit("0.0001");
  expect(actual).toEqual("refused");
});

it('preserves the intended service cpuShares on save', async () => {
  const edit = (value: string) => save('service', 'cpuShares', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('preserves the intended service memLimitMb on save', async () => {
  const edit = (value: string) => save('service', 'memLimitMb', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('preserves the intended database cpuLimitMilli on save', async () => {
  const edit = (value: string) => save('database', 'cpuLimitMilli', value);
  expect(await edit("2")).toEqual(2000);
  const actual = await edit("0.0001");
  expect(actual).toEqual("refused");
});

it('preserves the intended database cpuShares on save', async () => {
  const edit = (value: string) => save('database', 'cpuShares', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('preserves the intended database memLimitMb on save', async () => {
  const edit = (value: string) => save('database', 'memLimitMb', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('preserves the intended monitoring cpuLimitMilli on save', async () => {
  const edit = (value: string) => save('monitoring', 'cpuLimitMilli', value);
  expect(await edit("2")).toEqual(2000);
  const actual = await edit("0.0001");
  expect(actual).toEqual("refused");
});

it('preserves the intended monitoring cpuShares on save', async () => {
  const edit = (value: string) => save('monitoring', 'cpuShares', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('preserves the intended monitoring memLimitMb on save', async () => {
  const edit = (value: string) => save('monitoring', 'memLimitMb', value);
  expect(await edit("2")).toEqual(2);
  const actual = await edit("0.5");
  expect(actual).toEqual("refused");
});

it('can turn previews off without submitting an invalid hidden count', async () => {
  vi.clearAllMocks();
  mockOf(api.services.get).mockResolvedValue(service as never);
  mockOf(api.services.update).mockResolvedValue(service as never);
  mockOf(api.environments.list).mockResolvedValue([]);
  renderWithProviders(<SettingsTab serviceId={1} svc={service as never} />);
  const input = await screen.findByLabelText('Max Active Previews');
  const saveButton = screen.getByRole('button', { name: 'Save PR preview settings' });
  expect(saveButton).toBeEnabled();
  fireEvent.change(input, { target: { value: '2oops' } });
  expect(saveButton).toBeDisabled();
  fireEvent.click(screen.getByRole('switch', { name: 'Ephemeral PR / MR Preview Deployments' }));
  expect(input).not.toBeInTheDocument();
  expect(saveButton).toBeEnabled();
  await act(async () => { fireEvent.click(saveButton); });
  expect(api.services.update).toHaveBeenCalledWith(1, expect.objectContaining({ previewDeploymentsEnabled: false }));
  expect(mockOf(api.services.update).mock.calls[0]![1]).not.toHaveProperty('previewMaxActive');
});
