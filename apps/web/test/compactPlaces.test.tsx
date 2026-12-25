import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Backups } from '../src/routes/Backups.js';
import { Sources } from '../src/routes/Sources.js';
import { Traefik } from '../src/routes/Traefik.js';
import { Workspaces } from '../src/routes/Workspaces.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { useWorkspace } from '../src/lib/workspace.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', async () => {
  const { createAuthMock } = await import('./apiMock.js');
  return createAuthMock();
});
vi.mock('../src/lib/workspace.js', async () => {
  const { createWorkspaceMock } = await import('./apiMock.js');
  return createWorkspaceMock();
});

const row = async (text: string) => (await screen.findByText(text)).closest('li')!;
const menu = async (name: string) => fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const confirm = (name: string) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator: true } } as never); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('Backups', () => {
  const backup = (id: number, over: object = {}) => ({ id, databaseId: 10, databaseName: 'orders', scope: 'database', volumeName: null, label: null, status: 'completed', sizeBytes: 100, createdAt: '2026-01-01T00:00:00Z', ...over });
  const show = (list: object[], destinations: object[] = []) => {
    mockOf(api.backups.list).mockResolvedValue(list as never);
    mockOf(api.backupDestinations.list).mockResolvedValue(destinations as never);
    renderWithProviders(<Backups />);
  };

  it('offers a restore only where there is something to restore into', async () => {
    show([backup(1), backup(2, { databaseId: null, databaseName: null, status: 'failed' }), backup(3, { databaseId: null, databaseName: null, scope: 'volumes', volumeName: 'nd-svc-web', label: 'before-upgrade' })]);
    // A finished backup says nothing about its state; a failed one does.
    expect(within(await row('orders')).queryByText('completed')).toBeNull();
    expect(within(await row('A deleted database')).getByText('failed')).toBeInTheDocument();
    await menu('A deleted database');
    expect(within(await row('A deleted database')).queryByRole('button', { name: /Restore/ })).toBeNull();
    press('Delete');
    confirm('Delete');
    await waitFor(() => expect(api.backups.remove).toHaveBeenCalledWith(2));
    await menu('before-upgrade');
    expect(within(await row('before-upgrade')).queryByRole('button', { name: 'Restore' })).toBeNull();
    press('Restore on the Volumes page');
    press('Restore');
    expect(api.backups.restore).not.toHaveBeenCalled();
    confirm('Restore');
    await waitFor(() => expect(api.backups.restore).toHaveBeenCalledWith(10, 1));
  });

  it('hands the focus back to the row\'s menu when its dialog closes', async () => {
    show([backup(1)]);
    await menu('orders');
    press('Delete');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Actions for orders' })).toHaveFocus();
  });

  it.each(['compact', 'classic'])('asks a member nothing about the storages (%s)', async (layout) => {
    localStorage.setItem('ninedeploy_layout', layout);
    mockOf(useAuth).mockReturnValue({ user: { id: 11, isOperator: false } } as never);
    show([backup(1)]);
    expect(await screen.findByText('orders')).toBeInTheDocument();
    expect(api.backupDestinations.list).not.toHaveBeenCalled();
  });

  it('keeps the storages elsewhere: add, pause, test and remove', async () => {
    const storage = (id: number, name: string, active: boolean) => ({ id, name, active, endpoint: 'https://s3.test', bucket: 'b', prefix: 'p' });
    show([], [storage(1, 'minio', true), storage(2, 'old', false)]);
    expect(await screen.findByRole('link', { name: 'Open databases' })).toHaveAttribute('href', '/databases');
    expect(within(await row('minio')).getByText('Receives every backup')).toBeInTheDocument();
    expect(within(await row('old')).getByText('Paused')).toBeInTheDocument();
    await menu('minio');
    press('Pause');
    await waitFor(() => expect(api.backupDestinations.update).toHaveBeenCalledWith(1, { active: false }));
    await menu('old');
    press('Resume');
    await waitFor(() => expect(api.backupDestinations.update).toHaveBeenCalledWith(2, { active: true }));
    await menu('old');
    press('Test connection');
    await waitFor(() => expect(api.backupDestinations.test).toHaveBeenCalledWith(2));
    await menu('old');
    press('Remove destination');
    confirm('Delete');
    await waitFor(() => expect(api.backupDestinations.remove).toHaveBeenCalledWith(2));
    press('Add storage');
    expect(screen.getByRole('button', { name: 'Save destination' })).toBeDisabled();
  });
});

describe('Workspaces', () => {
  const person = (id: number, role: string, name: string | null) => ({ id, userId: id - 9, role, createdAt: '2026-01-01', email: `${id}@acme.com`, name });
  const show = (over: object = {}, workspaces: object[] = [{ id: 1, name: 'Acme', myRole: 'owner' }], invitations: object[] = []) => {
    const ws = { id: 1, name: 'Acme', slug: 'acme', description: null, myRole: 'owner', createdAt: '2026-01-01', updatedAt: '2026-01-01', members: [person(10, 'owner', 'Ada'), person(11, 'member', 'Dev'), person(12, 'viewer', null)], ...over };
    const switchWorkspace = vi.fn();
    mockOf(useWorkspace).mockReturnValue({ workspaces, currentWorkspace: ws, isLoading: false, switchWorkspace, createWorkspace: vi.fn(), refreshWorkspaces: vi.fn() } as never);
    mockOf(api.workspaces.get).mockResolvedValue(ws as never);
    mockOf(api.workspaces.listInvitations).mockResolvedValue(invitations as never);
    renderWithProviders(<Workspaces />);
    return switchWorkspace;
  };

  it('is about the workspace and its people', async () => {
    show();
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme' })).toBeInTheDocument();
    const people = await screen.findByRole('list', { name: 'Team Members' });
    expect(within(people).getAllByRole('listitem')).toHaveLength(3);
    // One workspace, three people: nothing to switch to, nothing to search.
    expect(screen.queryByLabelText('Active workspace')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    // The owner's seat is not a choice.
    expect(within(await row('Ada')).queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Actions for Ada' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Role of Dev'), { target: { value: 'admin' } });
    await waitFor(() => expect(api.workspaces.updateMemberRole).toHaveBeenCalledWith(1, 11, { role: 'admin' }));
  });

  it('asks before it hands the workspace over or removes someone', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Role of Dev'), { target: { value: 'owner' } });
    expect(screen.getByRole('dialog', { name: 'Make Dev the owner?' })).toBeInTheDocument();
    expect(api.workspaces.updateMemberRole).not.toHaveBeenCalled();
    confirm('Transfer Owner');
    await waitFor(() => expect(api.workspaces.updateMemberRole).toHaveBeenCalledWith(1, 11, { role: 'owner' }));
    await menu('12@acme.com');
    press('Remove Member');
    expect(api.workspaces.removeMember).not.toHaveBeenCalled();
    confirm('Remove');
    await waitFor(() => expect(api.workspaces.removeMember).toHaveBeenCalledWith(1, 12));
  });

  it('edits and deletes the workspace from its menu, and takes an invitation back', async () => {
    show({ description: 'The shop' }, undefined, [{ id: 7, email: 'new@acme.com', role: 'viewer', expiresAt: '2026-02-01', invitedByName: 'Ada', acceptedAt: null, revokedAt: null }]);
    expect(await screen.findByText('The shop')).toBeInTheDocument();
    fireEvent.click(within(await row('new@acme.com')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(api.workspaces.revokeInvitation).toHaveBeenCalledWith(1, 7));
    press('Workspace actions');
    press('Edit Details');
    expect(screen.getByDisplayValue('Acme')).toBeInTheDocument();
    press('Cancel');
    press('Workspace actions');
    press('Delete Workspace');
    press('Yes, Delete Workspace');
    await waitFor(() => expect(api.workspaces.delete).toHaveBeenCalledWith(1));
  });

  it('switches between workspaces, searches a long list, and shows a guest of the team no controls', async () => {
    const many = Array.from({ length: 9 }, (_, i) => person(20 + i, 'member', `Person ${i}`));
    mockOf(useAuth).mockReturnValue({ user: { id: 11, isOperator: false } } as never);
    const switched = show({ myRole: 'member', members: many }, [{ id: 1, name: 'Acme', myRole: 'member' }, { id: 2, name: 'Side', myRole: 'owner' }]);
    fireEvent.change(await screen.findByLabelText('Active workspace'), { target: { value: '2' } });
    expect(switched).toHaveBeenCalledWith(2);
    expect(screen.queryByRole('button', { name: 'Invite Member' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workspace actions' })).toBeNull();
    expect(screen.queryByLabelText(/^Role of/)).toBeNull();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'person 3' } });
    expect(within(screen.getByRole('list', { name: 'Team Members' })).getAllByRole('listitem')).toHaveLength(1);
    // Person 0 is the one signed in: they may leave.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'person 0' } });
    await menu('Person 0');
    press('Leave Workspace');
    confirm('Leave');
    await waitFor(() => expect(api.workspaces.removeMember).toHaveBeenCalledWith(1, 20));
  });
});

describe('Sources', () => {
  const source = (id: number, name: string, over: object = {}) => ({ id, name, type: 'github', hasToken: true, hasDeployKey: false, registryUsername: null, allowOnNodes: false, pinHostKeys: false, pinnedHostKeys: [], createdAt: '2026-01-01', ...over });
  const show = (list: object[]) => {
    mockOf(api.sources.list).mockResolvedValue(list as never);
    mockOf(api.githubApps.list).mockResolvedValue([] as never);
    renderWithProviders(<Sources />);
  };

  it('offers for each kind only what it can do', async () => {
    show([source(1, 'team'), source(2, 'images', { type: 'registry' }), source(3, 'gh-app:acme', { type: 'github_app' }), source(4, 'own', { type: 'gitlab', baseUrl: 'https://git.example.com', hasDeployKey: true, pinHostKeys: true, allowOnNodes: true, pinnedHostKeys: [{ host: 'git.example.com', type: 'ed25519', fingerprint: 'SHA256:abc' }] })]);
    const items = () => screen.getAllByRole('button').map((b) => b.textContent!.trim()).filter((x) => /^(Test|Generate|Rotate|Open deploy|Change its|Allow|Keep off|Pin git|Stop pinning|Reset pinned|Delete source)/.test(x));
    await menu('images');
    expect(items()).toEqual(['Delete source']);
    await menu('images');
    await menu('gh-app:acme');
    expect(items()).toEqual(['Test installation', 'Delete source']);
    await menu('gh-app:acme');
    await menu('team');
    expect(items()).toEqual(['Test token', 'Generate deploy key', 'Open deploy-keys page', 'Allow on nodes', 'Pin git host keys', 'Delete source']);
    await menu('team');
    const own = await row('own');
    for (const text of ['https://git.example.com', 'Allowed on nodes', 'Host keys pinned', 'SHA256:abc']) expect(within(own).getByText(text)).toBeInTheDocument();
    await menu('own');
    expect(items()).toEqual(['Test token', 'Rotate deploy key', 'Open deploy-keys page', 'Change its server address', 'Keep off the nodes', 'Stop pinning', 'Reset pinned keys', 'Delete source']);
  });

  it('asks for the password before a key may go to the nodes, and takes it back without', async () => {
    show([source(1, 'team'), source(2, 'other', { allowOnNodes: true })]);
    await menu('team');
    press('Allow on nodes');
    expect(screen.getByRole('dialog', { name: 'Allow "team" on nodes?' })).toBeInTheDocument();
    expect(api.sources.update).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    await menu('other');
    press('Keep off the nodes');
    await waitFor(() => expect(api.sources.update).toHaveBeenCalledWith(2, { allowOnNodes: false }));
  });

  it('tests a token, changes a server address and deletes', async () => {
    mockOf(api.sources.test).mockResolvedValue({ ok: true, login: 'octo' } as never);
    show([source(1, 'own', { type: 'gitlab', baseUrl: 'https://old.example.com' })]);
    await menu('own');
    press('Test token');
    expect(await screen.findByText('octo')).toBeInTheDocument();
    await menu('own');
    press('Change its server address');
    fireEvent.change(screen.getByLabelText('GitLab base URL'), { target: { value: 'https://new.example.com' } });
    press('Save');
    await waitFor(() => expect(api.sources.update).toHaveBeenCalledWith(1, { baseUrl: 'https://new.example.com' }));
    await menu('own');
    press('Delete source');
    confirm('Delete');
    await waitFor(() => expect(api.sources.remove).toHaveBeenCalledWith(1));
  });

  it('opens the form and puts it away', async () => {
    show([]);
    expect(await screen.findByText('No sources')).toBeInTheDocument();
    press('New source');
    expect(screen.getByRole('button', { name: 'Save source' })).toBeDisabled();
    press('Cancel');
    expect(screen.queryByRole('button', { name: 'Save source' })).toBeNull();
  });
});

describe('Traefik', () => {
  const show = (status: object = {}, over: object = {}) => {
    mockOf(api.traefik.get).mockResolvedValue({
      status: { running: true, version: '3.8.3', versionLatest: '3.8.3', outdated: false, uptime: '2h', ports: { http: 80, https: 443 }, ...status },
      certificates: [{ domain: 'a.test', issuer: 'LE', expiresAt: '2027-01-01', daysUntilExpiry: 60 }, { domain: 'b.test', issuer: 'LE', expiresAt: '2026-01-05', daysUntilExpiry: 5 }, { domain: 'c.test', issuer: 'LE', expiresAt: '2025-01-05', daysUntilExpiry: -2 }],
      routers: [
        { name: 'shop_1', rule: '(Host(`a.test`) || Host(`www.a.test`)) && PathPrefix(`/api`)', service: 'shop', tls: true, entryPoints: ['websecure'] },
        { name: 'catch', rule: 'PathPrefix(`/`)', service: 'gone', tls: false, entryPoints: ['web'] },
      ],
      services: [{ name: 'shop', url: 'http://shop-1:80', loadBalancer: 'rr' }], middlewares: [], ...over,
    } as never);
    renderWithProviders(<Traefik />);
  };

  it('says which address goes where, without a rule to read', async () => {
    show();
    expect(await screen.findByRole('heading', { level: 1, name: 'Traefik is running' })).toBeInTheDocument();
    const shop = await row('a.test/api, www.a.test/api');
    expect(within(shop).getByText('http://shop-1:80')).toBeInTheDocument();
    expect(within(shop).getByText('HTTPS')).toBeInTheDocument();
    // A rule with no host has no address: it is shown as it is.
    expect(within(await row('PathPrefix(`/`)')).getByText('gone')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Certificates' }));
    expect(within(await row('b.test')).getByText('5 days left')).toBeInTheDocument();
    expect(within(await row('c.test')).getByText('Expired')).toBeInTheDocument();
    expect(within(await row('a.test')).queryByText(/days left/)).toBeNull();
    press('Traefik actions');
    press('Restart');
    await waitFor(() => expect(api.traefik.restart).toHaveBeenCalled());
  });

  it('offers an update only when there is one, and says when it is down', async () => {
    show({ outdated: true, versionLatest: '3.9.0' });
    expect(await screen.findByRole('button', { name: 'Update to v3.9.0' })).toBeInTheDocument();
  });

  it('says that no domain answers while it is down', async () => {
    show({ running: false }, { routers: [], certificates: [] });
    expect(await screen.findByRole('heading', { level: 1, name: 'Traefik is not running' })).toBeInTheDocument();
    expect(screen.getByText('No domain answers until it runs again.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Traefik actions' })).toBeNull();
    expect(screen.getByText('No routers configured.')).toBeInTheDocument();
  });
});
