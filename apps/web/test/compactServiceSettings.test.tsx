import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { ToastProvider } from '../src/components/Toast.js';

/** The service's Settings tab in the Compact layout: the form in parts, the cards in groups. */
const apiMock = vi.hoisted(() => ({
  api: {
    services: { get: vi.fn(), update: vi.fn() },
    limits: { setService: vi.fn() },
    environments: { list: vi.fn() },
    sources: { list: vi.fn() },
    env: { list: vi.fn() },
  },
}));
vi.mock('../src/lib/api.js', () => apiMock);
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => children,
  useAuth: () => ({ user: { id: 1, isOperator: true, email: 'a@test', name: 'A' } }),
}));
const layout = vi.hoisted(() => ({ isCompact: true }));
vi.mock('../src/lib/layout.js', async (original) => ({ ...(await original<object>()), usePanelLayout: () => layout }));

import { SettingsTab } from '../src/routes/service/SettingsTab.js';

const service = (build: object = {}) => ({
  id: 1, name: 'shop', slug: 'shop', type: 'docker', branch: 'main', port: 3000, image: null, repoUrl: 'https://github.com/x/shop',
  status: 'running', healthPath: '/', healthCheck: 'http', dockerLabels: {}, cpuShares: 0, cpuLimitMilli: 0, memLimitMb: 0, replicas: 1,
  build: {
    buildPack: 'dockerfile', baseDir: '/', installCmd: null, buildCmd: null, startCmd: 'npm start', dockerfilePath: null,
    preDeployCmd: 'npm run migrate', restartPolicy: 'always', stopGraceSeconds: 5, buildTarget: null, buildArgs: [], ...build,
  },
});

async function show(svc = service()) {
  apiMock.api.services.get.mockResolvedValue(svc);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ToastProvider><SettingsTab serviceId={1} svc={svc as never} /></ToastProvider></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByLabelText('Name');
}
const part = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  layout.isCompact = true;
  apiMock.api.services.update.mockResolvedValue(service());
  for (const list of [apiMock.api.environments.list, apiMock.api.sources.list, apiMock.api.env.list]) list.mockResolvedValue([]);
});
afterEach(cleanup);

describe('the form', () => {
  it('shows source, port and health; the rest is closed and says what is set in it', async () => {
    await show();
    expect(screen.getByLabelText('Name')).toBeVisible();
    expect(screen.getByLabelText('Health path')).toBeVisible();
    expect(screen.getByLabelText('Start command')).not.toBeVisible();
    expect(part(/^Build configuration/)).toHaveTextContent('dockerfile, npm start');
    expect(part(/^Commands around a deploy/)).toHaveTextContent('1 set');
    expect(part(/^Storage, restarts and labels/)).toHaveTextContent('always');
    expect(part(/^Health check/)).toHaveTextContent('Default check, waits up to 300 seconds');
    fireEvent.click(part(/^Build configuration/));
    expect(screen.getByLabelText('Start command')).toBeVisible();
  });

  it('one Save sends every part, open or closed', async () => {
    await show();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'shop2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(apiMock.api.services.update).toHaveBeenCalledTimes(1));
    expect(apiMock.api.services.update.mock.calls[0]![1]).toMatchObject({
      name: 'shop2', port: 3000, build: { startCmd: 'npm start', preDeployCmd: 'npm run migrate', restartPolicy: 'always' },
    });
  });

  it('a part with a value that keeps Save off cannot be closed over it', async () => {
    await show(service({ buildTarget: '-bad' }));
    const button = part(/^Build configuration/);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.click(button);
    expect(screen.getByLabelText('Build stage')).toBeVisible();
  });

  it('asks only about the source in use, with the other one a click away', async () => {
    await show();
    expect(screen.getByLabelText('Repo URL')).toBeVisible();
    expect(screen.queryByLabelText('Image')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run a ready-made image instead' }));
    expect(screen.getByLabelText('Image')).toBeVisible();
    cleanup();
    await show({ ...service(), repoUrl: null, image: 'nginx' } as never);
    expect(screen.queryByLabelText('Repo URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Branch')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Build from a repository instead' })).toBeVisible();
  });

  it('offers an image service the registry credentials, which a private image needs', async () => {
    apiMock.api.sources.list.mockResolvedValue([{ id: 1, name: 'hub', type: 'github' }, { id: 2, name: 'ghcr', type: 'registry' }]);
    await show({ ...service(), repoUrl: null, image: 'ghcr.io/x/shop' } as never);
    const credential = await screen.findByLabelText('Registry credential (private images)');
    await waitFor(() => expect(within(credential).getAllByRole('option').map((o) => o.textContent)).toEqual(['Public / none', 'ghcr (registry)']));
    fireEvent.click(screen.getByRole('button', { name: 'Build from a repository instead' }));
    expect(within(screen.getByLabelText('Git credential (private repos)')).getAllByRole('option')).toHaveLength(3);
  });

  it('a health command that is still missing keeps its part open', async () => {
    await show({ ...service(), healthCheck: 'command', healthCommand: null } as never);
    expect(part(/^Health check/)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('Classic keeps one open list, without parts or groups', async () => {
    layout.isCompact = false;
    await show();
    expect(screen.getByLabelText('Start command')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Build configuration/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Size and scaling/ })).not.toBeInTheDocument();
  });
});

describe('the cards', () => {
  it('stand in groups, and none of the Classic cards is lost', async () => {
    const titles = () => [...document.querySelectorAll('.nd-card')].length;
    layout.isCompact = false;
    await show();
    const classic = titles();
    cleanup();
    layout.isCompact = true;
    await show();
    expect(titles()).toBe(classic);
    const size = screen.getByRole('heading', { name: /^Size and scaling/ }).closest('section')!;
    expect(within(size).getAllByText(/limit/i).length).toBeGreaterThan(0);
  });

  it.each([
    [{}, '1 container, no CPU or memory limit', "On the panel's own server"],
    [{ replicas: 3, cpuLimitMilli: 500, memLimitMb: 512 }, '3 containers, at most 0.5 CPU cores, at most 512 MiB of memory', "On the panel's own server"],
    [{ autoscale: { minReplicas: 2, maxReplicas: 6 }, serverId: 4 }, '2 to 6 containers', 'On node #4'],
    [{ type: 'compose', orchestrator: 'swarm' }, "Limits are in the stack's own file", 'On the Swarm'],
    [{ type: 'pm2', memLimitMb: 256 }, 'at most 256 MiB of memory', "On the panel's own server"],
  ])('a closed group says what is set in it: %o', async (over, size, where) => {
    await show({ ...service(), ...over } as never);
    expect(part(/^Size and scaling/)).toHaveTextContent(size);
    expect(part(/^Where it runs/)).toHaveTextContent(where);
  });
});
