import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { CredentialInventory, CredentialView } from '@ninedeploy/schemas';
import { CredentialsCard } from '../src/routes/settings/CredentialsCard.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

/** N16: Settings → Security → Credentials, the inventory of every secret the panel issued, and revoking one. */

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
const toastSpy = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../src/components/Toast.js', async () => {
  const actual = await vi.importActual<typeof import('../src/components/Toast.js')>('../src/components/Toast.js');
  return { ...actual, useToast: () => toastSpy };
});

const DAY = 86400000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const member = { id: 2, email: 'member@example.test' };
const operator = { id: 1, email: 'operator@example.test' };
const acme = { id: 1, name: 'Acme', kind: 'workspace' as const };
const view = (over: Partial<CredentialView> = {}): CredentialView => ({
  kind: 'api_token', id: 3, name: 'cli', owner: member, subject: null, scopes: ['read'],
  createdAt: ago(40), lastUsedAt: ago(1), expiresAt: null, revokedAt: null, ageDays: 40, state: 'active', rotation: 'owner', revocable: true,
  ...over,
});
const service = (name: string) => ({ id: 4, name, kind: 'service' as const });
const none = { scopes: undefined };
const ROWS: CredentialView[] = [
  view({ id: 1, name: 'prometheus', scopes: ['nd://scope/read/metrics'] }),
  view({ id: 2, name: 'old-ci', state: 'expired', expiresAt: ago(3), lastUsedAt: null }),
  view({ kind: 'scim_token', id: 1, name: 'Okta', owner: null, subject: acme, rotation: 'operator', ...none }),
  view({ kind: 'scim_token', id: 2, name: 'Entra', owner: null, subject: acme, state: 'revoked', revokedAt: ago(10), rotation: 'operator', revocable: false, ...none }),
  view({ kind: 'ci_runner', id: 1, name: 'linux-1', owner: operator, rotation: 'operator', ...none }),
  view({ kind: 'node_agent', id: 2, name: 'node-b', owner: null, state: 'pending', lastUsedAt: null, rotation: 'operator', revocable: false, ...none }),
  view({ kind: 'registry_hook', id: 4, name: 'web', owner: member, subject: service('web'), rotation: 'member', ...none }),
  view({ kind: 'error_ingest', id: 4, name: 'web', owner: null, subject: service('web'), lastUsedAt: null, rotation: 'member', ...none }),
  view({ kind: 'deploy_hook', id: 4, name: 'web', owner: member, subject: service('web'), createdAt: null, ageDays: null, lastUsedAt: null, rotation: 'member', ...none }),
  view({ kind: 'status_badge', id: 4, name: 'web', owner: null, subject: service('web'), createdAt: null, ageDays: null, lastUsedAt: null, rotation: 'member', ...none }),
  view({ kind: 'agent_enrolment', id: 0, name: 'Node enrolment', owner: null, lastUsedAt: null, rotation: 'operator', ...none }),
];
const INVENTORY: CredentialInventory = {
  credentials: ROWS,
  summary: {
    total: 11, active: 8, expired: 1, revoked: 1, pending: 1,
    byKind: { api_token: 2, scim_token: 2, ci_runner: 1, node_agent: 1, registry_hook: 1, error_ingest: 1, deploy_hook: 1, status_badge: 1, agent_enrolment: 1 },
  },
  external: [
    { id: 'docker_registry_login', title: "The hosts' Docker registry login", lives: 'In the Docker daemon credential store…', rotation: '`docker login` again on each host.', caveat: 'Pulls of private images fail until every host is logged in again.' },
  ],
};
const NONE: CredentialInventory = {
  credentials: [],
  summary: {
    total: 0, active: 0, expired: 0, revoked: 0, pending: 0,
    byKind: { api_token: 0, scim_token: 0, ci_runner: 0, node_agent: 0, registry_hook: 0, error_ingest: 0, deploy_hook: 0, status_badge: 0, agent_enrolment: 0 },
  },
  external: [],
};

/** The guidance in a row's last text column, as one string; the cell after it holds Revoke. */
const howToReplace = (table: HTMLElement, name: string) => {
  const row = within(table).getAllByRole('row').find((r) => r.textContent?.includes(name));
  if (!row) throw new Error(`no row for ${name}`);
  return within(row).getAllByRole('cell').at(-2)?.textContent ?? '';
};

const REVOKED = { kind: 'api_token', id: 1, name: 'prometheus', state: 'revoked', revokedAt: '2026-12-14T12:00:00.000Z' };

beforeEach(() => {
  vi.clearAllMocks();
  mockOf(api.credentials.list).mockResolvedValue(INVENTORY);
  mockOf(api.credentials.revoke).mockResolvedValue(REVOKED);
});

describe('CredentialsCard', () => {
  it('lists every credential with its kind, owner, age, last use and state, and the counts above them', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(12);
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Credential', 'Of', 'Owner', 'Age', 'Last used', 'Expires', 'State', 'How to replace it', 'Revoke',
    ]);
    expect(within(table).getByText('prometheus').nextSibling?.textContent).toBe('API token');
    expect(within(table).getByText('linux-1').nextSibling?.textContent).toBe('CI runner');
    expect(within(table).getByText('read/metrics')).toBeInTheDocument();
    expect(within(table).getAllByText('Acme')).toHaveLength(2);
    expect(within(table).getAllByText('unknown')).toHaveLength(2);
    expect(within(table).getAllByText('not tracked')).toHaveLength(4);
    expect(within(table).getAllByText('never')).toHaveLength(2);
    expect(within(table).getByText('expired')).toBeInTheDocument();
    expect(within(table).getByText('revoked')).toBeInTheDocument();
    expect(within(table).getByText('awaiting approval')).toBeInTheDocument();
    const chips = within(screen.getByRole('group', { name: 'Filter by state' })).getAllByRole('button');
    expect(chips.map((c) => c.textContent)).toEqual(['All 11', 'active 8', 'expired 1', 'revoked 1', 'awaiting approval 1']);
    expect(screen.getByLabelText('Kind')).toHaveValue('all');
    expect(screen.getAllByRole('option')).toHaveLength(10);
  });

  it('links each service secret to its service and to the tab a member replaces it on', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('link', { name: 'web' })).toHaveLength(4);
    for (const link of within(table).getAllByRole('link', { name: 'web' })) expect(link).toHaveAttribute('href', '/services/4');
    expect(within(table).getAllByRole('link', { name: 'Settings' }).map((l) => l.getAttribute('href'))).toEqual([
      '/services/4?tab=settings', '/services/4?tab=settings', '/services/4?tab=settings',
    ]);
    expect(within(table).getByRole('link', { name: 'Activity Logs' })).toHaveAttribute('href', '/services/4?tab=activity');
    expect(howToReplace(table, 'Registry webhook')).toMatch(/^A member of the service, under its Settings tab\.$/);
    expect(howToReplace(table, 'Error-ingest key')).toMatch(/^A member of the service, under its Activity Logs tab\.$/);
  });

  it('says who replaces each of the others, with a link to where', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    expect(howToReplace(table, 'prometheus')).toMatch(/^Only member@example.test can replace it: Settings → Security → API tokens\.$/);
    expect(howToReplace(table, 'linux-1')).toMatch(/^An operator, under Settings → CI runners\.$/);
    expect(howToReplace(table, 'Okta')).toMatch(/^An operator, under Settings → SSO & OIDC\.$/);
    expect(howToReplace(table, 'node-b')).toMatch(/^Made on the node: remove it under Servers and add it again with the agent’s new token\.$/);
    expect(howToReplace(table, 'Node enrolment')).toMatch(/^An operator, under Servers → Node enrolment\.$/);
    expect(within(table).getByRole('link', { name: 'Settings → CI runners' })).toHaveAttribute('href', '/settings?section=ci-runners');
    expect(within(table).getAllByRole('link', { name: 'Settings → SSO & OIDC' })).toHaveLength(2);
    expect(within(table).getAllByRole('link', { name: 'Settings → SSO & OIDC' })[0]).toHaveAttribute('href', '/settings?section=sso');
    expect(within(table).getAllByRole('link', { name: 'Servers' })).toHaveLength(1);
    expect(within(table).getByRole('link', { name: 'Servers → Node enrolment' })).toHaveAttribute('href', '/servers');
  });

  it('narrows the list from the state chips and the kind select, without asking the panel again', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    const chips = within(screen.getByRole('group', { name: 'Filter by state' }));
    fireEvent.click(chips.getByRole('button', { name: 'expired 1' }));
    expect(chips.getByRole('button', { name: 'expired 1' })).toHaveAttribute('aria-pressed', 'true');
    expect(chips.getByRole('button', { name: 'All 11' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('old-ci')).toBeInTheDocument();
    expect(howToReplace(table, 'old-ci')).toContain('member@example.test');

    fireEvent.click(chips.getByRole('button', { name: 'awaiting approval 1' }));
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('node-b')).toBeInTheDocument();

    // An API token never waits for approval, so the two filters together match nothing.
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'api_token' } });
    await waitFor(() => expect(screen.queryByRole('table')).toBeNull());
    expect(screen.getByText('Nothing matches this filter.')).toBeInTheDocument();

    fireEvent.click(chips.getByRole('button', { name: 'All 11' }));
    const narrowed = await screen.findByRole('table');
    expect(within(narrowed).getAllByRole('row')).toHaveLength(3);
    expect(within(narrowed).getByText('prometheus')).toBeInTheDocument();
    expect(within(narrowed).queryByText('linux-1')).toBeNull();

    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'scim_token' } });
    fireEvent.click(chips.getByRole('button', { name: 'revoked 1' }));
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(2);
    expect(within(screen.getByRole('table')).getByText('Entra')).toBeInTheDocument();
    expect(api.credentials.list).toHaveBeenCalledTimes(1);
  });

  it('says when the panel has issued nothing, and why when the list cannot be loaded', async () => {
    mockOf(api.credentials.list).mockResolvedValue(NONE);
    const first = renderWithProviders(<CredentialsCard />);
    expect(await screen.findByText('The panel has issued no credential.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(within(screen.getByRole('group', { name: 'Filter by state' })).getByRole('button', { name: 'All 0' })).toBeInTheDocument();
    first.unmount();

    mockOf(api.credentials.list).mockRejectedValue(new Error('Operator access required'));
    renderWithProviders(<CredentialsCard />);
    expect(await screen.findByText('Could not load the credentials.')).toBeInTheDocument();
  });

  it('shows no table while the inventory loads', () => {
    mockOf(api.credentials.list).mockReturnValue(new Promise(() => {}));
    renderWithProviders(<CredentialsCard />);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText('The panel has issued no credential.')).toBeNull();
  });

  it('offers Revoke on every credential an operator can revoke, and on no other', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    // An expired token goes too; a credential already revoked and a node's secret, which leaves with its node, do not.
    expect(within(table).getAllByRole('button', { name: /^Revoke / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Revoke prometheus', 'Revoke old-ci', 'Revoke Okta', 'Revoke linux-1', 'Revoke web', 'Revoke web', 'Revoke web', 'Revoke web', 'Revoke Node enrolment',
    ]);
    expect(within(table).queryByRole('button', { name: 'Revoke Entra' })).toBeNull();
    expect(within(table).queryByRole('button', { name: 'Revoke node-b' })).toBeNull();
  });

  it('revokes only after confirming, says what it means, and reads the list again', async () => {
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    fireEvent.click(within(table).getByRole('button', { name: 'Revoke prometheus' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Revoke this credential?');
    expect(dialog).toHaveTextContent('Anything using it stops working at once.');
    expect(dialog).toHaveTextContent('The panel does not re-issue it; the last column says where another is made.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.credentials.revoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(within(table).getByRole('button', { name: 'Revoke prometheus' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(api.credentials.revoke).toHaveBeenCalledWith('api_token', 1));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('“prometheus” is revoked.', 'success'));
    await waitFor(() => expect(api.credentials.list).toHaveBeenCalledTimes(2));
  });

  it('says what revoking a service’s secret means, and shows the panel’s refusal', async () => {
    mockOf(api.credentials.revoke).mockRejectedValue(new Error('This credential is already revoked'));
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    // Four rows are named "web"; the registry webhook's is the first.
    fireEvent.click(within(table).getAllByRole('button', { name: 'Revoke web' })[0]!);
    expect(screen.getByRole('dialog')).toHaveTextContent('Pushes no longer redeploy the service.');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(api.credentials.revoke).toHaveBeenCalledWith('registry_hook', 4));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('This credential is already revoked', 'error'));
  });

  it('falls back to its own words when the refusal carries none', async () => {
    mockOf(api.credentials.revoke).mockRejectedValue(new Error(''));
    renderWithProviders(<CredentialsCard />);
    const table = await screen.findByRole('table');
    fireEvent.click(within(table).getByRole('button', { name: 'Revoke linux-1' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Could not revoke the credential', 'error'));
  });

  it('N16: lists the credentials the panel cannot see under the guidance section', async () => {
    renderWithProviders(<CredentialsCard />);
    const section = await screen.findByText('Credentials the panel cannot see');
    fireEvent.click(section); // <details> opens
    expect(screen.getByText("The hosts' Docker registry login")).toBeInTheDocument();
    expect(screen.getAllByText(/In the Docker daemon/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Pulls of private images fail/)).toBeInTheDocument();
  });
});
