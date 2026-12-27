import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, deferred, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    databases: { create: vi.fn() },
    volumes: { list: vi.fn().mockResolvedValue([]) },
    projects: { list: vi.fn().mockResolvedValue([]) },
    servers: { list: vi.fn().mockResolvedValue([]) },
    workspaces: { defaultLimits: { get: vi.fn().mockResolvedValue(null) } },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

// Who the wizard is open for: an operator is not bound by `requireWorkspace`.
const authState = vi.hoisted(() => ({ isOperator: true }));

const modeMock = vi.hoisted(() => ({
  useExperienceMode: vi.fn(() => ({
    mode: 'simple' as 'simple' | 'advanced',
    isAdvanced: false,
    isSimple: true,
    setMode: vi.fn(),
    toggleMode: vi.fn(),
  })),
}));
vi.mock('../src/lib/mode.js', () => ({ useExperienceMode: modeMock.useExperienceMode }));

import { DatabaseWizard } from '../src/components/DatabaseWizard.js';
import { ToastProvider } from '../src/components/Toast.js';

function renderWizard(onClose = vi.fn()) {
  return {
    onClose,
    ...renderWithProviders(<DatabaseWizard onClose={onClose} />, {
      queryClient: createQueryClient(),
    }),
  };
}

/** The retained-volume select; the Details step has the project's select too. */
const volumeSelectIfAny = () =>
  screen.getAllByRole('combobox').find((el) => [...(el as HTMLSelectElement).options].some((option) => option.value.startsWith('nd-db-'))) as HTMLSelectElement | undefined;
const volumeSelect = () => {
  const select = volumeSelectIfAny();
  if (!select) throw new Error('The retained-volume select is not on the page');
  return select;
};

// r473: the wizard gates its inventory query on the operator flag — the
// retained-volume tests need an operator in context.
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: authState.isOperator }, loading: false })),
}));

describe('DatabaseWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.isOperator = true;
    apiMock.api.databases.create.mockResolvedValue({ id: 1 });
    apiMock.api.volumes.list.mockResolvedValue([]);
    apiMock.api.projects.list.mockResolvedValue([]);
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue(null);
  });

  it('starts on the engine step with all four engines', () => {
    renderWizard();
    expect(screen.getByText('New database')).toBeInTheDocument();
    expect(screen.getByText('PostgreSQL')).toBeInTheDocument();
    expect(screen.getByText('MySQL')).toBeInTheDocument();
    expect(screen.getByText('Redis')).toBeInTheDocument();
    expect(screen.getByText('MongoDB')).toBeInTheDocument();
  });

  it('requires an engine before continuing', async () => {
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.click(screen.getByText('PostgreSQL'));
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('moves to the details step and requires a name', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByPlaceholderText('my-database')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByPlaceholderText('my-database'), 'prod');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('r211: surfaces a create failure instead of swallowing it', async () => {
    apiMock.api.databases.create.mockRejectedValueOnce(new Error("slug 'postgres-db' is taken"));
    const user = userEvent.setup();
    renderWithProviders(<DatabaseWizard onClose={vi.fn()} />, {
      queryClient: createQueryClient(),
      wrapper: (children) => <ToastProvider>{children}</ToastProvider>,
    });
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: 'Create Now' }));
    expect(await screen.findByText("slug 'postgres-db' is taken")).toBeInTheDocument();
  });

  it('creates immediately from the quick-mode button once an engine is picked', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: 'Create Now' }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith(expect.objectContaining({ engine: 'postgres' })));
  });

  it('reviews and creates the database without a version', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'prod');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Review')).toBeInTheDocument();
    expect(screen.getByText('default')).toBeInTheDocument();
    expect(screen.getByText('nd-db-prod-data')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith({
        name: 'prod',
        engine: 'postgres',
        version: undefined,
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('creates with an explicit version', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Redis'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'cache');
    await user.type(screen.getByPlaceholderText(/16 \(default/i), '7.2');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('7.2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith({
        name: 'cache',
        engine: 'redis',
        version: '7.2',
      }),
    );
  });

  it('N17: declares the limits a budgeted workspace charges at creation', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'sized');
    await user.type(screen.getByPlaceholderText(/0\.5 \(default/), '0.5');
    await user.type(screen.getByPlaceholderText(/512 \(MB, default/), '512');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'sized', engine: 'postgres', cpuLimitMilli: 500, memLimitMb: 512 }),
      ),
    );
  });

  it('shows the creating label while pending and disables submit', async () => {
    const d = deferred();
    apiMock.api.databases.create.mockReturnValue(d.promise);
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('MongoDB'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'm1');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    expect(screen.getByText('Creating…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /creating/i })).toBeDisabled();
    d.resolve({ id: 2 });
  });

  it('goes back to the previous step', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'prod');
    await user.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByText('PostgreSQL')).toBeInTheDocument();
  });

  it('hides the back button on the first step', () => {
    renderWizard();
    const back = screen.getByRole('button', { name: /back/i });
    expect(back.className).toContain('invisible');
  });

  it('is announced as a labelled modal dialog and closes on Escape (r294)', async () => {
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    const dialog = screen.getByRole('dialog', { name: 'New database' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // N10: the browser journeys found this wizard left the focus on the button
  // behind it, and dropped it when it closed.
  it('N10: takes the focus, keeps Tab inside, and hands the focus back to what opened it', async () => {
    const user = userEvent.setup();
    const opener = document.createElement('button');
    opener.textContent = 'New database';
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = renderWizard();
    const dialog = screen.getByRole('dialog', { name: 'New database' });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    for (let i = 0; i < 30; i++) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('closes via the X button and the backdrop', async () => {
    const user = userEvent.setup();
    const { container, onClose } = renderWizard();
    const headerClose = container.querySelector('h2 + button') as HTMLButtonElement;
    await user.click(headerClose);
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByText('New database').closest('.fixed')!.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('marks completed steps with a check icon', async () => {
    const user = userEvent.setup();
    const { container } = renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // After advancing, step 0 is "completed" — its circle uses the emerald
    // background and contains the Check lucide icon (rendered as <svg>).
    expect(container.querySelector('.bg-emerald-500')).not.toBeNull();
  });

  it('renders the engine summary row using the selected engine emoji and label', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Redis'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'cache');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // The review row combines the engine emoji and label via `ENGINES.find(...)`
    // — covers the `?? ''` and `?? ''` nullish fallbacks.
    expect(screen.getByText(/⚡ Redis/)).toBeInTheDocument();
  });

  it('selects, changes and attaches an existing retained volume or toggles back to fresh volume', async () => {
    apiMock.api.volumes.list.mockResolvedValueOnce([
      { name: 'nd-db-old-postgres-data', sizeBytes: 50 * 1024 * 1024, owner: null, inUse: false },
      { name: 'nd-db-second-postgres-data', sizeBytes: 120 * 1024 * 1024, owner: null, inUse: false },
    ]);
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'restored-db');
    expect(await screen.findByText(/Re-attach retained volume/i)).toBeInTheDocument();
    await user.click(screen.getByText(/Re-attach retained volume/i));
    const select = volumeSelect();
    expect(select).toBeInTheDocument();
    await user.selectOptions(select, 'nd-db-second-postgres-data');
    await user.click(screen.getByText(/Create fresh volume/i));
    expect(volumeSelectIfAny()).toBeUndefined();
    await user.click(screen.getByText(/Re-attach retained volume/i));
    await user.selectOptions(volumeSelect(), 'nd-db-second-postgres-data');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/Re-attach \(nd-db-second-postgres-data\)/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith({
        name: 'restored-db',
        engine: 'postgres',
        version: undefined,
        existingVolume: 'nd-db-second-postgres-data',
      }),
    );
  });

  it('creates postgres with pgvector extension enabled', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'vector-db');

    const pgvectorCheck = screen.getByRole('checkbox');
    expect(pgvectorCheck).toBeInTheDocument();
    await user.click(pgvectorCheck);

    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith({
        name: 'vector-db',
        engine: 'postgres',
        version: undefined,
        existingVolume: undefined,
        extensions: ['pgvector'],
      }),
    );
  });

  it('creates databases with extended engines (Valkey, ClickHouse, Meilisearch, RabbitMQ)', async () => {
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByText('Valkey')).toBeInTheDocument();
    expect(screen.getByText('ClickHouse')).toBeInTheDocument();
    expect(screen.getByText('Meilisearch')).toBeInTheDocument();
    expect(screen.getByText('RabbitMQ')).toBeInTheDocument();

    await user.click(screen.getByText('ClickHouse'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'analytics');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith({
        name: 'analytics',
        engine: 'clickhouse',
        version: undefined,
      }),
    );
  });

  it.each([['KeyDB', 'keydb'], ['Dragonfly', 'dragonfly']])('offers %s and creates it with the %s engine id', async (label, engine) => {
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByText(label)).toBeInTheDocument();
    await user.click(screen.getByText(label));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'kv');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() => expect(apiMock.api.databases.create).toHaveBeenCalledWith({ name: 'kv', engine, version: undefined }));
  });

  it('derives the default name from the engine on quick create', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: 'Create Now' }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'postgres-db', engine: 'postgres' }),
      ),
    );
  });

  it('shows the pending state on the quick-mode button', async () => {
    const user = userEvent.setup();
    const hold = deferred();
    apiMock.api.databases.create.mockReturnValue(hold.promise);
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: 'Create Now' }));
    expect(screen.getByText('Creating…')).toBeInTheDocument();
    hold.resolve({ id: 1 });
    await waitFor(() =>
      expect(screen.queryByText('Creating…')).not.toBeInTheDocument());
  });

  // N17: the project a new database is filed in — optional, and required of a
  // member where the instance requires a workspace.
  const PROJECTS = [{ id: 7, name: 'acme-app', slug: 'acme-app', workspaceId: 1 }];
  const toDetails = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'prod');
  };

  it('files the database in a project that is chosen, and none when none is', async () => {
    apiMock.api.projects.list.mockResolvedValue(PROJECTS);
    const user = userEvent.setup();
    renderWizard();
    await toDetails(user);
    expect(await screen.findByRole('option', { name: 'acme-app' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'No project' })).toBeInTheDocument();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), '7');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('acme-app')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() => expect(apiMock.api.databases.create).toHaveBeenCalledWith({ name: 'prod', engine: 'postgres', version: undefined, projectId: 7 }));
  });

  it('where the instance requires a workspace, a member has to choose a project before the database is made', async () => {
    authState.isOperator = false;
    apiMock.api.projects.list.mockResolvedValue(PROJECTS);
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
    const user = userEvent.setup();
    renderWizard();
    // One click names no project, so it is not offered.
    await user.click(screen.getByText('PostgreSQL'));
    expect(screen.queryByRole('button', { name: 'Create Now' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'prod');
    expect(await screen.findByText('This instance requires a database to belong to a project, so that a workspace can count it.')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Choose a project' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), '7');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('tells a member who can see no project where to ask', async () => {
    authState.isOperator = false;
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
    const user = userEvent.setup();
    renderWizard();
    await toDetails(user);
    expect(await screen.findByText(/and you can see none\. Ask a workspace owner for access to one\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
  });

  it('an operator is not asked for a project where a member is', async () => {
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await waitFor(() => expect(apiMock.api.workspaces.defaultLimits.get).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Create Now' }));
    await waitFor(() =>
      expect(apiMock.api.databases.create).toHaveBeenCalledWith(expect.not.objectContaining({ projectId: expect.anything() }) as never),
    );
  });

  it('renders the Advanced badge in advanced mode', async () => {
    modeMock.useExperienceMode.mockReturnValue({
      mode: 'advanced',
      isAdvanced: true,
      isSimple: false,
      setMode: vi.fn(),
      toggleMode: vi.fn(),
    });
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByText('Advanced')).toBeInTheDocument();
    // Advanced mode drops the 1-click quick-create block.
    await user.click(screen.getByText('PostgreSQL'));
    expect(screen.queryByRole('button', { name: 'Create Now' })).not.toBeInTheDocument();
  });
});

describe('DatabaseWizard from the /new picker (0.16.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.api.databases.create.mockResolvedValue({ id: 31 });
    apiMock.api.volumes.list.mockResolvedValue([]);
  });

  it('starts on Details with the engine chosen, and reports the created id', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onCreated = vi.fn();
    renderWithProviders(<DatabaseWizard onClose={onClose} initialEngine="mongo" onCreated={onCreated} />, {
      queryClient: createQueryClient(),
    });
    await user.type(screen.getByPlaceholderText('my-database'), 'docs');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /create database/i }));
    await waitFor(() => expect(apiMock.api.databases.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'docs', engine: 'mongo' })));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ id: 31 }));
    expect(onClose).toHaveBeenCalled();
  });
});

const TEAM = [{ id: 7, name: 'acme-app', slug: 'acme-app', workspaceId: 1 }];
const KEPT = [{ name: 'nd-db-shop-data', owner: null, inUse: false, sizeBytes: 1024 }];

describe('the data a deleted database left behind', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.isOperator = true;
    apiMock.api.databases.create.mockResolvedValue({ id: 5 });
    apiMock.api.projects.list.mockResolvedValue([]);
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue(null);
    apiMock.api.volumes.list.mockResolvedValue(KEPT);
  });

  it('says that a database of the same name opens with it, and does not promise a fresh volume', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('my-database'), 'Shop');
    expect(await screen.findByText(/still keeps the data of a deleted database named Shop/)).toBeInTheDocument();
    expect(screen.queryByText(/A fresh persistent volume/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Create fresh volume/)).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('my-database'), '-two');
    expect(screen.queryByText(/still keeps the data/)).not.toBeInTheDocument();
    expect(screen.getByText(/A fresh persistent volume/)).toBeInTheDocument();
  });

  it('says it beside the one-click button too', async () => {
    apiMock.api.volumes.list.mockResolvedValue([{ ...KEPT[0], name: 'nd-db-postgres-db-data' }]);
    const user = userEvent.setup();
    modeMock.useExperienceMode.mockReturnValue({ mode: 'simple', isAdvanced: false, isSimple: true, setMode: vi.fn(), toggleMode: vi.fn() });
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    expect(await screen.findByText(/deleted database named postgres-db/)).toBeInTheDocument();
  });
});

describe('DatabaseWizard in the Compact layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('ninedeploy_layout', 'compact');
    authState.isOperator = true;
    apiMock.api.databases.create.mockResolvedValue({ id: 9 });
    apiMock.api.volumes.list.mockResolvedValue([]);
    apiMock.api.projects.list.mockResolvedValue(TEAM);
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue(null);
  });
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));

  it('makes a database with an engine and one press, named after the engine', async () => {
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    expect(screen.getByRole('button', { name: 'Create database' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /^Redis ?Key/ }));
    expect(screen.getByLabelText('Name')).toHaveAttribute('placeholder', 'redis-db');
    await user.click(screen.getByRole('button', { name: 'Create database' }));
    await waitFor(() => expect(apiMock.api.databases.create).toHaveBeenCalledWith({ name: 'redis-db', engine: 'redis', version: undefined }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('lets go of the chosen engine again', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByRole('button', { name: /PostgreSQL/ }));
    await user.click(screen.getByRole('button', { name: 'Choose another' }));
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create database' })).toBeDisabled();
  });

  it('keeps the rest behind More settings and says on the closed line what is set', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DatabaseWizard onClose={vi.fn()} initialEngine="postgres" />, { queryClient: createQueryClient() });
    expect(screen.getByRole('dialog', { name: 'New PostgreSQL database' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Engine' })).not.toBeInTheDocument();
    const more = screen.getByRole('button', { name: /More settings/ });
    expect(more).toHaveTextContent('standard version, no limits');
    await user.click(more);
    await user.type(screen.getByLabelText('Version (optional)'), '16');
    await user.type(screen.getByLabelText('Memory limit (optional)'), '512');
    await user.click(screen.getByRole('checkbox', { name: /pgvector/ }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), '7');
    await user.click(more);
    expect(more).toHaveTextContent('version 16, at most 512 MiB of memory, acme-app, pgvector');
    await user.click(screen.getByRole('button', { name: 'Create database' }));
    await waitFor(() => expect(apiMock.api.databases.create).toHaveBeenCalledWith({ name: 'postgres-db', engine: 'postgres', version: '16', extensions: ['pgvector'], memLimitMb: 512, projectId: 7 }));
  });

  it('holds More settings open while a limit in it is not a number', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ToastProvider><DatabaseWizard onClose={vi.fn()} initialEngine="postgres" /></ToastProvider>, { queryClient: createQueryClient() });
    const more = screen.getByRole('button', { name: /More settings/ });
    await user.click(more);
    await user.type(screen.getByLabelText('CPU limit (optional)'), 'two');
    await user.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: 'Create database' }));
    expect(await screen.findByText(/A limit is a plain number/)).toBeInTheDocument();
    expect(apiMock.api.databases.create).not.toHaveBeenCalled();
  });

  it('asks for the project in the open where one is required', async () => {
    authState.isOperator = false;
    apiMock.api.workspaces.defaultLimits.get.mockResolvedValue({ requireWorkspace: true });
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByRole('button', { name: /PostgreSQL/ }));
    expect(await screen.findByText(/requires a database to belong to a project, so that/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create database' })).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), '7');
    expect(screen.getByRole('button', { name: 'Create database' })).toBeEnabled();
  });

  it.each(['classic', 'compact'])('says that the servers could not be loaded, instead of only leaving the choice out (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    const user = userEvent.setup();
    apiMock.api.servers.list.mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValue([]);
    renderWizard();
    await user.click(screen.getByText('PostgreSQL'));
    if (layout === 'classic') await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByText('Some choices could not be loaded')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('Some choices could not be loaded')).not.toBeInTheDocument());
  });
});
