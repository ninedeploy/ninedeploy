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
const ACCESS_OFF = { supported: true, configured: false, enabled: false, port: null, tlsMode: 'none', tlsHostname: null, ipAllowlist: [], status: 'off', lastError: null, appliedAt: null, publicHost: null };
const menu = () => fireEvent.click(screen.getByRole('button', { name: 'Database actions' }));

describe('a database in the compact layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('ninedeploy_layout', 'compact');
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    mockOf(api.databases.get).mockResolvedValue(db as never);
    mockOf(api.databases.credentials).mockResolvedValue({ password: SECRET } as never);
    mockOf(api.databases.publicAccess.get).mockResolvedValue(ACCESS_OFF as never);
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

  it('lists the backups newest first, and offers only what a backup can do', async () => {
    mockOf(api.backups.list).mockResolvedValue([
      ...Array.from({ length: 7 }, (_, i) => backup(20 + i, 'completed', `2026-08-0${i + 1}T10:00:00.000Z`)),
      backup(40, 'failed', '2026-08-20T10:00:00.000Z'), backup(41, 'pending', '2026-08-21T10:00:00.000Z'), backup(50, 'completed', '2026-08-22T10:00:00.000Z', 9),
    ] as never);
    mockOf(api.databases.drills).mockResolvedValue([{ id: 1, backupId: 26, status: 'passed', error: null, startedAt: 1, details: { verification: 'restore', restoreMs: 850 } }] as never);
    mockOf(api.databases.drillBackup).mockResolvedValue({ status: 'passed' } as never);
    open('?tab=backups');
    const list = await screen.findByRole('list', { name: 'Database Snapshots' });
    const rows = () => within(list).getAllByRole('listitem');
    expect(rows()).toHaveLength(7);
    expect(within(rows()[0]!).getByText('pending')).toBeInTheDocument();
    expect(within(rows()[1]!).getByText('failed')).toBeInTheDocument();
    // Nothing to restore, check or download there.
    expect(within(rows()[0]!).queryByRole('button')).toBeNull();
    expect(within(rows()[1]!).queryByRole('button')).toBeNull();
    expect(await within(rows()[2]!).findByText('restored in 850 ms')).toBeInTheDocument();
    expect(within(rows()[3]!).getByText('Not checked yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 9' }));
    expect(rows()).toHaveLength(9);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));

    fireEvent.click(within(rows()[2]!).getByRole('button', { name: /^Actions for/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Check that the file is readable' }));
    await waitFor(() => expect(api.databases.drillBackup).toHaveBeenCalledWith(1, { backupId: 26 }));
    fireEvent.click(within(rows()[2]!).getByRole('button', { name: /^Actions for/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Verify restore' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: /Cancel|Close/ })[0]!);

    fireEvent.click(within(rows()[3]!).getByRole('button', { name: /^Restore the snapshot from/ }));
    expect(api.backups.restore).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore Snapshot' }));
    await waitFor(() => expect(api.backups.restore).toHaveBeenCalledWith(1, 25));
  });

  it.each(['compact', 'classic'])('never calls backups it could not read none (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    mockOf(api.backups.list).mockRejectedValue(new Error('boom'));
    open('?tab=backups');
    expect(await screen.findByText("Couldn't load the backups")).toBeInTheDocument();
    expect(screen.queryByText('No snapshots yet')).toBeNull();
    mockOf(api.backups.list).mockResolvedValue([]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]!);
    expect(await screen.findByText('No snapshots yet')).toBeInTheDocument();
  });

  it('says the schedule in one sentence and opens its form when asked', async () => {
    const policy = { databaseId: 1, configured: true, enabled: true, cron: '0 3 * * *', retainCount: 7, retainRemoteCount: null, destinationId: null, localOnly: false, nextRunAt: '2026-08-19T03:00:00.000Z' };
    mockOf(api.backups.getPolicy).mockResolvedValue(policy as never);
    mockOf(api.backups.setPolicy).mockResolvedValue({ ...policy, enabled: false, nextRunAt: null } as never);
    open('?tab=backups');
    expect(await screen.findByTestId('backup-schedule-status')).toHaveTextContent(/the last 7 are kept\. Next run/);
    fireEvent.click(screen.getByRole('button', { name: 'Change schedule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: /Save schedule/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change schedule' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Scheduled backups' }));
    fireEvent.click(screen.getByRole('button', { name: /Save schedule/ }));
    expect(await screen.findByText('Off. Only you make backups, with Backup now.')).toBeInTheDocument();
  });

  it('says why there are no logs when they could not be read', async () => {
    mockOf(api.databases.logs).mockRejectedValue(new Error('node is away'));
    open('?tab=logs');
    expect(await screen.findByRole('alert')).toHaveTextContent('The logs could not be read: node is away');
    expect(screen.queryByText('No logs captured yet.')).toBeNull();
  });

  it('keeps the settings in closed groups that say what is set', async () => {
    mockOf(api.databases.get).mockResolvedValue({ ...db, attachedServices: [], cpuLimitMilli: 1500, memLimitMb: 512 } as never);
    open('?tab=settings');
    const group = async (name: RegExp) => screen.findByRole('button', { name });
    expect(await group(/^Size/)).toHaveTextContent('at most 1.5 CPU cores, at most 512 MiB of memory');
    expect(await group(/^Who can reach it/)).toHaveTextContent('Only your services');
    expect(await group(/^Version/)).toHaveTextContent('PostgreSQL 18');
    const danger = await group(/^Delete/);
    expect(danger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Delete database' })).toBeNull();
    fireEvent.click(danger);
    expect(screen.getByRole('button', { name: 'Delete database' })).toBeVisible();
    fireEvent.click(await group(/^Size/));
    expect(screen.getByText('Saving restarts the database for a moment.')).toBeVisible();
  });

  it('names public access that is on, and never says "only your services" when it could not be read', async () => {
    mockOf(api.databases.publicAccess.get).mockRejectedValue(new Error('away'));
    const first = open('?tab=settings');
    const line = await screen.findByRole('button', { name: /^Who can reach it/ });
    await waitFor(() => expect(api.databases.publicAccess.get).toHaveBeenCalled());
    expect(line).toHaveTextContent('Tunnel, public access and connection pool');
    expect(line).not.toHaveTextContent('Only your services');
    first.unmount();
    mockOf(api.databases.publicAccess.get).mockResolvedValue({ ...ACCESS_OFF, configured: true, enabled: true, port: 6000, ipAllowlist: ['203.0.113.4'], status: 'running' } as never);
    open('?tab=settings');
    expect(await screen.findByText('On: Public access')).toBeInTheDocument();
  });

  it('warns about public access when it is being turned on, not while it is off', async () => {
    open('?tab=settings');
    fireEvent.click(await screen.findByRole('button', { name: /^Who can reach it/ }));
    const toggle = await screen.findByRole('switch', { name: /host port|Public access/i });
    expect(screen.queryByRole('note')).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByRole('note')).toHaveTextContent('root');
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
