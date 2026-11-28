import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    databases: {
      standby: { status: vi.fn(), create: vi.fn(), remove: vi.fn(), promote: vi.fn(), finalize: vi.fn() },
    },
  },
}));
vi.mock('../src/lib/api.js', () => apiMock);

import { ToastProvider } from '../src/components/Toast.js';
import { StandbyCard } from '../src/routes/database/StandbyCard.js';

/** N12: Database → Backups → Standby replica. */
const standby = apiMock.api.databases.standby;
const db = { id: 7, name: 'orders', engine: 'postgres' };
const info = (over: Record<string, unknown> = {}) => ({
  id: 4, databaseId: 7, status: 'ready', phase: null, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb4',
  baseBackup: 'nd-20261128T110000000Z', previousVolume: null, replayLsn: '0/4000000', lagBytes: 4096, measuredAt: '2026-11-28T11:00:10.000Z',
  handover: null, error: null, createdAt: '2026-11-28T11:00:00.000Z', readyAt: '2026-11-28T11:00:08.000Z', promotedAt: null, finalizedAt: null,
  ...over,
});
const status = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({ databaseId: 7, standby: over === null ? null : info(over), refusal: null, promoteRefusal: null, ...rest });

function renderCard(d: unknown = db) {
  return renderWithProviders(<StandbyCard db={d as never} />, {
    queryClient: createQueryClient(),
    wrapper: (c) => <ToastProvider>{c}</ToastProvider>,
  });
}

beforeEach(() => {
  for (const fn of Object.values(standby)) fn.mockReset();
  standby.status.mockResolvedValue(status());
});

describe('StandbyCard', () => {
  it('renders nothing for another engine, nor for a database on a node', () => {
    const { container } = renderCard({ id: 7, name: 'cache', engine: 'redis' });
    expect(container.textContent).toBe('');
    renderCard({ id: 7, name: 'orders', engine: 'postgres', serverId: 3 });
    expect(standby.status).not.toHaveBeenCalled();
  });

  it('offers a standby when there is none, and creates it after a confirmation', async () => {
    standby.status.mockResolvedValue({ databaseId: 7, standby: null, refusal: null, promoteRefusal: null });
    standby.create.mockResolvedValue(info({ status: 'building', phase: 'backup', baseBackup: '' }));
    renderCard();
    const button = await screen.findByRole('button', { name: 'Create standby' });
    fireEvent.click(button);
    expect(await screen.findByText('Create a standby?')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Create standby' }).at(-1)!);
    await waitFor(() => expect(standby.create).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Standby created. It is built in the background.')).toBeTruthy();
  });

  it('says why no standby can be made, and shows a build in progress', async () => {
    standby.status.mockResolvedValue({ databaseId: 7, standby: null, refusal: { code: 'standby_pitr', message: 'Turn on point-in-time recovery first.' }, promoteRefusal: null });
    renderCard();
    expect((await screen.findByTestId('standby-refusal')).textContent).toBe('Turn on point-in-time recovery first.');
    standby.status.mockResolvedValue(status({ status: 'building', phase: 'prepare' }));
    renderCard();
    expect((await screen.findByTestId('standby-phase')).textContent).toBe('Building the standby: Extracting it into the standby’s volume…');
  });

  it('a ready standby shows its lag and is promoted with the handover after the name is typed', async () => {
    standby.promote.mockResolvedValue(info({ status: 'promoting', phase: 'catchup', handover: 'planned' }));
    renderCard();
    const ready = await screen.findByTestId('standby-ready');
    expect(ready.textContent).toContain('Behind the primary:');
    expect(ready.textContent).toContain('4.1 KB');
    expect(ready.textContent).toContain('28 Nov 2026');
    fireEvent.click(screen.getByRole('button', { name: 'Promote the standby' }));
    expect(await screen.findByText('Promote the standby?')).toBeTruthy();
    const confirm = screen.getAllByRole('button', { name: 'Promote the standby' }).at(-1)!;
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(standby.promote).toHaveBeenCalledWith(7, {}));
    expect(await screen.findByText('Promotion started.')).toBeTruthy();
  });

  it('when the primary does not answer, the handover is refused and promoting without it is offered', async () => {
    standby.promote.mockResolvedValue(info({ status: 'promoting', phase: 'stop-primary', handover: 'unplanned' }));
    standby.status.mockResolvedValue(status({}, { promoteRefusal: { code: 'standby_primary_down', message: 'The primary does not answer.' } }));
    renderCard();
    const refusal = await screen.findByTestId('standby-promote-refusal');
    expect(refusal.textContent).toBe('The primary does not answer.');
    expect((screen.getByRole('button', { name: 'Promote the standby' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Promote without the handover' }));
    expect(await screen.findByText('Promote without the handover?')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote without the handover' }).at(-1)!);
    await waitFor(() => expect(standby.promote).toHaveBeenCalledWith(7, { handover: 'unplanned' }));
  });

  it('a promoted standby names the volume to delete, and its finalize goes with the name typed', async () => {
    standby.status.mockResolvedValue(status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'planned', promotedAt: '2026-11-28T11:05:00.000Z', lagBytes: null }));
    standby.finalize.mockResolvedValue({ ok: true });
    renderCard();
    const block = await screen.findByTestId('standby-promoted');
    // The time is shown in the browser's zone: only its date is asserted (a runner may be in any zone).
    expect(block.textContent).toMatch(/Promoted on 28 Nov 2026, \d\d:\d\d \(with the handover\)\. The database runs on nd-db-orders-data-sb4\./);
    expect(block.textContent).toContain('It must never be started again as this database');
    fireEvent.click(screen.getByRole('button', { name: 'Delete the previous volume' }));
    expect(await screen.findByText('Delete nd-db-orders-data?')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete the previous volume' }).at(-1)!);
    await waitFor(() => expect(standby.finalize).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Previous volume deleted.')).toBeTruthy();
  });

  it('a failed standby shows its error; a ready one is removed after a confirmation', async () => {
    standby.status.mockResolvedValue(status({ status: 'failed', error: 'The standby did not start in recovery; see its log.', lagBytes: null }));
    renderCard();
    expect(await screen.findByText('Its last error: The standby did not start in recovery; see its log.')).toBeTruthy();
    standby.status.mockResolvedValue(status());
    standby.remove.mockResolvedValue({ ok: true });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove standby' }));
    expect(await screen.findByText('Remove the standby?')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove standby' }).at(-1)!);
    await waitFor(() => expect(standby.remove).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Standby removed.')).toBeTruthy();
  });

  it('a promotion that could not finish says why, and keeps its phase', async () => {
    standby.status.mockResolvedValue(status({ status: 'promoting', phase: 'start', handover: 'unplanned', error: 'The promoted database did not accept the stored credentials.' }));
    renderCard();
    expect((await screen.findByTestId('standby-error')).textContent).toBe('The promoted database did not accept the stored credentials.');
    expect((await screen.findByTestId('standby-phase')).textContent).toContain('Promoting: Starting the container…');
  });

  it('names every phase a build and a promotion go through', async () => {
    const phases: Array<[string, string]> = [
      ['building', 'backup'], ['building', 'prepare'], ['building', 'start'],
      ['promoting', 'catchup'], ['promoting', 'drain'], ['promoting', 'stop-primary'], ['promoting', 'promote'], ['promoting', 'switch'], ['promoting', 'start'],
    ];
    const labels = [
      'Taking a base backup', 'Extracting it into the standby’s volume', 'Starting the container',
      'Switching WAL and making the primary read-only', 'Waiting for the standby to replay up to the switch', 'Stopping the primary for good', 'Promoting the standby',
      'Pointing the database at the standby’s volume', 'Starting the container',
    ];
    for (const [state, phase] of phases) {
      standby.status.mockResolvedValue(status({ status: state, phase, lagBytes: null, replayLsn: null }));
      const view = renderCard();
      const shown = (await view.findByTestId('standby-phase')).textContent ?? '';
      expect(shown.startsWith(state === 'building' ? 'Building the standby: ' : 'Promoting: ')).toBe(true);
      expect(shown).toContain(labels[phases.findIndex(([s, p]) => s === state && p === phase)]!);
      view.unmount();
    }
  });

  it('reports what the panel refuses', async () => {
    standby.create.mockRejectedValue(new Error('Not enough room for a copy of the data directory.'));
    standby.status.mockResolvedValue({ databaseId: 7, standby: null, refusal: null, promoteRefusal: null });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Create standby' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Create standby' })).at(-1)!);
    expect(await screen.findByText('Not enough room for a copy of the data directory.')).toBeTruthy();
  });

  it('reports a promotion, a removal and a finalize the panel refuses', async () => {
    standby.status.mockResolvedValue(status());
    standby.promote.mockRejectedValue(new Error('The primary does not answer. Promote without the handover to switch anyway.'));
    standby.remove.mockRejectedValue(new Error('A promotion of the standby is running; wait until it is done.'));
    standby.finalize.mockRejectedValue(new Error('There is no promoted standby to finalize.'));
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Promote the standby' }));
    await screen.findByText('Promote the standby?');
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote the standby' }).at(-1)!);
    expect(await screen.findByText('The primary does not answer. Promote without the handover to switch anyway.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove standby' }));
    await screen.findByText('Remove the standby?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove standby' }).at(-1)!);
    expect(await screen.findByText('A promotion of the standby is running; wait until it is done.')).toBeTruthy();
    standby.finalize.mockClear();
    standby.status.mockResolvedValue(status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'unplanned' }));
    const next = renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete the previous volume' }));
    await screen.findByText('Delete nd-db-orders-data?');
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete the previous volume' }).at(-1)!);
    expect(await screen.findByText('There is no promoted standby to finalize.')).toBeTruthy();
    next.unmount();
  });

  it('after a promotion a new standby can be created from the same card', async () => {
    standby.status.mockResolvedValue(status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'planned' }));
    standby.create.mockResolvedValue(info({ id: 6, status: 'building', phase: 'backup', baseBackup: '', volumeName: 'nd-db-orders-data-sb6' }));
    renderCard();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Create standby' })).at(-1)!);
    expect(await screen.findByText('Create a standby?')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Create standby' }).at(-1)!);
    await waitFor(() => expect(standby.create).toHaveBeenCalledWith(7));
  });
});
