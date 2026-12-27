import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
import { ModeProvider } from '../src/lib/mode.js';
import { deferred } from './web-utils.js';

// F1010: the wizard lists repositories through `reposWithDiagnostics`; by
// default it wraps the `repos` mock (no warning) so every repo-picker test
// keeps stubbing `repos` exactly as before.
const sourcesMock = vi.hoisted(() => {
  const repos = vi.fn();
  return {
    list: vi.fn(),
    repos,
    reposWithDiagnostics: vi.fn(async (id: number) => ({ repos: await repos(id), warning: null as string | null })),
    branches: vi.fn(),
  };
});

const apiMock = vi.hoisted(() => ({
  api: {
    sources: sourcesMock,
    servers: { list: vi.fn() },
    services: { create: vi.fn(), composePreview: vi.fn(), github: { link: vi.fn() } },
    env: { create: vi.fn() },
    deploys: { trigger: vi.fn() },
    databases: { create: vi.fn(), get: vi.fn() },
    attachments: { create: vi.fn() },
    templates: { prepare: vi.fn(), deploy: vi.fn() },
    insights: { analyze: vi.fn() },
    // N17: the project a template's database is filed in, and whether the instance requires one.
    projects: { list: vi.fn().mockResolvedValue([]) },
    workspaces: { defaultLimits: { get: vi.fn().mockResolvedValue(null) } },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

// H-3: Compose and PM2 run on the host, so the API admits admins only and the
// wizard must not offer them to a member. Role is mutable per test.
const authMock = vi.hoisted(() => ({ user: { id: 1, isOperator: true, email: 'a@test', name: 'A' } }));
vi.mock('../src/lib/auth.js', () => ({ AuthProvider: ({ children }: { children?: React.ReactNode }) => children, useAuth: () => authMock }));

import { DeployWizard } from '../src/components/DeployWizard.js';

const TEMPLATE = {
  id: 'n8n',
  name: 'n8n',
  tagline: 'Workflow automation',
  description: 'd',
  category: 'automation',
  emoji: '🤖',
  image: 'n8nio/n8n',
  port: 5678,
  volumeMount: '/home/node/.n8n',
  env: [
    { key: 'N8N_BASIC_AUTH_ACTIVE', value: 'true', secret: true },
    { key: 'N8N_EXTRA', value: 'y' },
  ],
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function renderWizard(props: { template?: typeof TEMPLATE & { dockerSocket?: boolean; composeContent?: string }; onClose?: () => void } = {}) {
  const onClose = props.onClose ?? vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = renderTree(
    <DeployWizard template={props.template} onClose={onClose} />,
    queryClient,
  );
  return { ...utils, onClose };
}

function renderTree(ui: React.ReactElement, queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/new']}>
        <ModeProvider>
          <ToastProvider>
            {ui}
            <Routes>
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </ToastProvider>
        </ModeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('DeployWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.user = { id: 1, isOperator: true, email: 'a@test', name: 'A' };
    localStorage.setItem('ninedeploy:experience_mode', 'advanced');
    apiMock.api.sources.list.mockResolvedValue([
      { id: 3, name: 'github-app', type: 'github' },
    ]);
    apiMock.api.servers.list.mockResolvedValue([]);
    apiMock.api.services.create.mockResolvedValue({ id: 42, name: 'app' });
    apiMock.api.services.composePreview.mockResolvedValue({
      ok: true, reasons: [], warnings: [], services: ['web'], suggestedService: 'web',
      magicTokens: [], openPlaceholders: [], configurableEnv: [],
    });
    apiMock.api.env.create.mockResolvedValue({ id: 1, key: 'K', value: 'v', isSecret: false });
    apiMock.api.databases.create.mockResolvedValue({ id: 7, name: 'db', engine: 'postgres', status: 'creating' });
    apiMock.api.databases.get.mockResolvedValue({ id: 7, name: 'db', engine: 'postgres', status: 'running' });
    apiMock.api.attachments.create.mockResolvedValue({ id: 9, databaseId: 7, envAlias: 'DATABASE_URL' });
    apiMock.api.deploys.trigger.mockResolvedValue({ deploymentId: 7 });
    apiMock.api.templates.prepare.mockResolvedValue({
      serviceId: 42,
      serviceName: 'app',
      serviceSlug: 'app',
      deploymentId: 6,
      generatedSecrets: [],
      stages: [],
    });
    apiMock.api.templates.deploy.mockResolvedValue({
      serviceId: 42,
      serviceName: 'app',
      serviceSlug: 'app',
      deploymentId: 7,
      databaseId: null,
      generatedSecrets: [],
      stages: [],
      alreadyInProgress: false,
    });
  });

  it('offers Compose and PM2 to an admin', () => {
    renderWizard();
    expect(screen.getByRole('option', { name: 'Compose' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'PM2' })).toBeInTheDocument();
  });

  it('hides Compose and PM2 from a member — the API returns 403 for both', () => {
    authMock.user = { id: 5, isOperator: false, email: 'm@test', name: 'M' };
    renderWizard();
    expect(screen.queryByRole('option', { name: 'Compose' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'PM2' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Docker / Nixpacks' })).toBeInTheDocument();
  });

  it('blocks a member from deploying a Docker-socket template, with the reason', () => {
    authMock.user = { id: 5, isOperator: false, email: 'm@test', name: 'M' };
    renderWizard({ template: { ...TEMPLATE, dockerSocket: true } });
    expect(screen.getByText(/mounts the Docker socket/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue/ })).toBeDisabled();
  });

  it('blocks a member from deploying a Compose-stack template, with its own reason', () => {
    // A compose file can bind-mount host paths or request a privileged
    // container, so the server refuses it to a non-operator exactly like a
    // Docker-socket template — say so up front rather than after five steps.
    authMock.user = { id: 5, isOperator: false, email: 'm@test', name: 'M' };
    renderWizard({ template: { ...TEMPLATE, composeContent: 'services: { app: { image: x } }' } });
    expect(screen.getByText(/installs a Compose stack/)).toBeInTheDocument();
    expect(screen.queryByText(/mounts the Docker socket/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue/ })).toBeDisabled();
  });

  it('warns an admin when the first visitor becomes the app’s administrator', () => {
    renderWizard({ template: { ...TEMPLATE, openFirstRun: 'first-visitor-admin' } as typeof TEMPLATE });
    expect(screen.getByRole('alert')).toHaveTextContent(/first person to open this app becomes its administrator or runs its installer/);
    // Still deployable: the warning asks for prompt setup, it does not block.
    expect(screen.getByRole('button', { name: /Continue/ })).not.toBeDisabled();
  });

  it('says a first-visitor template with the Docker socket controls the server', () => {
    renderWizard({ template: { ...TEMPLATE, dockerSocket: true, openFirstRun: 'first-visitor-admin' } as typeof TEMPLATE });
    expect(screen.getByRole('alert')).toHaveTextContent(/controls Docker on this server/);
  });

  it('shows no first-run warning for a template that is closed by default', () => {
    renderWizard({ template: TEMPLATE });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('lets an admin deploy the same Docker-socket template', () => {
    renderWizard({ template: { ...TEMPLATE, dockerSocket: true } });
    expect(screen.queryByText(/mounts the Docker socket/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue/ })).not.toBeDisabled();
  });

  it('renders the repo flow by default with a "New service" title', async () => {
    renderWizard();
    expect(screen.getByText('New service')).toBeInTheDocument();
    expect(screen.getByText('Git repo')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('https://github.com/you/repo')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/github-app/)).toBeInTheDocument());
  });

  it('renders the image flow when a template is provided', () => {
    renderWizard({ template: TEMPLATE });
    expect(screen.getByText('Deploy n8n')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('n8nio/n8n')).toHaveValue('n8nio/n8n');
  });

  it('requires name and repo URL before continuing (repo mode)', async () => {
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByPlaceholderText('my-app'), 'my-app');
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('requires an image in image mode', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.click(screen.getByText('Image'));
    expect(screen.getByPlaceholderText('n8nio/n8n')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByPlaceholderText('n8nio/n8n'), 'myimg');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('walks through every step and deploys', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Runtime
    await user.clear(screen.getByPlaceholderText('3000'));
    await user.type(screen.getByPlaceholderText('3000'), '8080');
    await user.type(screen.getByPlaceholderText('/app/data'), '/data');
    await user.clear(screen.getByPlaceholderText('/'));
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Environment
    expect(screen.getByText('No environment variables.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /add variable/i }));
    await user.type(screen.getAllByPlaceholderText('KEY')[0]!, 'FOO');
    await user.type(screen.getAllByPlaceholderText('value')[0]!, 'bar');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Resources
    await user.type(screen.getByPlaceholderText('512'), '512');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Review
    expect(screen.getByText('Review')).toBeInTheDocument();
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(screen.getByText(':8080')).toBeInTheDocument();
    expect(screen.getByText('/data')).toBeInTheDocument();
    expect(screen.getByText('512 shares · — MB')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith({
        name: 'app',
        type: 'docker',
        repoUrl: 'https://github.com/x/y',
        image: undefined,
        branch: 'main',
        sourceId: undefined,
        port: 8080,
        volumeMount: '/data',
        healthPath: undefined,
        cpuShares: 512,
        memLimitMb: undefined,
      }),
    );
    await waitFor(() =>
      expect(apiMock.api.env.create).toHaveBeenCalledWith(42, {
        key: 'FOO',
        value: 'bar',
        isSecret: false,
      }),
    );
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/services/42'));
    expect(screen.getByText('Deploy started — building…')).toBeInTheDocument();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows the default limits label when no limits are set', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Review')).toBeInTheDocument();
    expect(screen.getByText('none')).toBeInTheDocument();
  });

  it('shows an em dash for unset CPU shares when only a memory limit is given', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('256'), '256');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('— shares · 256 MB')).toBeInTheDocument();
  });

  it('skips env rows with empty keys during deploy', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /add variable/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(apiMock.api.env.create).not.toHaveBeenCalled());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('deploys from a template with prefilled env and image mode', async () => {
    const { onClose } = renderWizard({ template: TEMPLATE });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Step 2 (env): template row is prefilled
    expect(screen.getAllByDisplayValue('N8N_BASIC_AUTH_ACTIVE')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('n8n')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalledWith('n8n', expect.objectContaining({ name: 'n8n', reuseExisting: true })));
    expect(apiMock.api.templates.deploy).not.toHaveBeenCalled();
    expect(apiMock.api.services.create).not.toHaveBeenCalled();
    // An untouched registry secret is omitted so the server can generate it
    // once and preserve it across interrupted-install retries.
    await waitFor(() => {
      const input = apiMock.api.templates.prepare.mock.calls[0]?.[1];
      const rows = Object.fromEntries(input.env.map((row: { key: string }) => [row.key, row]));
      expect(rows['N8N_EXTRA']!).toEqual(expect.objectContaining({ key: 'N8N_EXTRA', value: 'y', isSecret: false }));
      expect(rows['N8N_BASIC_AUTH_ACTIVE']).toBeUndefined();
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('delegates the complete required-database pipeline to the durable prepare route', async () => {
    const tpl = { ...TEMPLATE, dbEngine: 'postgres' as const, requires: 'Umami needs a PostgreSQL database — one is provisioned automatically' };
    const { onClose } = renderWizard({ template: tpl });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // The required database cannot be disabled in the Hub wizard.
    expect(screen.getByText(tpl.requires)).toBeInTheDocument();
    expect(screen.getByText('Required managed postgres database')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));

    await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalledWith('n8n', expect.objectContaining({ reuseExisting: true })));
    expect(apiMock.api.templates.deploy).not.toHaveBeenCalled();
    expect(apiMock.api.databases.create).not.toHaveBeenCalled();
    expect(apiMock.api.databases.get).not.toHaveBeenCalled();
    expect(apiMock.api.attachments.create).not.toHaveBeenCalled();
    expect(apiMock.api.deploys.trigger).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // N17: a template's database is filed in the service's project; where the instance requires a workspace a member names one.
  describe('the project of a template that makes a database', () => {
    const withDatabase = { ...TEMPLATE, dbEngine: 'postgres' as const };

    beforeEach(() => {
      apiMock.api.projects.list.mockResolvedValue([{ id: 7, name: 'acme-app', slug: 'acme-app', workspaceId: 1 }]);
      apiMock.api.workspaces.defaultLimits.get.mockResolvedValue(null);
    });

    it('where the instance requires a workspace, a member names a project before going on, and it travels with the request', async () => {
      authMock.user = { id: 1, isOperator: false, email: 'a@test', name: 'A' };
      apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
      renderWizard({ template: withDatabase });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /continue/i }));
      expect(await screen.findByText('This instance requires the database this template makes to belong to a project, so that a workspace can count it.')).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Choose a project' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
      await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), '7');
      expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
      for (let step = 0; step < 3; step++) await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /deploy/i }));
      await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalledWith('n8n', expect.objectContaining({ reuseExisting: true, projectId: 7 })));
    });

    it('tells a member who can see no project where to ask', async () => {
      authMock.user = { id: 1, isOperator: false, email: 'a@test', name: 'A' };
      apiMock.api.projects.list.mockResolvedValue([]);
      apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
      renderWizard({ template: withDatabase });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /continue/i }));
      expect(await screen.findByText(/and you can see none\. Ask a workspace owner for access to one\./)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    });

    it('the project is optional where none is required, and an operator is never asked', async () => {
      // An operator, with the switch on.
      apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
      const first = renderWizard({ template: withDatabase });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /continue/i }));
      expect(await screen.findByRole('option', { name: 'No project' })).toBeInTheDocument();
      expect(screen.queryByText(/This instance requires the database/)).not.toBeInTheDocument();
      for (let step = 0; step < 3; step++) await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /deploy/i }));
      await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalledOnce());
      expect(apiMock.api.templates.prepare.mock.calls[0]![1]).not.toHaveProperty('projectId');
      first.unmount();
      // A chosen project still travels.
      apiMock.api.templates.prepare.mockClear();
      const second = renderWizard({ template: withDatabase });
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.selectOptions(await screen.findByRole('combobox', { name: 'Project' }), '7');
      for (let step = 0; step < 3; step++) await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /deploy/i }));
      await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalledWith('n8n', expect.objectContaining({ projectId: 7 })));
      second.unmount();
    });

    it('a template that makes no database has no project choice', async () => {
      authMock.user = { id: 1, isOperator: false, email: 'a@test', name: 'A' };
      apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
      renderWizard({ template: TEMPLATE });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /continue/i }));
      expect(screen.queryByRole('combobox', { name: 'Project' })).not.toBeInTheDocument();
      expect(apiMock.api.workspaces.defaultLimits.get).not.toHaveBeenCalled();
    });
  });

  it('closes and navigates after the durable worker job is queued', async () => {
    const tpl = { ...TEMPLATE, dbEngine: 'postgres' as const };
    const { onClose } = renderWizard({ template: tpl });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/services/42?tab=deploys'));
    expect(apiMock.api.templates.prepare).toHaveBeenCalledOnce();
    expect(apiMock.api.templates.deploy).not.toHaveBeenCalled();
  });

  it('keeps the wizard open when durable queue creation fails', async () => {
    const toastMod = await vi.importActual<typeof import('../src/components/Toast.js')>('../src/components/Toast.js');
    void toastMod;
    const tpl = { ...TEMPLATE, dbEngine: 'postgres' as const };
    apiMock.api.templates.prepare.mockRejectedValue(new Error('Could not queue template deployment'));
    const { onClose } = renderWizard({ template: tpl });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(screen.getByText('Could not queue template deployment')).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).not.toHaveTextContent('/services/42?tab=deploys');
    expect(apiMock.api.deploys.trigger).not.toHaveBeenCalled();
  });

  it('toggles env row secret mode and removes rows', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /add variable/i }));
    const sec = screen.getByTitle('Toggle secret');
    await user.click(sec);
    expect(sec.className).toContain('bg-amber-500/20');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.queryByText('No environment variables.')).not.toBeInTheDocument();
    const back = screen.getByRole('button', { name: /back/i });
    await user.click(back);
    const removeBtn = screen.getByTitle('Remove');
    await user.click(removeBtn);
    expect(screen.getByText('No environment variables.')).toBeInTheDocument();
  });

  it('shows Deploying… and disables submit while pending', async () => {
    const d = deferred();
    apiMock.api.services.create.mockReturnValue(d.promise);
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    for (let i = 0; i < 4; i++) {
      await user.click(screen.getByRole('button', { name: /continue/i }));
    }
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    expect(screen.getByText('Deploying…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /deploying/i })).toBeDisabled();
    d.resolve({ id: 42 });
  });

  it('shows a failure message and toasts on deploy error', async () => {
    apiMock.api.services.create.mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    for (let i = 0; i < 4; i++) {
      await user.click(screen.getByRole('button', { name: /continue/i }));
    }
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(screen.getByText('Failed — try again')).toBeInTheDocument());
    expect(screen.getByText('boom')).toBeInTheDocument();
  });

  it('r208: a retry after a failed trigger resumes instead of re-creating the service', async () => {
    apiMock.api.services.create.mockResolvedValue({ id: 9 } as never);
    apiMock.api.deploys.trigger.mockRejectedValueOnce(new Error('queue down')).mockResolvedValueOnce({ deploymentId: 4 } as never);
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    for (let i = 0; i < 4; i++) {
      await user.click(screen.getByRole('button', { name: /continue/i }));
    }
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(screen.getByText('Failed — try again')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /try again|deploy/i }));
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledTimes(2));
    expect(apiMock.api.services.create).toHaveBeenCalledTimes(1);
    expect(apiMock.api.deploys.trigger).toHaveBeenLastCalledWith(9);
  });

  it('toasts a generic message when the error is not an Error', async () => {
    apiMock.api.services.create.mockRejectedValue('nope');
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    for (let i = 0; i < 4; i++) {
      await user.click(screen.getByRole('button', { name: /continue/i }));
    }
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(screen.getByText('Deploy failed')).toBeInTheDocument());
  });

  it('closes on Escape and locks body scroll while open', async () => {
    const { onClose, unmount } = renderWizard();
    await waitFor(() => expect(screen.getByPlaceholderText('my-app')).toBeInTheDocument());
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
    // Scroll lock is released when the dialog unmounts.
    unmount();
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('auto-focuses the name input when opened', async () => {
    renderWizard();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText('my-app')));
  });

  // N10: the browser journeys found the wizard was the one dialog on the task
  // paths that let Tab out to the page behind it, lost the focus when closed,
  // and closed with a button a screen reader could not name.
  it('N10: the close button is named, and the focus comes back to what opened the wizard', async () => {
    const user = userEvent.setup();
    const opener = document.createElement('button');
    opener.textContent = 'Docker image';
    document.body.appendChild(opener);
    opener.focus();
    const { unmount, onClose } = renderWizard();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText('my-app')));
    expect(screen.getByRole('button', { name: 'Close dialog' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    // What the page does when the wizard asks to close.
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('N10: Tab stays inside the wizard', async () => {
    const user = userEvent.setup();
    renderWizard();
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText('my-app')));
    for (let i = 0; i < 30; i++) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it('hides the back button on the first step and closes via X', async () => {
    const user = userEvent.setup();
    const { container, onClose } = renderWizard();
    const back = screen.getByRole('button', { name: /back/i });
    expect(back.className).toContain('invisible');
    const closeBtn = container.querySelector('h2 + button') as HTMLButtonElement;
    await user.click(closeBtn);
    expect(onClose).toHaveBeenCalled();
  });

  it('closes when the backdrop is clicked', async () => {
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    await user.click(screen.getByText('New service').closest('.fixed')!.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalled();
  });

  it('selects a private source in repo mode', async () => {
    const user = userEvent.setup();
    renderWizard();
    await waitFor(() => expect(screen.getByText(/github-app/)).toBeInTheDocument());
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '3');
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 3 }),
      ),
    );
  });

  it('supports the pm2 type, custom branch, health path and memory limit', async () => {
    const user = userEvent.setup();
    renderWizard();
    // Type pm2 via the <Select> onChange handler.
    await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'pm2');
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    // The branch input lives in the Source step (step 0); edit it before continuing.
    const branchInput = screen.getByPlaceholderText('main');
    await user.clear(branchInput);
    await user.type(branchInput, 'develop');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Runtime step: health path input is rendered with placeholder "/".
    const healthInput = screen.getByPlaceholderText('/') as HTMLInputElement;
    expect(healthInput).toBeInTheDocument();
    await user.type(healthInput, '/healthz');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Resources step: fill the cpuShares (placeholder "512") and memory
    // limit (placeholder "256") so the Limits row uses the conditional
    // branch (not 'none').
    await user.type(screen.getByPlaceholderText('512'), '256');
    await user.type(screen.getByPlaceholderText('256'), '512');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Review row: pm2 type appears. The Limits row value is the
    // `${cpuShares || '—'} shares · ${memLimitMb || '—'} MB` template.
    expect(screen.getAllByText('pm2').length).toBeGreaterThan(0);
    const limitsRow = Array.from(document.querySelectorAll('span.font-medium.text-slate-200')).find(
      (el) => /shares.*MB/.test(el.textContent ?? ''),
    ) as HTMLElement | undefined;
    expect(limitsRow).not.toBeUndefined();
    expect(limitsRow?.textContent).toContain('shares');
    expect(limitsRow?.textContent).toContain('MB');
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'pm2',
          branch: 'develop',
          healthPath: '//healthz',
          cpuShares: 256,
          memLimitMb: 512,
        }),
      ),
    );
  });

  it('supports direct host port input and displays Host Port in review', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.type(screen.getByPlaceholderText('my-app'), 'port-app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/port-app');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Runtime step: fill container port and direct host port
    await user.clear(screen.getByPlaceholderText('3000'));
    await user.type(screen.getByPlaceholderText('3000'), '3000');
    await user.type(screen.getByPlaceholderText('e.g. 8080'), '8080');
    await user.click(screen.getByRole('button', { name: /continue/i })); // Env
    await user.click(screen.getByRole('button', { name: /continue/i })); // Resources
    await user.click(screen.getByRole('button', { name: /continue/i })); // Review

    expect(screen.getByText(':8080')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith(
        expect.objectContaining({
          port: 3000,
          publishedPort: 8080,
        }),
      ),
    );
  });
});

// 0.13: a GitHub App source lists the installation's repositories with their
// numeric ids; after the service is created the wizard links it by that id.
describe('DeployWizard — GitHub App sources', () => {
  const appRepo = { name: 'y', fullName: 'x/y', url: 'https://github.com/x/y.git', defaultBranch: 'trunk', isPrivate: true, repoId: 77 };

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.user = { id: 1, isOperator: true, email: 'a@test', name: 'A' };
    localStorage.setItem('ninedeploy:experience_mode', 'advanced');
    apiMock.api.sources.list.mockResolvedValue([{ id: 8, name: 'gh-app:acme', type: 'github_app' }]);
    apiMock.api.sources.repos.mockResolvedValue([appRepo]);
    apiMock.api.sources.branches.mockResolvedValue([]);
    apiMock.api.insights.analyze.mockResolvedValue(null);
    apiMock.api.servers.list.mockResolvedValue([]);
    apiMock.api.services.create.mockResolvedValue({ id: 42, name: 'app' });
    apiMock.api.services.github.link.mockResolvedValue({ link: { id: 1 } });
    apiMock.api.deploys.trigger.mockResolvedValue({ deploymentId: 7 });
  });

  async function deployThroughSteps(user: ReturnType<typeof userEvent.setup>) {
    for (let i = 0; i < 4; i++) await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
  }

  it('links the new service to the picked repository by id before the first deploy', async () => {
    const user = userEvent.setup();
    renderWizard();
    await screen.findByRole('option', { name: 'gh-app:acme (github_app)' });
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '8');
    expect(await screen.findByTestId('repo-list-hint-app')).toHaveTextContent(/installation can see/);
    expect(screen.queryByTestId('repo-list-hint')).not.toBeInTheDocument();
    await user.selectOptions(screen.getAllByRole('combobox')[2]!, appRepo.url);
    await user.clear(screen.getByPlaceholderText('my-app'));
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await deployThroughSteps(user);
    await waitFor(() => expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 8, repoUrl: appRepo.url, branch: 'trunk' })));
    await waitFor(() => expect(apiMock.api.services.github.link).toHaveBeenCalledWith(42, { sourceId: 8, repoId: 77 }));
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
    expect(apiMock.api.services.github.link.mock.invocationCallOrder[0]!).toBeLessThan(apiMock.api.deploys.trigger.mock.invocationCallOrder[0]!);
  });

  it('a refused link is a warning: the deploy still runs, and a pasted URL links without a repoId', async () => {
    const user = userEvent.setup();
    apiMock.api.services.github.link.mockRejectedValueOnce(new Error('installation cannot see x/z'));
    renderWizard();
    await screen.findByRole('option', { name: 'gh-app:acme (github_app)' });
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '8');
    await screen.findByRole('option', { name: /Choose a repo/ });
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/z');
    await deployThroughSteps(user);
    await waitFor(() => expect(apiMock.api.services.github.link).toHaveBeenCalledWith(42, { sourceId: 8 }));
    expect(await screen.findByText('GitHub App link skipped: installation cannot see x/z')).toBeInTheDocument();
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
  });

  it('a non-Error refusal is stringified, and a retry after a failed trigger does not link twice', async () => {
    const user = userEvent.setup();
    apiMock.api.services.github.link.mockRejectedValueOnce('nope');
    apiMock.api.deploys.trigger.mockRejectedValueOnce(new Error('queue down'));
    renderWizard();
    await screen.findByRole('option', { name: 'gh-app:acme (github_app)' });
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '8');
    await screen.findByRole('option', { name: /Choose a repo/ });
    await user.selectOptions(screen.getAllByRole('combobox')[2]!, appRepo.url);
    await user.clear(screen.getByPlaceholderText('my-app'));
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await deployThroughSteps(user);
    expect(await screen.findByText('GitHub App link skipped: nope')).toBeInTheDocument();
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledTimes(2));
    expect(apiMock.api.services.create).toHaveBeenCalledTimes(1);
    expect(apiMock.api.services.github.link).toHaveBeenCalledTimes(1);
  });
});

describe('DeployWizard — repository analysis & Git credential guidance', () => {
  const analysis = {
    framework: {
      id: 'next',
      name: 'Next.js',
      emoji: '▲',
      category: 'ssr',
      port: 3000,
      installCmd: 'pnpm install',
      buildCmd: 'pnpm build',
      startCmd: 'pnpm start',
      env: [
        { key: 'NODE_ENV', value: 'production' },
        { key: 'PORT', value: '3000' },
      ],
      notes: [],
    },
    language: 'TypeScript',
    packageManager: 'pnpm',
    nodeVersion: '22',
    frameworkVersion: '15.1.0',
    scripts: {},
    dependencyCount: 40,
    devDependencyCount: 9,
    hasDockerfile: true,
    hasComposeFile: false,
    monorepo: true,
    detectedFiles: ['package.json'],
    workspacePackages: [{ dir: 'apps/web', name: 'web', framework: 'Next.js', frameworkVersion: '15.1.0' }],
    baseDir: '/',
    commitSha: null,
    analyzedAt: '2026-01-02T03:04:05Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.user = { id: 1, isOperator: true, email: 'a@test', name: 'A' };
    localStorage.setItem('ninedeploy:experience_mode', 'advanced');
    apiMock.api.sources.list.mockResolvedValue([{ id: 3, name: 'github-app', type: 'github' }]);
    apiMock.api.sources.repos.mockResolvedValue([]);
    apiMock.api.servers.list.mockResolvedValue([]);
    apiMock.api.services.create.mockResolvedValue({ id: 42, name: 'app' });
    apiMock.api.services.composePreview.mockResolvedValue({
      ok: true, reasons: [], warnings: [], services: ['web'], suggestedService: 'web',
      magicTokens: [], openPlaceholders: [], configurableEnv: [],
    });
    apiMock.api.env.create.mockResolvedValue({ id: 1, key: 'K', value: 'v', isSecret: false });
    apiMock.api.deploys.trigger.mockResolvedValue({ deploymentId: 7 });
  });

  /** Fill step 0 in repo mode: name + repository URL (single change events). */
  async function fillRepo(user: ReturnType<typeof userEvent.setup>, repoUrl = 'https://github.com/x/y') {
    const name = screen.getByPlaceholderText('my-app');
    await user.clear(name);
    await user.type(name, 'app');
    const repo = screen.getByPlaceholderText('https://github.com/you/repo');
    await user.clear(repo);
    await user.type(repo, repoUrl);
  }

  it('explains the Git credential situation before deploying', async () => {
    const user = userEvent.setup();
    renderWizard();

    // No repo URL yet: generic hint pointing at System → Sources.
    expect(screen.getByText(/Select a Git credential first/)).toBeInTheDocument();
    expect(screen.getByText(/System → Sources/)).toBeInTheDocument();

    // Repo URL without a credential: warn that private repos will fail.
    await fillRepo(user);
    expect(await screen.findByText(/No Git credential selected/)).toBeInTheDocument();

    // Credential selected: the source's repositories become a dropdown whose
    // choice fills the URL, name and default branch automatically.
    apiMock.api.sources.repos.mockResolvedValue([
      { name: 'y', fullName: 'x/y', url: 'https://github.com/x/y', defaultBranch: 'dev', isPrivate: true },
    ]);
    apiMock.api.sources.branches.mockResolvedValue(['main', 'dev']);
    const sourceSelect = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(sourceSelect, '3');
    expect(await screen.findByText(/run with credential/)).toBeInTheDocument();
    expect(screen.getByText('github-app')).toBeInTheDocument();
    expect(screen.getByText(/this repository is/)).toBeInTheDocument();

    // Pick the repo from the credential's list…
    const repoDropdown = (await screen.findByRole('option', { name: /Choose a repo/ })).closest('select')!;
    await user.selectOptions(repoDropdown, 'https://github.com/x/y');
    // …the URL fills in and the empty name adopts the repo name.
    await waitFor(() =>
      expect((screen.getByPlaceholderText('https://github.com/you/repo') as HTMLInputElement).value)
        .toBe('https://github.com/x/y'));

    // The repo's default branch is preselected; switching retargets analysis.
    const branchSelect = await screen.findByDisplayValue('dev');
    await user.selectOptions(branchSelect, 'main');
  });

  it('auto-analyzes the repository and renders the deploy plan', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue(analysis);
    renderWizard();

    expect(screen.getByText(/Framework detection runs automatically/)).toBeInTheDocument();
    await fillRepo(user);

    // Debounced: fires ~900ms after the URL settles.
    await waitFor(() => expect(apiMock.api.insights.analyze).toHaveBeenCalledWith({
      repoUrl: 'https://github.com/x/y',
      branch: 'main',
    }), { timeout: 4000 });

    expect(await screen.findByText('Next.js', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText('15.1.0')).toBeInTheDocument();
    expect(screen.getByText('ssr')).toBeInTheDocument();
    expect(screen.getByText('pnpm')).toBeInTheDocument();
    expect(screen.getByText('Node 22')).toBeInTheDocument();
    // The detection badge (the build-pack <option> shares the word).
    expect(screen.getByText('Dockerfile', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('monorepo')).toBeInTheDocument();
    expect(screen.getByText('Deploy pipeline for this repository')).toBeInTheDocument();
    expect(screen.getByText(/49 packages/)).toBeInTheDocument();
    expect(screen.getByText('Suggested env:')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Re-analyze/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply suggestions/ })).toBeInTheDocument();
    // Monorepo picker is powered by the root analysis.
    expect(screen.getByText(/Monorepo packages — deploy each as its own service/)).toBeInTheDocument();
    expect(screen.getByText('/ (repo root)')).toBeInTheDocument();
  });

  it('degrades to a hint when the analysis fails', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockRejectedValue(new Error('needs credentials') as never);
    renderWizard();

    await fillRepo(user);
    expect(await screen.findByText('needs credentials', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText(/Private repositories need a Git credential/)).toBeInTheDocument();
  });

  // F1006/F1007 follow-up: a fine-grained GitHub token lists only the
  // repositories selected for it, and a clone it cannot make now answers a
  // 400 whose message the wizard must show verbatim.
  it('explains a short GitHub repo list and shows the server clone-failure message', async () => {
    const user = userEvent.setup();
    const message =
      "Could not clone https://github.com/x/y: the repository was not found or the selected credential has no access to it. For a fine-grained GitHub token, add this repository to the token's repository access.";
    apiMock.api.sources.list.mockResolvedValue([
      { id: 3, name: 'github-app', type: 'github' },
      { id: 4, name: 'gitlab-app', type: 'gitlab' },
    ]);
    apiMock.api.sources.repos.mockResolvedValue([
      { name: 'a', fullName: 'x/a', url: 'https://github.com/x/a', defaultBranch: 'main', isPrivate: true },
    ]);
    apiMock.api.sources.branches.mockResolvedValue([]);
    apiMock.api.insights.analyze.mockRejectedValue(new Error(message) as never);
    renderWizard();

    expect(screen.queryByTestId('repo-list-hint')).not.toBeInTheDocument();
    await screen.findByRole('option', { name: 'gitlab-app (gitlab)' });
    const sourceSelect = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(sourceSelect, '4');
    await screen.findByRole('option', { name: /Choose a repo/ });
    expect(screen.queryByTestId('repo-list-hint')).not.toBeInTheDocument(); // GitLab: no GitHub token advice

    await user.selectOptions(sourceSelect, '3');
    expect(await screen.findByTestId('repo-list-hint')).toHaveTextContent(/Fine-grained tokens only list the repositories selected for them/);

    await fillRepo(user);
    expect(await screen.findByText(message, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  // F1010: the server's x-nd-source-error diagnostic (classic token without
  // `repo`, list capped, later page failed, provider error) is shown as an
  // amber note next to the repo picker; a source without one shows nothing.
  it("shows the server's repo-list diagnostic next to the picker (F1010)", async () => {
    const user = userEvent.setup();
    const scopeNote = 'GitHub: this classic token lacks the repo scope, so private repositories are not listed';
    const lists: Record<number, { repos: unknown[]; warning: string | null }> = {
      3: { repos: [{ name: 'a', fullName: 'x/a', url: 'https://github.com/x/a', defaultBranch: 'main', isPrivate: false }], warning: scopeNote },
      4: { repos: [{ name: 'b', fullName: 'g/b', url: 'https://gitlab.com/g/b.git', defaultBranch: 'main', isPrivate: true }], warning: null },
      5: { repos: [], warning: 'GitHub API 401' },
    };
    const restore = sourcesMock.reposWithDiagnostics.getMockImplementation()!;
    sourcesMock.reposWithDiagnostics.mockImplementation(async (id: number) => lists[id] as never);
    try {
      apiMock.api.sources.list.mockResolvedValue([
        { id: 3, name: 'github-app', type: 'github' },
        { id: 4, name: 'gitlab-app', type: 'gitlab' },
        { id: 5, name: 'stale-pat', type: 'github' },
      ]);
      apiMock.api.sources.branches.mockResolvedValue([]);
      renderWizard();

      await screen.findByRole('option', { name: 'gitlab-app (gitlab)' });
      const sourceSelect = screen.getAllByRole('combobox')[1]!;
      expect(screen.queryByTestId('repo-list-warning')).not.toBeInTheDocument();

      await user.selectOptions(sourceSelect, '4');
      await screen.findByRole('option', { name: 'Choose a repo (1)…' });
      expect(screen.queryByTestId('repo-list-warning')).not.toBeInTheDocument(); // no diagnostic → no note

      await user.selectOptions(sourceSelect, '3');
      const note = await screen.findByTestId('repo-list-warning');
      expect(note).toHaveTextContent(scopeNote);
      expect(note.className).toMatch(/amber/);
      expect(screen.getByRole('option', { name: 'Choose a repo (1)…' })).toBeInTheDocument(); // list still offered

      // Page-1 failure: no list at all, but the reason is still shown.
      await user.selectOptions(sourceSelect, '5');
      expect(await screen.findByTestId('repo-list-warning')).toHaveTextContent('GitHub API 401');
      expect(screen.queryByRole('option', { name: /Choose a repo/ })).not.toBeInTheDocument();
      expect(sourcesMock.reposWithDiagnostics).toHaveBeenCalledWith(5);
    } finally {
      sourcesMock.reposWithDiagnostics.mockImplementation(restore);
    }
  });

  it('shows repository preflight hints on source and review without adding example keys to the deploy', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue({
      ...analysis,
      preflight: {
        dockerfile: 'Dockerfile', composeFiles: ['compose.yaml'], exposedTcpPort: 8080,
        envTemplate: { file: '.env.example', keys: ['API_TOKEN'] },
      },
    });
    renderWizard();

    await fillRepo(user);
    const summaryName = 'Environment keys in .env.example (1)';
    expect(await screen.findByText(summaryName, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText('Dockerfile, compose.yaml')).toBeVisible();
    expect(screen.getByText(':8080')).toBeVisible();
    await user.click(screen.getByText(summaryName));
    expect(screen.getByText('API_TOKEN')).toBeVisible();

    for (let step = 0; step < 4; step++) await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(summaryName)).toBeInTheDocument();
    expect(screen.getByText('GET /')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
    expect(apiMock.api.env.create).not.toHaveBeenCalled();
  });

  it('applies framework suggestions to the form', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue(analysis);
    renderWizard();

    await fillRepo(user);
    await screen.findByText('Next.js', {}, { timeout: 4000 });

    await user.click(screen.getByRole('button', { name: /Apply suggestions/ }));
    expect(await screen.findByText('Suggestions applied')).toBeInTheDocument();

    // Port is prefilled from the preset on the runtime step.
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect((screen.getByPlaceholderText('3000') as HTMLInputElement).value).toBe('3000');

    // Suggested env rows appear on the environment step.
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByDisplayValue('NODE_ENV')).toBeInTheDocument();
    expect(screen.getByDisplayValue('PORT')).toBeInTheDocument();
  });

  it('quick deploy merges the detected preset into the request', async () => {
    const user = userEvent.setup();
    localStorage.setItem('ninedeploy:experience_mode', 'simple');
    apiMock.api.insights.analyze.mockResolvedValue(analysis);
    renderWizard();

    await fillRepo(user);
    await screen.findByText('Next.js', {}, { timeout: 4000 });

    await user.click(screen.getByRole('button', { name: 'Quick Deploy' }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({
        port: 3000,
        build: { installCmd: 'pnpm install', buildCmd: 'pnpm build', startCmd: 'pnpm start' },
      })));
    // The suggested env vars are created and the deployment is triggered.
    await waitFor(() => expect(apiMock.api.env.create).toHaveBeenCalledTimes(2));
    expect(apiMock.api.env.create).toHaveBeenCalledWith(42, { key: 'NODE_ENV', value: 'production', isSecret: false });
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
  });

  // Remote-node deploys (0.7.0, extended in the 0.15.x series): an operator
  // picks a node on the Runtime step; the create and deploy routes re-check it.
  const NODE_FEATURES = { nixpacks: true, railpack: true, privateClones: true, volumes: true, databases: true, imageTransfer: true, swarm: true };
  const nodeA = { id: 2, name: 'node-a', host: '10.0.0.2', port: 4600, status: 'online', lastSeenAt: null, features: NODE_FEATURES };

  it('deploys to the node an operator picks: serverId is sent and the review names it', async () => {
    const user = userEvent.setup();
    apiMock.api.servers.list.mockResolvedValue([nodeA, { id: 9, name: 'waiting', host: '10.0.0.9', port: 4600, status: 'pending', lastSeenAt: null }]);
    renderWizard();

    await fillRepo(user);
    await user.click(screen.getByRole('button', { name: /continue/i }));

    const target = await screen.findByRole('combobox', { name: 'Target Server Node' });
    // An announced node still waiting for approval is not offered.
    expect(screen.queryByRole('option', { name: /waiting/ })).not.toBeInTheDocument();
    await user.selectOptions(target, '2');
    expect(screen.queryByText(/not implemented/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Host')).toBeInTheDocument();
    expect(screen.getByText('node-a')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /deploy/i }));

    await waitFor(() => expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({ serverId: 2 })));
    await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
  });

  it('greys out a node that cannot run the service, with the reason, and blocks continuing on it', async () => {
    const user = userEvent.setup();
    apiMock.api.sources.list.mockResolvedValue([
      { id: 3, name: 'pat', type: 'github', hasToken: true, hasDeployKey: false, allowOnNodes: false },
      { id: 4, name: 'pat-nodes', type: 'github', hasToken: true, hasDeployKey: false, allowOnNodes: true },
    ]);
    apiMock.api.servers.list.mockResolvedValue([
      nodeA,
      { ...nodeA, id: 5, name: 'node-old', host: '10.0.0.5', features: { ...NODE_FEATURES, privateClones: false } },
      { id: 6, name: 'node-down', host: '10.0.0.6', port: 4600, status: 'offline', lastSeenAt: null },
      // An older panel sends no `features`: nothing to grey out.
      { id: 7, name: 'node-legacy', host: '10.0.0.7', port: 4600, status: 'online', lastSeenAt: null },
    ]);
    renderWizard();

    await fillRepo(user);
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '3');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // A PAT that is not allowed on nodes: every node is refused, with the fix.
    await screen.findByRole('combobox', { name: 'Target Server Node' });
    const option = (name: RegExp) => screen.getByRole('option', { name }) as HTMLOptionElement;
    expect(option(/node-a .*credential "pat" is not allowed on nodes/).disabled).toBe(true);
    expect(option(/node-down .*the node is offline/).disabled).toBe(true);
    expect(option(/This panel host/).disabled).toBe(false);

    // Allowed on nodes: only the agent that cannot take a PAT is refused.
    await user.click(screen.getByRole('button', { name: /back/i }));
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '4');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(option(/node-a/).disabled).toBe(false);
    expect(option(/node-legacy/).disabled).toBe(false);
    expect(option(/node-old .*cannot clone with a token or deploy key/).disabled).toBe(true);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target Server Node' }), '2');

    // Back to a credential that is not allowed: the chosen node is refused and Continue is blocked.
    await user.click(screen.getByRole('button', { name: /back/i }));
    await user.selectOptions(screen.getAllByRole('combobox')[1]!, '3');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('node-a cannot run this service: credential "pat" is not allowed on nodes');
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
  });

  it('no node row without registered nodes', async () => {
    const user = userEvent.setup();
    renderWizard();
    await fillRepo(user);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByText('Healthcheck Path');
    expect(screen.queryByRole('combobox', { name: 'Target Server Node' })).not.toBeInTheDocument();
  });

  it('no node row for a PM2 service', async () => {
    const user = userEvent.setup();
    apiMock.api.servers.list.mockResolvedValue([nodeA]);
    renderWizard();
    await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'pm2');
    await fillRepo(user);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByText('Healthcheck Path');
    expect(screen.queryByRole('combobox', { name: 'Target Server Node' })).not.toBeInTheDocument();
  });

  it('no node row for a member, and the node list is never asked for', async () => {
    const user = userEvent.setup();
    authMock.user = { id: 5, isOperator: false, email: 'm@test', name: 'M' };
    apiMock.api.servers.list.mockResolvedValue([nodeA]);
    renderWizard();
    await fillRepo(user);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByText('Healthcheck Path');
    expect(screen.queryByRole('combobox', { name: 'Target Server Node' })).not.toBeInTheDocument();
    expect(apiMock.api.servers.list).not.toHaveBeenCalled();
  });

  it("surfaces the server's refusal when the node cannot deploy the service", async () => {
    const user = userEvent.setup();
    apiMock.api.servers.list.mockResolvedValue([nodeA]);
    apiMock.api.deploys.trigger.mockRejectedValue(
      Object.assign(new Error('Deployments to a remote server are not available for this service yet: the agent on node-a cannot build with Nixpacks.'), {
        status: 422,
        code: 'node_agent_outdated',
      }),
    );
    renderWizard();
    await fillRepo(user);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Target Server Node' }), '2');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    expect(await screen.findByText(/cannot build with Nixpacks/)).toBeInTheDocument();
    expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({ serverId: 2 }));
  });

  it('scopes a monorepo sub-app via the package picker and re-analyzes', async () => {    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue(analysis);
    renderWizard();

    await fillRepo(user);
    await screen.findByText('Next.js', {}, { timeout: 4000 });

    // Pick the sub-app; the analysis re-runs scoped to that base directory.
    await user.click(screen.getByRole('button', { name: /apps\/web/ }));
    await waitFor(() =>
      expect(apiMock.api.insights.analyze).toHaveBeenCalledWith({
        repoUrl: 'https://github.com/x/y',
        branch: 'main',
        baseDir: '/apps/web',
      }), { timeout: 4000 });

    expect(await screen.findByText(/This service builds/)).toBeInTheDocument();
    expect(screen.getByText('/apps/web/**')).toBeInTheDocument();

    // The root pill resets the scope; the base-directory input overrides it manually.
    await user.click(screen.getByRole('button', { name: '/ (repo root)' }));
    await waitFor(() => expect(screen.queryByText(/This service builds/)).not.toBeInTheDocument());
    const baseDirInput = screen.getByPlaceholderText('/ — repo root, or /apps/web for a monorepo sub-app');
    await user.clear(baseDirInput);
    await user.type(baseDirInput, '/apps/worker');

    // Deploying sends the manually-typed base directory in the build config.
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({
        build: expect.objectContaining({ baseDir: '/apps/worker' }),
      })));
  });
});

describe('DeployWizard — advanced review and repository-picker variants', () => {
  // The minimal-analysis preset: no build commands, no env, five detected
  // files and a framework version — exercises every optional branch of the
  // review step and apply-suggestions.
  const bareAnalysis = {
    framework: {
      id: 'node',
      name: 'Node.js',
      emoji: '⬢',
      category: 'runtime',
      port: 4000,
      installCmd: null,
      buildCmd: null,
      startCmd: null,
      env: [],
      notes: [],
    },
    language: 'JavaScript',
    packageManager: null,
    nodeVersion: null,
    frameworkVersion: '22.1.0',
    scripts: {},
    dependencyCount: 3,
    devDependencyCount: 1,
    hasDockerfile: false,
    hasComposeFile: false,
    monorepo: false,
    detectedFiles: ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'],
    workspacePackages: [],
    baseDir: '/',
    commitSha: null,
    analyzedAt: '2026-01-02T03:04:05Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.user = { id: 1, isOperator: true, email: 'a@test', name: 'A' };
    // The REAL storage key (mode.tsx) — renders the wizard in advanced mode.
    localStorage.setItem('ninedeploy_experience_mode', 'advanced');
    apiMock.api.sources.list.mockResolvedValue([{ id: 3, name: 'github-app', type: 'github' }]);
    apiMock.api.sources.repos.mockResolvedValue([]);
    apiMock.api.servers.list.mockResolvedValue([]);
    apiMock.api.services.create.mockResolvedValue({ id: 42, name: 'app' });
    apiMock.api.services.composePreview.mockResolvedValue({
      ok: true, reasons: [], warnings: [], services: ['web'], suggestedService: 'web',
      magicTokens: [], openPlaceholders: [], configurableEnv: [],
    });
    apiMock.api.env.create.mockResolvedValue({ id: 1, key: 'K', value: 'v', isSecret: false });
    apiMock.api.deploys.trigger.mockResolvedValue({ deploymentId: 7 });
  });

  afterEach(() => {
    localStorage.removeItem('ninedeploy_experience_mode');
  });

  async function fillRepo(user: ReturnType<typeof userEvent.setup>, repoUrl = 'https://github.com/x/y') {
    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), repoUrl);
  }

  it('renders the Advanced badge and a complete review for a bare analysis', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue(bareAnalysis);
    renderWizard();

    expect(screen.getByText('Advanced')).toBeInTheDocument();
    await fillRepo(user);
    expect(await screen.findByText('Node.js', {}, { timeout: 4000 })).toBeInTheDocument();
    // A start command is missing — the plan shows the em-dash placeholder.
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    // Five detected files: the first four are listed, the rest elided.
    expect(screen.getByText(/a\.txt, b\.txt, c\.txt, d\.txt…/)).toBeInTheDocument();
    // No suggested env vars at all — the block is absent.
    expect(screen.queryByText('Suggested env:')).not.toBeInTheDocument();

    // Applying a preset without commands only takes the port.
    await user.click(screen.getByRole('button', { name: /Apply suggestions/ }));
    expect(await screen.findByText('Suggestions applied')).toBeInTheDocument();

    // Walk to review with host port, volume, health path and both limits.
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('/app/data'), '/data');
    await user.clear(screen.getByPlaceholderText('/'));
    await user.type(screen.getByPlaceholderText('/'), '/health');
    await user.type(screen.getByPlaceholderText('e.g. 8080'), '8080');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('512'), '512');
    await user.type(screen.getByPlaceholderText('256'), '256');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Review rows: detected framework (version, no package manager), host
    // port, volume and both limits. No build-commands row (none set).
    expect(screen.getByText('⬢ Node.js 22.1.0')).toBeInTheDocument();
    expect(screen.getByText(':4000')).toBeInTheDocument();
    expect(screen.getByText(':8080')).toBeInTheDocument();
    expect(screen.getByText('/data')).toBeInTheDocument();
    expect(screen.getByText('512 shares · 256 MB')).toBeInTheDocument();
  });

  it('hints at a typed base directory when a monorepo exposes no packages', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue({
      ...bareAnalysis,
      monorepo: true,
      workspacePackages: [{ dir: 'apps/web', name: null, framework: null }],
    });
    const first = renderWizard();

    await fillRepo(user);
    expect(await screen.findByText(/Monorepo packages/, {}, { timeout: 4000 })).toBeInTheDocument();
    // A nameless package falls back to its directory; clicking it scopes the build.
    await user.click(screen.getByRole('button', { name: /apps\/web/ }));
    expect(await screen.findByText(/This service builds/, {}, { timeout: 4000 })).toBeInTheDocument();
    first.unmount();

    // A root analysis that finds no workspace packages shows the manual hint.
    apiMock.api.insights.analyze.mockResolvedValue({
      ...bareAnalysis,
      monorepo: true,
      // The field is entirely absent — the picker falls back to an empty list.
      workspacePackages: undefined,
    });
    renderWizard();
    await fillRepo(user);
    expect(await screen.findByText(
      /workspace config found — type a base directory below/,
      {},
      { timeout: 4000 },
    )).toBeInTheDocument();
  }, 15000);

  it('lists whichever build commands the applied preset carried', async () => {
    const user = userEvent.setup();
    /** Walk from step 0 straight to the review after applying a preset. */
    const walkToReview = async () => {
      await fillRepo(user);
      await screen.findByText('Node.js', {}, { timeout: 4000 });
      await user.click(screen.getByRole('button', { name: /Apply suggestions/ }));
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /continue/i }));
    };

    const withCmds = (cmd: Partial<{ installCmd: string; buildCmd: string; startCmd: string }>) => ({
      ...bareAnalysis,
      framework: {
        ...bareAnalysis.framework,
        installCmd: null,
        buildCmd: null,
        startCmd: null,
        ...cmd,
      },
    });

    // Install only.
    apiMock.api.insights.analyze.mockResolvedValue(withCmds({ installCmd: 'npm i' }));
    let view = renderWizard();
    await walkToReview();
    expect(screen.getByText('Build commands')).toBeInTheDocument();
    expect(screen.getByText('npm i')).toBeInTheDocument();
    view.unmount();

    // Build only.
    apiMock.api.insights.analyze.mockResolvedValue(withCmds({ buildCmd: 'vite build' }));
    view = renderWizard();
    await walkToReview();
    expect(screen.getByText('vite build')).toBeInTheDocument();
    view.unmount();

    // Start only.
    apiMock.api.insights.analyze.mockResolvedValue(withCmds({ startCmd: 'node server.js' }));
    view = renderWizard();
    await walkToReview();
    expect(screen.getByText('node server.js')).toBeInTheDocument();
  }, 30000);

  it('offers branch dropdowns and manual branch entry in every repo-list state', async () => {
    const user = userEvent.setup();
    // State 1: no credential repos, but the credential knows branches → a
    // plain branch Select appears next to the credential picker.
    apiMock.api.sources.branches.mockResolvedValue(['main', 'dev']);
    const first = renderWizard();

    await fillRepo(user);
    const sourceSelect = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(sourceSelect, '3');
    const branchSelect = await screen.findByDisplayValue('main');
    await user.selectOptions(branchSelect, 'dev');
    first.unmount();

    // State 2: credential repos listed and NO branches → repo dropdown fills
    // URL/branch, and branch entry degrades to a plain input.
    apiMock.api.sources.repos.mockResolvedValue([
      { name: 'y', fullName: 'x/y', url: 'https://github.com/x/y', defaultBranch: 'trunk', isPrivate: false },
    ]);
    apiMock.api.sources.branches.mockResolvedValue([]);
    renderWizard();

    await fillRepo(user);
    const source = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(source, '3');
    const repoDropdown = (await screen.findByRole('option', { name: /Choose a repo/ })).closest('select')!;
    await user.selectOptions(repoDropdown, 'https://github.com/x/y');
    // The name is already filled, so the repo pick only retargets branch+URL.
    expect((screen.getByPlaceholderText('https://github.com/you/repo') as HTMLInputElement).value)
      .toBe('https://github.com/x/y');
    expect(await screen.findByDisplayValue('trunk')).toBeInTheDocument();
    const manualBranch = screen.getByPlaceholderText('main');
    await user.clear(manualBranch);
    await user.type(manualBranch, 'feature/x');
  });

  it('tells a member to ask an admin when no credential is available', async () => {
    const user = userEvent.setup();
    authMock.user = { id: 2, isOperator: false, email: 'm@test', name: 'M' };
    renderWizard();

    await fillRepo(user);
    expect(await screen.findByText(/No Git credential selected/)).toBeInTheDocument();
    expect(screen.getByText(/\(ask an administrator if none is listed\)/)).toBeInTheDocument();
  });

  it('re-runs the analysis on demand and degrades non-Error failures', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze
      .mockResolvedValueOnce(bareAnalysis)
      .mockRejectedValueOnce('boom' as never);
    renderWizard();

    await fillRepo(user);
    expect(await screen.findByText('Node.js', {}, { timeout: 4000 })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Re-analyze' }));
    expect(await screen.findByText('Could not analyze the repository', {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('discards an in-flight analysis of the previous URL once the URL changes (r298)', async () => {
    const user = userEvent.setup();
    const first = deferred<typeof bareAnalysis>();
    const oldRepo = { ...bareAnalysis, framework: { ...bareAnalysis.framework, id: 'django', name: 'Django', port: 8000 } };
    apiMock.api.insights.analyze.mockReturnValueOnce(first.promise).mockResolvedValue(bareAnalysis);
    renderWizard();

    await fillRepo(user, 'https://github.com/x/old');
    await waitFor(() => expect(apiMock.api.insights.analyze).toHaveBeenCalledTimes(1), { timeout: 4000 });
    // The user moves on to another repository while the old clone runs…
    fireEvent.change(screen.getByPlaceholderText('https://github.com/you/repo'), {
      target: { value: 'https://github.com/x/new' },
    });
    // …and the old repository's result lands inside the new URL's debounce.
    await act(async () => first.resolve(oldRepo));
    expect(screen.queryByText('Django')).not.toBeInTheDocument();
    // The new URL's own analysis still arrives.
    expect(await screen.findByText('Node.js', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(apiMock.api.insights.analyze).toHaveBeenLastCalledWith({ repoUrl: 'https://github.com/x/new', branch: 'main' });
    expect(screen.queryByText('Django')).not.toBeInTheDocument();
  });

  it('skips re-analysis when only the credential changed', async () => {
    const user = userEvent.setup();
    apiMock.api.insights.analyze.mockResolvedValue(bareAnalysis);
    renderWizard();

    await fillRepo(user);
    expect(await screen.findByText('Node.js', {}, { timeout: 4000 })).toBeInTheDocument();
    const calls = apiMock.api.insights.analyze.mock.calls.length;
    // Changing the source re-runs the effect, but repo/branch/baseDir (the
    // analysis key) are unchanged — no second request fires.
    const sourceSelect = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(sourceSelect, '3');
    await new Promise((r) => setTimeout(r, 1200));
    expect(apiMock.api.insights.analyze.mock.calls.length).toBe(calls);
  });

  it('handles repo picks with no name, no default branch and a cleared selection', async () => {
    const user = userEvent.setup();
    apiMock.api.sources.repos.mockResolvedValue([
      { name: 'noname', fullName: 'x/noname', url: 'https://github.com/x/noname', defaultBranch: null, isPrivate: false },
    ]);
    apiMock.api.sources.branches.mockResolvedValue([]);
    renderWizard();

    // Leave the name empty: picking the repo adopts its name.
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    const sourceSelect = screen.getAllByRole('combobox')[1]!;
    await user.selectOptions(sourceSelect, '3');
    const repoDropdown = (await screen.findByRole('option', { name: /Choose a repo/ })).closest('select')!;
    await user.selectOptions(repoDropdown, 'https://github.com/x/noname');
    // No defaultBranch in the listing → the branch falls back to main.
    expect(await screen.findByDisplayValue('main')).toBeInTheDocument();
    expect((screen.getByPlaceholderText('my-app') as HTMLInputElement).value).toBe('noname');
    // Clearing the selection clears the URL with it.
    await user.selectOptions(repoDropdown, '');
    expect((screen.getByPlaceholderText('https://github.com/you/repo') as HTMLInputElement).value).toBe('');
  });

  it('edits the second env row without touching the first', async () => {
    const user = userEvent.setup();
    renderWizard();

    await user.type(screen.getByPlaceholderText('my-app'), 'app');
    await user.type(screen.getByPlaceholderText('https://github.com/you/repo'), 'https://github.com/x/y');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /add variable/i }));
    await user.click(screen.getByRole('button', { name: /add variable/i }));
    await user.type(screen.getAllByPlaceholderText('KEY')[0]!, 'FIRST');
    await user.type(screen.getAllByPlaceholderText('KEY')[1]!, 'SECOND');
    expect((screen.getAllByPlaceholderText('KEY')[0]! as HTMLInputElement).value).toBe('FIRST');
  });

  it('deploys a template without a health path, and never pins it to a node', async () => {
    const user = userEvent.setup();
    apiMock.api.servers.list.mockResolvedValue([
      { id: 2, name: 'node-a', host: '10.0.0.2', port: 2375, status: 'online' },
    ]);
    renderWizard({ template: TEMPLATE });

    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Drop the prefilled health path so the create request omits it.
    await user.clear(screen.getByPlaceholderText('/'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() =>
      expect(apiMock.api.templates.prepare).toHaveBeenCalledWith('n8n', expect.objectContaining({
        healthPath: undefined,
      })));
    expect(apiMock.api.templates.prepare.mock.calls[0]![1]).not.toHaveProperty('serverId');
  });

  // F960/F962: a compose stack's YAML owns its ports, limits and images — the
  // server refuses the first two for a compose template (F904) and ignores an
  // image pin, so the wizard neither offers nor sends them.
  it('F960/F962: a compose template offers no host port, limits or image pin', async () => {
    const user = userEvent.setup();
    renderWizard({ template: { ...TEMPLATE, composeContent: 'services:\n  app:\n    image: n8nio/n8n\n' } });
    expect(screen.getByDisplayValue('n8nio/n8n')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.queryByPlaceholderText('e.g. 8080')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.queryByPlaceholderText('512')).not.toBeInTheDocument();
    expect(screen.getByText(/A compose stack sets its own host ports and resource limits/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /deploy/i }));
    await waitFor(() => expect(apiMock.api.templates.prepare).toHaveBeenCalled());
    const sent = apiMock.api.templates.prepare.mock.calls[0]![1];
    for (const key of ['publishedPort', 'cpuShares', 'memLimitMb', 'image']) expect(sent).not.toHaveProperty(key);
    expect(sent.healthPath).toBe('/');
  });

  /**
   * Inline compose stacks: Type = Compose swaps the Image source for "Paste
   * YAML". The wizard refuses to move on until the SERVER has said the file
   * can run, because the create route re-runs exactly the same analysis.
   */
  describe('paste a compose stack', () => {
    const STACK = 'services:\n  web:\n    image: nginx:alpine\n';

    const okPreview = {
      ok: true,
      reasons: [],
      warnings: [],
      services: ['web', 'db'],
      suggestedService: 'web',
      magicTokens: ['SERVICE_PASSWORD_32'],
      openPlaceholders: [],
      configurableEnv: [{ key: 'TZ', value: 'UTC' }],
    };

    const pasteStack = async (user: ReturnType<typeof userEvent.setup>, yaml = STACK) => {
      // The Type select is the first combobox on the Source step.
      await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'compose');
      await user.click(screen.getByRole('button', { name: 'Paste YAML' }));
      fireEvent.change(screen.getByLabelText('Compose file'), { target: { value: yaml } });
    };

    it('offers Paste YAML only for a compose deploy', async () => {
      renderWizard();
      const user = userEvent.setup();
      expect(screen.queryByRole('button', { name: 'Paste YAML' })).not.toBeInTheDocument();

      await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'compose');
      expect(screen.getByRole('button', { name: 'Paste YAML' })).toBeInTheDocument();
      // Image mode has no meaning for a stack — the file names the images.
      expect(screen.queryByRole('button', { name: 'Image' })).not.toBeInTheDocument();
    });

    it('blocks Continue until the server says the stack can run', async () => {
      apiMock.api.services.composePreview.mockResolvedValue({
        ...okPreview,
        ok: false,
        reasons: ['env_file is not supported — inline the values or list them as template env entries'],
        services: [],
        suggestedService: null,
      });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText(/env_file is not supported/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    });

    it('surfaces warnings without blocking', async () => {
      apiMock.api.services.composePreview.mockResolvedValue({
        ...okPreview,
        warnings: ['declares external resources — they must exist before first deploy'],
      });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText(/declares external resources/)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled());
    });

    it('N14: says whether the next deploy leaves a restorable release record, and what keeps it', async () => {
      apiMock.api.services.composePreview.mockResolvedValue({
        ...okPreview,
        release: { recordable: false, blockers: [{ service: 'db', field: 'volumes', message: 'Service db mounts a bind or anonymous volume: a recorded release keeps named volumes only' }], dependsOn: [], carries: 0 },
      });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText('This stack gets no restorable release record', {}, { timeout: 4000 })).toBeInTheDocument();
      expect(screen.getByText(/Service db mounts a bind or anonymous volume/)).toBeInTheDocument();
      // A stack that gets no record still deploys.
      await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled(), { timeout: 4000 });
    });

    it('N14: says a recordable stack is recorded, and names the variables the record depends on', async () => {
      apiMock.api.services.composePreview.mockResolvedValue({ ...okPreview, release: { recordable: true, blockers: [], dependsOn: ['PASS'], carries: 1 } });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      // The preview comes after the paste with a pause of 600 ms: the wait outlasts a loaded machine.
      expect(await screen.findByText('Recorded as a restorable release when it deploys.', {}, { timeout: 4000 })).toBeInTheDocument();
      expect(screen.getByText(/an empty one included:/)).toBeInTheDocument();
      expect(screen.getByText('PASS')).toBeInTheDocument();
      expect(screen.getByText('The record carries 1 file(s) the stack reads, in encrypted form.')).toBeInTheDocument();
    });

    it('N14: names a secret read from a file next to the Compose file, and waits', async () => {
      const beside = 'Service web reads the secret cert from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute';
      // The server's preview says the stack cannot run: the panel writes the Compose file and no other.
      apiMock.api.services.composePreview.mockResolvedValue({ ...okPreview, ok: false, reasons: [beside] });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText(beside, {}, { timeout: 4000 })).toBeInTheDocument();
      expect(screen.getByText('This stack cannot run here')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    });

    it('sends the YAML and the chosen main service, and prefills the file’s own variables', async () => {
      apiMock.api.services.composePreview.mockResolvedValue(okPreview);
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      // The routed service defaults to the server's suggestion; override it.
      // The select only appears once the (debounced) preview comes back, so
      // wait for one of its options rather than for a combobox count.
      const dbOption = await screen.findByRole('option', { name: 'db' });
      await user.selectOptions(dbOption.closest('select')!, 'db');
      await user.click(screen.getByRole('button', { name: /continue/i }));

      // Runtime → Environment: `${TZ:-UTC}` arrived as an editable row.
      await user.click(screen.getByRole('button', { name: /continue/i }));
      expect(screen.getAllByPlaceholderText('KEY')[0]).toHaveValue('TZ');
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /continue/i }));
      await user.click(screen.getByRole('button', { name: /deploy/i }));

      await waitFor(() =>
        expect(apiMock.api.services.create).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'compose',
            composeContent: STACK,
            composeService: 'db',
            // No repository: the stack IS the source.
            repoUrl: undefined,
            image: undefined,
          }),
        ),
      );
      await waitFor(() => expect(apiMock.api.deploys.trigger).toHaveBeenCalledWith(42));
    });

    it('shows the failure when the analysis request itself fails', async () => {
      // Network/permission failure: without this the box would sit silently
      // empty and Continue would stay disabled with no explanation.
      apiMock.api.services.composePreview.mockRejectedValue(new Error('Operator access required'));
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText('Operator access required')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    });

    it('names the variables the stack needs from the user', async () => {
      apiMock.api.services.composePreview.mockResolvedValue({
        ...okPreview,
        openPlaceholders: ['ADMIN_EMAIL'],
        configurableEnv: [],
      });
      renderWizard();
      const user = userEvent.setup();
      await user.type(screen.getByPlaceholderText('my-app'), 'stack');
      await pasteStack(user);

      expect(await screen.findByText('ADMIN_EMAIL')).toBeInTheDocument();
      expect(screen.getByText(/Generated for you:/)).toBeInTheDocument();
    });

    it('drops back to Git repo when the type moves away from compose', async () => {
      renderWizard();
      const user = userEvent.setup();
      await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'compose');
      await user.click(screen.getByRole('button', { name: 'Paste YAML' }));
      expect(screen.getByLabelText('Compose file')).toBeInTheDocument();

      await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'pm2');
      expect(screen.queryByLabelText('Compose file')).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText('https://github.com/you/repo')).toBeInTheDocument();
    });
  });

});

describe('DeployWizard in the Compact layout', () => {
  const analysis = {
    framework: { id: 'next', name: 'Next.js', emoji: '▲', category: 'ssr', port: 4321, installCmd: 'pnpm install', buildCmd: 'pnpm build', startCmd: 'pnpm start', env: [{ key: 'NODE_ENV', value: 'production' }], notes: [] },
    language: 'TypeScript', packageManager: 'pnpm', nodeVersion: null, frameworkVersion: null, dependencyCount: 1, devDependencyCount: 0,
    detectedFiles: [], monorepo: false, workspacePackages: [], hasDockerfile: false, hasCompose: false, scripts: {},
  };
  const okPreview = (configurableEnv: { key: string; value: string }[]) => ({
    ok: true, reasons: [], warnings: [], services: ['web'], suggestedService: 'web', magicTokens: [], openPlaceholders: [], configurableEnv,
  });
  const open = (props: Parameters<typeof DeployWizard>[0]) => renderTree(<DeployWizard {...props} />, new QueryClient({ defaultOptions: { queries: { retry: false } } }));

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('ninedeploy_layout', 'compact');
    authMock.user = { id: 1, isOperator: true, email: 'a@test', name: 'A' };
    apiMock.api.sources.list.mockResolvedValue([]);
    apiMock.api.servers.list.mockResolvedValue([]);
    apiMock.api.services.create.mockResolvedValue({ id: 42, name: 'app' });
    apiMock.api.env.create.mockResolvedValue({ id: 1 });
    apiMock.api.deploys.trigger.mockResolvedValue({ deploymentId: 7 });
    apiMock.api.insights.analyze.mockResolvedValue(analysis);
  });
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));

  it('deploys an image from one page, with the port its name tells', async () => {
    open({ preset: { type: 'docker', mode: 'image' }, onClose: vi.fn() });
    expect(screen.queryByRole('button', { name: /Continue/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('my-app'), { target: { value: 'web' } });
    fireEvent.change(screen.getByPlaceholderText('n8nio/n8n'), { target: { value: 'nginx:1.27-alpine' } });
    await waitFor(() => expect(screen.getByLabelText('Container Port')).toHaveValue('80'));
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'web', image: 'nginx:1.27-alpine', port: 80 })));
  });

  it('asks to check the port of an image it does not know, and keeps the one that is typed', async () => {
    open({ preset: { type: 'docker', mode: 'image' }, onClose: vi.fn() });
    fireEvent.change(screen.getByPlaceholderText('n8nio/n8n'), { target: { value: 'acme/thing' } });
    expect(await screen.findByText('Check it: the port the app listens on')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Container Port'), { target: { value: '9001' } });
    expect(screen.queryByText('Check it: the port the app listens on')).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('n8nio/n8n'), { target: { value: 'nginx' } });
    expect(screen.getByLabelText('Container Port')).toHaveValue('9001');
  });

  it('fills in what the repository says, and says it on the closed parts', async () => {
    open({ preset: { mode: 'repo' }, onClose: vi.fn() });
    fireEvent.change(screen.getByPlaceholderText('my-app'), { target: { value: 'site' } });
    fireEvent.change(screen.getByPlaceholderText('https://github.com/you/repo'), { target: { value: 'https://github.com/acme/site' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Address, port and storage/ })).toHaveTextContent('port 4321'), { timeout: 5000 });
    expect(screen.getByRole('button', { name: /^Environment variables/ })).toHaveTextContent('1 variable');
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(apiMock.api.services.create).toHaveBeenCalledWith(expect.objectContaining({
      port: 4321, build: { installCmd: 'pnpm install', buildCmd: 'pnpm build', startCmd: 'pnpm start' },
    })));
  });

  it('does not send the commands of a repository that was replaced', async () => {
    open({ preset: { mode: 'repo' }, onClose: vi.fn() });
    fireEvent.change(screen.getByPlaceholderText('my-app'), { target: { value: 'site' } });
    const url = screen.getByPlaceholderText('https://github.com/you/repo');
    fireEvent.change(url, { target: { value: 'https://github.com/acme/site' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Address, port and storage/ })).toHaveTextContent('port 4321'), { timeout: 5000 });
    apiMock.api.insights.analyze.mockRejectedValue(new Error('not reachable'));
    fireEvent.change(url, { target: { value: 'https://github.com/acme/other' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(apiMock.api.services.create).toHaveBeenCalled());
    expect(apiMock.api.services.create.mock.calls[0]![0]).not.toHaveProperty('build');
  });

  it('follows the variables of a pasted stack while its text changes, and keeps what was edited', async () => {
    apiMock.api.services.composePreview.mockResolvedValue(okPreview([{ key: 'TAG', value: '1' }, { key: 'MODE', value: 'a' }]));
    open({ preset: { type: 'compose', mode: 'paste' }, onClose: vi.fn() });
    const text = screen.getByRole('textbox', { name: 'Compose file' });
    fireEvent.change(text, { target: { value: 'services: {web: {image: a:1}}' } });
    const part = screen.getByRole('button', { name: /^Environment variables/ });
    await waitFor(() => expect(part).toHaveTextContent('2 variables'), { timeout: 5000 });
    fireEvent.change(screen.getByDisplayValue('a'), { target: { value: 'mine' } });
    apiMock.api.services.composePreview.mockResolvedValue(okPreview([{ key: 'OTHER', value: '2' }]));
    fireEvent.change(text, { target: { value: 'services: {web: {image: b:2}}' } });
    await screen.findByDisplayValue('OTHER', {}, { timeout: 5000 });
    expect(screen.queryByDisplayValue('TAG')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('mine')).toBeInTheDocument();
    // A compose file sets its own limits.
    expect(screen.queryByRole('button', { name: /^Limits/ })).not.toBeInTheDocument();
  });

  it('leaves out what a template fixes', () => {
    open({ template: TEMPLATE as never, onClose: vi.fn() });
    expect(screen.getByText('Source type').closest('.hidden')).not.toBeNull();
    expect(screen.getByRole('button', { name: /^Address, port and storage/ })).toHaveTextContent('port 5678, data kept in /home/node/.n8n');
  });
});
