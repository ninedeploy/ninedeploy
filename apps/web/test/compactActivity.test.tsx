import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { auditProblem, auditWords } from '../src/lib/auditWords.js';
import { formatDate } from '../src/lib/format.js';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const list = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/api.js', async (original) => {
  const real = await original<typeof import('../src/lib/api.js')>();
  return { ...real, api: { ...real.api, activity: { list } } };
});
vi.mock('../src/lib/auth.js', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.js')>()),
  useAuth: () => ({ user: { id: 1, isOperator: true } }),
}));

import { Activity } from '../src/routes/Activity.js';

const now = new Date();
const longAgo = new Date(2026, 0, 5, 10, 0, 0);
const row = (id: number, action: string, over: object = {}) => ({ id, ts: now.toISOString(), action, entity: 'shop', userId: 1, userName: 'Ada', userEmail: 'ada@example.com', meta: null, ...over });

beforeEach(() => {
  localStorage.setItem('ninedeploy_layout', 'compact');
  list.mockResolvedValue({ entries: [row(3, 'deploy.failed', { meta: { reason: 'exit 1' } }), row(2, 'brand.new_event', { userId: null, userName: null }), row(1, 'service.create', { ts: longAgo.toISOString() })], nextCursor: null });
});
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

it('tells what happened in words, day by day, and never hides an event it has no words for', async () => {
  renderWithProviders(<Activity />, { queryClient: createQueryClient() });
  const today = (await screen.findByRole('heading', { name: 'Today' })).closest('section')!;
  expect(within(today).getByText('Deploy failed')).toBeInTheDocument();
  expect(within(today).getByText('brand.new_event')).toBeInTheDocument();
  expect(within(today).getByText('NineDeploy itself')).toBeInTheDocument();
  const old = screen.getByRole('heading', { name: formatDate(longAgo) }).closest('section')!;
  expect(within(old).getByText('Created a service')).toBeInTheDocument();
});

it('opens an entry, searches its words, filters by person and clears', async () => {
  const user = userEvent.setup();
  renderWithProviders(<Activity />, { queryClient: createQueryClient() });
  await user.click(await screen.findByRole('button', { name: 'Details of Deploy failed shop' }));
  expect(await screen.findByText(/exit 1/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Dismiss' }));
  await user.type(screen.getByRole('searchbox'), 'created a');
  await waitFor(() => expect(screen.queryByRole('button', { name: /Details of/ })).not.toBeInTheDocument());
  expect(screen.getByText('Created a service', { selector: 'span' })).toBeInTheDocument();
  await user.type(screen.getByRole('searchbox'), ' zzz');
  expect(await screen.findByText('Nothing matches these filters')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Actor / User' }), 'Ada');
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 1 })));
});

it('marks what went wrong, not what somebody took away', () => {
  expect(['deploy.failed', 'alert.oom', 'backup.missed', 'auth.lockout', 'database.pitr_failure'].map(auditProblem)).toEqual([true, true, true, true, true]);
  expect(['service.delete', 'deploy.success', 'alert.recovered', 'deploy.trigger'].map(auditProblem)).toEqual([false, false, false, false]);
  expect(auditWords('x.y')).toBe('x.y');
});

it('keeps the copies the metric history files out of the diary until asked', async () => {
  const user = userEvent.setup();
  list.mockResolvedValue({ entries: [row(2, 'metric.archived', { entity: 'backup.completed', userId: null, userName: null }), row(1, 'backup.create')], nextCursor: null });
  renderWithProviders(<Activity />, { queryClient: createQueryClient() });
  expect(await screen.findByText('Took a backup', { selector: 'span' })).toBeInTheDocument();
  expect(screen.queryByText('backup.completed', { selector: 'span' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Show 1 metric records too' }));
  expect(screen.getByText('backup.completed', { selector: 'span' })).toBeInTheDocument();
});
