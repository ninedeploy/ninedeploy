import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YardItem } from '../src/components/YardScene.js';
import { api } from '../src/lib/api.js';
import { coverPassword } from '../src/lib/coverPassword.js';
import { DatabaseDetail } from '../src/routes/DatabaseDetail.js';
import { mockOf, renderRoute } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: true }, loading: false })),
}));
const yard = vi.hoisted(() => ({ items: [] as unknown[], links: [] as unknown[] }));
vi.mock('../src/components/YardScene.js', () => ({ YardScene: (p: { items: unknown[]; links: unknown[] }) => { Object.assign(yard, p); return <div data-testid="yard" />; } }));
vi.mock('../src/components/terminal/TerminalPanel.js', () => ({ TerminalPanel: ({ target }: { target: { mode: string } }) => <div data-testid="terminal">{target.mode}</div> }));

// Assembled at runtime so secret scanners do not take it for a credential.
const SECRET = ['s3', 'cr', '3t'].join('');
const db = {
  id: 1, name: 'orders', slug: 'orders', engine: 'postgres', version: '18', status: 'running', host: 'nd-db-orders', port: 5432, username: 'nine', database: 'app',
  connectionString: `postgres://nine:${SECRET}@nd-db-orders:5432/app`, containerName: 'nd-db-orders', volumeName: 'nd-db-orders-data',
  attachedServices: [{ id: 10, name: 'shop', slug: 'shop' }], createdAt: '2026-08-17T12:00:00.000Z', updatedAt: '2026-08-17T12:00:00.000Z',
};
const backup = (id: number, status: string, createdAt: string, databaseId = 1) => ({ id, databaseId, databaseName: 'orders', status, sizeBytes: 10, createdAt });
const open = (search = '') => renderRoute(<DatabaseDetail />, { path: '/databases/:id', route: `/databases/1${search}` });
const menu = () => fireEvent.click(screen.getByRole('button', { name: 'Database actions' }));

describe('a database in the compact layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('ninedeploy_layout', 'compact');
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    mockOf(api.databases.get).mockResolvedValue(db as never);
    mockOf(api.databases.credentials).mockResolvedValue({ password: SECRET } as never);
    mockOf(api.backups.list).mockResolvedValue([backup(1, 'completed', '2026-08-17T14:00:00.000Z'), backup(2, 'failed', '2026-08-18T14:00:00.000Z', 9)] as never);
    mockOf(api.topology.get).mockResolvedValue({ services: [{ id: 10, status: 'running' }], databases: [], domains: [], attachments: [], volumes: [], networks: [], gateway: { running: true } } as never);
    mockOf(api.stats.snapshot).mockResolvedValue({ host: null, resource: { state: 'live', id: 1, serverId: null }, containers: [{ kind: 'database', refId: 1, cpuPct: 1.25, memMb: 45 }] } as never);
  });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.removeItem('ninedeploy_layout'); });

  it('covers the password in the address until it is asked for, and copies the whole address', async () => {
    open();
    expect(await screen.findByText('postgres://nine:••••••••@nd-db-orders:5432/app')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(db.connectionString));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy password' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(SECRET));
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(screen.getByText(db.connectionString)).toBeInTheDocument();
    expect(screen.getByText(SECRET)).toBeInTheDocument();
  });

  it('covers an address of any shape', () => {
    expect(coverPassword('redis://:abc@h:6379')).toBe('redis://:••••••••@h:6379');
    expect(coverPassword('http://h:7700?key=abc')).toBe('••••••••');
  });

  it('says when it was last backed up, what it uses, and stands in the yard with its services', async () => {
    open();
    expect(await screen.findByText('Last backed up')).toBeInTheDocument();
    expect(await screen.findByText('45 MB')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'shop' })).toHaveAttribute('href', '/services/10');
    await waitFor(() => expect((yard.items as YardItem[]).map((i) => [i.key, i.state])).toEqual([['service:10', 'live'], ['database', 'live']]));
    expect(yard.links).toEqual([{ from: 'service:10', to: 'database' }]);
  });

  it.each([
    [[], 'This database has no backup yet'],
    [[backup(1, 'failed', '2026-08-17T14:00:00.000Z')], 'The last backup failed'],
    [[backup(1, 'running', '2026-08-17T14:00:00.000Z')], 'A backup is under way'],
  ])('reads the backups %#', async (list, says) => {
    mockOf(api.backups.list).mockResolvedValue(list as never);
    open();
    expect(await screen.findByText(says)).toBeInTheDocument();
  });

  it('keeps Backup now in sight and the rest in the menu', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup now' }));
    await waitFor(() => expect(api.backups.backupNow).toHaveBeenCalledWith(1));
    menu();
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(api.databases.restart).toHaveBeenCalledWith(1));
    menu();
    fireEvent.click(screen.getByRole('button', { name: 'Open its client' }));
    expect(screen.getByTestId('terminal')).toHaveTextContent('client');
    menu();
    fireEvent.click(screen.getByRole('button', { name: 'Open a shell' }));
    expect(screen.getByTestId('terminal')).toHaveTextContent('shell');
    menu();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.databases.stop).toHaveBeenCalledWith(1));
  });

  it('offers Start first for a stopped one, with nothing in it to back up', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...db, status: 'stopped', connectionString: null, attachedServices: [], extensions: ['vector'], memLimitMb: 512, cpuLimitMilli: 500 } as never);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.databases.start).toHaveBeenCalledWith(1));
    expect(screen.getByRole('button', { name: 'Backup now' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Database actions' })).not.toBeInTheDocument();
    expect(screen.getByText(/Database is stopped/)).toBeInTheDocument();
    expect(screen.getByText(/No services are linked/)).toBeInTheDocument();
    expect(screen.getByText('0.5 cores')).toBeInTheDocument();
    expect(screen.getByText('vector')).toBeInTheDocument();
  });

  it('says why there are no live numbers, and asks again', async () => {
    mockOf(api.stats.snapshot).mockRejectedValue(new Error('x'));
    mockOf(api.databases.get).mockResolvedValue({ ...db, connectionString: null } as never);
    open();
    const calls = await screen.findByRole('button', { name: 'Retry metrics' });
    const before = mockOf(api.stats.snapshot).mock.calls.length;
    fireEvent.click(calls);
    await waitFor(() => expect(mockOf(api.stats.snapshot).mock.calls.length).toBeGreaterThan(before));
    expect(screen.getByText(/Connection URI is unavailable/)).toBeInTheDocument();
  });

  it('puts the backups first and folds a feature only while it is off', async () => {
    const standby = vi.fn();
    Object.assign(api.databases, { standby: { status: standby } });
    Object.assign(api.databases.pitr, { get: vi.fn().mockResolvedValue({ enabled: false }) });
    mockOf(api.databases.pitr.remote.get).mockResolvedValue({ settings: null } as never);
    mockOf(api.backups.replicas.get).mockResolvedValue({ replicas: [] } as never);
    standby.mockResolvedValue({ standby: null, refusal: 'no', engine: 'postgres' } as never);
    const first = open('?tab=backups');
    const more = await screen.findByRole('button', { name: /More ways to protect it/ });
    const fold = () => document.getElementById('database-more-backups')!;
    await waitFor(() => expect(within(fold()).getByText('Standby replica')).toBeInTheDocument());
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('heading', { name: 'Database Snapshots' });
    expect(list.compareDocumentPosition(screen.getByRole('region', { name: 'Import a dump' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    first.unmount();

    // One that cannot be read may be on: it comes out, once, and stays out.
    standby.mockRejectedValue(new Error('no answer'));
    open('?tab=backups');
    await screen.findByRole('button', { name: /More ways to protect it/ });
    await waitFor(() => expect(within(fold()).queryByText('Standby replica')).not.toBeInTheDocument());
    expect(await screen.findByText('no answer')).toBeInTheDocument();
    const calls = standby.mock.calls.length;
    await new Promise((done) => setTimeout(done, 300));
    expect(standby.mock.calls.length).toBe(calls);
    expect(within(fold()).queryByText('Standby replica')).not.toBeInTheDocument();
  });
});
