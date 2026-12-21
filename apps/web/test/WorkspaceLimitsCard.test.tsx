import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { WorkspaceLimitsCard } from '../src/routes/workspaces/WorkspaceLimitsCard.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  // Must be './apiMock.js', not './helpers.js' — see the note in apiMock.ts.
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
 * N17: the limits card on the Workspaces page — what the workspace holds
 * against each limit, an operator's editor, and the refusals on both sides.
 */
describe('WorkspaceLimitsCard', () => {
  const view = {
    workspaceId: 1,
    maxServices: 10,
    maxDatabases: 5,
    maxConcurrentDeploys: 2,
    services: 8,
    databases: 2,
    deploys: 1,
    maxCpuMilli: 4000,
    cpuMilli: 2500,
    cpuUndeclared: 0,
    maxMemoryMb: 8192,
    memoryMb: 4096,
    memoryUndeclared: 1,
    cpuUndeclaredDatabases: 0,
    memoryUndeclaredDatabases: 1,
    maxBackupStorageMb: 512,
    backupStorageBytes: 524_288_000,
    maxVolumeStorageMb: 1024,
    volumeStorageBytes: 838_860_800,
    volumeStorageUnknown: 0,
  };
  const member = (isOperator: boolean) =>
    mockOf(useAuth).mockReturnValue({ user: { id: 1, email: 'me@acme.com', name: 'Me', isOperator }, loading: false } as never);
  const render = () => renderWithProviders(<WorkspaceLimitsCard workspaceId={1} />).container;
  const editorInput = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    member(false);
    mockOf(api.workspaces.limits.get).mockResolvedValue(view);
    mockOf(api.workspaces.limits.set).mockReset();
  });

  it('renders nothing without an answer, and nothing when the read fails', async () => {
    mockOf(api.workspaces.limits.get).mockResolvedValue(null);
    render();
    await waitFor(() => expect(api.workspaces.limits.get).toHaveBeenCalled());
    expect(screen.queryByText('Workspace limits')).not.toBeInTheDocument();
    cleanup();
    mockOf(api.workspaces.limits.get).mockRejectedValue(new Error('offline'));
    render();
    await waitFor(() => expect(api.workspaces.limits.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Workspace limits')).not.toBeInTheDocument();
  });

  it('shows each limit against what the workspace holds; a member only reads', async () => {
    render();
    expect(await screen.findByText('Workspace limits')).toBeInTheDocument();
    expect(screen.getByText('8 of 10')).toBeInTheDocument();
    expect(screen.getByText('2 of 5')).toBeInTheDocument();
    expect(screen.getByText('1 running of 2')).toBeInTheDocument();
    // The budgets in cores and GB, and a service that declares no limit named under its budget.
    expect(screen.getByText('2.5 CPU of 4 CPU')).toBeInTheDocument();
    expect(screen.getByText('4 GB of 8 GB')).toBeInTheDocument();
    expect(screen.getByText('500 MB of 512 MB')).toBeInTheDocument();
    expect(screen.getByText('800 MB of 1 GB')).toBeInTheDocument();
    expect(screen.getByText('One service declares no limit — nothing new is added until it has one.')).toBeInTheDocument();
    expect(screen.getByText('One database declares no limit — nothing new is added until it has one.')).toBeInTheDocument();
    expect(screen.getByText(/The CPU and memory budgets count what each Docker service declares/)).toBeInTheDocument();
    expect(screen.getByText(/The backup storage budget counts the completed backups/)).toBeInTheDocument();
    expect(screen.getByText(/The volume storage budget is soft/)).toBeInTheDocument();
    expect(screen.getByText('An instance operator sets these limits.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit limits' })).not.toBeInTheDocument();
  });

  it('says "no limit" for 0 and flags a workspace over its limit', async () => {
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, maxDatabases: 0, services: 12, maxCpuMilli: 2000 });
    render();
    await screen.findByText('Workspace limits');
    expect(screen.getByText('2 · no limit')).toBeInTheDocument();
    expect(screen.getByText('12 of 10 — over the limit')).toBeInTheDocument();
    expect(screen.getByText('12 of 10 — over the limit').className).toContain('text-rose-300');
    expect(screen.getByText('2.5 CPU of 2 CPU — over the limit').className).toContain('text-rose-300');
    expect(screen.getByText('One service declares no limit — nothing new is added until it has one.')).toBeInTheDocument();
    expect(screen.getByText('One database declares no limit — nothing new is added until it has one.')).toBeInTheDocument();
    // Without a budget the undeclared services are not worth a line.
    cleanup();
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, maxMemoryMb: 0, memoryUndeclared: 3 });
    render();
    await screen.findByText('Workspace limits');
    expect(screen.getByText('4 GB · no limit')).toBeInTheDocument();
    expect(screen.queryByText(/declare no limit/)).not.toBeInTheDocument();
  });

  it('names several services without a limit in one line', async () => {
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, memoryUndeclared: 3 });
    render();
    expect(await screen.findByText('3 services declare no limit — nothing new is added until they have one.')).toBeInTheDocument();
  });

  it('names the sampled services whose sample is gone under the volume meter, and none when every sample is fresh', async () => {
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, volumeStorageUnknown: 2 });
    render();
    expect(await screen.findByText('2 services have no fresh sample yet — their use is not counted.')).toBeInTheDocument();
    cleanup();
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, volumeStorageUnknown: 1 });
    render();
    expect(await screen.findByText('One service has no fresh sample yet — its use is not counted.')).toBeInTheDocument();
    cleanup();
    mockOf(api.workspaces.limits.get).mockResolvedValue(view);
    render();
    await screen.findByText('Workspace limits');
    expect(screen.queryByText(/no fresh sample/)).not.toBeInTheDocument();
  });

  it('draws a bar for a limit and none without one; the bar stops full', async () => {
    mockOf(api.workspaces.limits.get).mockResolvedValue({ ...view, maxDatabases: 0, services: 12 });
    const container = render();
    await screen.findByText('Workspace limits');
    const bars = container.querySelectorAll<HTMLElement>('[aria-hidden="true"] > div');
    expect(bars).toHaveLength(6); // services, deploys, the two budgets, the backup and the volume storage; databases have no limit
    expect(bars[0]!.style.width).toBe('100%');
    expect(bars[0]!.className).toContain('bg-rose-500');
    expect(bars[1]!.style.width).toBe('50%');
    expect(bars[2]!.style.width).toBe('62.5%');
    expect(bars[4]!.style.width).toContain('97.65');
    expect(bars[5]!.style.width).toContain('78.12');
    cleanup();
    mockOf(api.workspaces.limits.get).mockResolvedValue({
      ...view, maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0,
    });
    render();
    await screen.findByText('Workspace limits');
    expect(screen.getByText('8 · no limit')).toBeInTheDocument();
    expect(screen.getByText('500 MB · no limit')).toBeInTheDocument();
    expect(screen.getByText('800 MB · no limit')).toBeInTheDocument();
    expect(document.querySelectorAll('[aria-hidden="true"] > div')).toHaveLength(0);
  });

  it('an operator edits the limits: the form sends the seven values and the card shows the answer', async () => {
    member(true);
    mockOf(api.workspaces.limits.set).mockResolvedValue({ ...view, maxServices: 12 });
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits' }));
    expect(editorInput('Max services').value).toBe('10');
    expect(editorInput('Max databases').value).toBe('5');
    expect(editorInput('Max deploys at once').value).toBe('2');
    expect(editorInput('Max CPU').value).toBe('4');
    expect(editorInput('Max memory').value).toBe('8192');
    expect(editorInput('Max backup storage').value).toBe('512');
    expect(editorInput('Max volume storage').value).toBe('1024');
    fireEvent.change(editorInput('Max services'), { target: { value: '12' } });
    fireEvent.change(editorInput('Max CPU'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.workspaces.limits.set).toHaveBeenCalledWith(1, { maxServices: 12, maxDatabases: 5, maxConcurrentDeploys: 2, maxCpuMilli: 500, maxMemoryMb: 8192, maxBackupStorageMb: 512, maxVolumeStorageMb: 1024 }),
    );
    await waitFor(() => expect(screen.getByText('8 of 12')).toBeInTheDocument());
    expect(toastSpy.toast).toHaveBeenCalledWith('Workspace limits saved', 'success');
    expect(screen.queryByLabelText('Max services')).not.toBeInTheDocument();
  });

  it('will not send what the server would refuse, and shows the server’s own refusal', async () => {
    member(true);
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits' }));
    const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    const services = editorInput('Max services');
    for (const bad of ['-1', '1.5', 'abc', '1000001', '']) {
      fireEvent.change(services, { target: { value: bad } });
      expect(save().disabled).toBe(true);
    }
    fireEvent.change(services, { target: { value: '9' } });
    fireEvent.change(editorInput('Max deploys at once'), { target: { value: '65' } });
    expect(save().disabled).toBe(true);
    // A CPU budget is cores with up to three decimals; a memory budget is whole megabytes.
    fireEvent.change(editorInput('Max deploys at once'), { target: { value: '2' } });
    for (const bad of ['-1', '1.2345', 'abc', '100001', '']) {
      fireEvent.change(editorInput('Max CPU'), { target: { value: bad } });
      expect(save().disabled).toBe(true);
    }
    fireEvent.change(editorInput('Max CPU'), { target: { value: '2.3' } });
    expect(save().disabled).toBe(false);
    fireEvent.change(editorInput('Max memory'), { target: { value: '1.5' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(editorInput('Max memory'), { target: { value: '1536' } });
    expect(save().disabled).toBe(false);
    expect(api.workspaces.limits.set).not.toHaveBeenCalled();

    mockOf(api.workspaces.limits.set).mockRejectedValue(new Error('Forbidden'));
    fireEvent.change(editorInput('Max deploys at once'), { target: { value: '0' } });
    fireEvent.click(save());
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Forbidden', 'error'));
    // The editor stays open on a refusal.
    expect(screen.getByLabelText('Max services')).toBeInTheDocument();
  });

  it('closes the editor without a request', async () => {
    member(true);
    render();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Max services')).not.toBeInTheDocument();
    expect(api.workspaces.limits.set).not.toHaveBeenCalled();
  });
});
