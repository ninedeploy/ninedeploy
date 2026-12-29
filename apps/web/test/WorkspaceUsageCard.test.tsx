import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { WorkspaceUsageCard } from '../src/routes/workspaces/WorkspaceUsageCard.js';
import { api, authedFetch } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  // Must be './apiMock.js', not './helpers.js' — see the note in apiMock.tsx.
  const { createFakeApiModule } = await import('./apiMock.js');
  return { ...createFakeApiModule(), authedFetch: vi.fn() };
});

const toastSpy = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../src/components/Toast.js', async () => {
  const actual = await vi.importActual<typeof import('../src/components/Toast.js')>('../src/components/Toast.js');
  return { ...actual, useToast: () => toastSpy };
});

/**
 * N17: the usage card on the Workspaces page — what the workspace's services
 * used in a window, the cost for an operator only, and the CSV download.
 */
describe('WorkspaceUsageCard', () => {
  const figures = { cpuCoreHours: 1.5, memoryGbHours: 2, diskGbHours: 0, egressGb: 3, requests: 400, cost: null };
  const row = { serviceId: 5, name: 'api', deploys: 2, ...figures };
  const member = {
    workspaceId: 1,
    name: 'Acme',
    slug: 'acme',
    from: '2026-11-15T00:00:00.000Z',
    to: '2026-12-15T00:00:00.000Z',
    days: 30,
    currency: null,
    historyDays: 30,
    trafficAnalytics: true,
    services: [row],
    totals: figures,
  };
  const operator = { ...member, currency: 'EUR', services: [{ ...row, cost: 9 }], totals: { ...figures, cost: 9 } };
  const render = () => renderWithProviders(<WorkspaceUsageCard workspaceId={1} />).container;
  // The card formats with the browser's locale: the same formatting gives the text to look for.
  const shown = (n: number, digits = 2) => n.toLocaleString(undefined, { maximumFractionDigits: digits });

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mockOf(api.workspaces.usage.get).mockResolvedValue(member);
  });

  it('renders nothing without an answer, and nothing when the read fails', async () => {
    mockOf(api.workspaces.usage.get).mockResolvedValue(null);
    render();
    await waitFor(() => expect(api.workspaces.usage.get).toHaveBeenCalled());
    expect(screen.queryByText('Usage')).not.toBeInTheDocument();
    cleanup();
    mockOf(api.workspaces.usage.get).mockRejectedValue(new Error('offline'));
    render();
    await waitFor(() => expect(api.workspaces.usage.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Usage')).not.toBeInTheDocument();
  });

  it('shows each service with its deploys and figures, and the total; a member reads no cost', async () => {
    render();
    expect(await screen.findByText('Usage')).toBeInTheDocument();
    expect(api.workspaces.usage.get).toHaveBeenCalledWith(1, { days: 30 });
    expect(screen.getByText('api')).toBeInTheDocument();
    expect(screen.getByText('Deploys')).toBeInTheDocument();
    expect(screen.getAllByText(shown(2))).toHaveLength(4);
    expect(screen.getAllByText(shown(1.5))).toHaveLength(2);
    expect(screen.getAllByText(shown(400, 0))).toHaveLength(2);
    expect(screen.getByText('Costs are shown to instance operators only.')).toBeInTheDocument();
    expect(screen.queryByText('Cost')).not.toBeInTheDocument();
    expect(screen.getByText('A service in several workspaces counts in each.')).toBeInTheDocument();
  });

  it('shows the cost to an operator', async () => {
    mockOf(api.workspaces.usage.get).mockResolvedValue(operator);
    render();
    expect(await screen.findByText('Cost')).toBeInTheDocument();
    expect(screen.getAllByText(`${shown(9)} EUR`)).toHaveLength(2);
    expect(screen.queryByText('Costs are shown to instance operators only.')).not.toBeInTheDocument();
  });

  it('reads the window asked for', async () => {
    render();
    await screen.findByText('Usage');
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '7' } });
    await waitFor(() => expect(api.workspaces.usage.get).toHaveBeenCalledWith(1, { days: 7 }));
  });

  it('says what the window leaves out', async () => {
    mockOf(api.workspaces.usage.get).mockResolvedValue({ ...member, historyDays: 1, trafficAnalytics: false });
    render();
    expect(await screen.findByText('CPU and memory are kept for 1 days, so the rest of this window does not count them.')).toBeInTheDocument();
    expect(screen.getByText('Traffic analytics is off: bandwidth and requests are not counted.')).toBeInTheDocument();
  });

  it('says so when the workspace holds no service', async () => {
    mockOf(api.workspaces.usage.get).mockResolvedValue({ ...member, services: [] });
    render();
    expect(await screen.findByText('No service is in this workspace yet.')).toBeInTheDocument();
    expect(screen.queryByText('Total')).not.toBeInTheDocument();
  });

  it('downloads the CSV with the session, under the window asked for', async () => {
    const createObjectURL = vi.fn(() => 'blob:usage');
    const revokeObjectURL = vi.fn();
    window.URL.createObjectURL = createObjectURL;
    window.URL.revokeObjectURL = revokeObjectURL;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    mockOf(authedFetch).mockResolvedValue({ ok: true, text: async () => '\uFEFFservice_id,service_name\r\n5,api\r\n' } as Response);
    render();
    fireEvent.change(await screen.findByLabelText('Window'), { target: { value: '90' } });
    fireEvent.click(screen.getByText('Export CSV'));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    expect(authedFetch).toHaveBeenCalledWith('/v1/workspaces/1/usage/download?days=90');
    expect((click.mock.instances[0] as HTMLAnchorElement | undefined)?.download).toBe('workspace-acme-usage-90d.csv');
    expect(toastSpy.toast).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('reports an export that failed', async () => {
    mockOf(authedFetch).mockResolvedValue({ ok: false } as Response);
    render();
    fireEvent.click(await screen.findByText('Export CSV'));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Export failed', 'error', expect.anything()));
  });
});
