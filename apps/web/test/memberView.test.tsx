import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { About } from '../src/routes/About.js';
import { Hub } from '../src/routes/Hub.js';
import { Networks } from '../src/routes/Networks.js';
import { Tunnels } from '../src/routes/Tunnels.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { mockOf, renderWithProviders } from './helpers.js';

/** Who is no operator is told so; the page does not ask for what the server refuses. */

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', async () => (await import('./apiMock.js')).createAuthMock());

const ABOUT = { name: 'NineDeploy', version: '0.24.10', description: 'x', repo: 'https://example.test', docs: 'https://example.test', license: 'MIT', techStack: [], stats: { services: 0, databases: 0, deployments: 0, users: 1, plugins: 0 }, changelog: [{ version: '0.24.10', date: '2026-12-28', title: 'T', changes: ['c'] }] };

describe('a member who is no operator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOf(useAuth).mockReturnValue({ user: { id: 2, isOperator: false }, loading: false } as never);
    mockOf(api.about.get).mockResolvedValue(ABOUT as never);
    mockOf(api.templates.list).mockResolvedValue([] as never);
  });
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));

  it.each([
    ['Networks', Networks, 'The networks of the server — operators only.', () => api.networks.list],
    ['Tunnels', Tunnels, 'Cloudflare tunnels of the server — operators only.', () => api.tunnels.list],
  ])('%s says that it is for operators and offers nothing', (_name, Page, text, call) => {
    renderWithProviders(<Page />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(call()).not.toHaveBeenCalled();
  });

  it.each(['classic', 'compact'])('About does not say that GitHub could not be reached (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    renderWithProviders(<About />);
    expect(await screen.findByText('An operator of this server installs new releases.')).toBeInTheDocument();
    expect(screen.queryByText(/Could not reach GitHub/)).not.toBeInTheDocument();
    expect(api.system.updateCheck).not.toHaveBeenCalled();
  });

  it('the Hub does not ask for the instance settings', async () => {
    renderWithProviders(<Hub />);
    await waitFor(() => expect(api.templates.list).toHaveBeenCalled());
    expect(api.settings.get).not.toHaveBeenCalled();
  });
});
