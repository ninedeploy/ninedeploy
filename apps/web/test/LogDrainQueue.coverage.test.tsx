import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { LogDrainHealth, LogDrainQueue } from '../src/components/LogDrainQueue.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());

beforeEach(() => {
  mockOf(api.logDrains.queue).mockReset().mockResolvedValue({ pendingBatches: 2, pendingEntries: 10, payloadBytes: 4000, blockedBatches: 0, pausedSources: 0, oldestAt: null });
  mockOf(api.logDrains.retryQueue).mockReset();
  mockOf(api.logDrains.discardQueue).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('LogDrainQueue failures', () => {
  it('reports a retry that could not be scheduled', async () => {
    mockOf(api.logDrains.retryQueue).mockRejectedValue(new Error('busy'));
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry delivery' }));
    await waitFor(() => expect(api.logDrains.retryQueue).toHaveBeenCalledWith(4));
    expect(await screen.findByText('Could not schedule delivery retry')).toBeInTheDocument();
  });

  it('reports a discard that failed after confirmation', async () => {
    mockOf(api.logDrains.discardQueue).mockRejectedValue(new Error('locked'));
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard queue' }));
    expect(await screen.findByText('10 lines were not sent yet. They are deleted and cannot be recovered.')).toBeInTheDocument();
    expect(api.logDrains.discardQueue).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Discard queue' }).at(-1)!);
    await waitFor(() => expect(api.logDrains.discardQueue).toHaveBeenCalledWith(4));
    expect(await screen.findByText('Could not discard queued logs')).toBeInTheDocument();
    expect(screen.getByText(/10 queued lines/)).toBeInTheDocument();
  });

  it('says when the queue cannot be read', async () => {
    mockOf(api.logDrains.queue).mockRejectedValue(new Error('gone'));
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    expect(await screen.findByText('Delivery queue unavailable')).toBeInTheDocument();
  });
});

describe('LogDrainQueue delivery health (N15)', () => {
  const failing = (over: Record<string, unknown> = {}) => ({
    pendingBatches: 3, pendingEntries: 120, payloadBytes: 9000, blockedBatches: 0, pausedSources: 0, oldestAt: null,
    failingBatches: 3, lastError: 'http_401', nextRetryAt: new Date(Date.now() + 90_000).toISOString(), paused: [], ...over,
  });

  it('says the delivery is failing, with the status the destination answered and when it is next tried', async () => {
    mockOf(api.logDrains.queue).mockResolvedValue(failing() as never);
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    expect(await screen.findByText(/Delivery is failing: the destination answered HTTP 401\. 3 batches are kept and retried\./)).toBeInTheDocument();
    expect(screen.getByText(/The next delivery attempt is at \d/)).toBeInTheDocument();
    // The aggregate line the card had before is still there.
    expect(screen.getByText(/120 queued lines/)).toBeInTheDocument();
  });

  it('names each failure the shipper writes, and a time already past as due now', async () => {
    const cases: Array<[string, RegExp]> = [
      ['transport_error', /Delivery is failing: the connection to the destination failed\. 3 batches are kept and retried\./],
      ['delivery_unavailable', /Delivery is failing: the destination could not be reached\. 3 batches are kept and retried\./],
      ['key_or_payload_unavailable', /Delivery is failing: a queued batch can no longer be decrypted\. 3 batches are kept and retried\./],
      ['something_new', /Delivery is failing: something_new\. 3 batches are kept and retried\./],
    ];
    for (const [lastError, expected] of cases) {
      mockOf(api.logDrains.queue).mockResolvedValue(failing({ lastError }) as never);
      const view = renderWithProviders(<LogDrainQueue id={4} enabled />);
      expect(await screen.findByText(expected)).toBeInTheDocument();
      view.unmount();
    }
    mockOf(api.logDrains.queue).mockResolvedValue(failing({ nextRetryAt: new Date(Date.now() - 5_000).toISOString() }) as never);
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    expect(await screen.findByText(/The next delivery attempt is due now\./)).toBeInTheDocument();
  });

  it('lists each paused source with its reason — by name, or by id when the service is gone', async () => {
    mockOf(api.logDrains.queue).mockResolvedValue(failing({
      failingBatches: 0, lastError: null, pausedSources: 2,
      paused: [
        { serviceId: 9, serviceName: 'web', runtimeKey: 'web-12', reason: 'queue_full' },
        { serviceId: 10, serviceName: null, runtimeKey: 'node:4:api-3', reason: 'line_too_large' },
      ],
    }) as never);
    renderWithProviders(<LogDrainQueue id={4} enabled />);
    expect(await screen.findByText('Capture for web (web-12) is paused: the queue is full.')).toBeInTheDocument();
    expect(screen.getByText('Capture for #10 (node:4:api-3) is paused: a log line exceeds the batch limit.')).toBeInTheDocument();
    expect(screen.getByText(/Capture paused for 2 sources/)).toBeInTheDocument();
    // A paused capture with nothing failing says nothing about delivery.
    expect(screen.queryByText(/Delivery is failing/)).not.toBeInTheDocument();
    expect(screen.queryByText(/next delivery attempt/)).not.toBeInTheDocument();
  });

  it('the card’s badge says failing before paused before queued, and nothing when all is well', async () => {
    mockOf(api.logDrains.queue).mockResolvedValue(failing() as never);
    const first = renderWithProviders(<LogDrainHealth id={4} />);
    expect(await screen.findByText('Delivery failing')).toBeInTheDocument();
    expect(screen.queryByText('Capture paused')).not.toBeInTheDocument();
    first.unmount();

    mockOf(api.logDrains.queue).mockResolvedValue(failing({ failingBatches: 0, pausedSources: 1, paused: [{ serviceId: 9, serviceName: 'web', runtimeKey: 'web-12', reason: 'line_too_large' }] }) as never);
    const second = renderWithProviders(<LogDrainHealth id={4} />);
    expect(await screen.findByText('Capture paused')).toBeInTheDocument();
    second.unmount();

    mockOf(api.logDrains.queue).mockResolvedValue(failing({ failingBatches: 0, pendingBatches: 2 }) as never);
    const third = renderWithProviders(<LogDrainHealth id={4} />);
    expect(await screen.findByText('120 queued lines')).toBeInTheDocument();
    third.unmount();

    mockOf(api.logDrains.queue).mockResolvedValue(failing({ failingBatches: 0, pendingBatches: 0, pendingEntries: 0 }) as never);
    const quiet = renderWithProviders(<LogDrainHealth id={4} />);
    await waitFor(() => expect(api.logDrains.queue).toHaveBeenCalled());
    await waitFor(() => expect(quiet.container.textContent).toBe(''));
  });
});
