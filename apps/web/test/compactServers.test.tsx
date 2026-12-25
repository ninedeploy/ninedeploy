import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Servers } from '../src/routes/Servers.js';
import { Tunnels } from '../src/routes/Tunnels.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: ReactNode }) => children,
  useAuth: () => ({ user: { id: 1, isOperator: true }, loading: false }),
}));
vi.mock('../src/components/terminal/TerminalPanel.js', () => ({ TerminalPanel: ({ title }: { title: string }) => <p>{title}</p> }));
vi.mock('../src/components/ServerNodePanel.js', async (actual) => ({ ...(await actual<object>()), ServerNodePanel: ({ server }: { server: { name: string } }) => <p>inside {server.name}</p> }));

const row = async (text: string) => (await screen.findByText(text)).closest('li')!;
const menu = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('Servers', () => {
  const node = (id: number, name: string, over: object = {}) => ({ id, name, host: '10.0.0.5', port: 4600, status: 'online', lastSeenAt: null, terminal: { container: true, host: true, reason: null }, ...over });
  const show = (list: object[], shells = false) => {
    mockOf(api.servers.list).mockResolvedValue(list as never);
    mockOf(api.terminals.settings.get).mockResolvedValue({ hostTerminalEnabled: shells, hostTerminalForbiddenByEnv: false } as never);
    renderWithProviders(<Servers />);
  };

  it('always lists the server the panel is on', async () => {
    show([]);
    const here = await row('This server');
    expect(within(here.closest('ul')!).getAllByRole('listitem')).toHaveLength(1);
    await menu('This server');
    // No host shell while they are off.
    expect(screen.queryByRole('button', { name: 'Panel host shell' })).toBeNull();
    press('Add server');
    expect(screen.getByText('SSH Zero-Touch Onboarding')).toBeInTheDocument();
    press('Hide form');
    expect(screen.queryByText('SSH Zero-Touch Onboarding')).toBeNull();
  });

  it('says how each node stands, and keeps its details closed', async () => {
    const old = { container: false, host: false, reason: 'too old' };
    show([
      node(1, 'near', { agent: { version: '0.24.0', capabilities: [], checkedAt: null } }),
      node(2, 'aged', { terminal: old }),
      node(3, 'gone', { status: 'offline', terminal: old }),
      node(4, 'member', { swarmNodeId: 'abc' }),
    ], true);
    expect(within(await row('near')).getByText('Connected')).toBeInTheDocument();
    expect(within(await row('aged')).getByText('Its agent is too old for terminals')).toBeInTheDocument();
    // Nobody knows how old the agent of a node is that never answered.
    expect(within(await row('gone')).getByText('Not reachable')).toBeInTheDocument();
    expect(within(await row('gone')).queryByText('Its agent is too old for terminals')).toBeNull();
    expect(screen.queryByText('inside near')).toBeNull();
    press('Details of near');
    expect(screen.getByText('inside near')).toBeInTheDocument();
    press('Details of near');
    expect(screen.queryByText('inside near')).toBeNull();
    await menu('near');
    press('Test connectivity');
    await waitFor(() => expect(api.servers.test).toHaveBeenCalledWith(1));
    await menu('near');
    press('Open a root shell');
    expect(screen.getByText('near · host shell')).toBeInTheDocument();
    await menu('This server');
    press('Panel host shell');
    expect(screen.getByText('panel host · host shell')).toBeInTheDocument();
    mockOf(api.servers.bootstrapLogs).mockResolvedValue({ logs: ['installing docker'] } as never);
    await menu('near');
    press('View bootstrap logs');
    expect(await screen.findByText('installing docker')).toBeInTheDocument();
    press('Close Logs');
    await menu('member');
    expect(screen.getByRole('button', { name: 'In the swarm: make it leave first' })).toBeDisabled();
    await menu('gone');
    press('Remove server');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.servers.remove).toHaveBeenCalledWith(3, { force: true }));
  });
});

describe('Tunnels', () => {
  it('lists them, and the form opens and closes from the title', async () => {
    mockOf(api.tunnels.list).mockResolvedValue([{ id: 1, name: 'home', status: 'running', containerName: 'nd-tunnel-home' }, { id: 2, name: 'broken', status: 'error', containerName: 'nd-tunnel-broken' }] as never);
    renderWithProviders(<Tunnels />);
    expect(within(await row('home')).getByText('nd-tunnel-home')).toBeInTheDocument();
    press('New tunnel');
    expect(screen.getByRole('button', { name: 'Start tunnel' })).toBeInTheDocument();
    press('Close');
    expect(screen.queryByRole('button', { name: 'Start tunnel' })).toBeNull();
    await menu('broken');
    press('Delete tunnel');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.tunnels.remove).toHaveBeenCalledWith(2));
  });

  it('says when one is useful while there is none', async () => {
    mockOf(api.tunnels.list).mockResolvedValue([] as never);
    renderWithProviders(<Tunnels />);
    expect(await screen.findByText('Useful when this server is behind a home router or a strict firewall.')).toBeInTheDocument();
  });
});
