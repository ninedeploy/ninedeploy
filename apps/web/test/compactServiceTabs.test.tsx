import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Deployment } from '@ninedeploy/sdk';
import { ActivityTab } from '../src/routes/service/ActivityTab.js';
import { ArchitectureTab } from '../src/routes/service/ArchitectureTab.js';
import { CiTab } from '../src/routes/service/CiTab.js';
import { DeploysTab } from '../src/routes/service/DeploysTab.js';
import { ManifestTab } from '../src/routes/service/ManifestTab.js';
import { NetworkTab } from '../src/routes/service/NetworkTab.js';
import { VolumesTab } from '../src/routes/service/VolumesTab.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { mockOf, renderWithProviders } from './helpers.js';

const logs = vi.hoisted(() => ({ lines: '', open: false, refused: false }));
vi.mock('../src/lib/useDeployLogs.js', () => ({ useDeployLogs: () => logs }));
vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return { ...createFakeApiModule(), getApiSessionGeneration: () => 0 };
});
vi.mock('../src/lib/auth.js', async () => {
  const { createAuthMock } = await import('./apiMock.js');
  return createAuthMock();
});
vi.mock('../src/components/VolumeBrowser.js', () => ({
  VolumeBrowser: ({ volume, onClose }: { volume: string; onClose: () => void }) => <button type="button" onClick={onClose}>browsing {volume}</button>,
}));
vi.mock('../src/components/VolumeBackupsPanel.js', () => ({ VolumeBackupsPanel: ({ volumeName }: { volumeName: string }) => <p>backups of {volumeName}</p> }));

const as = (isOperator: boolean) => mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator } } as never);
const svc = (over: object = {}) => ({ id: 1, name: 'web', slug: 'web', type: 'docker', status: 'running', port: 3000, image: 'nginx', volumeMount: null, serverId: null, publishedPort: null, ...over }) as never;
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); as(true); Object.assign(logs, { lines: '', open: false, refused: false }); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('Deploys', () => {
  const deploy = (id: number, over: Partial<Deployment> = {}): Deployment => ({
    id, status: 'superseded', commitSha: null, message: `change ${id}`, author: 'ada', trigger: 'user',
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:05.000Z', createdAt: '2026-01-01T00:00:00.000Z', ...over,
  });
  const onSelect = vi.fn();
  const show = (deploys: Deployment[], activeId: number | null = deploys[0]?.id ?? null, loading = false) => {
    mockOf(api.deploys.releaseInfo).mockResolvedValue({ available: true, mode: 'legacy', imageCount: 0, reason: 'Can be restored.' } as never);
    return renderWithProviders(<DeploysTab serviceId={1} repoUrl={null} deploys={deploys} loading={loading} activeId={activeId} onSelect={onSelect} />);
  };
  const list = () => screen.getByRole('list', { name: 'Deployments' });

  it('shows each release with its state, length and commit, and only the actions that make sense', async () => {
    show([deploy(9, { status: 'queued', startedAt: null, finishedAt: null }), deploy(8, { status: 'running', commitSha: 'abcdef1234' }), deploy(7), deploy(6, { status: 'failed', message: null })], 8);
    const [queued, live, old, failed] = within(list()).getAllByRole('listitem') as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    expect(within(queued).getByText('Position 1 of 1')).toBeInTheDocument();
    expect(within(live).getByText('abcdef1')).toBeInTheDocument();
    expect(within(live).getByText('1m 05s')).toBeInTheDocument();
    expect(within(live).getByRole('button', { pressed: true })).toBeInTheDocument();
    expect(within(live).queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(within(failed).getByText('no commit message')).toBeInTheDocument();
    expect(within(failed).queryByRole('button', { name: /Rollback/ })).toBeNull();

    fireEvent.click(within(old).getByText('change 7'));
    expect(onSelect).toHaveBeenCalledWith(7);
    fireEvent.click(within(queued).getByRole('button', { name: 'Cancel deployment #9' }));
    await waitFor(() => expect(api.deploys.cancel).toHaveBeenCalledWith(1, 9));
    fireEvent.click(within(failed).getByRole('button', { name: 'Remove deployment #6' }));
    await waitFor(() => expect(api.deploys.remove).toHaveBeenCalledWith(1, 6));
    // Going back replaces what is live, so it asks first.
    fireEvent.click(within(old).getByRole('button', { name: 'Rollback to deployment #7' }));
    expect(api.deploys.rollback).not.toHaveBeenCalled();
    const go = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Rollback' });
    await waitFor(() => expect(go).toBeEnabled());
    fireEvent.click(go);
    await waitFor(() => expect(api.deploys.rollback).toHaveBeenCalledWith(1, 7));
  });

  it('keeps the list short, but never hides the chosen release', () => {
    show(Array.from({ length: 10 }, (_, i) => deploy(20 - i)), 11);
    expect(within(list()).getAllByRole('listitem')).toHaveLength(7);
    expect(within(list()).getByText('#11')).toBeInTheDocument();
    press('Show all 10');
    expect(within(list()).getAllByRole('listitem')).toHaveLength(10);
    press('Show fewer');
    expect(within(list()).getAllByRole('listitem')).toHaveLength(7);
  });

  it('removes the failed ones together, after asking', async () => {
    mockOf(api.deploys.removeMany).mockResolvedValue({ removed: [6], removedContainers: [] } as never);
    show([deploy(8, { status: 'running' }), deploy(6, { status: 'failed' })]);
    press('Remove failed & cancelled (1)');
    expect(api.deploys.removeMany).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.deploys.removeMany).toHaveBeenCalled());
  });

  it('says so when there is nothing yet', () => {
    show([]);
    expect(screen.getByText('No deployments yet.')).toBeInTheDocument();
    expect(screen.getByText('Select a deployment to inspect its output')).toBeInTheDocument();
  });

  it('reads the output as steps, and jumps to the one that failed', () => {
    logs.lines = '▶ start\n##[stage:PREPARE:running] Resolving\n##[stage:PREPARE:success]\n##[stage:BUILD:running] Building\nnpm error\n##[stage:BUILD:failed] npm exited with 1\n##[stage:ERROR:failed] out of disk';
    const { container } = show([deploy(5, { status: 'failed' })]);
    const pre = container.querySelector('pre')!;
    expect(pre.textContent).not.toContain('##[stage');
    expect(within(pre).getByText('Prepare')).toBeInTheDocument();
    expect(within(pre).getByText('npm error')).toBeInTheDocument();
    expect(within(pre).getByText('Build failed')).toBeInTheDocument();
    expect(within(pre).getByText('out of disk')).toBeInTheDocument();
    Object.defineProperty(pre.querySelector('[data-stage="BUILD"][data-state="failed"]')!, 'offsetTop', { value: 208 });
    press('Jump to failed step');
    expect(pre.scrollTop).toBe(200);
    // A step the log never reached moves nothing.
    press(/^Cleanup:/);
    expect(pre.scrollTop).toBe(200);
  });
});

describe('Domains', () => {
  const domain = (over: object = {}) => ({ id: 3, hostname: 'shop.example.com', path: '/', ssl: true, redirectWww: false, status: 'active', basicAuth: null, ipAllowlist: null, rateLimitAverage: null, rateLimitBurst: null, ...over });

  it('puts the domains first and folds the ports nobody uses', async () => {
    mockOf(api.domains.list).mockResolvedValue([domain({ path: '/api' })] as never);
    renderWithProviders(<NetworkTab serviceId={1} svc={svc()} />);
    expect(await screen.findByRole('link', { name: /shop\.example\.com/ })).toHaveAttribute('href', 'https://shop.example.com/api');
    const heads = screen.getAllByText(/^(Domains|Live routing|Ports)$/).map((e) => e.textContent!.trim());
    expect(heads).toEqual(['Domains', 'Live routing', 'Ports']);
    expect(screen.getByText('Direct Host Port Publishing')).not.toBeVisible();
    press(/^Ports/);
    expect(screen.getByText('Direct Host Port Publishing')).toBeVisible();
    expect(screen.getByLabelText('Internal container port')).toBeVisible();
  });

  it('keeps a port that is really open in sight', () => {
    mockOf(api.domains.list).mockResolvedValue([]);
    renderWithProviders(<NetworkTab serviceId={1} svc={svc({ publishedPort: 8080, portMappings: [{ hostPort: 5060, containerPort: 5060, protocol: 'udp' }] })} />);
    expect(screen.getByText('Direct Host Port Publishing')).toBeVisible();
    expect(screen.getByText(/^Port Mappings/)).toBeVisible();
    expect(screen.getByLabelText('Internal container port')).not.toBeVisible();
  });

  it.each([['ok', 'DNS is right'], ['mismatch', 'DNS points elsewhere'], ['unresolved', 'No DNS record']])('says in words what the DNS check found: %s', async (status, words) => {
    mockOf(api.domains.list).mockResolvedValue([domain({ status: 'pending' })] as never);
    (api.domains as unknown as { dnsCheck: unknown }).dnsCheck = vi.fn().mockResolvedValue({ status, addresses: { a: [], aaaa: [] }, expected: [] });
    renderWithProviders(<NetworkTab serviceId={1} svc={svc()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check DNS' }));
    expect(await screen.findByRole('button', { name: words })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verify' })).toBeInTheDocument();
  });
});

describe('Volumes', () => {
  const attached = (over: object = {}) => ({ id: 4, serviceId: 1, volumeName: 'nd-svc-web-files', containerPath: '/files', readOnly: false, sizeBytes: 2048, inUse: true, sharedWith: 0, ...over });
  const show = (service = svc()) => renderWithProviders(<VolumesTab serviceId={1} svc={service} />);
  const have = ({ volumes = [], attachments = [], own = [] }: { volumes?: object[]; attachments?: object[]; own?: object[] }) => {
    mockOf(api.volumes.list).mockResolvedValue(volumes as never);
    mockOf(api.attachments.list).mockResolvedValue(attachments as never);
    mockOf(api.serviceVolumes.list).mockResolvedValue(own as never);
  };

  it('has one sentence and one button for a service without files', async () => {
    have({});
    show();
    expect(await screen.findByText('This service keeps no files')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Volumes' })).toBeNull();
    press('Attach Volume');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('lists the own, attached and database volumes together', async () => {
    have({
      volumes: [{ name: 'nd-svc-web-data', sizeBytes: 1024, owner: { kind: 'service', id: 1, name: 'web' } }, { name: 'nd-db-orders-data', sizeBytes: 1024, owner: { kind: 'database', id: 5, name: 'orders', engine: 'postgres' } }],
      attachments: [{ id: 1, databaseId: 5 }],
      own: [attached({ readOnly: true, sharedWith: 1 }), attached({ id: 6, volumeName: 'nd-svc-web-more', sharedWith: 2 })],
    });
    show(svc({ volumeMount: '/data' }));
    const list = await screen.findByRole('list', { name: 'Volumes' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(4));
    expect(screen.getByText('6.1 KB in all')).toBeInTheDocument();
    expect(within(list).getByText('Mounted at /data')).toBeInTheDocument();
    expect(within(list).getByText('Read-only')).toBeInTheDocument();
    expect(within(list).getByText('Shared with 1 other service')).toBeInTheDocument();
    expect(within(list).getByText('Shared with 2 other services')).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'orders' })).toHaveAttribute('href', '/databases/5');
    press('Browse files of nd-svc-web-data');
    press('browsing nd-svc-web-data');
    expect(screen.queryByText('browsing nd-svc-web-data')).toBeNull();
    fireEvent.click(screen.getByTestId('backups-toggle-4'));
    expect(screen.getByText('backups of nd-svc-web-files')).toBeInTheDocument();
    press('Attach Volume');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each(['compact', 'classic'])('counts an attached volume once, and never takes it for the primary one (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    const owner = { kind: 'service', id: 1, name: 'web' };
    have({ volumes: [{ name: 'nd-svc-web-files', sizeBytes: 2000, owner }, { name: 'nd-svc-web-data', sizeBytes: 5000, owner }], own: [attached({ sizeBytes: 2000 })] });
    show(svc({ volumeMount: '/data' }));
    expect(await screen.findByText(layout === 'compact' ? '7.0 KB in all' : '7.0 KB')).toBeInTheDocument();
    expect(await screen.findByText('nd-svc-web-data')).toBeInTheDocument();
  });

  it('offers WordPress its config repair, and a member nothing the server refuses', async () => {
    as(false);
    have({ own: [attached({ containerPath: '/var/www/html' })] });
    show(svc({ image: 'wordpress:6', volumeMount: '/var/www/html' }));
    await screen.findByText('nd-svc-web-files');
    expect(screen.getAllByRole('button', { name: 'Regenerate config' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Browse files/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Backups' })).toBeNull();
    expect(screen.queryByText(/in all$/)).toBeNull();
    expect(api.volumes.list).not.toHaveBeenCalled();
  });

  it('does not call a list that failed to load empty', async () => {
    have({});
    mockOf(api.serviceVolumes.list).mockRejectedValue(new Error('boom'));
    show();
    expect(await screen.findByText("Couldn't load the volumes")).toBeInTheDocument();
    expect(screen.queryByText('This service keeps no files')).toBeNull();
    have({});
    press('Try again');
    expect(await screen.findByText('This service keeps no files')).toBeInTheDocument();
  });
});

describe('CI', () => {
  const pipeline = { image: 'node:24', script: 'npm test', labels: [], secrets: [], timeoutMinutes: 30, maxAttempts: 2, requireApproval: false, runOnPush: false, gateDeploys: false };
  const job = { id: 12, serviceId: 1, status: 'succeeded', trigger: 'manual', deploymentId: null, commitSha: null, createdAt: '2026-01-01T00:00:00Z' };

  it('offers the setup first and shows the form only when asked', async () => {
    mockOf(api.ci.pipeline).mockResolvedValue({ pipeline: null } as never);
    mockOf(api.ci.jobs.list).mockResolvedValue([]);
    renderWithProviders(<CiTab serviceId={1} isPreview={false} />);
    expect(await screen.findByText('No CI for this service yet')).toBeInTheDocument();
    expect(screen.queryByText('CI jobs')).toBeNull();
    press('Set up CI');
    expect(await screen.findByRole('button', { name: 'Save pipeline' })).toBeInTheDocument();
  });

  it('keeps the jobs of a removed pipeline readable', async () => {
    mockOf(api.ci.pipeline).mockResolvedValue({ pipeline: null } as never);
    mockOf(api.ci.jobs.list).mockResolvedValue([job] as never);
    renderWithProviders(<CiTab serviceId={1} isPreview={false} />);
    expect(await screen.findByText('#12')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run now/ })).toBeNull();
  });

  it('puts the jobs above the settings once there is a pipeline', async () => {
    mockOf(api.ci.pipeline).mockResolvedValue({ pipeline } as never);
    mockOf(api.ci.jobs.list).mockResolvedValue([job] as never);
    renderWithProviders(<CiTab serviceId={1} isPreview={false} />);
    await screen.findByRole('button', { name: 'Save pipeline' });
    expect(screen.getAllByText(/^(CI jobs|CI pipeline)$/).map((e) => e.textContent!.trim())).toEqual(['CI jobs', 'CI pipeline']);
    expect(screen.getByRole('button', { name: /Run now/ })).toBeInTheDocument();
  });
});

describe('Manifest and architecture', () => {
  it('says that the manifest is read-only, with the container state in words', async () => {
    mockOf(api.containers.compose).mockResolvedValue({ yaml: 'services: {}' } as never);
    mockOf(api.containers.inspect).mockResolvedValue({ state: { status: 'running' }, traefikTags: {}, raw: { Id: 'abc' } } as never);
    renderWithProviders(<ManifestTab service={svc({ runtimeId: 'web-3' })} />);
    expect(await screen.findByRole('heading', { name: 'web-3' })).toBeInTheDocument();
    expect(screen.getByText('What Docker really runs, read from the container. Nothing here can be changed.')).toBeInTheDocument();
    expect(await screen.findByText('running')).toBeInTheDocument();
    press('Docker Inspect Raw');
    expect(screen.getByText(/"Id": "abc"/)).toBeInTheDocument();
  });

  it.each(['compact', 'classic'])('draws no stray zero for a service without limits (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    mockOf(api.domains.list).mockResolvedValue([]);
    mockOf(api.attachments.list).mockResolvedValue([]);
    mockOf(api.env.list).mockResolvedValue([]);
    renderWithProviders(<ArchitectureTab service={svc({ cpuShares: 0, memLimitMb: 0, runtimeId: 'web-3', healthPath: '/' })} />);
    expect(await screen.findByText('web-3')).toBeInTheDocument();
    expect(screen.queryByText('0')).toBeNull();
    expect(screen.queryByText(/web-30/)).toBeNull();
    expect(screen.getByText('web-3').closest('.font-mono')!.textContent).not.toMatch(/web-30/);
  });
});

describe('Activity', () => {
  it('says what happened in words, with the exact action and time on hover', async () => {
    const entry = (id: number, action: string) => ({ id, userId: 1, action, entity: 'web', meta: null, ts: '2026-01-01T00:00:00Z' });
    mockOf(api.activity.list).mockResolvedValue({ entries: [entry(1, 'deploy.success'), entry(2, 'alert.oom'), entry(3, 'something.new')], nextCursor: null } as never);
    renderWithProviders(<ActivityTab serviceId={1} name="web" />);
    const rows = within(await screen.findByRole('list', { name: 'Activity' })).getAllByRole('listitem');
    expect(within(rows[0]!).getByText('Deploy finished')).toHaveAttribute('title', 'deploy.success');
    expect(within(rows[1]!).getByText('Out of memory')).toBeInTheDocument();
    expect(rows[1]!.querySelector('.bg-bad')).not.toBeNull();
    expect(within(rows[2]!).getByText('something.new')).toBeInTheDocument();
  });
});
