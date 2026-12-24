import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.js';
import { formatDate, formatDateTime, formatTime } from '../src/lib/format.js';
import { LocaleProvider, useLocale, useT } from '../src/lib/i18n.js';
import { Databases } from '../src/routes/Databases.js';
import { Hub } from '../src/routes/Hub.js';
import { Servers } from '../src/routes/Servers.js';
import { ServicesList } from '../src/routes/ServicesList.js';
import { Tunnels } from '../src/routes/Tunnels.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: true }, loading: false })),
}));
vi.mock('../src/components/DatabaseWizard.js', () => ({ DatabaseWizard: () => null }));

// Assembled at runtime so secret scanners do not take it for a credential.
const SECRET = ['s3', 'cr', '3t'].join('');
const services = [
  { id: 1, name: 'shop', slug: 'shop', type: 'docker', branch: 'main', port: 80, status: 'running', image: 'nginx:1', replicas: 3 },
  { id: 2, name: 'worker', slug: 'worker', type: 'docker', branch: 'main', port: null, status: 'stopped', repoUrl: 'https://u:p@github.com/me/worker.git' },
  { id: 3, name: 'auto', slug: 'auto', type: 'docker', branch: 'main', port: null, status: 'error', autoUrl: 'auto.example.test' },
];
const menu = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem('ninedeploy_layout', 'compact');
  mockOf(api.stats.snapshot).mockResolvedValue({ host: null, containers: [
    { kind: 'service', refId: 1, refName: 'shop', name: 'shop-1', cpuPct: 1.25, memMb: 40, memLimitMb: 0 },
    { kind: 'database', refId: 5, refName: 'orders', name: 'nd-db-orders', cpuPct: 0.5, memMb: 44, memLimitMb: 0 },
  ] } as never);
});
afterEach(() => { localStorage.removeItem('ninedeploy_layout'); document.documentElement.lang = 'en'; });

describe('the compact list of services', () => {
  beforeEach(() => {
    mockOf(api.services.list).mockResolvedValue(services as never);
    mockOf(api.environments.list).mockResolvedValue([{ id: 9, name: 'staging' }] as never);
    mockOf(api.domains.all).mockResolvedValue([
      { id: 1, serviceId: 1, hostname: 'shop.example.com', ssl: true, path: '/app' }, { id: 2, serviceId: 1, hostname: 'b.example.com', ssl: true }, { id: 3, serviceId: 1, hostname: '*.example.com', ssl: true },
    ] as never);
  });

  it('says where each answers, what it runs from and what it uses, without a password from the repository address', async () => {
    renderWithProviders(<ServicesList />);
    expect(await screen.findByRole('link', { name: 'shop' })).toHaveAttribute('href', '/services/1');
    expect(await screen.findByRole('link', { name: /shop\.example\.com/ })).toHaveAttribute('href', 'https://shop.example.com/app');
    expect(screen.getByText('and 1 more')).toBeInTheDocument();
    expect(screen.getByText('3 replicas')).toBeInTheDocument();
    expect(await screen.findByText('40.0 MB, CPU 1.3%')).toBeInTheDocument();
    expect(screen.getByText('github.com/me/worker')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /auto\.example\.test/ })).toHaveAttribute('href', 'http://auto.example.test');
  });

  it('stops and starts from the menu', async () => {
    renderWithProviders(<ServicesList />);
    await screen.findByRole('link', { name: 'shop' });
    menu('shop');
    fireEvent.click(screen.getByRole('button', { name: 'Stop service' }));
    await waitFor(() => expect(api.services.stop).toHaveBeenCalledWith(1));
    menu('worker');
    fireEvent.click(screen.getByRole('button', { name: 'Start service' }));
    await waitFor(() => expect(api.services.start).toHaveBeenCalledWith(2));
    menu('auto');
    expect(screen.queryByRole('button', { name: /(Start|Stop) service/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'See its logs' }));
  });

  it('counts each state, narrows by it, by lane and by name, and resets all three', async () => {
    renderWithProviders(<ServicesList />);
    const status = await screen.findByLabelText('Filter by status');
    expect(within(status).getAllByRole('option').map((o) => o.textContent)).toEqual(['All services (3)', 'Running (1)', 'Stopped (1)', 'With an error (1)']);
    fireEvent.change(status, { target: { value: 'stopped' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.change(await screen.findByLabelText('Filter by environment'), { target: { value: '9' } });
    fireEvent.change(screen.getByLabelText('Search services...'), { target: { value: 'zz' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Reset filters' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Manage deployment lanes' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('the compact list of databases', () => {
  const uri = `postgres://nine:${SECRET}@h:5432/app`;
  beforeEach(() => {
    mockOf(api.databases.list).mockResolvedValue([
      { id: 5, name: 'orders', slug: 'orders', engine: 'postgres', version: '18', status: 'running', connectionString: uri, attachedServices: [{ id: 1, name: 'shop', slug: 'shop' }] },
      { id: 6, name: 'spare', slug: 'spare', engine: 'odd', status: 'stopped', connectionString: null },
    ] as never);
  });

  it('never shows a password, and still copies the whole address', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderWithProviders(<Databases />);
    expect(await screen.findByRole('link', { name: 'orders' })).toHaveAttribute('href', '/databases/5');
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.getByText('used by shop')).toBeInTheDocument();
    expect(screen.getByText('no service uses it')).toBeInTheDocument();
    expect(await screen.findByText('44 MB, CPU 0.5%')).toBeInTheDocument();
    menu('orders');
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(uri));
  });

  it('backs up a running one and asks before it deletes', async () => {
    renderWithProviders(<Databases />);
    await screen.findByRole('link', { name: 'orders' });
    menu('orders');
    fireEvent.click(screen.getByRole('button', { name: 'Backup now' }));
    await waitFor(() => expect(api.backups.backupNow).toHaveBeenCalledWith(5));
    menu('spare');
    expect(screen.queryByRole('button', { name: 'Backup now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy address' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Delete "spare"?');
    expect(api.databases.remove).not.toHaveBeenCalled();
  });
});

describe('compact pages that open with their own things', () => {
  it('Tunnels: the guide waits behind one line', async () => {
    mockOf(api.tunnels.list).mockResolvedValue([] as never);
    renderWithProviders(<Tunnels />);
    const guide = screen.getByRole('button', { name: /How to set one up/ });
    expect(guide).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(guide);
    expect(screen.getByText('http://ninedeploy-traefik:80')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'New tunnel' }));
    expect(screen.getByPlaceholderText('production')).toBeInTheDocument();
  });

  it('Servers: the join command and the cloud providers wait behind one line', async () => {
    mockOf(api.servers.list).mockResolvedValue([] as never);
    renderWithProviders(<Servers />);
    const more = await screen.findByRole('button', { name: /Other ways to add a server/ });
    expect(screen.queryByText('Cluster Health')).not.toBeInTheDocument();
    expect(screen.getByText('Zero-Touch Auto-Join Command')).not.toBeVisible();
    fireEvent.click(more);
    expect(screen.getByText('Zero-Touch Auto-Join Command')).toBeVisible();
  });

  it('Hub: one list of categories, and one for verified or not', async () => {
    const app = { name: 'n8n', tagline: 'Flows', emoji: '🔗' };
    mockOf(api.templates.list).mockResolvedValue([
      { ...app, id: 'a', category: 'AI', runtimeVerified: true, featured: true }, { ...app, id: 'b', name: 'Other', category: 'CMS', runtimeVerified: false },
    ] as never);
    renderWithProviders(<Hub />);
    await screen.findByText('Other');
    expect(screen.queryByText('featured')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'AI' } });
    expect(screen.queryByText('Other')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'All' } });
    fireEvent.change(screen.getByLabelText('Verified or not'), { target: { value: 'community' } });
    expect(screen.queryByText('n8n')).not.toBeInTheDocument();
    expect(screen.getByText('Other')).toBeInTheDocument();
  });
});

it('dates follow the language of the panel, on a 24-hour clock', () => {
  const at = new Date(2026, 11, 24, 14, 5, 9);
  document.documentElement.lang = 'en';
  expect([formatDate(at), formatDateTime(at), formatTime(at)]).toEqual(['24 Dec 2026', '24 Dec 2026, 14:05', '14:05:09']);
  document.documentElement.lang = 'tr';
  expect(formatDate(at)).toBe('24 Ara 2026');
  expect(formatDateTime(at, true)).toContain('14:05:09');
});

it('a switch of the language reaches the dates of the same render', () => {
  localStorage.setItem('ninedeploy.locale', 'en');
  const Page = () => {
    const { setLocale } = useLocale();
    const t = useT();
    return <button type="button" onClick={() => setLocale('tr')}>{`${t('Created')} ${formatDate(new Date(2026, 11, 24))}`}</button>;
  };
  render(<LocaleProvider><Page /></LocaleProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Created 24 Dec 2026' }));
  expect(screen.getByRole('button')).toHaveTextContent('24 Ara 2026');
  localStorage.removeItem('ninedeploy.locale');
});
