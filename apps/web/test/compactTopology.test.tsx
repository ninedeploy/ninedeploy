import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.js';
import { Topology } from '../src/routes/Topology.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
const authState = vi.hoisted(() => ({ isOperator: true }));
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: authState.isOperator }, loading: false })),
}));

const flow = vi.hoisted(() => ({ setViewport: vi.fn(), getViewport: vi.fn(() => ({ x: 7, y: 8, zoom: 0.9 })), zoomIn: vi.fn(), zoomOut: vi.fn() }));
vi.mock('@xyflow/react', async () => {
  const { useEffect } = await import('react');
  type Any = Record<string, any>;
  return {
    ReactFlow: ({ nodes, edges, nodeTypes, edgeTypes, onInit, onPaneClick, children }: Any) => {
      useEffect(() => { onInit(); }, []);
      return (
        <div>
          <button type="button" onClick={onPaneClick}>pane</button>
          {nodes.map((n: Any) => { const Node = nodeTypes[n.type]; return <div key={n.id} data-testid={n.id}><Node id={n.id} data={n.data} /></div>; })}
          <svg aria-hidden="true">{edges.map((e: Any) => { const Road = edgeTypes[e.type]; return <g key={e.id} data-testid={e.id}><Road id={e.id} data={e.data} /></g>; })}</svg>
          {children}
        </div>
      );
    },
    ReactFlowProvider: ({ children }: Any) => <>{children}</>,
    Background: () => null, Handle: () => null, Panel: ({ children }: Any) => <>{children}</>,
    BaseEdge: ({ style }: Any) => <path style={style} />, getBezierPath: () => ['M0 0L1 1'],
    MiniMap: () => null, BackgroundVariant: { Dots: 'dots' }, Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
    applyNodeChanges: vi.fn(), applyEdgeChanges: vi.fn(), useReactFlow: () => flow,
  };
});

const graph = {
  services: [
    { id: 1, name: 'shop', slug: 'shop', status: 'running', type: 'docker', image: null, port: 3000, runtimeId: 'shop-1', volumeMount: null },
    { id: 2, name: 'worker', slug: 'worker', status: 'stopped', type: 'docker', image: null, port: null, runtimeId: null, volumeMount: null },
  ],
  databases: [{ id: 5, name: 'orders', status: 'running', engine: 'postgres', host: null }, { id: 6, name: 'spare', status: 'error', engine: 'redis', host: null }],
  domains: [{ id: 10, serviceId: 1, hostname: 'shop.example.com', ssl: true }, { id: 11, serviceId: 1, hostname: '*.example.com', ssl: false }],
  attachments: [{ id: 20, serviceId: 1, databaseId: 5, envAlias: 'DATABASE_URL' }],
  volumes: [
    { name: 'nd-svc-shop-data', owner: { kind: 'service', refId: 1, name: 'shop' } },
    { name: 'nd-db-orders-data', owner: { kind: 'database', refId: 5, name: 'orders' } }, { name: 'ghost', owner: null },
  ],
  networks: [{ name: 'ninedeploy', driver: 'bridge', containers: ['shop-1'] }, { name: 'other', driver: 'bridge', containers: ['x'] }],
  gateway: { name: 'gw', network: 'ninedeploy', running: true },
};
const screenIs = (query: string) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes(query), addEventListener() {}, removeEventListener() {} }));
const place = (name: RegExp) => screen.getByRole('button', { name });
const dimmed = (id: string) => within(screen.getByTestId(id)).getByRole('button').className.includes('opacity-30');

describe('topology in the compact layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.isOperator = true;
    localStorage.setItem('ninedeploy_layout', 'compact');
    screenIs('nothing');
    mockOf(api.topology.get).mockResolvedValue(graph as never);
    mockOf(api.volumes.list).mockResolvedValue([{ name: 'nd-db-orders-data', sizeBytes: 2048, owner: null, inUse: true }] as never);
    mockOf(api.stats.snapshot).mockResolvedValue({ host: null, containers: [{ kind: 'service', refId: 1, refName: 'shop', name: 'shop-1', cpuPct: 3.5, memMb: 220, memLimitMb: null }] } as never);
  });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.removeItem('ninedeploy_layout'); });

  it('names every place with what it uses, and says which have no link', async () => {
    renderWithProviders(<Topology />);
    expect(await screen.findByRole('button', { name: 'shop, 220 MB, CPU 3.5%' })).toBeInTheDocument();
    expect(place(/^worker, not running/)).toBeInTheDocument();
    expect(screen.getByText('No address and no link to anything else')).toBeInTheDocument();
    // A light runs only where both ends run.
    expect(screen.getByTestId('road-address-10').querySelector('animateMotion')).not.toBeNull();
  });

  it('lights the whole way of a pick, shows it beside the picture, and returns to where the person was', async () => {
    renderWithProviders(<Topology />);
    await screen.findByRole('button', { name: /^orders/ });
    flow.setViewport.mockClear();
    fireEvent.click(place(/^orders/));
    expect(place(/^orders/)).toHaveAttribute('aria-pressed', 'true');
    expect(['address-10', 'service-1', 'database-5'].map(dimmed)).toEqual([false, false, false]);
    expect(['service-2', 'database-6'].map(dimmed)).toEqual([true, true]);
    const beside = screen.getByRole('region', { name: 'orders' });
    expect(beside).toHaveTextContent('PostgreSQL');
    expect(beside).toHaveTextContent('nd-db-orders-data (2.0 KB)');
    expect(within(beside).getByRole('link', { name: 'Open the database' })).toHaveAttribute('href', '/databases/5');
    expect(flow.setViewport).toHaveBeenCalledTimes(1);

    // A name in the panel is picked in turn: the service, with its networks and addresses.
    fireEvent.click(within(beside).getByRole('button', { name: 'shop' }));
    const service = screen.getByRole('region', { name: 'shop' });
    expect(service).toHaveTextContent('ninedeploy');
    expect(service).not.toHaveTextContent('other');
    expect(within(service).getByRole('link', { name: 'Open the service' })).toHaveAttribute('href', '/services/1');

    fireEvent.click(within(service).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: 'shop' })).not.toBeInTheDocument();
    expect(flow.setViewport).toHaveBeenLastCalledWith({ x: 7, y: 8, zoom: 0.9 }, { duration: 450 });
  });

  it('visits an address, but not a wildcard', async () => {
    renderWithProviders(<Topology />);
    fireEvent.click(await screen.findByRole('button', { name: 'shop.example.com' }));
    expect(screen.getByRole('link', { name: /Visit it/ })).toHaveAttribute('href', 'https://shop.example.com');
    fireEvent.click(place(/^\*\.example\.com/));
    expect(screen.queryByRole('link', { name: /Visit it/ })).not.toBeInTheDocument();
    expect(screen.getByText('none, plain HTTP')).toBeInTheDocument();
    fireEvent.click(place(/^\*\.example\.com/));
    expect(screen.queryByText('none, plain HTTP')).not.toBeInTheDocument();
  });

  it('finds a service by name; the controls and an empty spot work; a pick that is gone lets go', async () => {
    const { queryClient } = renderWithProviders(<Topology />);
    fireEvent.change(await screen.findByLabelText('Focus service'), { target: { value: 'service-2' } });
    expect(screen.getByRole('region', { name: 'worker' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(flow.zoomIn).toHaveBeenCalled();
    expect(flow.zoomOut).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Fit to view' }));
    expect(screen.queryByRole('region', { name: 'worker' })).not.toBeInTheDocument();
    fireEvent.click(place(/^worker/));
    fireEvent.click(screen.getByText('pane'));
    expect(screen.queryByRole('region', { name: 'worker' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Focus service'), { target: { value: 'service-2' } });
    fireEvent.change(screen.getByLabelText('Focus service'), { target: { value: '' } });
    fireEvent.click(place(/^worker/));
    mockOf(api.topology.get).mockResolvedValue({ ...graph, services: [graph.services[0]] } as never);
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['topology'] }); });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'worker' })).not.toBeInTheDocument());
  });

  it('says that no address answers while the proxy is down, and no light runs from one', async () => {
    mockOf(api.topology.get).mockResolvedValue({ ...graph, gateway: { ...graph.gateway, running: false } } as never);
    renderWithProviders(<Topology />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The proxy is not running');
    expect(screen.getByTestId('road-address-10').querySelector('animateMotion')).toBeNull();
    expect(screen.getByTestId('road-database-1-5').querySelector('animateMotion')).not.toBeNull();
  });

  it('runs no light for a person who asked for less motion', async () => {
    screenIs('prefers-reduced-motion');
    renderWithProviders(<Topology />);
    fireEvent.click(await screen.findByRole('button', { name: /^orders/ }));
    expect(document.querySelector('animateMotion')).toBeNull();
    expect(flow.setViewport.mock.calls.every(([, how]) => how.duration === 0)).toBe(true);
  });

  it('is a list on a narrow screen', async () => {
    screenIs('1023px');
    renderWithProviders(<Topology />);
    expect(await screen.findByRole('link', { name: 'shop' })).toHaveAttribute('href', '/services/1');
    expect(screen.getByText('shop.example.com')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'orders' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'spare' })).toHaveAttribute('href', '/databases/6');
    expect(screen.queryByLabelText('Focus service')).not.toBeInTheDocument();
  });

  it('counts the volumes nothing owns, for operators', async () => {
    const first = renderWithProviders(<Topology />);
    expect(await screen.findByText(/^1 volume belongs to no service/)).toBeInTheDocument();
    first.unmount();
    mockOf(api.topology.get).mockResolvedValue({ ...graph, volumes: [...graph.volumes, { name: 'ghost2', owner: null }] } as never);
    const second = renderWithProviders(<Topology />);
    expect(await screen.findByText(/^2 volumes belong to no service/)).toBeInTheDocument();
    second.unmount();
    authState.isOperator = false;
    renderWithProviders(<Topology />);
    await screen.findByRole('button', { name: /^orders/ });
    expect(screen.queryByText(/belong to no service/)).not.toBeInTheDocument();
  });

  it('refreshes and exports from the menu, and covers failure, waiting and nothing to draw', async () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    const ok = renderWithProviders(<Topology />);
    await screen.findByRole('button', { name: /^orders/ });
    fireEvent.click(screen.getByRole('button', { name: 'Topology actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export as JSON' }));
    expect(createObjectURL).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Topology actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(api.topology.get).toHaveBeenCalledTimes(2);
    ok.unmount();

    mockOf(api.topology.get).mockResolvedValue({ ...graph, services: [], databases: [], domains: [], attachments: [], volumes: [] } as never);
    const none = renderWithProviders(<Topology />);
    expect(await screen.findByText('Nothing to draw yet')).toBeInTheDocument();
    none.unmount();

    mockOf(api.topology.get).mockRejectedValue(new Error('boom'));
    renderWithProviders(<Topology />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Couldn't load infrastructure topology/)).toBeInTheDocument();
  });
});
