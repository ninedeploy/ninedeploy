import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Settings } from '../src/routes/settings/index.js';
import { renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: true }, loading: false })),
}));
beforeEach(() => localStorage.setItem('ninedeploy_layout', 'compact'));
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

it('compact settings: the open section names the page, and the list changes it', () => {
  renderWithProviders(<Settings />);
  expect(screen.getByRole('heading', { level: 1, name: 'Account' })).toBeInTheDocument();
  const nav = screen.getByRole('navigation', { name: 'Settings sections' });
  expect(within(nav).getAllByRole('tab')).toHaveLength(20);
  expect(within(nav).getAllByRole('heading')).toHaveLength(5);
  fireEvent.click(within(nav).getByRole('tab', { name: 'Notifications' }));
  expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toBeInTheDocument();
  expect(within(nav).getByRole('tab', { name: 'Notifications' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'settings-panel-notifications');
});

it('compact settings: the filter narrows the list and says when nothing matches', () => {
  renderWithProviders(<Settings />);
  const filter = screen.getByLabelText('Filter settings');
  fireEvent.change(filter, { target: { value: 'firewall' } });
  expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['Firewall (UFW)']);
  fireEvent.change(filter, { target: { value: 'zzz' } });
  expect(screen.getByText(/No settings matching/)).toBeInTheDocument();
});
