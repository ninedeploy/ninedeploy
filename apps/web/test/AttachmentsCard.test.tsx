import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    attachments: {
      list: vi.fn(),
      create: vi.fn(),
      remove: vi.fn(),
    },
    databases: { list: vi.fn(), logs: vi.fn() },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

import { AttachmentsCard, isPreviewCopyName } from '../src/components/AttachmentsCard.js';

const DATABASES = [
  { id: 1, name: 'pg-main', engine: 'postgres', status: 'running' },
  { id: 2, name: 'cache', engine: 'redis', status: 'running' },
  { id: 3, name: 'old-db', engine: 'mysql', status: 'stopped' },
];

const ATTACHMENTS = [
  {
    id: 10,
    databaseId: 1,
    envAlias: 'DATABASE_URL',
    database: { name: 'pg-main', engine: 'postgres', status: 'running' },
  },
  { id: 11, databaseId: 4, envAlias: 'X_URL', database: null },
];

function renderCard() {
  return renderWithProviders(<AttachmentsCard serviceId={5} />, {
    queryClient: createQueryClient(),
  });
}

/** Renders with the toast outlet mounted so toast assertions can query text. */
function renderCardWithToasts() {
  return renderWithProviders(<AttachmentsCard serviceId={5} />, {
    queryClient: createQueryClient(),
    wrapper: (children) => <ToastProvider>{children}</ToastProvider>,
  });
}

describe('AttachmentsCard', () => {
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.api.attachments.list.mockResolvedValue(ATTACHMENTS);
    apiMock.api.databases.list.mockResolvedValue(DATABASES);
    apiMock.api.attachments.create.mockResolvedValue(ATTACHMENTS[0]);
    apiMock.api.attachments.remove.mockResolvedValue(undefined);
  });

  it('does not call a list that failed to load empty', async () => {
    apiMock.api.attachments.list.mockRejectedValue(new Error('boom'));
    renderCard();
    expect(await screen.findByText('Could not load the attached databases')).toBeInTheDocument();
    expect(screen.queryByText('No databases attached.')).not.toBeInTheDocument();
  });

  it.each([
    [[], 'There is no database yet. A new one can be attached here.'],
    [[DATABASES[2]], 'No database is running. Start one to attach it here.'],
  ])('compact: one sentence in place of a form with nothing to choose (%#)', async (databases, sentence) => {
    localStorage.setItem('ninedeploy_layout', 'compact');
    apiMock.api.attachments.list.mockResolvedValue([]);
    apiMock.api.databases.list.mockResolvedValue(databases);
    renderCard();
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Attach' })).not.toBeInTheDocument();
  });

  it('compact: the form alone when there is a database to choose', async () => {
    localStorage.setItem('ninedeploy_layout', 'compact');
    apiMock.api.attachments.list.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByRole('option', { name: 'pg-main (postgres)' })).toBeInTheDocument();
    expect(screen.queryByText('No databases attached.')).not.toBeInTheDocument();
  });

  it('shows a skeleton while loading', () => {
    apiMock.api.attachments.list.mockReturnValue(new Promise(() => {}));
    const { container } = renderCard();
    expect(container.querySelector('.nd-shimmer, .animate-pulse')).not.toBeNull();
  });

  it('shows an empty state when no databases are attached', async () => {
    apiMock.api.attachments.list.mockResolvedValue([]);
    renderCard();
    await waitFor(() =>
      expect(screen.getByText('No databases attached.')).toBeInTheDocument(),
    );
  });

  it('lists running databases in the select and hides non-running ones', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    expect(screen.getByText('cache (redis)')).toBeInTheDocument();
    expect(screen.queryByText('old-db (mysql)')).not.toBeInTheDocument();
  });

  it('renders attachments with database details and badges', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main')).toBeInTheDocument());
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
  });

  it('falls back to a generic name when the database is gone', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('database')).toBeInTheDocument());
    expect(screen.getByText('X_URL')).toBeInTheDocument();
  });

  it('attaches a database with an alias', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    await user.selectOptions(screen.getByRole('combobox'), '1');
    await user.type(screen.getByPlaceholderText('DATABASE_URL'), 'PG_URL');
    await user.click(screen.getByRole('button', { name: /attach/i }));
    await waitFor(() =>
      expect(apiMock.api.attachments.create).toHaveBeenCalledWith(5, {
        databaseId: 1,
        envAlias: 'PG_URL',
      }),
    );
  });

  it('r211: shows the server refusal when an attach fails', async () => {
    apiMock.api.attachments.create.mockRejectedValueOnce(new Error('Admin role on the database required'));
    const user = userEvent.setup();
    renderCardWithToasts();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    await user.selectOptions(screen.getByRole('combobox'), '1');
    await user.click(screen.getByRole('button', { name: /attach/i }));
    expect(await screen.findByText('Admin role on the database required')).toBeInTheDocument();
  });

  it('attaches a redis database using the REDIS_URL alias placeholder', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    await user.selectOptions(screen.getByRole('combobox'), '2');
    expect(screen.getByPlaceholderText('REDIS_URL')).toBeInTheDocument();
  });

  it('attaches without an alias when none is typed', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    await user.selectOptions(screen.getByRole('combobox'), '1');
    await user.click(screen.getByRole('button', { name: /attach/i }));
    await waitFor(() =>
      expect(apiMock.api.attachments.create).toHaveBeenCalledWith(5, {
        databaseId: 1,
        envAlias: undefined,
      }),
    );
  });

  it('disables Attach until a database is selected', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main (postgres)')).toBeInTheDocument());
    const attach = screen.getByRole('button', { name: /attach/i });
    expect(attach).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox'), '1');
    expect(screen.getByRole('button', { name: /attach/i })).toBeEnabled();
  });

  it('detaches an attachment', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('pg-main')).toBeInTheDocument());
    const row = screen.getByText('pg-main').closest('div')?.parentElement as HTMLElement;
    const trash = row.querySelector('button[title="Detach"]') as HTMLButtonElement;
    await user.click(trash);
    const dialog = () => within(screen.getByRole('dialog', { name: 'Detach pg-main?' }));
    expect(dialog().getByText(/loses its connection to the database at once/)).toBeInTheDocument();
    await user.click(dialog().getByRole('button', { name: 'Cancel' }));
    expect(apiMock.api.attachments.remove).not.toHaveBeenCalled();
    await user.click(trash);
    await user.click(dialog().getByRole('button', { name: 'Detach' }));
    await waitFor(() => expect(apiMock.api.attachments.remove).toHaveBeenCalledWith(5, 10));
  });

  it('probes attachment connectivity and reports both outcomes', async () => {
    const user = userEvent.setup();
    apiMock.api.databases.logs.mockResolvedValueOnce('log-line');
    renderCardWithToasts();
    await waitFor(() => expect(screen.getByText('pg-main')).toBeInTheDocument());

    // Each attachment row has a probe: the linked db and the dangling one.
    await user.click(screen.getAllByTitle('Check that the database runs')[0]!);
    await waitFor(() => expect(apiMock.api.databases.logs).toHaveBeenCalledWith(1));
    await user.click(screen.getAllByTitle('Check that the database runs')[1]!);
    await waitFor(() => expect(apiMock.api.databases.logs).toHaveBeenCalledWith(4));

    // A failing probe is caught (no unhandled rejection) and falls back.
    apiMock.api.databases.logs.mockRejectedValueOnce('nope' as never);
    await user.click(screen.getAllByTitle('Check that the database runs')[0]!);
    await waitFor(() =>
      expect(apiMock.api.databases.logs).toHaveBeenCalledTimes(3));

    // An Error rejection surfaces the message inside the failure toast.
    apiMock.api.databases.logs.mockRejectedValueOnce(new Error('container down'));
    await user.click(screen.getAllByTitle('Check that the database runs')[0]!);
    await waitFor(() =>
      expect(screen.getByText(/Could not reach pg-main: container down/)).toBeInTheDocument());
  });

  it('falls back to DATABASE_URL when the selected database has no engine', async () => {
    const user = userEvent.setup();
    apiMock.api.databases.list.mockResolvedValueOnce([
      { id: 7, name: 'mystery', status: 'running' },
    ]);
    renderCardWithToasts();
    const option = await screen.findByRole('option', { name: /mystery/ });
    await user.selectOptions(screen.getByRole('combobox'), option);
    expect(screen.getByPlaceholderText('DATABASE_URL')).toBeInTheDocument();
  });

  it('suggests the conventional env alias for every database engine', async () => {
    const user = userEvent.setup();
    apiMock.api.databases.list.mockResolvedValueOnce([
      { id: 21, name: 'docs', engine: 'mongodb', status: 'running' },
      { id: 22, name: 'maria', engine: 'mariadb', status: 'running' },
      { id: 23, name: 'events', engine: 'clickhouse', status: 'running' },
      { id: 24, name: 'search', engine: 'meilisearch', status: 'running' },
      { id: 25, name: 'queue', engine: 'rabbitmq', status: 'running' },
      { id: 26, name: 'weird', engine: 'cockroach', status: 'running' },
      { id: 27, name: 'kv', engine: 'valkey', status: 'running' },
      { id: 28, name: 'raw', engine: 'mongo', status: 'running' },
      { id: 29, name: 'sql', engine: 'mysql', status: 'running' },
      { id: 30, name: 'sessions', engine: 'keydb', status: 'running' },
      { id: 31, name: 'queue', engine: 'dragonfly', status: 'running' },
    ]);
    renderCard();
    await waitFor(() => expect(screen.getByText('docs (mongodb)')).toBeInTheDocument());

    const expected: Array<[string, string]> = [
      ['21', 'MONGODB_URI'],
      ['22', 'MYSQL_URL'],
      ['23', 'CLICKHOUSE_URL'],
      ['24', 'MEILISEARCH_URL'],
      ['25', 'RABBITMQ_URL'],
      // Unknown engines fall back to the generic DATABASE_URL placeholder.
      ['26', 'DATABASE_URL'],
      ['27', 'REDIS_URL'],
      ['28', 'MONGODB_URI'],
      ['29', 'MYSQL_URL'],
      ['30', 'REDIS_URL'],
      ['31', 'REDIS_URL'],
    ];
    for (const [value, alias] of expected) {
      await user.selectOptions(screen.getByRole('combobox'), value);
      expect(screen.getByPlaceholderText(alias)).toBeInTheDocument();
    }
  });

  describe('0.16.12 preview database copies', () => {
    const COPY = {
      id: 12,
      databaseId: 7,
      envAlias: 'DATABASE_URL',
      database: { name: 'pg-main · PR #42', engine: 'postgres', status: 'running' },
    };

    it('recognises a copy by its name', () => {
      expect(isPreviewCopyName('pg-main · PR #42')).toBe(true);
      expect(isPreviewCopyName('pg-main · PR #?')).toBe(true);
      expect(isPreviewCopyName('pg-main')).toBe(false);
      expect(isPreviewCopyName('pg-main · PR #42 old')).toBe(false);
      expect(isPreviewCopyName('pg-main PR #42')).toBe(false);
      expect(isPreviewCopyName(undefined)).toBe(false);
    });

    it('marks a copy on a preview service, with a tooltip', async () => {
      apiMock.api.attachments.list.mockResolvedValue([COPY, ATTACHMENTS[0]]);
      renderWithProviders(<AttachmentsCard serviceId={5} isPreview />, { queryClient: createQueryClient() });
      expect(await screen.findByText('pg-main · PR #42')).toBeInTheDocument();
      expect(screen.getAllByText('Preview copy')).toHaveLength(1);
      expect(screen.getByRole('tooltip')).toHaveTextContent('Removed with the preview');
    });

    it('does not mark it on a service that is not a preview', async () => {
      apiMock.api.attachments.list.mockResolvedValue([COPY]);
      renderCard();
      expect(await screen.findByText('pg-main · PR #42')).toBeInTheDocument();
      expect(screen.queryByText('Preview copy')).toBeNull();
    });
  });
});
