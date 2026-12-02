import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    databases: {
      standby: { status: vi.fn(), create: vi.fn(), remove: vi.fn(), promote: vi.fn(), finalize: vi.fn(), rewind: vi.fn(), setAutoFailover: vi.fn() },
    },
  },
}));
vi.mock('../src/lib/api.js', () => apiMock);

import { ToastProvider } from '../src/components/Toast.js';
import { StandbyCard } from '../src/routes/database/StandbyCard.js';

/** N12: Database → Backups → Standby replica, by hand and with the automatic failover. */
const standby = apiMock.api.databases.standby;
const db = { id: 7, name: 'orders', engine: 'postgres' };
const info = (over: Record<string, unknown> = {}) => ({
  id: 4, databaseId: 7, status: 'ready', phase: null, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb4',
  baseBackup: 'nd-20261128T110000000Z', previousVolume: null, replayLsn: '0/4000000', lagBytes: 4096, measuredAt: '2026-11-28T11:00:10.000Z', streaming: true,
  handover: null, autoFailover: false, goneAfterSeconds: 120, silentAfterSeconds: 600, pauseAfter: 3, failoverReason: null, error: null, createdAt: '2026-11-28T11:00:00.000Z', readyAt: '2026-11-28T11:00:08.000Z', promotedAt: null, finalizedAt: null,
  ...over,
});
const status = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({ databaseId: 7, standby: over === null ? null : info(over), refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null, ...rest });
/** A promotion that left the volume the database ran on before, kept. */
const keptStatus = (rest: Record<string, unknown> = {}) =>
  status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'planned', promotedAt: '2026-11-28T11:05:00.000Z', lagBytes: null }, { previous: { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:05:00.000Z', automatic: false }, ...rest });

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
  it('renders nothing for another engine, and asks a database on a node for its status as well', async () => {
    const { container } = renderCard({ id: 7, name: 'shop', engine: 'mysql' });
    expect(container.textContent).toBe('');
    expect(standby.status).not.toHaveBeenCalled();
    renderCard({ id: 7, name: 'orders', engine: 'postgres', serverId: 3 });
    await waitFor(() => expect(standby.status).toHaveBeenCalledTimes(1));
  });

  it('says why a node cannot have one: its agent is too old', async () => {
    standby.status.mockResolvedValue({ databaseId: 7, standby: null, refusal: { code: 'node_agent_outdated', message: 'The agent on node edge-1 (version 0.20.4) cannot build a standby replica of a database. Update it.' }, promoteRefusal: null, failover: null, previous: null });
    renderCard({ id: 7, name: 'orders', engine: 'postgres', serverId: 3 });
    await waitFor(() => expect(screen.getByText(/cannot build a standby replica of a database/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Create standby' })).toBeNull();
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
    expect(screen.getByTestId('standby-receiving').textContent).toBe('Streaming from the primary.');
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

  it('a standby on the archive alone says so, and why when its node’s agent is too old to stream', async () => {
    standby.status.mockResolvedValue(status({ streaming: false }, { streamingRefusal: { code: 'standby_agent_streams', message: 'The node’s agent is too old to stream a standby from its primary.' } }));
    renderCard({ id: 7, name: 'orders', engine: 'postgres', serverId: 3 });
    expect((await screen.findByTestId('standby-receiving')).textContent).toBe('Replaying the WAL archive, about a minute behind.');
    expect(screen.getByTestId('standby-streaming-refusal').textContent).toBe('The node’s agent is too old to stream a standby from its primary.');
  });

  it('a standby that fell back to the archive for now, on a host that can stream, is said to receive from the archive and nothing more', async () => {
    standby.status.mockResolvedValue(status({ streaming: false }));
    renderCard();
    await screen.findByTestId('standby-ready');
    expect(screen.getByTestId('standby-receiving').textContent).toBe('Replaying the WAL archive, about a minute behind.');
    expect(screen.queryByTestId('standby-streaming-refusal')).toBeNull();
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

  it('a promoted standby names the volume kept from before, and its finalize goes with the name typed', async () => {
    standby.status.mockResolvedValue(
      status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'planned', promotedAt: '2026-11-28T11:05:00.000Z', lagBytes: null }, { previous: { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:05:00.000Z', automatic: false } }),
    );
    standby.finalize.mockResolvedValue({ ok: true });
    renderCard();
    const block = await screen.findByTestId('standby-promoted');
    // The time is shown in the browser's zone: only its date is asserted (a runner may be in any zone).
    expect(block.textContent).toMatch(/^Promoted on 28 Nov 2026, \d\d:\d\d \(with the handover\)\. The database runs on nd-db-orders-data-sb4\.$/);
    const kept = await screen.findByTestId('standby-previous');
    expect(kept.textContent).toMatch(/^The volume the database ran on before its last promotion, nd-db-orders-data, is kept until you delete it or bring it back as the standby\. It must never be started again as this database/);
    fireEvent.click(screen.getByRole('button', { name: 'Delete the previous volume' }));
    expect(await screen.findByText('Delete nd-db-orders-data?')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete the previous volume' }).at(-1)!);
    await waitFor(() => expect(standby.finalize).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Previous volume deleted.')).toBeTruthy();
  });

  it('the volume kept from before can be brought back as the standby: the name is typed, and the build is followed', async () => {
    standby.status.mockResolvedValue(keptStatus());
    standby.rewind.mockResolvedValue(info({ id: 5, status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '', lagBytes: null, replayLsn: null }));
    renderCard();
    const block = await screen.findByTestId('standby-previous');
    expect(block.textContent).toContain('Brought back, it is rewound to the database as it is now, with no copy of the data directory to make; what only it had is lost.');
    expect(screen.queryByTestId('standby-rewind-refusal')).toBeNull();
    fireEvent.click(screen.getByTestId('standby-rewind'));
    expect(await screen.findByText('Bring nd-db-orders-data back as the standby?')).toBeTruthy();
    // The question says what it costs: the name is typed.
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bring back as the standby' }).at(-1)!);
    await waitFor(() => expect(standby.rewind).toHaveBeenCalledWith(7));
    expect(await screen.findByText('The previous volume is being brought back as the standby.')).toBeTruthy();
    expect(standby.finalize).not.toHaveBeenCalled();
  });

  it('says why the volume kept from before cannot be brought back, and offers it neither', async () => {
    standby.status.mockResolvedValue(
      status({ id: 6, status: 'ready', volumeName: 'nd-db-orders-data-sb6' }, { previous: { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:05:00.000Z', automatic: true }, rewindRefusal: { code: 'standby_exists', message: 'This database already has a standby.' } }),
    );
    renderCard();
    expect((await screen.findByTestId('standby-rewind-refusal')).textContent).toBe('This database already has a standby.');
    expect((await screen.findByTestId('standby-rewind')).hasAttribute('disabled')).toBe(true);
    // Deleting it stays open.
    expect(screen.getByRole('button', { name: 'Delete the previous volume' }).hasAttribute('disabled')).toBe(false);
  });

  it('reports a rewind the panel refuses', async () => {
    standby.status.mockResolvedValue(keptStatus());
    standby.rewind.mockRejectedValue(new Error('A standby of this database is being created.'));
    renderCard();
    fireEvent.click(await screen.findByTestId('standby-rewind'));
    await screen.findByText('Bring nd-db-orders-data back as the standby?');
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bring back as the standby' }).at(-1)!);
    expect(await screen.findByText('A standby of this database is being created.')).toBeTruthy();
  });

  it('after an armed standby took over, the standby built again is followed, and the old volume is named beside it and can be deleted', async () => {
    standby.status.mockResolvedValue(
      status({ id: 6, status: 'building', phase: 'prepare', baseBackup: 'nd-20261128T110000000Z', volumeName: 'nd-db-orders-data-sb6' }, { previous: { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:07:10.000Z', automatic: true } }),
    );
    standby.finalize.mockResolvedValue({ ok: true });
    renderCard();
    expect((await screen.findByTestId('standby-phase')).textContent).toBe('Building the standby: Extracting it into the standby’s volume…');
    // Not the promoted row's: the newest standby is the one built again, and the kept volume is named beside it.
    expect(screen.queryByTestId('standby-promoted')).toBeNull();
    expect((await screen.findByTestId('standby-previous')).textContent).toContain('before its last promotion, nd-db-orders-data, is kept');
    fireEvent.click(screen.getByRole('button', { name: 'Delete the previous volume' }));
    await screen.findByText('Delete nd-db-orders-data?');
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete the previous volume' }).at(-1)!);
    await waitFor(() => expect(standby.finalize).toHaveBeenCalledWith(7));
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
      ['building', 'rewind'], ['building', 'backup'], ['building', 'prepare'], ['building', 'start'],
      ['promoting', 'catchup'], ['promoting', 'drain'], ['promoting', 'stop-primary'], ['promoting', 'promote'], ['promoting', 'switch'], ['promoting', 'start'],
    ];
    const labels = [
      'Rewinding the previous volume to the database', 'Taking a base backup', 'Extracting it into the standby’s volume', 'Starting the container',
      'Switching WAL and making the primary read-only', 'Waiting for the standby to catch up with the archive', 'Stopping the primary for good', 'Promoting the standby',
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
    standby.status.mockResolvedValue(
      status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'unplanned' }, { previous: { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: null, automatic: false } }),
    );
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

describe('StandbyCard: the automatic failover', () => {
  it('is armed only after the database’s name is typed, and what arming means is said first', async () => {
    standby.setAutoFailover.mockResolvedValue(info({ autoFailover: true }));
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Arm automatic failover' }));
    expect(await screen.findByText('Arm the automatic failover?')).toBeTruthy();
    expect(screen.getByText(/hands the database to the standby\. What the primary had not passed on is then missing \(its last moment with streaming; up to a minute with the archive alone\)/)).toBeTruthy();
    expect((screen.getAllByRole('button', { name: 'Arm automatic failover' }).at(-1) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Arm automatic failover' }).at(-1)!);
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, true));
    expect(await screen.findByText('Automatic failover armed.')).toBeTruthy();
  });

  it('an armed standby says so, and is disarmed at once; disarming asks for nothing', async () => {
    standby.status.mockResolvedValue(status({ autoFailover: true }));
    standby.setAutoFailover.mockResolvedValue(info({ autoFailover: false }));
    renderCard();
    expect(await screen.findByTestId('standby-armed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Disarm automatic failover' }));
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, false));
    expect(await screen.findByText('Automatic failover disarmed. The standby is promoted by hand only.')).toBeTruthy();
    expect(screen.queryByText('Disarm automatic failover?')).toBeNull();
  });

  it('synchronous replication is turned on at once, asking for nothing', async () => {
    standby.setAutoFailover.mockResolvedValue(info({ synchronous: true }));
    renderCard();
    expect(screen.queryByTestId('standby-synchronous')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn synchronous replication on' }));
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, { synchronous: true }));
    expect(await screen.findByText('Synchronous replication is on.')).toBeTruthy();
    expect(screen.queryByText('Turn synchronous replication on?')).toBeNull();
  });

  it('on, synchronous replication is turned off at once', async () => {
    standby.status.mockResolvedValue(status({ synchronous: true }));
    standby.setAutoFailover.mockResolvedValue(info({ synchronous: false }));
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn synchronous replication off' }));
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, { synchronous: false }));
    expect(await screen.findByText('Synchronous replication is off.')).toBeTruthy();
  });

  it('on, the card says that the database’s writes wait for the standby while it streams, and that the database writes alone while it does not', async () => {
    standby.status.mockResolvedValue(status({ synchronous: true }));
    renderCard();
    expect((await screen.findByTestId('standby-synchronous')).textContent).toBe('Synchronous replication: the database’s writes wait for the standby.');
    standby.status.mockResolvedValue(status({ synchronous: true, streaming: false }));
    renderCard();
    await waitFor(() =>
      expect(screen.getAllByTestId('standby-synchronous').at(-1)?.textContent).toBe('Synchronous replication is on, and the standby does not stream: the database writes alone until it does.'),
    );
  });

  it('a change of synchronous replication the panel refuses is said', async () => {
    standby.setAutoFailover.mockRejectedValue(new Error('The database does not answer, so its writes cannot be made to wait for the standby now. Start it first.'));
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn synchronous replication on' }));
    expect(await screen.findByText('The database does not answer, so its writes cannot be made to wait for the standby now. Start it first.')).toBeTruthy();
  });

  it('while the primary does not answer, the card says what the panel saw and when the standby is promoted', async () => {
    standby.status.mockResolvedValue(
      status({ autoFailover: true }, { failover: { since: '2026-11-28T11:05:00.000Z', at: '2026-11-28T11:07:00.000Z', reason: 'its container is restarting' } }),
    );
    renderCard();
    const waiting = await screen.findByTestId('standby-failover');
    // Clock times are shown in the browser's zone: only their shape is asserted.
    expect(waiting.textContent).toMatch(/^The primary has not answered since 28 Nov 2026, \d\d:\d\d: its container is restarting\. The standby is promoted at 28 Nov 2026, \d\d:\d\d unless the primary comes back\.$/);
    expect(screen.queryByTestId('standby-armed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Disarm automatic failover' })).toBeTruthy();
  });

  it('a promotion by the automatic failover says what it saw, and that nothing takes over now', async () => {
    standby.status.mockResolvedValue(
      status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'unplanned', lagBytes: null, promotedAt: '2026-11-28T11:07:10.000Z', failoverReason: 'The primary did not answer: its container is restarting.' }),
    );
    renderCard();
    const block = await screen.findByTestId('standby-promoted');
    expect(block.textContent).toMatch(/^Promoted on 28 Nov 2026, \d\d:\d\d by the automatic failover, without the handover: The primary did not answer: its container is restarting\./);
    expect(block.textContent).toContain('The database runs on nd-db-orders-data-sb4, and has no standby now: nothing takes over if it fails again.');
    expect((await screen.findAllByRole('button', { name: 'Create standby' })).at(-1)).toBeTruthy();
  });

  it('reports an arming the panel refuses', async () => {
    standby.setAutoFailover.mockRejectedValue(new Error('A promotion of the standby is running; wait until it is done.'));
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Arm automatic failover' }));
    await screen.findByText('Arm the automatic failover?');
    fireEvent.change(screen.getByPlaceholderText('orders'), { target: { value: 'orders' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Arm automatic failover' }).at(-1)!);
    expect(await screen.findByText('A promotion of the standby is running; wait until it is done.')).toBeTruthy();
  });

  it('shows the waits, and changes them through the form: minutes and a count, as seconds and the count to the panel', async () => {
    standby.status.mockResolvedValue(status({ autoFailover: true }));
    standby.setAutoFailover.mockResolvedValue(info({ autoFailover: true, goneAfterSeconds: 60, silentAfterSeconds: 600, pauseAfter: 2 }));
    renderCard();
    const waits = await screen.findByTestId('standby-waits');
    expect(waits.textContent).toBe('Waits: a primary gone for 2 min, or silent for 10 min; paused after 3 automatic failovers a day.');
    fireEvent.click(screen.getByRole('button', { name: 'Change the waits' }));
    await screen.findByTestId('standby-waits-form');
    expect(screen.queryByTestId('standby-waits')).toBeNull();
    // The form starts from what the standby has.
    expect((screen.getByLabelText('A primary that is gone, after (minutes)') as HTMLInputElement).value).toBe('2');
    expect((screen.getByLabelText('A primary that is only silent, after (minutes)') as HTMLInputElement).value).toBe('10');
    expect((screen.getByLabelText('Paused after (automatic failovers a day)') as HTMLInputElement).value).toBe('3');
    fireEvent.change(screen.getByLabelText('A primary that is gone, after (minutes)'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Paused after (automatic failovers a day)'), { target: { value: '2' } });
    // What the panel will answer is on the page when it refetches.
    standby.status.mockResolvedValue(status({ autoFailover: true, goneAfterSeconds: 60, silentAfterSeconds: 600, pauseAfter: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Save the waits' }));
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, { goneAfterSeconds: 60, silentAfterSeconds: 600, pauseAfter: 2 }));
    expect(await screen.findByText('The waits are saved.')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('standby-waits').textContent).toBe('Waits: a primary gone for 1 min, or silent for 10 min; paused after 2 automatic failovers a day.'));
    expect(screen.queryByTestId('standby-waits-form')).toBeNull();
  });

  it('a change of the waits that is cancelled asks nothing, and one the panel refuses is said', async () => {
    standby.status.mockResolvedValue(status());
    standby.setAutoFailover.mockRejectedValue(new Error('The wait for a primary that only does not answer must not be shorter than the wait for a gone one.'));
    renderCard();
    await screen.findByTestId('standby-waits');
    fireEvent.click(screen.getByRole('button', { name: 'Change the waits' }));
    await screen.findByTestId('standby-waits-form');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('standby-waits')).toBeTruthy();
    expect(standby.setAutoFailover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Change the waits' }));
    fireEvent.change(screen.getByLabelText('A primary that is gone, after (minutes)'), { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('A primary that is only silent, after (minutes)'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the waits' }));
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, { goneAfterSeconds: 5400, silentAfterSeconds: 1800, pauseAfter: 3 }));
    expect(await screen.findByText('The wait for a primary that only does not answer must not be shorter than the wait for a gone one.')).toBeTruthy();
  });
});

describe('StandbyCard: a standby of a Redis or Valkey database', () => {
  const cacheDb = { id: 7, name: 'cache', engine: 'redis' };
  const replica = (over: Record<string, unknown> = {}) => info({ containerName: 'nd-db-cache-standby', volumeName: 'nd-db-cache-data-sb4', baseBackup: '', replayLsn: '3000', ...over });
  const of = (over: Record<string, unknown> | null, rest: Record<string, unknown> = {}) => ({ engine: 'redis', databaseId: 7, standby: over === null ? null : replica(over), refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, rewindRefusal: null, ...rest });

  it('is offered, created after a confirmation that says a replica is started, and followed in its own phases', async () => {
    standby.status.mockResolvedValue(of(null));
    standby.create.mockResolvedValue(replica({ status: 'building', phase: 'start' }));
    renderCard(cacheDb);
    expect(await screen.findByText(/A replica of this database beside it, where it runs/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Create standby' }));
    expect(await screen.findByText('Create a standby?')).toBeTruthy();
    expect(screen.getByText('A second server is started as the database’s replica, on a volume of its own, and receives the data from the database as it is written. Nothing is copied from the volume.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Create standby' }).at(-1)!);
    await waitFor(() => expect(standby.create).toHaveBeenCalledWith(7));
    const phases: Array<[string, string]> = [['building', 'rewind'], ['building', 'start'], ['promoting', 'pause'], ['promoting', 'catchup'], ['promoting', 'persist'], ['promoting', 'stop-primary'], ['promoting', 'promote'], ['promoting', 'switch']];
    const labels = ['Starting the previous volume as the replica again', 'Starting the replica', 'Holding the primary’s writes', 'Waiting for the standby to receive the last of the writes', 'Saving the dataset on the standby’s volume', 'Stopping the primary for good', 'Promoting the standby', 'Pointing the database at the standby’s volume'];
    for (const [state, phase] of phases) {
      standby.status.mockResolvedValue(of({ status: state, phase, lagBytes: null, replayLsn: null }));
      const view = renderCard(cacheDb);
      const shown = (await view.findByTestId('standby-phase')).textContent ?? '';
      expect(shown.startsWith(state === 'building' ? 'Building the standby: ' : 'Promoting: ')).toBe(true);
      expect(shown).toContain(labels[phases.findIndex(([s, p]) => s === state && p === phase)]!);
      view.unmount();
    }
    // Valkey is the same standby.
    standby.status.mockResolvedValue(of(null, { engine: 'valkey' }));
    renderCard({ id: 7, name: 'cache', engine: 'valkey' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create standby' })).toBeTruthy());
  });

  it('a ready one receives from the primary, is promoted by hand, and is armed as a PostgreSQL standby is: the question says what it costs a replica', async () => {
    standby.status.mockResolvedValue(of({}));
    standby.promote.mockResolvedValue(replica({ status: 'promoting', phase: 'pause', handover: 'planned' }));
    const view = renderCard(cacheDb);
    await screen.findByTestId('standby-ready');
    expect(screen.getByTestId('standby-receiving').textContent).toBe('Receiving from the primary.');
    expect(screen.getByTestId('standby-waits').textContent).toBe('Waits: a primary gone for 2 min, or silent for 10 min; paused after 3 automatic failovers a day.');
    expect(screen.getByRole('button', { name: 'Change the waits' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Promote the standby' }));
    expect(await screen.findByText('Promote the standby?')).toBeTruthy();
    expect(screen.getByText(/The database’s writes are held until the standby has the last of them, and the standby becomes the database\. Nothing the database acknowledged is lost\. The database stops/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('cache'), { target: { value: 'cache' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote the standby' }).at(-1)!);
    await waitFor(() => expect(standby.promote).toHaveBeenCalledWith(7, {}));
    // Arming asks for the database's name, and says first what it costs when the standby is a replica: no archive, the link instead.
    standby.setAutoFailover.mockResolvedValue(replica({ autoFailover: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Arm automatic failover' }));
    expect(await screen.findByText('Arm the automatic failover?')).toBeTruthy();
    expect(screen.getByText(/hands the database to the replica, where it stands\. What the database had not passed on is then missing \(its last moment with the link up/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('cache'), { target: { value: 'cache' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Arm automatic failover' }).at(-1)!);
    await waitFor(() => expect(standby.setAutoFailover).toHaveBeenCalledWith(7, true));
    expect(await screen.findByText('Automatic failover armed.')).toBeTruthy();
    // Its link down: said, and no archive behind it.
    view.unmount();
    standby.status.mockResolvedValue(of({ streaming: false }));
    renderCard(cacheDb);
    expect((await screen.findByTestId('standby-receiving')).textContent).toBe('Its link to the primary is down; it connects again by itself.');
  });

  it('without the handover the cost is in this engine’s words; the removal asks without the archive', async () => {
    standby.promote.mockResolvedValue(replica({ status: 'promoting', phase: 'promote', handover: 'unplanned' }));
    standby.remove.mockResolvedValue({ ok: true });
    standby.status.mockResolvedValue(of({}, { promoteRefusal: { code: 'standby_primary_down', message: 'The primary does not answer.' } }));
    renderCard(cacheDb);
    fireEvent.click(await screen.findByRole('button', { name: 'Promote without the handover' }));
    expect(await screen.findByText('Promote without the handover?')).toBeTruthy();
    expect(screen.getByText(/The primary does not answer, so its writes cannot be held: what it had not passed on will be missing, and its volume keeps it\. The database stops/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('cache'), { target: { value: 'cache' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote without the handover' }).at(-1)!);
    await waitFor(() => expect(standby.promote).toHaveBeenCalledWith(7, { handover: 'unplanned' }));
    // Removed: nothing of a base backup.
    standby.status.mockResolvedValue(of({}));
    renderCard(cacheDb);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove standby' }));
    expect(await screen.findByText('Remove the standby?')).toBeTruthy();
    expect(screen.getByText('Its container and its volume are deleted.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove standby' }).at(-1)!);
    await waitFor(() => expect(standby.remove).toHaveBeenCalledWith(7));
  });

  it('the volume kept from before is brought back as the replica', async () => {
    standby.status.mockResolvedValue(of({ status: 'promoted', previousVolume: 'nd-db-cache-data', handover: 'planned', promotedAt: '2026-11-28T11:05:00.000Z', lagBytes: null }, { previous: { standbyId: 4, volumeName: 'nd-db-cache-data', promotedAt: '2026-11-28T11:05:00.000Z', automatic: false } }));
    standby.rewind.mockResolvedValue(replica({ id: 5, status: 'building', phase: 'rewind', volumeName: 'nd-db-cache-data', lagBytes: null, replayLsn: null }));
    renderCard(cacheDb);
    const block = await screen.findByTestId('standby-previous');
    expect(block.textContent).toContain('Brought back, it is made the database’s replica again, with no copy of the data directory to make; what only it had is lost.');
    expect(block.textContent).toContain('it holds the changes the standby had not received.');
    fireEvent.click(screen.getByTestId('standby-rewind'));
    expect(await screen.findByText('Bring nd-db-cache-data back as the standby?')).toBeTruthy();
    expect(screen.getByText(/The volume is started as the database’s replica again; no copy of the data directory is made\. What it holds that the database never saw is lost\. From then on it is the standby’s volume: removing the standby deletes it\./)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('cache'), { target: { value: 'cache' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bring back as the standby' }).at(-1)!);
    await waitFor(() => expect(standby.rewind).toHaveBeenCalledWith(7));
  });

  it('asks a node for the status of its Redis database, and says why its agent cannot build one there', async () => {
    standby.status.mockResolvedValue(of(null, { refusal: { code: 'standby_agent_replica', message: "The node's agent is too old to build a standby of a Redis or Valkey database; it needs 0.21.1 or newer." } }));
    renderCard({ ...cacheDb, serverId: 3 });
    expect(standby.status).toHaveBeenCalledWith(7);
    expect((await screen.findByTestId('standby-refusal')).textContent).toBe("The node's agent is too old to build a standby of a Redis or Valkey database; it needs 0.21.1 or newer.");
    expect(screen.queryByRole('button', { name: 'Create standby' })).toBeNull();
  });
});
