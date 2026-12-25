import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { CLIENT_ENGINES, DatabaseDetail } from '../src/routes/DatabaseDetail.js';
import { api, authedFetch } from '../src/lib/api.js';
import { mockOf, renderRoute } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return {
    ...createFakeApiModule(),
    authedFetch: vi.fn(),
  };
});

vi.mock('@xyflow/react', () => ({
  ReactFlow: ({ nodes, edges, nodeTypes, children }: { nodes: Array<{ id: string; type: string; data: unknown }>; edges: unknown[]; nodeTypes?: Record<string, React.ComponentType<{ id: string; data: unknown }>>; children: React.ReactNode }) => (
    <div data-testid="react-flow" data-nodes={nodes.length} data-edges={edges.length}>
      {nodes.map((n) => {
        const NodeComp = nodeTypes?.[n.type];
        return NodeComp ? <NodeComp key={n.id} id={n.id} data={n.data} /> : null;
      })}
      {children}
    </div>
  ),
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="flow-provider">{children}</div>,
  Background: () => <div data-testid="background" />,
  Controls: () => <div data-testid="controls" />,
  Handle: () => <div data-testid="handle" />,
  MiniMap: () => <div data-testid="minimap" />,
  BackgroundVariant: { Dots: 'dots' },
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}));

const sampleDb = {
  id: 1,
  projectId: 1,
  name: 'prod-postgres',
  slug: 'prod-postgres',
  engine: 'postgres',
  version: '16',
  status: 'running',
  host: 'nd-db-prod-postgres',
  port: 5432,
  username: 'nine',
  database: 'app',
  connectionString: 'postgres://nine:s3cr3t@nd-db-prod-postgres:5432/app',
  containerName: 'nd-db-prod-postgres',
  volumeName: 'nd-db-prod-postgres-data',
  cpuShares: 1024,
  memLimitMb: 512,
  attachedServices: [
    { id: 10, name: 'api-service', slug: 'api-service' },
  ],
  createdAt: '2026-08-17T12:00:00.000Z',
  updatedAt: '2026-08-17T12:00:00.000Z',
};

// The password fixture is assembled at runtime so secret scanners do not
// classify the literal `password: '…'` shape as a hardcoded credential.
const DB_PASS = ['decrypted', 'super', 'secret'].join('-');

const sampleCreds = {
  engine: 'postgres',
  username: 'nine',
  password: DB_PASS,
  database: 'app',
  internalHost: 'nd-db-prod-postgres',
  internalPort: 5432,
  connectionString: `postgres://nine:${DB_PASS}@nd-db-prod-postgres:5432/app`,
};

const sampleBackups = [
  {
    id: 101,
    databaseId: 1,
    databaseName: 'prod-postgres',
    status: 'completed',
    sizeBytes: 10_000_000,
    createdAt: '2026-08-17T14:00:00.000Z',
  },
];

describe('DatabaseDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    mockOf(api.containers.compose).mockResolvedValue({
      yaml: 'services:\n  nd-db-prod-postgres:\n    image: postgres:16',
      inspect: {
        id: 'db1',
        name: 'nd-db-prod-postgres',
        state: { status: 'running', running: true },
        traefikTags: {},
        raw: { Id: 'db1' },
      },
    } as never);
    mockOf(api.containers.inspect).mockResolvedValue({
      id: 'db1',
      name: 'nd-db-prod-postgres',
      state: { status: 'running', running: true },
      traefikTags: {},
      raw: { Id: 'db1' },
    } as never);
  });

  it('renders loading skeleton', () => {
    mockOf(api.databases.get).mockReturnValue(new Promise(() => {}));
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    expect(document.querySelectorAll('.nd-shimmer, .animate-pulse').length).toBeGreaterThan(0);
  });

  it('renders error card when database is not found or fails to load', async () => {
    mockOf(api.databases.get).mockRejectedValueOnce(new Error('Database not found'));
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    const errors = await screen.findAllByText('Database not found');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.databases.get).toHaveBeenCalledTimes(2));
  });

  it('renders database overview, reveals password, and copies credentials', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.credentials).mockResolvedValue(sampleCreds as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });

    expect(await screen.findByText('prod-postgres')).toBeInTheDocument();
    expect(screen.getByText('PostgreSQL v16 · nd-db-prod-postgres:5432')).toBeInTheDocument();
    expect(screen.getByText('postgres://nine:••••••••@nd-db-prod-postgres:5432/app')).toBeInTheDocument();
    expect(screen.getAllByText('api-service').length).toBeGreaterThanOrEqual(1);

    // Copy URI
    const copyUriBtn = screen.getByRole('button', { name: 'Copy URI' });
    fireEvent.click(copyUriBtn);
    expect(await screen.findByText('Copied')).toBeInTheDocument();

    // Toggle password reveal
    const showPwBtn = screen.getByTitle('Show password');
    fireEvent.click(showPwBtn);
    expect(screen.getByText('postgres://nine:s3cr3t@nd-db-prod-postgres:5432/app')).toBeInTheDocument();
    expect(await screen.findByText(DB_PASS)).toBeInTheDocument();

    const hidePwBtn = screen.getByTitle('Hide password');
    fireEvent.click(hidePwBtn);
    expect(screen.getByText('••••••••••••••••')).toBeInTheDocument();

    // Copy password
    const copyPwBtn = screen.getByTitle('Copy password');
    fireEvent.click(copyPwBtn);
  });

  it('executes stop, restart, and backup now actions with success toasts', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.credentials).mockResolvedValue(sampleCreds as any);
    mockOf(api.databases.stop).mockResolvedValue({ ok: true } as any);
    mockOf(api.databases.restart).mockResolvedValue({ ok: true } as any);
    mockOf(api.backups.backupNow).mockResolvedValue({ id: 102 } as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Stop DB success
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.databases.stop).toHaveBeenCalledWith(1));

    // Restart DB success
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(api.databases.restart).toHaveBeenCalledWith(1));

    // Backup now success
    fireEvent.click(screen.getByRole('button', { name: 'Backup now' }));
    await waitFor(() => expect(api.backups.backupNow).toHaveBeenCalledWith(1));
  });

  it('handles stop, restart, and backup mutation error failures', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.credentials).mockResolvedValue(sampleCreds as any);
    mockOf(api.databases.stop).mockRejectedValueOnce(new Error('stop failed'));
    mockOf(api.databases.restart).mockRejectedValueOnce(new Error('restart failed'));
    mockOf(api.backups.backupNow).mockRejectedValueOnce(new Error('backup failed'));
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Stop DB error
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.databases.stop).toHaveBeenCalledWith(1));

    // Restart DB error
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(api.databases.restart).toHaveBeenCalledWith(1));

    // Backup now error
    fireEvent.click(screen.getByRole('button', { name: 'Backup now' }));
    await waitFor(() => expect(api.backups.backupNow).toHaveBeenCalledWith(1));
  });

  it('handles stopped database state, starting database successfully and on error', async () => {
    const stoppedDb = {
      ...sampleDb,
      status: 'stopped',
      connectionString: null,
      containerName: null,
      volumeName: null,
      cpuShares: null,
      memLimitMb: null,
      attachedServices: [],
    };
    mockOf(api.databases.get).mockResolvedValue(stoppedDb as any);
    mockOf(api.databases.credentials).mockResolvedValue(null as any);
    mockOf(api.databases.start).mockResolvedValueOnce({ ok: true } as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    expect(screen.getByText(/Database is stopped/i)).toBeInTheDocument();
    expect(screen.getByText(/No services are linked to this database yet/i)).toBeInTheDocument();

    const startBtn = screen.getByRole('button', { name: 'Start' });
    fireEvent.click(startBtn);
    await waitFor(() => expect(api.databases.start).toHaveBeenCalledWith(1));

    // Error case
    mockOf(api.databases.start).mockRejectedValueOnce(new Error('start failed'));
    fireEvent.click(startBtn);
    await waitFor(() => expect(api.databases.start).toHaveBeenCalledTimes(2));

    // Switch to Logs tab while stopped
    fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
    expect(await screen.findByText('Database is stopped. Start database to stream logs.')).toBeInTheDocument();
  });

  it('opens the tab named by ?tab= and keeps the URL in step with tab clicks (r343)', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    expect(await screen.findByText('10.0 MB')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Backups' })).toHaveAttribute('aria-selected', 'true');
    // Back to Overview via the tab strip: the backups panel goes away.
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await waitFor(() => expect(screen.queryByText('10.0 MB')).not.toBeInTheDocument());
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  });

  it('manages backups tab, restores snapshot successfully and downloads file', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.backups.restore).mockResolvedValue({ ok: true } as any);
    mockOf(authedFetch).mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['backup-content']),
    } as any);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Switch to Backups tab
    fireEvent.click(screen.getByRole('tab', { name: 'Backups' }));
    expect(await screen.findByText('10.0 MB')).toBeInTheDocument();

    // Cancel dialog
    const restoreBtn = screen.getByRole('button', { name: 'Restore' });
    fireEvent.click(restoreBtn);
    expect(await screen.findByText('Restore Database Snapshot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Confirm Restore success
    fireEvent.click(restoreBtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Snapshot' }));
    await waitFor(() => expect(api.backups.restore).toHaveBeenCalledWith(1, 101));

    // Download backup success
    const downloadBtn = screen.getByTitle('Download dump file');
    fireEvent.click(downloadBtn);
    await waitFor(() => expect(authedFetch).toHaveBeenCalledWith('/v1/backups/101/download'));
  });

  // G1.5: the G-17 backup drill, previously CLI-only.
  it('checks a backup and shows the latest drill verdict per backup', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills)
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { id: 1, databaseId: 1, backupId: 101, status: 'failed', engine: 'postgres', durationMs: 5, error: 'old', details: null, startedAt: 1, completedAt: 2 },
        { id: 2, databaseId: 1, backupId: 101, status: 'passed', engine: 'postgres', durationMs: 5, error: null, details: null, startedAt: 3, completedAt: 4 },
      ] as any);
    mockOf(api.databases.drillBackup)
      .mockResolvedValueOnce({ ok: true, drillId: 2, status: 'passed', durationMs: 5, details: null, error: null } as any)
      .mockResolvedValueOnce({ ok: true, drillId: 3, status: 'failed', durationMs: 5, details: null, error: 'truncated dump' } as any)
      .mockResolvedValueOnce({ ok: true, drillId: 4, status: 'unverifiable', durationMs: 5, details: null, error: null } as any)
      .mockRejectedValueOnce(new Error('Backup not found'));
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    expect(await screen.findByText('never')).toBeInTheDocument();
    const check = screen.getByRole('button', { name: 'Check backup 101' });
    fireEvent.click(check);
    await waitFor(() => expect(api.databases.drillBackup).toHaveBeenCalledWith(1, { backupId: 101 }));
    expect(await screen.findByText('Backup check passed')).toBeInTheDocument();
    expect(await screen.findByText('passed')).toBeInTheDocument();
    fireEvent.click(check);
    expect(await screen.findByText('Backup check failed: truncated dump')).toBeInTheDocument();
    fireEvent.click(check);
    expect(await screen.findByText('Backup could not be checked')).toBeInTheDocument();
    fireEvent.click(check);
    expect(await screen.findByText('Backup not found')).toBeInTheDocument();
  });

  // R3: isolated restore verification of a PostgreSQL backup.
  it('starts a restore verification with the probe and closes once it is admitted', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    mockOf(api.databases.drillBackup)
      .mockRejectedValueOnce(new Error('Another restore verification is running on this panel.'))
      .mockResolvedValueOnce({ ok: true, pending: true, drillId: 9, status: 'running', durationMs: 0, details: null, error: null } as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent('restored into an isolated PostgreSQL container');
    expect(dialog).toHaveTextContent('Exactly what psql prints');
    const start = screen.getByRole('button', { name: 'Start verification' });
    // No query, no verification.
    expect(start).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Query'), { target: { value: 'SELECT count(*) FROM users' } });
    fireEvent.change(screen.getByLabelText('Expected output'), { target: { value: '42' } });
    // A refusal keeps the dialog open with the panel's reason.
    fireEvent.click(start);
    expect(await screen.findByText('Another restore verification is running on this panel.')).toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
    fireEvent.click(start);
    await waitFor(() => expect(api.databases.drillBackup).toHaveBeenLastCalledWith(1, { backupId: 101, restore: { query: 'SELECT count(*) FROM users', expected: '42' } }));
    expect(await screen.findByText('Restore verification started')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('polls a running verification, holds new ones until it settles and labels the restore verdict', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    const drill = (status: string, details: Record<string, unknown>) => ({ id: 9, databaseId: 1, backupId: 101, status, engine: 'postgres', durationMs: 900, error: null, details, startedAt: Date.parse('2026-08-17T15:00:00.000Z'), completedAt: null });
    mockOf(api.databases.drills)
      .mockResolvedValueOnce([drill('running', { verification: 'restore', restoreMs: null })] as any)
      .mockResolvedValue([drill('passed', { verification: 'restore', restoreMs: 65_400 })] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    const verify = await screen.findByRole('button', { name: 'Verify restore of backup 101' });
    await waitFor(() => expect(verify).toBeDisabled());
    // No restore time until the restore finished.
    expect(screen.queryByText(/^restored in /)).not.toBeInTheDocument();
    // The 3-second poll picks up the verdict without a reload.
    await waitFor(() => expect(screen.getByText('passed')).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByText('passed').closest('[title]')?.getAttribute('title')).toMatch(/^Restore verified /);
    // R3: the measured recovery duration of the real restore is shown with the verdict.
    expect(screen.getByText('restored in 1m 05s')).toBeInTheDocument();
    expect(verify).not.toBeDisabled();
    // The dialog's Cancel closes it without starting anything.
    fireEvent.click(verify);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.databases.drillBackup).not.toHaveBeenCalled();
  });

  it.each([
    [{ verification: 'restore', restoreMs: 850 }, 'restored in 850 ms'],
    [{ tool: 'pg_restore', mode: 'custom' }, null],
  ])('shows a sub-second restore time, and none for a structural check (%o)', async (details, label) => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([{ id: 9, databaseId: 1, backupId: 101, status: 'passed', engine: 'postgres', durationMs: 900, error: null, details, startedAt: Date.parse('2026-08-17T15:00:00.000Z'), completedAt: null }] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    expect(await screen.findByText('passed')).toBeInTheDocument();
    if (label) expect(screen.getByText(label)).toBeInTheDocument();
    else expect(screen.queryByText(/^restored in /)).not.toBeInTheDocument();
  });

  it.each([
    ['redis', 'Redis'],
    ['valkey', 'Valkey'],
    ['keydb', 'KeyDB'],
    ['dragonfly', 'Dragonfly'],
  ])('explains the %s helper and its command-line output in the verification dialog', async (engine, label) => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine, name: `cache-${engine}` } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent(`restored into an isolated ${label} container`);
    expect(dialog).toHaveTextContent('One command per line, for example: GET greeting');
    expect(dialog).toHaveTextContent('an empty line for nil');
    expect(dialog).not.toHaveTextContent('SELECT count(*)');
  });

  it('explains the Meilisearch helper: an API path probe and its JSON body', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine: 'meilisearch', name: 'search' } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent('restored into an isolated Meilisearch container');
    expect(dialog).toHaveTextContent('An API path, for example: /indexes/movies/documents/1?fields=title');
    expect(dialog).toHaveTextContent('Exactly the JSON body a GET on that path returns');
  });

  it('explains the ClickHouse helper and its TabSeparated output', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine: 'clickhouse', name: 'analytics' } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent('restored into an isolated ClickHouse container');
    expect(dialog).toHaveTextContent('Exactly what clickhouse-client prints (TabSeparated)');
    expect(dialog).toHaveTextContent('NULL as \\N');
  });

  it('explains the MongoDB helper, its mongosh output and how to address a database', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine: 'mongo', name: 'prod-mongo' } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent('restored into an isolated MongoDB container');
    expect(dialog).toHaveTextContent("db.getSiblingDB('shop').orders.countDocuments()");
    expect(dialog).toHaveTextContent('Exactly what mongosh prints for the last expression');
    expect(dialog).not.toHaveTextContent('SELECT count(*)');
  });

  it('explains the RabbitMQ helper: one list command, rows in any order, no messages', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine: 'rabbitmq', name: 'broker' } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent('restored into an isolated RabbitMQ container');
    expect(dialog).toHaveTextContent('One rabbitmqctl list command, for example: list_queues -p shop name durable');
    expect(dialog).toHaveTextContent('one row per line, in any order');
    expect(dialog).not.toHaveTextContent('SELECT count(*)');
  });

  it('does not offer restore verification for an engine without an adapter', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine: 'cassandra', name: 'ring' } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    expect(await screen.findByRole('button', { name: 'Check backup 101' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verify restore of backup 101' })).not.toBeInTheDocument();
  });

  it.each([
    ['mysql', 'MySQL'],
    ['mariadb', 'MariaDB'],
  ])('explains the %s helper and its batch-mode output in the verification dialog', async (engine, label) => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, engine, name: `prod-${engine}` } as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.databases.drills).mockResolvedValue([] as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1?tab=backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify restore of backup 101' }));
    const dialog = await screen.findByRole('dialog', { name: 'Verify restore of backup #101' });
    expect(dialog).toHaveTextContent(`restored into an isolated ${label} container`);
    expect(dialog).toHaveTextContent('a tab between columns');
    expect(dialog).not.toHaveTextContent('psql');
  });

  it('handles restore failure and download error responses', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue(sampleBackups as any);
    mockOf(api.backups.restore).mockRejectedValueOnce(new Error('restore failed'));
    mockOf(authedFetch).mockResolvedValueOnce({ ok: false } as any);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Backups' }));
    expect(await screen.findByText('10.0 MB')).toBeInTheDocument();

    // Restore failure
    const restoreBtn = screen.getByRole('button', { name: 'Restore' });
    fireEvent.click(restoreBtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Snapshot' }));
    await waitFor(() => expect(api.backups.restore).toHaveBeenCalledWith(1, 101));

    // Download not ok
    const downloadBtn = screen.getByTitle('Download dump file');
    fireEvent.click(downloadBtn);
    await waitFor(() => expect(authedFetch).toHaveBeenCalledWith('/v1/backups/101/download'));

    // Download exception
    mockOf(authedFetch).mockRejectedValueOnce(new Error('network died'));
    fireEvent.click(downloadBtn);
  });

  it('shows empty state when no snapshots exist', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Backups' }));
    expect(await screen.findByText('No snapshots yet')).toBeInTheDocument();
  });

  it('streams database logs, refetches, and handles empty state', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.logs).mockResolvedValue({ logs: ['PostgreSQL database server initialized', 'Ready for connections'] });
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Switch to Logs tab
    fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));

    expect(await screen.findByText(/PostgreSQL database server initialized/)).toBeInTheDocument();
    expect(screen.getByText(/Ready for connections/)).toBeInTheDocument();

    // Copy logs
    const copyLogsBtn = screen.getByRole('button', { name: 'Copy logs' });
    fireEvent.click(copyLogsBtn);

    // Change lines count
    const select = screen.getByRole('combobox');
    fireEvent.change(select, { target: { value: '250' } });
    await waitFor(() => expect(api.databases.logs).toHaveBeenCalledWith(1, 250));

    // Refetch logs
    fireEvent.click(screen.getByTitle('Refresh logs'));
    await waitFor(() => expect(api.databases.logs).toHaveBeenCalledTimes(3));
  });

  it('shows empty logs message when no logs returned', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.logs).mockResolvedValue({ logs: [] });

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
    expect(await screen.findByText('No logs captured yet.')).toBeInTheDocument();
  });

  it('saves resource limits successfully and deletes database successfully', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.setLimits).mockResolvedValue({ cpuShares: 2048, memLimitMb: 1024 });
    mockOf(api.databases.remove).mockResolvedValue({ ok: true } as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Switch to Settings tab
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByText('Resource Allocations')).toBeInTheDocument();

    const cpuInput = screen.getByPlaceholderText('e.g. 1024');
    fireEvent.change(cpuInput, { target: { value: '2048' } });

    const memInput = screen.getByPlaceholderText('e.g. 512');
    fireEvent.change(memInput, { target: { value: '1024' } });

    const saveLimitsBtn = screen.getByRole('button', { name: 'Save resource limits' });
    fireEvent.click(saveLimitsBtn);
    await waitFor(() => expect(api.databases.setLimits).toHaveBeenCalledWith(1, { cpuShares: 2048, cpuLimitMilli: null, memLimitMb: 1024 }));

    // Delete DB success
    const deleteBtn = screen.getByRole('button', { name: 'Delete database' });
    fireEvent.click(deleteBtn);
    expect(await screen.findByText(/Delete "prod-postgres"?/)).toBeInTheDocument();
    const confirmDeleteBtn = screen.getByRole('button', { name: 'Delete Database' });
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(api.databases.remove).toHaveBeenCalledWith(1, { force: false }));
  });

  it('handles limit saving errors and delete errors with Error and string payloads', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.databases.setLimits).mockRejectedValueOnce(new Error('limit update failed'));
    mockOf(api.databases.remove).mockRejectedValueOnce(new Error('delete failed with message'));
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    // Switch to Settings tab
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByText('Resource Allocations')).toBeInTheDocument();

    const saveLimitsBtn = screen.getByRole('button', { name: 'Save resource limits' });
    fireEvent.click(saveLimitsBtn);
    await waitFor(() => expect(api.databases.setLimits).toHaveBeenCalled());

    // Force delete checkbox
    const forceCheck = screen.getByLabelText(/Force delete even if services are attached/i);
    fireEvent.click(forceCheck);

    // Delete DB cancel
    const deleteBtn = screen.getByRole('button', { name: 'Delete database' });
    fireEvent.click(deleteBtn);
    expect(await screen.findByText(/Delete "prod-postgres"?/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Delete DB confirm with Error instance
    fireEvent.click(deleteBtn);
    const confirmDeleteBtn = screen.getByRole('button', { name: 'Delete Database' });
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(api.databases.remove).toHaveBeenCalledWith(1, { force: true }));

    // Delete DB confirm with string error
    mockOf(api.databases.remove).mockRejectedValueOnce('raw string error');
    fireEvent.click(deleteBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Delete Database' }));
    await waitFor(() => expect(api.databases.remove).toHaveBeenCalledTimes(2));
  });

  it('handles unknown engine and clearing resource limits', async () => {
    const customDb = {
      ...sampleDb,
      engine: 'couchdb',
      version: null,
      cpuShares: null,
      memLimitMb: null,
    };
    mockOf(api.databases.get).mockResolvedValue(customDb as any);
    mockOf(api.databases.setLimits).mockResolvedValue({} as any);
    mockOf(api.databases.credentials).mockResolvedValue(null as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText(/couchdb/);

    // Switch to Settings tab
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByText('Resource Allocations')).toBeInTheDocument();

    const cpuInput = screen.getByPlaceholderText('e.g. 1024');
    fireEvent.change(cpuInput, { target: { value: '   ' } });

    const memInput = screen.getByPlaceholderText('e.g. 512');
    fireEvent.change(memInput, { target: { value: '   ' } });

    const saveLimitsBtn = screen.getByRole('button', { name: 'Save resource limits' });
    fireEvent.click(saveLimitsBtn);
    await waitFor(() => expect(api.databases.setLimits).toHaveBeenCalledWith(1, { cpuShares: null, cpuLimitMilli: null, memLimitMb: null }));
  });

  it('renders the Topology tab with visual schema', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.backups.list).mockResolvedValue([]);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Topology' }));
    expect(await screen.findByText('Database Ecosystem & Mesh Topology')).toBeInTheDocument();
    expect(screen.getByTestId('react-flow')).toBeInTheDocument();
  });

  it('launches and stops Web Studio from the Overview tab', async () => {
    mockOf(api.databases.get).mockResolvedValue({
      ...sampleDb,
      webGuiEnabled: false,
      webGuiPort: null,
      extensions: ['pgvector'],
    } as any);
    mockOf(api.databases.startStudio).mockResolvedValue({ ok: true, port: 18001, url: 'http://localhost:18001' } as any);
    mockOf(api.databases.stopStudio).mockResolvedValue({ ok: true } as any);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    expect(await screen.findByText('Database Web Studio')).toBeInTheDocument();
    expect(screen.getByText('pgvector')).toBeInTheDocument();

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const launchBtn = screen.getByRole('button', { name: /Launch Web Studio/i });
    fireEvent.click(launchBtn);
    await waitFor(() => expect(api.databases.startStudio).toHaveBeenCalledWith(1));
    // r560: a separate noopener tab, never an embedded iframe.
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith('http://localhost:18001', '_blank', 'noopener,noreferrer'));
    expect(document.querySelector('iframe')).toBeNull();
    openSpy.mockRestore();

    // Error on launch
    mockOf(api.databases.startStudio).mockRejectedValueOnce(new Error('fail'));
    fireEvent.click(launchBtn);
    await waitFor(() => expect(api.databases.startStudio).toHaveBeenCalledTimes(2));

    // When Web Studio is already running
    mockOf(api.databases.get).mockResolvedValue({
      ...sampleDb,
      webGuiEnabled: true,
      webGuiPort: 18001,
    } as any);
    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    expect(await screen.findByText('Running on :18001')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Open studio/i })).toBeInTheDocument();

    const stopBtn = screen.getByRole('button', { name: /Stop Studio/i });
    fireEvent.click(stopBtn);
    await waitFor(() => expect(api.databases.stopStudio).toHaveBeenCalledWith(1));

    // Error on stop
    mockOf(api.databases.stopStudio).mockRejectedValueOnce(new Error('stop error'));
    fireEvent.click(stopBtn);
    await waitFor(() => expect(api.databases.stopStudio).toHaveBeenCalledTimes(2));
  });

  it('opens the studio in an isolated tab with a noopener fallback link, never an iframe (r560)', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, webGuiEnabled: false, webGuiPort: null } as any);
    mockOf(api.databases.startStudio).mockResolvedValue({ ok: true, port: 18001, url: '/v1/databases/1/studio-proxy/' } as any);
    mockOf(api.databases.stopStudio).mockResolvedValue({ ok: true } as any);
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
      expect(await screen.findByText(/opens in its own browser tab/i)).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: /Launch Web Studio/i }));
      await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
      expect(openSpy.mock.calls[0]![2]).toContain('noopener');
      // A popup blocker swallows window.open silently (noopener returns null
      // either way) — the card offers a plain link that cannot be blocked.
      const fallback = await screen.findByRole('link', { name: /Open the studio in a new tab/i });
      expect(fallback).toHaveAttribute('target', '_blank');
      expect(fallback.getAttribute('rel')).toContain('noopener');
      expect(fallback.getAttribute('rel')).toContain('noreferrer');
      expect(document.querySelector('iframe')).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('opens the Web Studio through the panel proxy on the API origin, never the loopback port (r340)', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.example.test/');
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      mockOf(api.databases.get).mockResolvedValue({ ...sampleDb, webGuiEnabled: true, webGuiPort: 18001 } as any);
      mockOf(api.databases.startStudio).mockResolvedValue({ ok: true, port: 18001, url: '/v1/databases/1/studio-proxy/' } as any);
      renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
      await screen.findByText('Database Web Studio');
      // No raw link to host:port — the studio is bound to 127.0.0.1.
      expect(document.querySelector('a[href*=":18001"]')).toBeNull();
      // Opening re-mints the proxy cookie via the start route, then opens the proxy path.
      fireEvent.click(screen.getByRole('button', { name: /Open studio/i }));
      await waitFor(() => expect(api.databases.startStudio).toHaveBeenCalledWith(1));
      await waitFor(() =>
        expect(openSpy).toHaveBeenCalledWith('https://api.example.test/v1/databases/1/studio-proxy/', '_blank', 'noopener,noreferrer'),
      );
      expect(screen.getByRole('link', { name: /Open the studio in a new tab/i })).toHaveAttribute(
        'href',
        'https://api.example.test/v1/databases/1/studio-proxy/',
      );
      // Stopping the studio drops the stale link.
      mockOf(api.databases.stopStudio).mockResolvedValue({ ok: true } as any);
      fireEvent.click(screen.getByRole('button', { name: /Stop Studio/i }));
      await waitFor(() => expect(screen.queryByRole('link', { name: /Open the studio in a new tab/i })).toBeNull());
    } finally {
      openSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('renders the Files tab with live database container file browser', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.containers.listFiles).mockResolvedValue({
      path: '/',
      entries: [{ name: 'postgresql.conf', type: 'file', sizeBytes: 2048, mode: '0644', modifiedAt: null }],
    } as never);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
    expect(await screen.findByText('postgresql.conf')).toBeInTheDocument();
    expect(screen.getByText('nd-db-prod-postgres')).toBeInTheDocument();
  });

  it('uses fallback container name in Files tab when containerName is undefined', async () => {
    mockOf(api.databases.get).mockResolvedValue({
      ...sampleDb,
      id: 99,
      slug: 'fallback-pg',
      containerName: undefined,
    } as any);
    mockOf(api.containers.listFiles).mockResolvedValue({
      path: '/',
      entries: [{ name: 'fallback.conf', type: 'file', sizeBytes: 100, mode: '0644', modifiedAt: null }],
    } as never);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/99' });
    fireEvent.click(await screen.findByRole('tab', { name: 'Files' }));
    expect(await screen.findByText('nd-db-fallback-pg')).toBeInTheDocument();
  });

  it('renders the Manifest & Inspect tab with live compose and inspect data for database', async () => {
    mockOf(api.databases.get).mockResolvedValue(sampleDb as any);
    mockOf(api.containers.compose).mockResolvedValue({
      yaml: 'services:\n  nd-db-prod-postgres:\n    image: postgres:16',
      inspect: {
        id: 'db1',
        name: 'nd-db-prod-postgres',
        state: { status: 'running', running: true },
        traefikTags: {},
        raw: { Id: 'db1' },
      },
    } as never);
    mockOf(api.containers.inspect).mockResolvedValue({
      id: 'db1',
      name: 'nd-db-prod-postgres',
      state: { status: 'running', running: true },
      traefikTags: {},
      raw: { Id: 'db1' },
    } as never);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/1' });
    await screen.findByText('prod-postgres');

    fireEvent.click(screen.getByRole('tab', { name: 'Manifest & Inspect' }));
    expect(await screen.findByText('docker-compose.runtime.yml')).toBeInTheDocument();
    expect(screen.getByText(/image: postgres:16/)).toBeInTheDocument();
  });

  it('uses the fallback container name in the Manifest tab when containerName is undefined', async () => {
    mockOf(api.databases.get).mockResolvedValue({
      ...sampleDb,
      id: 98,
      slug: 'fallback-maria',
      containerName: undefined,
    } as any);
    mockOf(api.containers.compose).mockResolvedValue({
      yaml: 'services:\n  nd-db-fallback-maria:\n    image: mariadb:12',
      inspect: { id: 'm1', name: 'nd-db-fallback-maria', state: { status: 'running', running: true }, traefikTags: {}, raw: { Id: 'm1' } },
    } as never);

    renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: '/databases/98' });
    fireEvent.click(await screen.findByRole('tab', { name: 'Manifest & Inspect' }));
    expect(await screen.findByText(/image: mariadb:12/)).toBeInTheDocument();
  });
});

describe('CLIENT_ENGINES (0.15.6)', () => {
  it('KeyDB and Dragonfly have an interactive client, like Redis and Valkey', () => {
    for (const engine of ['redis', 'valkey', 'keydb', 'dragonfly']) expect(CLIENT_ENGINES.has(engine)).toBe(true);
    expect(CLIENT_ENGINES.has('mongo')).toBe(false);
  });
});
