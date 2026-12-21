import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { WorkspaceDefaultLimitsCard } from '../src/routes/workspaces/WorkspaceDefaultLimitsCard.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  // Must be './apiMock.js', not './helpers.js' — see the note in apiMock.tsx.
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});

vi.mock('../src/lib/auth.js', async () => {
  const { createAuthMock } = await import('./apiMock.js');
  return createAuthMock();
});

const toastSpy = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../src/components/Toast.js', async () => {
  const actual = await vi.importActual<typeof import('../src/components/Toast.js')>('../src/components/Toast.js');
  return { ...actual, useToast: () => toastSpy };
});

/**
 * N17: the card for the limits every new workspace starts with — an
 * operator's card, with the form the limits card uses.
 */
describe('WorkspaceDefaultLimitsCard', () => {
  const none = { maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0, requireWorkspace: false };
  const as = (isOperator: boolean) =>
    mockOf(useAuth).mockReturnValue({ user: { id: 1, email: 'me@acme.com', name: 'Me', isOperator }, loading: false } as never);
  const render = () => renderWithProviders(<WorkspaceDefaultLimitsCard />).container;
  const editorInput = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
  const theSwitch = () => screen.getByRole('switch', { name: 'Require a workspace' });

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    as(true);
    mockOf(api.workspaces.defaultLimits.get).mockResolvedValue({ ...none, maxServices: 10, maxConcurrentDeploys: 2, maxCpuMilli: 4000 });
  });

  it('renders nothing for a member, and asks nothing', async () => {
    as(false);
    render();
    await waitFor(() => expect(useAuth).toHaveBeenCalled());
    expect(api.workspaces.defaultLimits.get).not.toHaveBeenCalled();
    expect(screen.queryByText('New workspaces')).not.toBeInTheDocument();
  });

  it('renders nothing without an answer, and nothing when the read fails', async () => {
    mockOf(api.workspaces.defaultLimits.get).mockResolvedValue(null);
    render();
    await waitFor(() => expect(api.workspaces.defaultLimits.get).toHaveBeenCalled());
    expect(screen.queryByText('New workspaces')).not.toBeInTheDocument();
    cleanup();
    mockOf(api.workspaces.defaultLimits.get).mockRejectedValue(new Error('offline'));
    render();
    await waitFor(() => expect(api.workspaces.defaultLimits.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('New workspaces')).not.toBeInTheDocument();
  });

  it('shows each limit of a new workspace, and says which is none', async () => {
    render();
    expect(await screen.findByText('New workspaces')).toBeInTheDocument();
    expect(screen.getByText('Up to 10')).toBeInTheDocument();
    // Databases, the memory budget, the backup storage budget and the volume storage budget; the CPU budget is set.
    expect(screen.getAllByText('No limit')).toHaveLength(4);
    expect(screen.getByText('Up to 2')).toBeInTheDocument();
    expect(screen.getByText('Up to 4 CPU')).toBeInTheDocument();
    expect(screen.getByText(/Every workspace made from now on starts with these limits/)).toBeInTheDocument();
  });

  it('sets the limits from the form, and closes it', async () => {
    mockOf(api.workspaces.defaultLimits.set).mockResolvedValue({ ...none, maxServices: 10, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 250, maxMemoryMb: 2048, maxBackupStorageMb: 512, maxVolumeStorageMb: 4096 });
    render();
    fireEvent.click(await screen.findByText('Edit defaults'));
    expect(editorInput('Max services').value).toBe('10');
    expect(editorInput('Max databases').value).toBe('0');
    expect(editorInput('Max CPU').value).toBe('4');
    expect(editorInput('Max backup storage').value).toBe('0');
    expect(editorInput('Max volume storage').value).toBe('0');
    fireEvent.change(editorInput('Max databases'), { target: { value: '3' } });
    fireEvent.change(editorInput('Max CPU'), { target: { value: '0.25' } });
    fireEvent.change(editorInput('Max memory'), { target: { value: '2048' } });
    fireEvent.change(editorInput('Max backup storage'), { target: { value: '512' } });
    fireEvent.change(editorInput('Max volume storage'), { target: { value: '4096' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() =>
      expect(api.workspaces.defaultLimits.set).toHaveBeenCalledWith({ maxServices: 10, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 250, maxMemoryMb: 2048, maxBackupStorageMb: 512, maxVolumeStorageMb: 4096 }),
    );
    await waitFor(() => expect(screen.queryByLabelText('Max services')).not.toBeInTheDocument());
    expect(toastSpy.toast).toHaveBeenCalledWith('Default limits saved', 'success');
  });

  it('refuses a value that is not a whole number in range, and reports a save the server refused', async () => {
    mockOf(api.workspaces.defaultLimits.set).mockRejectedValue(new Error('Workspace limit reached'));
    render();
    fireEvent.click(await screen.findByText('Edit defaults'));
    fireEvent.change(editorInput('Max deploys at once'), { target: { value: '65' } });
    expect(screen.getByText('Save')).toBeDisabled();
    fireEvent.change(editorInput('Max deploys at once'), { target: { value: '4' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Workspace limit reached', 'error'));
    // The form stays open: nothing was saved.
    expect(screen.getByLabelText('Max services')).toBeInTheDocument();
  });

  it('offers the switch for resources outside every workspace; a panel that does not send it shows none', async () => {
    render();
    expect(await screen.findByText('New workspaces')).toBeInTheDocument();
    expect(theSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/A service in no workspace and a database in no project are counted by no limit/)).toBeInTheDocument();
    cleanup();
    const { requireWorkspace: _older, ...before } = none;
    mockOf(api.workspaces.defaultLimits.get).mockResolvedValue({ ...before, maxServices: 10 });
    render();
    expect(await screen.findByText('New workspaces')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('the switch saves on its own, each way, and says so; a save the server refused leaves it where it was', async () => {
    mockOf(api.workspaces.defaultLimits.set).mockResolvedValue({ ...none, requireWorkspace: true });
    render();
    fireEvent.click(await screen.findByRole('switch', { name: 'Require a workspace' }));
    await waitFor(() => expect(api.workspaces.defaultLimits.set).toHaveBeenCalledWith({ requireWorkspace: true }));
    await waitFor(() => expect(theSwitch()).toHaveAttribute('aria-checked', 'true'));
    expect(toastSpy.toast).toHaveBeenLastCalledWith('Resources outside every workspace are no longer allowed', 'success');

    mockOf(api.workspaces.defaultLimits.set).mockRejectedValue(new Error('offline'));
    fireEvent.click(theSwitch());
    await waitFor(() => expect(api.workspaces.defaultLimits.set).toHaveBeenLastCalledWith({ requireWorkspace: false }));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenLastCalledWith('offline', 'error'));
    // Still on: the save did not go through.
    expect(theSwitch()).toHaveAttribute('aria-checked', 'true');

    mockOf(api.workspaces.defaultLimits.set).mockResolvedValue(none);
    fireEvent.click(theSwitch());
    await waitFor(() => expect(theSwitch()).toHaveAttribute('aria-checked', 'false'));
    expect(toastSpy.toast).toHaveBeenLastCalledWith('Resources outside every workspace are allowed again', 'success');
    // The limits form was never involved.
    expect(screen.queryByLabelText('Max services')).not.toBeInTheDocument();
  });
});
