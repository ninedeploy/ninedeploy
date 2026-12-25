import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Deploys } from '../src/routes/Deploys.js';
import { Doctor } from '../src/routes/Doctor.js';
import { Domains } from '../src/routes/Domains.js';
import { Labels } from '../src/routes/Labels.js';
import { Networks } from '../src/routes/Networks.js';
import { Projects } from '../src/routes/Projects.js';
import { Terminals } from '../src/routes/Terminals.js';
import { Volumes } from '../src/routes/Volumes.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: ReactNode }) => children,
  useAuth: () => ({ user: { id: 1, email: 'admin@example.com', isOperator: true }, loading: false }),
}));
const place = vi.hoisted(() => ({ workspaces: [{ id: 2, name: 'Core' }] as Array<{ id: number; name: string }>, setProjectIds: vi.fn(), setLabelIds: vi.fn() }));
vi.mock('../src/lib/workspace.js', async (actual) => ({ ...(await actual<object>()), useWorkspace: () => ({ workspaces: place.workspaces, currentWorkspace: place.workspaces[0] }) }));
vi.mock('../src/lib/projects.js', async (actual) => ({ ...(await actual<object>()), useTagScope: () => ({ setProjectIds: place.setProjectIds, setLabelIds: place.setLabelIds }) }));
vi.mock('../src/components/VolumeBrowser.js', () => ({ VolumeBrowser: ({ volume }: { volume: string }) => <p>files of {volume}</p> }));
vi.mock('../src/components/VolumeBackupsPanel.js', () => ({ VolumeBackupsPanel: ({ volumeName }: { volumeName: string }) => <p>snapshots of {volumeName}</p> }));

const DAY = 86_400_000;
const row = async (text: string) => (await screen.findByText(text)).closest('li')!;
const menu = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
const pick = async (name: string, action: string) => { await menu(name); fireEvent.click(screen.getByRole('button', { name: action })); };
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const confirm = (name: string) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('Domains', () => {
  const domain = (id: number, hostname: string, over: object = {}) => ({ id, hostname, path: '/', serviceId: 5, serviceName: 'shop', port: 80, container: 'c', ssl: true, status: 'active', ...over });
  const show = (list: object[]) => {
    mockOf(api.domains.all).mockResolvedValue(list as never);
    mockOf(api.services.list).mockResolvedValue([{ id: 5, name: 'shop' }] as never);
    renderWithProviders(<Domains />);
  };

  it('says of every address whether it answers, and what is wrong with its certificate', async () => {
    show([
      domain(1, 'ok.example.com', { path: '/api', certExpiresAt: new Date(Date.now() + 60 * DAY).toISOString() }),
      domain(2, 'soon.example.com', { certExpiresAt: new Date(Date.now() + 5 * DAY - 1000).toISOString() }),
      domain(3, 'late.example.com', { certExpiresAt: new Date(Date.now() - 3 * DAY).toISOString() }),
      domain(4, 'new.example.com', { status: 'pending' }),
      domain(5, 'plain.example.com', { ssl: false }),
      domain(6, 'orphan.example.com', { serviceId: null, serviceName: null }),
    ]);
    const ok = await row('ok.example.com/api');
    expect(within(ok).getByRole('link', { name: 'ok.example.com/api' })).toHaveAttribute('href', 'https://ok.example.com/api');
    expect(within(ok).getByRole('link', { name: 'shop' })).toHaveAttribute('href', '/services/5');
    expect(within(ok).getByText('HTTPS')).toBeInTheDocument();
    expect(within(await row('soon.example.com')).getByText('Certificate runs out in 5 days')).toBeInTheDocument();
    expect(within(await row('late.example.com')).getByText(/Certificate ran out/)).toBeInTheDocument();
    // Not routed yet: a link would only fail.
    expect(within(await row('new.example.com')).queryByRole('link', { name: 'new.example.com' })).toBeNull();
    expect(within(await row('plain.example.com')).getByText('No HTTPS')).toBeInTheDocument();
    expect(within(await row('orphan.example.com')).getByText('Its service is gone')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Actions for orphan.example.com' })).toBeNull();
  });

  it('turns HTTPS off, opens the settings of one address and removes it after a question', async () => {
    mockOf(api.domains.list).mockResolvedValue([] as never);
    show([domain(1, 'a.example.com')]);
    await pick('a.example.com', 'Turn HTTPS off');
    await waitFor(() => expect(api.domains.setSsl).toHaveBeenCalledWith(1, false));
    await pick('a.example.com', 'DNS check, redirects and security');
    expect(await screen.findByText('This domain is no longer attached to shop.')).toBeInTheDocument();
    await pick('a.example.com', 'Close its settings');
    expect(screen.queryByText('This domain is no longer attached to shop.')).toBeNull();
    await pick('a.example.com', 'Remove domain');
    expect(api.domains.remove).not.toHaveBeenCalled();
    confirm('Remove');
    await waitFor(() => expect(api.domains.remove).toHaveBeenCalledWith(5, 1));
  });

  it('adds an address, and shows the form at once while there is none', async () => {
    mockOf(api.domains.create).mockResolvedValue({ id: 9, hostname: 'x.example.com' } as never);
    mockOf(api.domains.generate).mockResolvedValue({ hostname: 'shop.free.test', created: true } as never);
    show([]);
    const host = await screen.findByLabelText('Domain');
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    await screen.findByRole('option', { name: 'shop' });
    expect(screen.getByRole('button', { name: /Use a free address/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: '5' } });
    // A pasted URL: its path goes to the path field.
    fireEvent.change(host, { target: { value: 'https://X.example.com/api' } });
    fireEvent.blur(host);
    expect(screen.getByLabelText('Path (optional)')).toHaveValue('/api');
    press('Add domain');
    await waitFor(() => expect(api.domains.create).toHaveBeenCalledWith(5, { hostname: 'x.example.com', path: '/api' }));
    press(/Use a free address/);
    await waitFor(() => expect(api.domains.generate).toHaveBeenCalledWith(5));
  });

  it('puts the form away again when there are addresses', async () => {
    show([domain(1, 'a.example.com')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Add domain' }));
    expect(screen.getByLabelText('Domain')).toBeInTheDocument();
    press('Close');
    expect(screen.queryByLabelText('Domain')).toBeNull();
  });
});

describe('Queue', () => {
  it('parts what runs from what waits, and cancels', async () => {
    const job = (id: number, serviceId: number, serviceName: string, status: string, over: object = {}) => ({ id, serviceId, serviceName, status, commitSha: null, imageDigest: null, message: null, trigger: 'user', createdAt: new Date().toISOString(), startedAt: null, ...over });
    mockOf(api.deploys.approvals).mockResolvedValue({ items: [] } as never);
    mockOf(api.deploys.queue).mockResolvedValue({ count: 4, byStatus: {}, items: [
      job(1, 1, 'shop', 'building', { startedAt: new Date().toISOString(), message: 'Fix the cart\nmore', commitSha: 'abcdef1234' }),
      job(2, 1, 'shop', 'queued'), job(3, 1, 'shop', 'queued'), job(4, 2, 'api', 'brand_new_state'),
    ] } as never);
    renderWithProviders(<Deploys />);
    const running = await screen.findByRole('list', { name: 'Running now' });
    expect(within(running).getByText('Fix the cart')).toBeInTheDocument();
    expect(within(running).getByText('abcdef1')).toBeInTheDocument();
    // A state this panel has never heard of is shown, not hidden.
    expect(within(running).getByText('brand_new_state')).toBeInTheDocument();
    const waiting = screen.getByRole('list', { name: 'Waiting' });
    expect(within(waiting).getByText('2 of 2 for this service')).toBeInTheDocument();
    fireEvent.click(within(waiting).getAllByRole('button', { name: 'Cancel the deploy of shop' })[0]!);
    await waitFor(() => expect(api.deploys.cancel).toHaveBeenCalledWith(1, 2));
  });
});

describe('Networks', () => {
  beforeEach(() => {
    mockOf(api.networks.list).mockResolvedValue({ networks: [
      { name: 'reports', driver: 'overlay', members: ['bi-1'] }, { name: 'nd-svc-shop', driver: 'bridge', members: ['ninedeploy-traefik', 'shop-1'], isManaged: true },
    ] } as never);
    renderWithProviders(<Networks />);
  });

  it('keeps the ones the panel made folded, and asks before it cuts a container off', async () => {
    expect(within(await screen.findByRole('list', { name: 'Your networks' })).getByText('overlay')).toBeInTheDocument();
    expect(screen.getByText('nd-svc-shop')).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Kept by NineDeploy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Detach ninedeploy-traefik' }));
    expect(api.networks.detach).not.toHaveBeenCalled();
    confirm('Detach');
    await waitFor(() => expect(api.networks.detach).toHaveBeenCalledWith({ network: 'nd-svc-shop', container: 'ninedeploy-traefik' }));
    await menu('nd-svc-shop');
    expect(screen.queryByRole('button', { name: 'Delete network' })).toBeNull();
  });

  it('makes one, attaches to it in its row, and deletes it', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'New network' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'bad name' } });
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'mine' } });
    fireEvent.change(screen.getByLabelText('Reaches'), { target: { value: 'overlay' } });
    press('Create');
    await waitFor(() => expect(api.networks.create).toHaveBeenCalledWith({ name: 'mine', driver: 'overlay' }));
    await pick('reports', 'Attach a container');
    fireEvent.change(screen.getByLabelText('Container name'), { target: { value: 'nd-svc-x' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Container name'), { target: { value: 'tool' } });
    press('Attach');
    await waitFor(() => expect(api.networks.attach).toHaveBeenCalledWith({ network: 'reports', container: 'tool' }));
    await pick('reports', 'Delete network');
    confirm('Delete');
    await waitFor(() => expect(api.networks.remove).toHaveBeenCalledWith('reports'));
  });
});

describe('Volumes', () => {
  beforeEach(() => {
    mockOf(api.servers.list).mockResolvedValue([] as never);
    mockOf(api.system.resources).mockResolvedValue({ imagesSummary: { size: '2GB', reclaimable: '500MB (25%)', active: 1, total: 2 } } as never);
    mockOf(api.volumes.list).mockResolvedValue([
      { name: 'nd-db-small', sizeBytes: 1024, owner: { id: 5, kind: 'database', name: 'small', engine: 'postgres' }, inUse: true },
      { name: 'nd-svc-big', sizeBytes: 4096, owner: { id: 7, kind: 'service', name: 'big', engine: null }, inUse: false },
      { name: 'nd-db-old', sizeBytes: 100, owner: null, inUse: false },
    ] as never);
    renderWithProviders(<Volumes />);
  });

  it('lists the biggest first, and what lost its owner apart', async () => {
    const owned = await screen.findByRole('list', { name: 'In your services and databases' });
    expect(within(owned).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['big', '/services/7'], ['small', '/databases/5']]);
    expect(within(screen.getByRole('list', { name: 'Left behind' })).getByText('nd-db-old')).toBeInTheDocument();
    // Docker refuses to delete what a running container holds.
    await menu('nd-db-small');
    expect(screen.queryByRole('button', { name: 'Delete volume' })).toBeNull();
    press('Browse its files');
    expect(screen.getByText('files of nd-db-small')).toBeInTheDocument();
    await pick('nd-svc-big', 'Snapshots');
    expect(screen.getByText('snapshots of nd-svc-big')).toBeInTheDocument();
    await pick('nd-svc-big', 'Close its snapshots');
    expect(screen.queryByText('snapshots of nd-svc-big')).toBeNull();
  });

  it('frees space: one volume, all that is left behind, and old images', async () => {
    mockOf(api.volumes.prune).mockResolvedValue({ deleted: 1, freedBytes: 100 } as never);
    await pick('nd-db-old', 'Delete volume');
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'nd-db-old' } });
    confirm('Delete');
    await waitFor(() => expect(api.volumes.remove).toHaveBeenCalledWith('nd-db-old'));
    press(/Delete them all/);
    confirm('Prune all');
    await waitFor(() => expect(api.volumes.prune).toHaveBeenCalled());
    expect(await screen.findByText(/500MB \(25%\) of it can be freed/)).toBeInTheDocument();
    press('Free it up');
    await waitFor(() => expect(api.system.pruneImages).toHaveBeenCalled());
  });

  it('makes one, with a name the panel can manage', async () => {
    mockOf(api.volumes.create).mockResolvedValue({ name: 'nd-svc-new' } as never);
    fireEvent.click(await screen.findByRole('button', { name: 'New volume' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'new' } });
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'nd-svc-new' } });
    press('Create');
    await waitFor(() => expect(api.volumes.create).toHaveBeenCalledWith({ name: 'nd-svc-new' }));
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull());
  });
});

describe('Projects and labels', () => {
  const project = (id: number, name: string, over: object = {}) => ({ id, name, slug: name, description: null, workspaceId: 2, serviceCount: 1, databaseCount: 0, privateNetwork: false, updatedAt: '2026-01-01T00:00:00Z', ...over });
  afterEach(() => { place.workspaces = [{ id: 2, name: 'Core' }]; });

  it('names the workspace of a project only when there are several', async () => {
    mockOf(api.projects.list).mockResolvedValue([project(1, 'shop', { databaseCount: 2, privateNetwork: true, description: 'The store' }), project(2, 'free', { workspaceId: null, serviceCount: 0 })] as never);
    const { unmount } = renderWithProviders(<Projects />);
    const shop = await row('shop');
    for (const text of ['1 service', '2 databases', 'Private network', 'The store']) expect(within(shop).getByText(text)).toBeInTheDocument();
    expect(within(shop).queryByText('Core')).toBeNull();
    fireEvent.click(within(shop).getByRole('button', { name: 'shop' }));
    expect(place.setProjectIds).toHaveBeenCalledWith([1]);
    await menu('free');
    expect(screen.queryByRole('button', { name: 'Who has access' })).toBeNull();
    press('Delete project');
    confirm('Delete');
    await waitFor(() => expect(api.projects.remove).toHaveBeenCalledWith(2));
    unmount();
    place.workspaces = [{ id: 2, name: 'Core' }, { id: 3, name: 'Side' }];
    renderWithProviders(<Projects />);
    expect(within(await row('shop')).getByText('Core')).toBeInTheDocument();
  });

  it('edits and deletes a label, and shows the services that carry it', async () => {
    const label = (id: number, name: string, over: object = {}) => ({ id, name, workspaceId: null, color: 'emerald', serviceCount: 4, updatedAt: '2026-01-01T00:00:00Z', ...over });
    mockOf(api.labels.list).mockResolvedValue([label(1, 'production'), label(2, 'client', { workspaceId: 2, serviceCount: 1 })] as never);
    renderWithProviders(<Labels />);
    expect(within(await row('production')).getByText('In every workspace')).toBeInTheDocument();
    expect(within(await row('client')).getByText('Core')).toBeInTheDocument();
    press('production');
    expect(place.setLabelIds).toHaveBeenCalledWith([1]);
    await pick('client', 'Edit label');
    expect(screen.getByLabelText('Name')).toHaveValue('client');
    press('Cancel');
    await pick('client', 'Delete label');
    confirm('Delete');
    await waitFor(() => expect(api.labels.remove).toHaveBeenCalledWith(2));
  });
});

describe('Terminal sessions', () => {
  it('parts the open ones from the closed, and ends one after a question', async () => {
    const session = (id: number, targetLabel: string, over: object = {}) => ({ id, status: 'ended', targetKind: 'service', targetLabel, serverId: null, userId: 1, userEmail: 'a@example.com', clientIp: '10.0.0.1', startedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', durationMs: 65_000, bytesIn: 1, bytesOut: 1, exitCode: null, endReason: 'idle', ...over });
    mockOf(api.terminals.list).mockResolvedValue({ items: [session(1, 'panel host', { status: 'active', targetKind: 'host', durationMs: null, endReason: null, userEmail: null, serverId: 4 }), session(2, 'web')], nextBefore: null } as never);
    mockOf(api.terminals.terminate).mockResolvedValue({ wasLive: true } as never);
    renderWithProviders(<Terminals />);
    const open = await screen.findByRole('list', { name: 'Open now' });
    expect(within(open).getByText(/The server itself/)).toHaveTextContent('The server itself, node #4');
    expect(within(open).getByText(/Someone who was deleted/)).toBeInTheDocument();
    const closed = screen.getByRole('list', { name: 'Closed' });
    for (const text of ['1m 5s', 'idle timeout']) expect(within(closed).getByText(text)).toBeInTheDocument();
    expect(within(closed).queryByRole('button')).toBeNull();
    fireEvent.click(within(open).getByRole('button', { name: 'Terminate' }));
    confirm('Terminate');
    await waitFor(() => expect(api.terminals.terminate).toHaveBeenCalledWith(1));
  });
});

describe('Doctor', () => {
  const finding = (id: string, severity: string, over: object = {}) => ({ id, kind: 'k', severity, title: `title ${id}`, detail: `detail ${id}`, target: { type: 'container', name: id, id: null }, action: null, sizeBytes: null, ...over });
  const scan = (findings: object[], reclaimableBytes = 0) => {
    mockOf(api.doctor.scan).mockResolvedValue({ healthy: findings.length === 0, findings, totals: { findings: findings.length, reclaimableBytes }, host: { diskUsedPercent: 42, dockerImagesBytes: 0, dockerVolumesBytes: 0, dockerBuildCacheBytes: 0 } } as never);
    return renderWithProviders(<Doctor />);
  };

  it('puts the verdict in the title', async () => {
    let view = scan([]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Your servers are healthy' })).toBeInTheDocument();
    expect(screen.getByText('The disk is 42% full.')).toBeInTheDocument();
    view.unmount();
    view = scan([finding('a', 'info')], 2048);
    expect(await screen.findByRole('heading', { level: 1, name: 'Your servers are healthy' })).toBeInTheDocument();
    expect(screen.getByText('The disk is 42% full. 2.0 KB of it can be freed.')).toBeInTheDocument();
    view.unmount();
    view = scan([finding('a', 'warn')]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Something needs a look' })).toBeInTheDocument();
    view.unmount();
    scan([finding('a', 'warn'), finding('b', 'critical')]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Something is broken' })).toBeInTheDocument();
  });

  it('fixes at once what is harmless, and asks before it removes', async () => {
    mockOf(api.doctor.fix).mockResolvedValue({ action: 'x', report: null } as never);
    scan([finding('safe', 'warn', { action: 'restart' }), finding('gone', 'info', { action: 'delete_volume', sizeBytes: 2048 })]);
    expect(within(await screen.findByRole('list', { name: 'Can be tidied up' })).getByText('2.0 KB')).toBeInTheDocument();
    press('Fix title gone');
    expect(api.doctor.fix).not.toHaveBeenCalled();
    confirm('Fix it');
    await waitFor(() => expect(api.doctor.fix).toHaveBeenCalledWith({ findingId: 'gone' }));
  });
});
