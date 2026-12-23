/** What the database page is told after its version is named. */
import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
const view = (over = {}) => ({ databaseId: 7, version: null, namedAt: null, canSet: true, why: null, creationImage: 'mysql:8.0', defaultImage: 'mysql:9.7', defaultTag: '9.7', containerImage: null, ambiguous: true, choices: ['8.0', '8.4'], ...over });
const m = vi.hoisted(() => ({ api: { databases: { version: {} as Record<string, unknown> } } }));
vi.mock('../src/lib/api.js', () => m);
import { ToastProvider } from '../src/components/Toast.js';
import { VersionCard } from '../src/routes/database/VersionCard.js';
import { createQueryClient, renderWithProviders } from './web-utils.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });
// Contract: VersionCard refresh() refreshes the database row; the page holds it under
// ['database-detail', id] (DatabaseDetail.tsx:137; Monitoring.tsx r342).
it('naming a version marks the open database page stale', async () => {
  Object.assign(m.api.databases.version, { get: async () => view(), set: async () => view({ version: '8.0', namedAt: '2026-12-22T00:00:00Z' }) });
  const queryClient = createQueryClient();
  queryClient.setQueryData(['database-detail', 7], { id: 7, version: null });
  renderWithProviders(<VersionCard db={{ id: 7, name: 'shop', engine: 'mysql', version: null, status: 'stopped' } as never} />, { queryClient, wrapper: (c) => <ToastProvider>{c}</ToastProvider> });
  fireEvent.click(await screen.findByRole('button', { name: 'Set version' }));
  await screen.findByText('Set the version to MySQL 8.0?');
  fireEvent.click(screen.getAllByRole('button', { name: 'Set version' }).at(-1)!);
  await waitFor(() => { if (!screen.queryByText(/Version set to 8.0/)) throw new Error('no toast'); });
  expect(queryClient.getQueryState(['database-detail', 7]) !== undefined).toBe(true);
  expect(queryClient.getQueryState(['database-detail', 7])!.isInvalidated).toEqual(true);
});
