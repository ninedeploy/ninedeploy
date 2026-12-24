import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Service } from '@ninedeploy/sdk';
import type { YardItem } from '../src/components/YardScene.js';
import { api } from '../src/lib/api.js';
import { ServiceOverview } from '../src/routes/service/ServiceOverview.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
const drawn = vi.hoisted(() => ({ items: [] as unknown[], links: [] as unknown[] }));
vi.mock('../src/components/YardScene.js', () => ({
  YardScene: (props: { items: unknown[]; links: unknown[] }) => {
    drawn.items = props.items;
    drawn.links = props.links;
    return <div data-testid="yard" />;
  },
}));

const svc = {
  id: 1, name: 'shop', slug: 'shop', type: 'docker', status: 'running', runtimeId: 'shop-3', image: 'nginx:1.27', repoUrl: null, branch: 'main', port: 80,
  healthPath: '/', replicas: 1, autoscale: null, commitSha: null, cpuLimitMilli: null, cpuShares: null, memLimitMb: null, asleepAt: null,
} as unknown as Service;
const show = (over: Partial<Service> = {}) => renderWithProviders(<ServiceOverview svc={{ ...svc, ...over } as Service} />);
const wide = (matches: boolean) => vi.stubGlobal('matchMedia', () => ({ matches, addEventListener() {}, removeEventListener() {} }));

beforeEach(() => {
  wide(true);
  mockOf(api.deploys.list).mockResolvedValue([] as never);
  mockOf(api.stats.snapshot).mockResolvedValue({ containers: [{ refId: 1, kind: 'service', cpuPct: 12.34, memMb: 200, memLimitMb: 512 }] } as never);
  mockOf(api.stats.metrics).mockResolvedValue({ points: [{ value: 1 }, { value: 3 }, { value: 2 }] } as never);
  mockOf(api.topology.get).mockResolvedValue({
    domains: [{ id: 1, serviceId: 1 }], attachments: [{ serviceId: 1, databaseId: 7 }, { serviceId: 2, databaseId: 8 }, { serviceId: 1, databaseId: 9 }],
    databases: [{ id: 7, name: 'orders', status: 'running' }, { id: 8, name: 'other', status: 'running' }, { id: 9, name: 'cache', status: 'error' }],
  } as never);
});
afterEach(() => vi.unstubAllGlobals());

describe('ServiceOverview', () => {
  it('shows what the service uses now over what it used before, and asks for a longer range', async () => {
    const { container } = show();
    expect(await screen.findByText('12.3%')).toBeInTheDocument();
    expect(screen.getByText('200.0 / 512 MiB')).toBeInTheDocument();
    await waitFor(() => expect(container.querySelectorAll('svg path[vector-effect]')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Service metric history range'), { target: { value: '1440' } });
    await waitFor(() => expect(api.stats.metrics).toHaveBeenCalledWith(1, { kind: 'cpu', minutes: 1440 }));
  });

  it('says that a sample is missing instead of drawing nothing without a word', async () => {
    mockOf(api.stats.snapshot).mockRejectedValue(new Error('down'));
    mockOf(api.stats.metrics).mockRejectedValue(new Error('down'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Live resource sample is unavailable');
    expect(await screen.findByText('CPU history unavailable')).toBeInTheDocument();
    expect(screen.getByText('Memory history unavailable')).toBeInTheDocument();
  });

  it('a service that never ran has one line, and the range stays for an older history', async () => {
    mockOf(api.stats.metrics).mockResolvedValue({ points: [] } as never);
    show({ status: 'idle', runtimeId: null });
    expect(await screen.findByText('CPU and memory show up here once the service runs.')).toBeInTheDocument();
    expect(screen.queryByText('Offline')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Service metric history range')).toBeInTheDocument();
    expect(await screen.findByText('No deployments yet for this service.')).toBeInTheDocument();
  });

  it('stands the service in the yard with its own databases only, each in its state', async () => {
    show();
    await waitFor(() => expect((drawn.items as YardItem[]).map((i) => `${i.name} ${i.state}`)).toEqual(['shop live', 'orders live', 'cache bad']));
    expect((drawn.items as YardItem[])[1]!.to).toBe('/databases/7');
    expect(drawn.links).toEqual([{ from: 'gate', to: 'service' }, { from: 'service', to: 'database:7' }, { from: 'service', to: 'database:9' }]);
  });

  it.each([['asleep', { asleepAt: '2026-12-24T00:00:00Z' }], ['bad', { status: 'error' }], ['busy', { status: 'deploying' }], ['off', { status: 'stopped' }]])('draws it %s', async (state, over) => {
    show(over as Partial<Service>);
    await waitFor(() => expect((drawn.items as YardItem[])[0]!.state).toBe(state));
  });

  it('leaves the scene out on a phone', async () => {
    wide(false);
    show();
    await screen.findByText('12.3%');
    expect(screen.queryByTestId('yard')).not.toBeInTheDocument();
  });

  it('a running deploy says since when it runs', async () => {
    mockOf(api.deploys.list).mockResolvedValue([{ id: 3, status: 'building', commitSha: null, message: null, startedAt: new Date(Date.now() - 180_000).toISOString(), finishedAt: null }] as never);
    show();
    expect(await screen.findByText(/A deploy is under way/)).toHaveTextContent('A deploy is under way, started 3 minutes ago');
  });
});
