import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    env: { list: vi.fn().mockResolvedValue([]) },
    projectEnv: { list: vi.fn().mockResolvedValue([]) },
    attachments: { list: vi.fn().mockResolvedValue([]), create: vi.fn(), remove: vi.fn() },
    webhooks: { list: vi.fn(), create: vi.fn(), remove: vi.fn() },
    jobs: { list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), run: vi.fn() },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

// EnvCard's raw .env editor needs clipboard; stub quietly.
Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });

import { EnvironmentTab } from '../src/routes/service/EnvironmentTab.js';
import { InheritedEnvCard } from '../src/routes/service/InheritedEnvCard.js';

const HOOK_LOCALHOST = [{ id: 1, branch: 'main', url: 'http://localhost:3000/v1/hooks/abc', secret: 's', watchPaths: null, watchPathsGlobCount: 0 }];
const JOB = { id: 3, name: 'nightly', cron: '0 3 * * *', kind: 'deploy' as const, command: '', enabled: true, lastRunAt: '2026-08-26T03:00:00Z' };

function renderTab() {
  return renderWithProviders(<EnvironmentTab serviceId={7} />, { queryClient: createQueryClient() });
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.api.env.list.mockResolvedValue([]);
  apiMock.api.projectEnv.list.mockResolvedValue([]);
  apiMock.api.attachments.list.mockResolvedValue([]);
  apiMock.api.webhooks.list.mockResolvedValue([]);
  apiMock.api.jobs.list.mockResolvedValue([]);
});

describe('EnvironmentTab — scheduled jobs card', () => {
  it('creates a preset-based deploy job and describes the schedule', async () => {
    const user = userEvent.setup();
    apiMock.api.jobs.create.mockResolvedValue({ id: 9 });
    renderTab();

    await user.type(await screen.findByPlaceholderText('nightly-rebuild'), 'nightly');
    // Preset defaults to Daily at 03:00 — no command needed for redeploy jobs.
    expect(screen.getByText('every day at 03:00')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /add job/i }));
    await waitFor(() =>
      expect(apiMock.api.jobs.create).toHaveBeenCalledWith(7, { name: 'nightly', cron: '0 3 * * *', kind: 'deploy', command: undefined }),
    );
  });

  it('reveals the weekday picker for weekly presets and the cron field for custom', async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByPlaceholderText('nightly-rebuild');

    await user.selectOptions(screen.getByLabelText('Schedule preset'), 'weekly');
    expect(screen.getByLabelText('Day of week')).toBeInTheDocument();
    expect(screen.getByText('every Sunday at 03:00')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Schedule preset'), 'monthly');
    expect(screen.getByLabelText('Day of month')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Schedule preset'), 'custom');
    const cronField = screen.getByLabelText('Cron expression');
    expect(cronField).toBeInTheDocument();

    await user.type(cronField, '0');
    expect(screen.getByText('Not a valid 5-field expression yet.')).toBeInTheDocument();
    // A valid custom cron is still summarized like any other expression.
    await user.type(cronField, ' 5 * * *');
    expect(screen.getByText('every day at 05:00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add job/i })).toBeDisabled(); // still no name
  });

  it('requires an exec command before submitting exec jobs', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.type(await screen.findByPlaceholderText('nightly-rebuild'), 'backup');
    await user.selectOptions(screen.getByLabelText('Job action'), 'exec');

    const addBtn = screen.getByRole('button', { name: /add job/i });
    expect(addBtn).toBeDisabled();
    await user.type(screen.getByPlaceholderText('pg_dump … / npm run cache:clean'), 'pg_dump main');
    expect(addBtn).not.toBeDisabled();
  });

  it('lists existing jobs with summary + last run and toggles/deletes them', async () => {
    const user = userEvent.setup();
    apiMock.api.jobs.list.mockResolvedValue([JOB]);
    renderTab();

    expect(await screen.findByText('nightly')).toBeInTheDocument();
    expect(screen.getByText('0 3 * * *')).toBeInTheDocument();
    expect(screen.getByText(/last ran/)).toBeInTheDocument();

    // The enabled chip reads the CURRENT state; clicking flips it.
    await user.click(screen.getByRole('button', { name: 'on' }));
    await waitFor(() => expect(apiMock.api.jobs.update).toHaveBeenCalledWith(7, 3, { enabled: false }));

    await user.click(screen.getByTitle('Delete job'));
    // Asked first: a stray click used to delete it.
    expect(apiMock.api.jobs.remove).not.toHaveBeenCalled();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(apiMock.api.jobs.remove).toHaveBeenCalledWith(7, 3));

    await user.click(screen.getByTitle('Run now'));
    await waitFor(() => expect(apiMock.api.jobs.run).toHaveBeenCalledWith(7, 3));
  });

  it('warns when auto-deploy webhooks point at localhost', async () => {
    apiMock.api.webhooks.list.mockResolvedValue(HOOK_LOCALHOST);
    renderTab();

    expect(await screen.findByText(/Git\s+providers can.t reach that/)).toBeInTheDocument();
    // The link names the Security section and opens it: the page's landing section is Account.
    expect(screen.getByRole('link', { name: 'Settings → Security' })).toHaveAttribute('href', '/settings?section=security&open=address');
  });

  it('does not warn for public webhook URLs', async () => {
    apiMock.api.webhooks.list.mockResolvedValue([{ ...HOOK_LOCALHOST[0]!, url: 'https://panel.acme.dev/v1/hooks/abc' }]);
    const { container } = renderTab();
    await waitFor(() => expect(apiMock.api.webhooks.list).toHaveBeenCalled());
    expect(container.textContent).not.toContain("can't reach that");
  });

  it('rejects empty-form submissions silently (guarded mutate)', async () => {
    renderTab();
    const form = screen.getByPlaceholderText('nightly-rebuild').closest('form')!;
    fireEvent.submit(form);
    await new Promise((r) => setTimeout(r, 20));
    expect(apiMock.api.jobs.create).not.toHaveBeenCalled();
  });
});

describe('EnvironmentTab — variables inherited from projects (0.16.1)', () => {
  const svc = (projects: Array<{ id: number; name: string }>) => ({ type: 'docker', projects });

  it('lists each project’s shared variables, masks secrets and marks the ones the service overrides', async () => {
    apiMock.api.env.list.mockResolvedValue([{ id: 1, key: 'REGION', value: 'us', isSecret: false }]);
    apiMock.api.projectEnv.list.mockImplementation(async (id: number) =>
      id === 2
        ? [
            { id: 10, key: 'REGION', value: 'eu', isSecret: false },
            { id: 11, key: 'SENTRY_DSN', value: 'hidden-value', isSecret: true },
          ]
        : [{ id: 12, key: 'LOG_LEVEL', value: 'info', isSecret: false }],
    );
    renderWithProviders(<EnvironmentTab serviceId={7} svc={svc([{ id: 2, name: 'Acme' }, { id: 3, name: 'Ops' }])} />, { queryClient: createQueryClient() });
    expect(await screen.findByText('From projects')).toBeInTheDocument();
    expect(await screen.findByText('SENTRY_DSN')).toBeInTheDocument();
    expect(screen.getByText('LOG_LEVEL')).toBeInTheDocument();
    expect(screen.getByText('•••• secret')).toBeInTheDocument();
    expect(screen.queryByText('hidden-value')).not.toBeInTheDocument();
    expect(await screen.findByText('overridden')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Acme/ })[0]).toHaveAttribute('href', '/projects?env=2');
    expect(apiMock.api.projectEnv.list).toHaveBeenCalledWith(2);
    expect(apiMock.api.projectEnv.list).toHaveBeenCalledWith(3);
  });

  it('points at the project when it has none yet, and is absent for a service in no project', async () => {
    renderWithProviders(<EnvironmentTab serviceId={7} svc={svc([{ id: 2, name: 'Acme' }])} />, { queryClient: createQueryClient() });
    expect(await screen.findByRole('link', { name: 'Add shared variables' })).toHaveAttribute('href', '/projects?env=2');
  });

  it('renders nothing without projects', async () => {
    renderWithProviders(<EnvironmentTab serviceId={7} svc={svc([])} />, { queryClient: createQueryClient() });
    await screen.findByText('Scheduled jobs');
    expect(screen.queryByText('From projects')).not.toBeInTheDocument();
    expect(apiMock.api.projectEnv.list).not.toHaveBeenCalled();
  });
});

describe('EnvironmentTab — Compact', () => {
  beforeEach(() => localStorage.setItem('ninedeploy_layout', 'compact'));
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));
  const fold = () => document.getElementById('service-more-environment');

  it('folds what the service does not use, and opens the job form when asked', async () => {
    const user = userEvent.setup();
    apiMock.api.jobs.list.mockResolvedValue([JOB]);
    renderTab();
    await waitFor(() => expect(fold()).not.toContainElement(screen.getByText('nightly')));
    expect(fold()).toContainElement(screen.getByText('Auto-deploy'));
    expect(fold()).not.toBeVisible();
    expect(screen.getByPlaceholderText('nightly-rebuild')).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: 'New job' }));
    expect(screen.getByPlaceholderText('nightly-rebuild')).toBeVisible();
  });

  it('keeps a new webhook where it is: its secret is shown only once', async () => {
    const user = userEvent.setup();
    const hook = { ...HOOK_LOCALHOST[0]!, url: 'https://panel.acme.dev/v1/hooks/abc', secret: 'only-once' };
    apiMock.api.webhooks.create.mockImplementation(async () => {
      apiMock.api.webhooks.list.mockResolvedValue([hook]);
      return hook;
    });
    renderTab();
    await user.click(screen.getByRole('button', { name: /^Automation/ }));
    await screen.findByText('No webhooks. Create one and add it to GitHub/GitLab.');
    await user.click(within(fold()!).getByRole('button', { name: 'New' }));
    await screen.findByTitle('Remove webhook');
    expect(screen.getByText('only-once')).toBeInTheDocument();
  });

  it('lists that failed to load are not shown as empty, and can be read again', async () => {
    apiMock.api.webhooks.list.mockRejectedValue(new Error('HTTP 500'));
    apiMock.api.jobs.list.mockRejectedValue(new Error('HTTP 500'));
    renderTab();
    const hooks = (await screen.findByText('Could not load the webhooks')).parentElement!.parentElement!;
    const jobs = (await screen.findByText('Could not load the scheduled jobs')).parentElement!.parentElement!;
    expect(screen.queryByText(/^No webhooks/)).not.toBeInTheDocument();
    expect(screen.queryByText('No scheduled jobs.')).not.toBeInTheDocument();
    apiMock.api.webhooks.list.mockResolvedValue([]);
    apiMock.api.jobs.list.mockResolvedValue([]);
    fireEvent.click(within(hooks).getByRole('button', { name: 'Try again' }));
    fireEvent.click(within(jobs).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/^No webhooks/)).toBeInTheDocument();
    expect(await screen.findByText('No scheduled jobs.')).toBeInTheDocument();
  });

  it('names the project whose shared variables could not be loaded, and keeps those of the other', async () => {
    apiMock.api.projectEnv.list.mockImplementation(async (id: number) => {
      if (id === 2) throw new Error('HTTP 500');
      return [{ id: 1, key: 'SHARED', value: 'yes', isSecret: false }];
    });
    renderWithProviders(<InheritedEnvCard serviceId={7} projects={[{ id: 1, name: 'shop' }, { id: 2, name: 'billing' }]} />, { queryClient: createQueryClient() });
    expect(await screen.findByText('Could not load the shared variables of billing')).toBeInTheDocument();
    expect(await screen.findByText('SHARED')).toBeInTheDocument();
    apiMock.api.projectEnv.list.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(/Could not load the shared variables/)).not.toBeInTheDocument());
  });
});
