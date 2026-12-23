/** The local host card while a node is selected. */
import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
const host = (cpuCores: number) => ({ cpuCores, load1: 1, memUsedBytes: 1e9, memTotalBytes: 4e9, diskUsedBytes: 1e9, diskTotalBytes: 9e9 });
const c = (refId: number) => ({ kind: 'service', refId, refName: `s${refId}`, name: `nd-s${refId}`, engine: null, cpuPct: 1, memMb: 10, memLimitMb: 0 });
const api = vi.hoisted(() => ({ api: { stats: {}, alerts: {}, services: {}, servers: {}, limits: {}, usage: {} } as Record<string, Record<string, unknown>> }));
vi.mock('../src/lib/api.js', () => api);
vi.mock('../src/lib/uptimeApi.js', async (orig) => ({ ...(await orig<object>()), uptimeApi: (await import('./apiMock.js')).createUptimeApiMock() }));
vi.mock('../src/lib/auth.js', () => ({ AuthProvider: ({ children }: { children?: React.ReactNode }) => children, useAuth: () => ({ user: { id: 1, isOperator: true } }) }));
import { Monitoring } from '../src/routes/Monitoring.js';
import { renderWithProviders } from './helpers.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

// Contract: Monitoring.tsx:67-70 (r467) "the local query above stays the source for the panel host".
it('the Local Host card keeps the panel host figures while a node is selected', async () => {
  Object.assign(api.api.stats!, { snapshot: async () => ({ host: host(8), containers: [c(1), c(2)] }), metrics: async () => ({ points: [] }), observability: { get: async () => ({ settings: { retentionDays: 1, prometheusEnabled: false, otlpEndpoint: '', logQueueMaxMb: 16, hasOtlpAuthorization: false }, exportStatus: { lastAttemptAt: null, lastSuccessAt: null, result: null } }) } });
  Object.assign(api.api.alerts!, { list: async () => [] });
  Object.assign(api.api.services!, { list: async () => [] });
  Object.assign(api.api.servers!, { list: async () => [{ id: 10, name: 'vps-eu-1', host: '192.0.2.1', port: 4600, status: 'online', lastSeenAt: '2026-12-22T00:00:00Z' }], stats: async () => ({ host: host(2), disk: { usedBytes: 1, totalBytes: 2 }, containers: [c(3)] }) });
  Object.assign(api.api.usage!, { report: async () => ({ from: '', to: '', days: 30, currency: 'USD', historyDays: 30, trafficAnalytics: true, services: [], projects: [], workspaces: [], servers: [], totals: { cpuCoreHours: 0, memoryGbHours: 0, egressGb: 0, requests: 0, cost: null } }) });
  renderWithProviders(<Monitoring />);
  const card = () => screen.getByRole('button', { name: /Local Host \(Primary\)/ }).textContent ?? '';
  await screen.findByRole('button', { name: /Local Host \(Primary\)/ }, { timeout: 8000 });
  expect(/8 cores/.test(card()) && /2 workloads/.test(card()), JSON.stringify(card())).toBe(true);
  fireEvent.click(screen.getByText('vps-eu-1'));
  await waitFor(() => { if (!document.body.textContent?.includes('2 cores')) throw new Error('node figures not shown'); });
  expect({ cores: card().match(/\d+ cores/)?.[0], workloads: card().match(/\d+ workloads/)?.[0] }).toEqual({ cores: '8 cores', workloads: '2 workloads' });
});
