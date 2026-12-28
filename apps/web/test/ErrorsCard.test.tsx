import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ErrorsCard } from '../src/routes/service/ErrorsCard.js';
import { api } from '../src/lib/api.js';
import { renderWithProviders, mockOf } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  // Must be './apiMock.js', not './helpers.js' — see the note in apiMock.ts.
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});

const ISSUE = {
  id: 3,
  title: "TypeError: Cannot read properties of undefined (reading 'id')",
  culprit: 'handler (app)',
  level: 'error',
  status: 'unresolved',
  count: 12,
  firstSeen: '2026-10-28T09:00:00Z',
  lastSeen: '2026-10-28T10:00:00Z',
  firstRelease: 'aaaaaaa',
  firstDeploymentId: 40,
  lastDeploymentId: 41,
};

describe('ErrorsCard (G5.4)', () => {
  beforeEach(() => {
    mockOf(api.services.errors.list).mockReset().mockResolvedValue([] as never);
    mockOf(api.services.errors.get).mockReset();
    mockOf(api.services.errors.setStatus).mockReset();
    for (const fn of Object.values(api.services.errors.ingest)) mockOf(fn as never).mockReset();
    mockOf(api.services.errors.ingest.get).mockResolvedValue({ enabled: false, createdAt: null } as never);
  });
  it('shows the DSN once when it is created', async () => {
    mockOf(api.services.errors.ingest.create).mockResolvedValue({ enabled: true, createdAt: 'x', dsn: 'https://k@panel.example.com/5' } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Create DSN' }));
    expect(await screen.findByText('https://k@panel.example.com/5')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Replace DSN' })).toBeTruthy();
  });

  it('lists issues with the deploy that introduced them, shows the stack and resolves one', async () => {
    mockOf(api.services.errors.ingest.get).mockResolvedValue({ enabled: true, createdAt: 'x' } as never);
    mockOf(api.services.errors.list).mockResolvedValue([ISSUE] as never);
    mockOf(api.services.errors.get).mockResolvedValue({
      issue: ISSUE,
      events: [{ id: 1, eventId: null, release: null, environment: null, deploymentId: 41, receivedAt: 'x', payload: { exception: { values: [{ stacktrace: { frames: [{ function: 'handler', filename: '/app/src/app.js', lineno: 10 }] } }] } } }],
    } as never);
    mockOf(api.services.errors.setStatus).mockResolvedValue({ ...ISSUE, status: 'resolved' } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    expect(await screen.findByText(/since deploy #40/)).toBeTruthy();
    await userEvent.click(screen.getByText(ISSUE.title));
    expect(await screen.findByText('handler — /app/src/app.js:10')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(api.services.errors.setStatus).toHaveBeenCalledWith(5, 3, 'resolved'));
  });

  it('N15: prefers the source-mapped frames over the raw ones, and says so', async () => {
    mockOf(api.services.errors.ingest.get).mockResolvedValue({ enabled: true, createdAt: 'x' } as never);
    mockOf(api.services.errors.list).mockResolvedValue([ISSUE] as never);
    mockOf(api.services.errors.get).mockResolvedValue({
      issue: ISSUE,
      events: [{
        id: 1, eventId: null, release: 'bbbbbbb', environment: null, deploymentId: 41, receivedAt: 'x',
        payload: { exception: { values: [{ stacktrace: { frames: [{ function: 'handler', filename: '/app/src/app.js', lineno: 10 }] } }] } },
        mappedFrames: ['handleRequest — src/app.ts:3', 'processTicks — node:internal/process'],
      }],
    } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    await userEvent.click(await screen.findByText(ISSUE.title));
    const mapped = await screen.findByText(/handleRequest — src\/app\.ts:3/);
    expect(mapped.textContent).toContain('handleRequest — src/app.ts:3');
    expect(mapped.textContent).toContain('processTicks — node:internal/process');
    expect(screen.getByText('Source maps applied')).toBeTruthy();
    expect(screen.queryByText('handler — /app/src/app.js:10')).toBeNull();
  });
  it('filters resolved issues and reopens one', async () => {
    mockOf(api.services.errors.ingest.get).mockResolvedValue({ enabled: true, createdAt: 'x' } as never);
    mockOf(api.services.errors.list).mockImplementation(async (_id, status) => status === 'resolved' ? [{ ...ISSUE, status: 'resolved' }] as never : [] as never);
    mockOf(api.services.errors.get).mockResolvedValue({ issue: { ...ISSUE, status: 'resolved' }, events: [] } as never);
    mockOf(api.services.errors.setStatus).mockResolvedValue({ ...ISSUE, status: 'unresolved' } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Issue status' }), 'resolved');
    await userEvent.click(await screen.findByText(ISSUE.title));
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(api.services.errors.setStatus).toHaveBeenCalledWith(5, 3, 'unresolved'));
  });

  it('keeps collection active on a failed stop and hides the DSN after success', async () => {
    mockOf(api.services.errors.ingest.create).mockResolvedValue({ enabled: true, createdAt: 'x', dsn: 'https://key@panel.test/5' } as never);
    mockOf(api.services.errors.ingest.remove).mockRejectedValueOnce(new Error('stop denied')).mockResolvedValueOnce({ enabled: false, createdAt: null } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Create DSN' }));
    expect(await screen.findByText('https://key@panel.test/5')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop collecting' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Stop collecting errors?' })).getByRole('button', { name: 'Stop collecting' }));
    expect(await screen.findByText('stop denied')).toBeInTheDocument();
    expect(screen.getByText('https://key@panel.test/5')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop collecting' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Stop collecting errors?' })).getByRole('button', { name: 'Stop collecting' }));
    await waitFor(() => expect(screen.queryByText('https://key@panel.test/5')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Create DSN' })).toBeInTheDocument();
  });

  it('asks before the DSN in the app stops working', async () => {
    mockOf(api.services.errors.ingest.get).mockResolvedValue({ enabled: true, createdAt: 'x' } as never);
    mockOf(api.services.errors.ingest.create).mockReset().mockResolvedValue({ enabled: true, createdAt: 'y', dsn: 'https://new@panel.test/5' } as never);
    renderWithProviders(<ErrorsCard serviceId={5} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Replace DSN' }));
    const dialog = () => within(screen.getByRole('dialog', { name: 'Replace the DSN?' }));
    await userEvent.click(dialog().getByRole('button', { name: 'Cancel' }));
    expect(api.services.errors.ingest.create).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Replace DSN' }));
    await userEvent.click(dialog().getByRole('button', { name: 'Replace DSN' }));
    expect(await screen.findByText('https://new@panel.test/5')).toBeInTheDocument();
  });
});
