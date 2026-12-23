/** Two tags removed in quick succession. */
import { configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', async () => (await import('./apiMock.js')).createAuthMock());
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { ServiceTagsCard } from '../src/routes/service/ServiceTagsCard.js';
import { mockOf } from './helpers.js';
import { quiet } from './caseKit.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

const ALL = [{ id: 1, name: 'one', color: 'rose' }, { id: 2, name: 'two', color: 'rose' }, { id: 3, name: 'three', color: 'rose' }];
/** The route replaces the whole set. The first write's answer is held until `release`. */
async function removeTwo(waitBetween: boolean) {
  let ids = [1, 2, 3];
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  if (waitBetween) release();
  const read = () => ({ serviceId: 4, projects: [], workspaces: [], labels: ALL.filter((l) => ids.includes(l.id)) });
  mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator: true }, loading: false } as never);
  mockOf(api.projects.list).mockResolvedValue([] as never);
  mockOf(api.workspaces.list).mockResolvedValue([] as never);
  mockOf(api.labels.list).mockResolvedValue(ALL as never);
  mockOf(api.serviceTags.get).mockImplementation((async () => read()) as never);
  let n = 0;
  mockOf(api.serviceTags.set).mockImplementation((async (_id: number, v: { labelIds: number[] }) => { ids = [...v.labelIds]; if (n++ === 0) await gate; return read(); }) as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(<QueryClientProvider client={client}><MemoryRouter><ToastProvider><ServiceTagsCard serviceId={4} initial={undefined as never} /></ToastProvider></MemoryRouter></QueryClientProvider>);
  fireEvent.click(await screen.findByTitle('Click to remove (one)'));
  if (waitBetween) await waitFor(() => { if (screen.queryByTitle('Click to remove (one)')) throw new Error('still there'); });
  const second = screen.getByTitle('Click to remove (two)') as HTMLButtonElement;
  fireEvent.click(second);
  release();
  await quiet(client);
  // A fix may hold the second click back while the first is saved: then click again.
  if (ids.includes(2) && !ids.includes(1)) { fireEvent.click(screen.getByTitle('Click to remove (two)')); await quiet(client); }
  unmount();
  return ids;
}
// Contract: each chip's title "Click to remove (<name>)"; SettingsTab r562 "the editor PUTs the WHOLE tag set on every change".
it('removing a second tag does not bring the first one back', async () => {
  const slow = await removeTwo(true);
  expect(slow.join() === '3', JSON.stringify(slow)).toBe(true);
  expect(await removeTwo(false)).toEqual([3]);
});
