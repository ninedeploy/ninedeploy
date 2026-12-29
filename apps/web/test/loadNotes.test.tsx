import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Service } from '@ninedeploy/sdk';
import { DatabaseSection } from '../src/routes/manifestCreator/sections/DatabaseSection.js';
import { AiProposalCard } from '../src/routes/service/AiProposalCard.js';
import { ServiceHeader } from '../src/routes/service/ServiceHeader.js';
import { ServiceRows } from '../src/routes/service/ServiceRows.js';
import { PortMappingsCard } from '../src/routes/service/PortMappingsCard.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});

const svc = { id: 4, name: 'shop', type: 'docker', status: 'running', image: 'nginx', port: 3000, serverId: null, portMappings: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }] } as unknown as Service;
const down = new Error('HTTP 500');

/** A part that did not load says so and loads on a press; before, it looked like there was nothing. */
describe('a part that could not be loaded', () => {
  beforeEach(() => vi.clearAllMocks());

  it('the header and the list of services: domains', async () => {
    mockOf(api.domains.all).mockRejectedValueOnce(down).mockResolvedValue([{ id: 1, serviceId: 4, hostname: 'shop.test', ssl: true, path: '/' }] as never);
    const actions = { deploy: vi.fn(), deploying: false, clone: vi.fn(), exportFile: vi.fn(), moving: false };
    const view = renderWithProviders(<ServiceHeader svc={svc} actions={actions} sleep={null} />);
    expect(await screen.findByText('The domains could not be loaded.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('shop.test')).toBeInTheDocument();
    expect(screen.queryByText('The domains could not be loaded.')).toBeNull();
    view.unmount();

    mockOf(api.domains.all).mockRejectedValueOnce(down);
    renderWithProviders(<ServiceRows services={[svc]} stats={[]} togglingId={null} onToggle={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('shop.test')).toBeInTheDocument();
  });

  it('an AI proposal: the current value is unknown, not empty', async () => {
    mockOf(api.services.get).mockRejectedValueOnce(down).mockResolvedValue(svc as never);
    renderWithProviders(<AiProposalCard serviceId={4} proposal={{ settings: { port: 8080 } } as never} onDeployed={vi.fn()} />);
    expect(screen.getByText('?')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('3000')).toBeInTheDocument();
    expect(screen.queryByText('?')).toBeNull();
  });

  it('port mappings: the addresses of the host', async () => {
    mockOf(api.services.get).mockResolvedValue(svc as never);
    mockOf(api.services.hostAddresses).mockRejectedValue(down);
    renderWithProviders(<PortMappingsCard serviceId={4} svc={svc} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.services.hostAddresses).toHaveBeenCalledTimes(2));
  });

  it('the manifest page: the databases', async () => {
    mockOf(api.databases.list).mockRejectedValueOnce(down).mockResolvedValue([{ slug: 'main-db', engine: 'postgres' }] as never);
    renderWithProviders(<DatabaseSection value={undefined} onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('main-db')).toBeInTheDocument();
  });
});
