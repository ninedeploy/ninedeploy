import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocation } from 'react-router';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { Home } from '../src/routes/Home.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/theme.js', async () => (await import('./apiMock.js')).createThemeMock());
vi.mock('../src/lib/auth.js', async () => (await import('./apiMock.js')).createAuthMock());

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname} {JSON.stringify(location.state)}</div>;
}
const show = () => renderWithProviders(<><Home /><Where /></>);

const service = (id: number, name: string, over: object = {}) => ({
  serviceId: id, name, slug: name, type: 'docker', status: 'running', healthy: true, responseMs: 5, port: 80, runtimeId: `${name}-1`, commitSha: null, lastDeploy: '2026-01-01T00:00:00Z', ...over,
});
const stats = { services: 3, databases: 1, deployments: 1, domains: 1, webhooks: 0, running: 3, stopped: 0, errored: 0, dbRunning: 1, containers: 3 };
const graph = (dbStatus = 'running') => ({
  services: [], databases: [{ id: 5, name: 'orders', engine: 'postgres', status: dbStatus, host: null }],
  attachments: [{ serviceId: 1, databaseId: 5 }], domains: [{ id: 1, serviceId: 1, hostname: 'shop.example.com', ssl: true }], volumes: [], networks: [], gateway: { name: 't', network: 'n', running: true },
});
const host = { load1: 1, cpuCores: 4, memUsedBytes: 90, memTotalBytes: 100, diskUsedBytes: 75, diskTotalBytes: 100 };

describe('Home', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator: true }, loading: false });
    mockOf(api.dashboard.get).mockResolvedValue({ stats, health: [service(1, 'shop'), service(2, 'api'), service(3, 'docs')], recentDeploys: [] });
    mockOf(api.stats.snapshot).mockResolvedValue({ host, containers: [{ kind: 'service', refId: 1, cpuPct: 2.34, memMb: 128 }] });
    mockOf(api.topology.get).mockResolvedValue(graph());
    mockOf(api.services.list).mockResolvedValue([]);
  });
  const rows = async () => (await within(await screen.findByRole('region', { name: 'Services' })).findAllByRole('listitem')).map((li) => li.textContent);

  it('says that all is well, lists the services and measures the server', async () => {
    show();
    expect(await screen.findByRole('heading', { level: 1, name: 'All systems operational' })).toBeInTheDocument();
    expect(screen.getByText('3 of 3 services running, 1 databases.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('2.3%')).toBeInTheDocument());
    const server = screen.getByRole('region', { name: 'This server' });
    expect(within(server).getAllByRole('definition').map((d) => d.textContent)).toEqual(['25%', '90%', '75%']);
  });

  it('puts what needs a look first, and does not count a sleeping service', async () => {
    mockOf(api.dashboard.get).mockResolvedValue({
      stats, recentDeploys: [],
      health: [service(1, 'shop'), service(2, 'nap', { healthy: false }), service(3, 'broken', { status: 'error', healthy: false }), service(4, 'mute', { healthy: false }), service(5, 'fresh', { status: 'deploying', healthy: false }), service(6, 'parked', { status: 'stopped', healthy: false })],
    });
    mockOf(api.services.list).mockResolvedValue([{ id: 2, asleepAt: '2026-01-01T00:00:00Z' }]);
    show();
    expect(await screen.findByRole('heading', { level: 1, name: '2 services need attention' })).toBeInTheDocument();
    await waitFor(async () => expect((await rows()).map((text) => /^(shop|nap|broken|mute|fresh|parked)/.exec(text!)?.[0])).toEqual(['broken', 'mute', 'fresh', 'shop', 'nap', 'parked']));
    expect((await rows())[1]).toContain('not answering');
  });

  it.each([['error', '1 database needs attention'], ['stopped', 'All systems operational'], ['creating', 'All systems operational']])('a database in state %s: %s', async (status, title) => {
    mockOf(api.topology.get).mockResolvedValue(graph(status));
    show();
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  });

  it('names one sick service in the singular, and several databases', async () => {
    mockOf(api.dashboard.get).mockResolvedValue({ stats, health: [service(1, 'shop', { status: 'error' })], recentDeploys: [] });
    const first = show();
    expect(await screen.findByRole('heading', { level: 1, name: '1 service needs attention' })).toBeInTheDocument();
    first.unmount();
    mockOf(api.dashboard.get).mockResolvedValue({ stats, health: [service(1, 'shop')], recentDeploys: [] });
    mockOf(api.topology.get).mockResolvedValue({ ...graph('error'), databases: [1, 2].map((id) => ({ id, name: `d${id}`, engine: 'redis', status: 'error', host: null })) });
    show();
    expect(await screen.findByRole('heading', { level: 1, name: '2 databases need attention' })).toBeInTheDocument();
    // The page says where: each one has a row, above the services.
    const list = screen.getByRole('region', { name: 'Services' });
    expect(within(list).getByRole('link', { name: 'd1' })).toHaveAttribute('href', '/databases/1');
    expect((await rows()).map((text) => text!.slice(0, 2))).toEqual(['d1', 'd2', 'sh']);
  });

  it('carries what was typed to the New page', async () => {
    show();
    fireEvent.change(await screen.findByRole('textbox', { name: 'What do you want to deploy?' }), { target: { value: 'github.com/a/b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/new {"from":"github.com/a/b"}');
  });

  it('an empty server invites the first deploy, and a member sees no operator action', async () => {
    mockOf(useAuth).mockReturnValue({ user: { id: 2, isOperator: false }, loading: false });
    mockOf(api.dashboard.get).mockResolvedValue({ stats: { ...stats, services: 0, databases: 0 }, health: [], recentDeploys: [] });
    show();
    expect(await screen.findByRole('heading', { level: 1, name: 'Deploy your first app' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Services' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Demo/ })).not.toBeInTheDocument();
  });

  it('offers a retry when the server does not answer', async () => {
    mockOf(api.dashboard.get).mockRejectedValue(new Error('down'));
    show();
    expect(await screen.findByText("Couldn't load the dashboard")).toBeInTheDocument();
  });

  it('imports a bundle, and says why one was refused', async () => {
    mockOf(api.services.importBundle).mockResolvedValue({ serviceId: 9 });
    show();
    const input = await screen.findByLabelText('Import service');
    fireEvent.change(input, { target: { files: [new File(['not json'], 'x.json')] } });
    expect(await screen.findByText(/Import failed/)).toBeInTheDocument();
    fireEvent.change(input, { target: { files: [new File(['{}'], 'x.json')] } });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/services/9'));
    fireEvent.change(input, { target: { files: [] } });
    fireEvent.click(screen.getByRole('button', { name: /Import/ }));
  });

  it('loads the demo, and says when it could not', async () => {
    mockOf(api.demo.seed).mockRejectedValueOnce(new Error('no')).mockResolvedValue({ services: [{ name: 'demo-web' }] });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Load Next.js Demo/ }));
    expect(await screen.findByText('Could not create the demo')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Load Next.js Demo/ }));
    expect(await screen.findByText(/first build queued for demo-web/)).toBeInTheDocument();
  });
});
