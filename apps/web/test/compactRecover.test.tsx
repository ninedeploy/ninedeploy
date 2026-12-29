import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Activity } from '../src/routes/Activity.js';
import { Backups } from '../src/routes/Backups.js';
import { Deploys } from '../src/routes/Deploys.js';
import { Doctor } from '../src/routes/Doctor.js';
import { Domains } from '../src/routes/Domains.js';
import { Networks } from '../src/routes/Networks.js';
import { Projects } from '../src/routes/Projects.js';
import { Traefik } from '../src/routes/Traefik.js';
import { Users } from '../src/routes/Users.js';
import { Volumes } from '../src/routes/Volumes.js';
import { AccountSection } from '../src/routes/settings/AccountSection.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: ReactNode }) => children,
  useAuth: () => ({ user: { id: 1, email: 'admin@example.com', isOperator: true, totpEnabled: false }, loading: false }),
}));
vi.mock('../src/lib/workspace.js', async (actual) => ({ ...(await actual<object>()), useWorkspace: () => ({ workspaces: [{ id: 2, name: 'Core' }], currentWorkspace: { id: 2, name: 'Core' } }) }));
const toastSpy = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../src/components/Toast.js', async (actual) => ({ ...(await actual<object>()), useToast: () => toastSpy }));
vi.mock('../src/components/VolumeBrowser.js', () => ({ VolumeBrowser: ({ volume, onClose }: { volume: string; onClose: () => void }) => <button type="button" onClick={onClose}>leave {volume}</button> }));
vi.mock('../src/components/access/ProjectAccessModal.js', () => ({ ProjectAccessModal: ({ project, onClose }: { project: { name: string }; onClose: () => void }) => <button type="button" onClick={onClose}>access of {project.name}</button> }));
vi.mock('../src/components/EnvCard.js', () => ({ EnvCard: ({ serviceId }: { serviceId: number }) => <p>variables of {serviceId}</p> }));

const menu = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('a page that could not load', () => {
  const pages: Array<[string, () => ReactNode, () => ReturnType<typeof vi.fn>]> = [
    ['Activity', () => <Activity />, () => mockOf(api.activity.list)],
    ['Backups', () => <Backups />, () => mockOf(api.backups.list)],
    ['Queue', () => <Deploys />, () => mockOf(api.deploys.queue)],
    ['Doctor', () => <Doctor />, () => mockOf(api.doctor.scan)],
    ['Domains', () => <Domains />, () => mockOf(api.domains.all)],
    ['Networks', () => <Networks />, () => mockOf(api.networks.list)],
    ['Projects', () => <Projects />, () => mockOf(api.projects.list)],
    ['Traefik', () => <Traefik />, () => mockOf(api.traefik.get)],
    ['Users', () => <Users />, () => mockOf(api.users.list)],
    ['Volumes', () => <Volumes />, () => mockOf(api.volumes.list)],
  ];
  it.each(pages)('%s says why and asks again', async (_name, page, load) => {
    mockOf(api.backupDestinations.list).mockResolvedValue([] as never);
    mockOf(api.deploys.approvals).mockResolvedValue({ items: [] } as never);
    mockOf(api.servers.list).mockResolvedValue([] as never);
    load().mockRejectedValue(new Error('the server is away'));
    renderWithProviders(page());
    const why = await screen.findByText('the server is away');
    const before = load().mock.calls.length;
    fireEvent.click(within(why.parentElement!.parentElement!).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(load().mock.calls.length).toBeGreaterThan(before));
  });
});

describe('Backups', () => {
  it('asks again for the storages, and saves a backup as a file', async () => {
    mockOf(api.backups.list).mockResolvedValue([{ id: 4, databaseId: 1, databaseName: 'orders', scope: 'database', volumeName: null, label: null, status: 'completed', sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z' }] as never);
    mockOf(api.backupDestinations.list).mockRejectedValue(new Error('no storages'));
    const fetched = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetched);
    renderWithProviders(<Backups />);
    await screen.findByText('no storages');
    press('Try again');
    await waitFor(() => expect(mockOf(api.backupDestinations.list).mock.calls.length).toBeGreaterThan(1));
    await menu('orders');
    press('Download');
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Download failed', 'error', expect.anything()));
    expect(String(fetched.mock.calls[0]![0])).toContain('/v1/backups/4/download');
    vi.unstubAllGlobals();
  });
});

describe('Projects', () => {
  it('opens the variables, the access and the form of a project from its menu', async () => {
    mockOf(api.projects.list).mockResolvedValue([{ id: 7, name: 'shop', slug: 'shop', description: null, workspaceId: 2, serviceCount: 0, databaseCount: 0, privateNetwork: false, updatedAt: '2026-01-01' }] as never);
    renderWithProviders(<Projects />);
    await menu('shop');
    press('Shared variables');
    expect(await screen.findByText('variables of 7')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await menu('shop');
    press('Who has access');
    press('access of shop');
    expect(screen.queryByText('access of shop')).toBeNull();
    await menu('shop');
    press('Edit project');
    expect(within(screen.getByRole('dialog', { name: 'Edit project' })).getByLabelText('Name')).toHaveValue('shop');
  });
});

describe('Networks and volumes', () => {
  it('puts the network forms away without a change', async () => {
    mockOf(api.networks.list).mockResolvedValue({ networks: [{ name: 'reports', driver: 'bridge', members: [] }] } as never);
    renderWithProviders(<Networks />);
    fireEvent.click(await screen.findByRole('button', { name: 'New network' }));
    press('Cancel');
    expect(screen.queryByLabelText('Reaches')).toBeNull();
    await menu('reports');
    press('Attach a container');
    press('Cancel');
    expect(screen.queryByLabelText('Container name')).toBeNull();
    expect(api.networks.create).not.toHaveBeenCalled();
    expect(api.networks.attach).not.toHaveBeenCalled();
  });

  it('sorts what is left behind by size, and closes the form and the files', async () => {
    mockOf(api.servers.list).mockResolvedValue([] as never);
    mockOf(api.volumes.list).mockResolvedValue([{ name: 'nd-db-a', sizeBytes: 1, owner: null, inUse: false }, { name: 'nd-db-b', sizeBytes: 9, owner: null, inUse: false }] as never);
    renderWithProviders(<Volumes />);
    const left = await screen.findByRole('list', { name: 'Left behind' });
    expect(within(left).getAllByRole('listitem').map((li) => li.textContent!.match(/nd-db-\w/)![0])).toEqual(['nd-db-b', 'nd-db-a']);
    press('New volume');
    press('Cancel');
    expect(screen.queryByLabelText('Name')).toBeNull();
    await menu('nd-db-a');
    press('Browse its files');
    press('leave nd-db-a');
    expect(screen.queryByText('leave nd-db-a')).toBeNull();
  });
});

describe('Traefik', () => {
  it('updates and backs up the certificates', async () => {
    mockOf(api.traefik.get).mockResolvedValue({ status: { running: true, version: '3.8.3', versionLatest: '3.9.0', outdated: true, uptime: '2h', ports: { http: 80, https: 443 } }, certificates: [], routers: [], services: [], middlewares: [] } as never);
    const fetched = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, newVersion: '3.9.0' }) });
    vi.stubGlobal('fetch', fetched);
    renderWithProviders(<Traefik />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v3.9.0' }));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Traefik updated to v3.9.0', 'success'));
    press('Traefik actions');
    press('Backup Certs');
    await waitFor(() => expect(api.traefik.backupCerts).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });
});

describe('Doctor', () => {
  it('looks again when asked', async () => {
    mockOf(api.doctor.scan).mockResolvedValue({ healthy: true, findings: [], totals: { findings: 0, reclaimableBytes: 0 }, host: { diskUsedPercent: 1 } } as never);
    renderWithProviders(<Doctor />);
    await screen.findByRole('heading', { level: 1, name: 'Your servers are healthy' });
    press('Look again');
    await waitFor(() => expect(api.doctor.scan).toHaveBeenCalledTimes(2));
  });
});

describe('Activity', () => {
  it('pauses, refreshes, narrows down and goes further back', async () => {
    const entry = (id: number, action: string, entity: string) => ({ id, ts: new Date().toISOString(), action, entity, userId: 1, userName: 'Ada', userEmail: 'ada@example.com', meta: null });
    const newest = [entry(3, 'service.create', 'shop'), entry(2, 'deploy.failed', 'api')];
    // As the server does it: it filters, and an older page holds other events.
    mockOf(api.activity.list).mockImplementation((async (q: { before?: number; action?: string }) => ({
      entries: (q.before ? [entry(1, 'service.create', 'old')] : newest).filter((e) => !q.action || e.action === q.action),
      nextCursor: q.before ? null : 2,
    })) as never);
    renderWithProviders(<Activity />);
    const live = await screen.findByRole('button', { pressed: true });
    fireEvent.click(live);
    expect(live).toHaveAttribute('aria-pressed', 'false');
    const calls = () => mockOf(api.activity.list).mock.calls.length;
    const first = calls();
    fireEvent.click(await screen.findByRole('button', { name: 'Load older entries' }));
    await waitFor(() => expect(calls()).toBeGreaterThan(first));
    const second = calls();
    press('More actions');
    press('Refresh');
    await waitFor(() => expect(calls()).toBeGreaterThan(second));
    expect(await screen.findByText('Deploy failed', { selector: 'span' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'service.create' } });
    await waitFor(() => expect(screen.queryByText('Deploy failed', { selector: 'span' })).toBeNull());
    fireEvent.change(await screen.findByLabelText('Entity'), { target: { value: 'shop' } });
    await waitFor(() => expect(api.activity.list).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'service.create', entity: 'shop' })));
  });
});

describe('Queue', () => {
  it('says so when a deploy could not be cancelled', async () => {
    mockOf(api.deploys.approvals).mockResolvedValue({ items: [] } as never);
    mockOf(api.deploys.queue).mockResolvedValue({ count: 1, byStatus: {}, items: [{ id: 3, serviceId: 1, serviceName: 'shop', status: 'queued', commitSha: null, imageDigest: null, message: 'Manual deploy', trigger: 'user', createdAt: new Date().toISOString(), startedAt: null }] } as never);
    mockOf(api.deploys.cancel).mockRejectedValue(new Error('too late'));
    renderWithProviders(<Deploys />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel the deploy of shop' }));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Cancel failed', 'error', expect.anything()));
  });
});

describe('Account', () => {
  it('asks for the password before it links a SAML identity, and says when that failed', async () => {
    mockOf(api.auth.saml.publicProviders).mockResolvedValue([{ id: 5, name: 'Corp', authUrl: '/x' }] as never);
    mockOf(api.auth.oidc.publicProviders).mockResolvedValue([] as never);
    mockOf(api.auth.saml.link).mockRejectedValueOnce(Object.assign(new Error('sign in again'), { code: 'reauth_required' })).mockRejectedValueOnce(new Error('the provider is away'));
    renderWithProviders(<AccountSection />);
    fireEvent.click(await screen.findByRole('button', { name: /^Single sign-on/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Link Corp' }));
    expect(await screen.findByRole('dialog', { name: 'Link this sign-in to your account?' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Nothing was changed.', 'error'));
    fireEvent.click(await screen.findByRole('button', { name: 'Link Corp' }));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('the provider is away', 'error'));
  });
});

describe('Account as lines', () => {
  beforeEach(() => {
    mockOf(api.auth.oidc.publicProviders).mockResolvedValue([] as never);
    mockOf(api.auth.saml.publicProviders).mockResolvedValue([] as never);
    mockOf(api.auth.passkeys.list).mockResolvedValue([] as never);
    mockOf(api.auth.sessions.list).mockResolvedValue([] as never);
    mockOf(api.auth.twoFactor.recoveryCodes.status).mockResolvedValue({ totpEnabled: true, remaining: 8 } as never);
  });

  it('says the state of each way in, and leaves single sign-on out where none is set up', async () => {
    mockOf(api.auth.passkeys.list).mockResolvedValue([{ id: 1, name: 'Laptop', createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null }] as never);
    mockOf(api.auth.sessions.list).mockResolvedValue([
      { id: 1, ip: '1.1.1.1', userAgent: 'a', createdAt: '2026-01-01T00:00:00Z', current: true }, { id: 2, ip: '2.2.2.2', userAgent: 'b', createdAt: '2026-01-01T00:00:00Z', current: false },
    ] as never);
    renderWithProviders(<AccountSection />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Two-factor authentication/ })).toHaveTextContent('On: a code from your app is asked at sign-in'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Passkeys/ })).toHaveTextContent('1 passkey'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Signed-in devices/ })).toHaveTextContent('2 devices'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Single sign-on/ })).not.toBeInTheDocument());
  });

  it('never shows a state it could not read as off', async () => {
    mockOf(api.auth.twoFactor.recoveryCodes.status).mockRejectedValue(new Error('away'));
    mockOf(api.auth.oidc.publicProviders).mockRejectedValue(new Error('away'));
    renderWithProviders(<AccountSection />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Two-factor authentication/ })).toHaveTextContent('Could not be loaded'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Single sign-on/ })).toHaveTextContent('Could not be loaded'));
  });

  it('opens the passkeys after a password change that left some', async () => {
    mockOf(api.auth.changePassword).mockResolvedValue({ tokens: { accessToken: 'a', refreshToken: 'r' }, passkeysRemaining: 2 } as never);
    renderWithProviders(<AccountSection />);
    const passkeys = screen.getByRole('button', { name: /^Passkeys/ });
    expect(passkeys).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: /^Password/ }));
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-password' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'new-password' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'new-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(passkeys).toHaveAttribute('aria-expanded', 'true'));
  });
});
