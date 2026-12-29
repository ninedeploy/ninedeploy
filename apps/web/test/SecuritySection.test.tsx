import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { SecuritySection } from '../src/routes/settings/SecuritySection.js';
import { api } from '../src/lib/api.js';
import { renderWithProviders, mockOf } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  // Must be './apiMock.js', not './helpers.js' — see the note in apiMock.ts.
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});

const toastSpy = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('../src/components/Toast.js', async () => {
  const actual = await vi.importActual<typeof import('../src/components/Toast.js')>('../src/components/Toast.js');
  return { ...actual, useToast: () => toastSpy };
});

const saveButtons = () => screen.getAllByRole('button', { name: 'Save' });

describe('SecuritySection (r562)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a failed load shows an error and no field can be saved over the unknown values', async () => {
    mockOf(api.settings.get).mockRejectedValue(new Error('HTTP 500'));
    renderWithProviders(<SecuritySection />);
    expect(await screen.findByText('Could not load the security settings')).toBeInTheDocument();
    // The DNS case that bit: a token typed alone used to send provider '' and
    // apex '' — switching the wildcard DNS-01 challenge off.
    fireEvent.change(screen.getByLabelText('DNS API token'), { target: { value: 'tok' } });
    for (const b of saveButtons()) expect(b).toBeDisabled();
    expect(screen.getByRole('switch')).toBeDisabled();
    for (const b of saveButtons()) fireEvent.click(b);
    expect(api.settings.setDns).not.toHaveBeenCalled();
    expect(api.settings.setAcmeEmail).not.toHaveBeenCalled();
    expect(api.settings.setPanelDomain).not.toHaveBeenCalled();
    expect(api.settings.setTemplatesSource).not.toHaveBeenCalled();
  });

  it('enables saving once the real settings have loaded, keeping the stored DNS values', async () => {
    mockOf(api.settings.get).mockResolvedValue({ allowRegistration: true, dnsProvider: 'cloudflare', hasDnsToken: true, wildcardApex: 'example.com' } as never);
    mockOf(api.settings.setDns).mockResolvedValue({ ok: true } as never);
    renderWithProviders(<SecuritySection />);
    await waitFor(() => expect(saveButtons()[0]).toBeEnabled());
    expect(screen.queryByText('Could not load the security settings')).toBeNull();
    fireEvent.change(screen.getByLabelText('DNS API token'), { target: { value: 'tok' } });
    fireEvent.click(saveButtons()[saveButtons().length - 1]!);
    await waitFor(() =>
      expect(api.settings.setDns).toHaveBeenCalledWith({ provider: 'cloudflare', token: 'tok', wildcardApex: 'example.com' }),
    );
  });
});

describe('SecuritySection in the Compact layout', () => {
  const settings = (more: object) => mockOf(api.settings.get).mockResolvedValue({ allowRegistration: false, panelDomain: null, acmeEmail: null, templatesSource: null, dnsProvider: null, hasDnsToken: false, wildcardApex: null, ...more } as never);
  const line = (name: RegExp) => screen.getByRole('button', { name });
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('ninedeploy_layout', 'compact');
    mockOf(api.auth.me).mockResolvedValue({ id: 1, email: 'a@b.c', name: 'A', isOperator: true } as never);
    settings({});
  });
  afterEach(() => localStorage.removeItem('ninedeploy_layout'));

  it('says on the closed lines who can get in and where the panel is', async () => {
    settings({ allowRegistration: true, panelDomain: 'panel.example.com', acmeEmail: 'me@example.com', templatesSource: 'https://x/registry.json' });
    mockOf(api.auth.tokens.list).mockResolvedValue([{ id: 1, name: 'ci', scopes: ['read'], createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null, expiresAt: null }] as never);
    renderWithProviders(<SecuritySection />);
    await waitFor(() => expect(line(/^Who can get in/)).toHaveTextContent('Anyone who finds the panel can make an account'));
    expect(line(/^Panel address and certificates/)).toHaveTextContent('https://panel.example.com');
    expect(line(/^Who can get in/)).not.toHaveTextContent('SSO');
    expect(line(/^Ready-made apps/)).toHaveTextContent('From your own list');
    await waitFor(() => expect(line(/^API tokens/)).toHaveTextContent('1 token of yours'));
    await waitFor(() => expect(line(/^Remote MCP/)).toHaveTextContent('Off'));
    await waitFor(() => expect(line(/^Addresses of services/)).toHaveTextContent('A service has no address until you add a domain'));
    await waitFor(() => expect(line(/^Terminals/)).toHaveTextContent('Services only'));
    expect(screen.queryAllByRole('button', { expanded: true })).toHaveLength(0);
  });

  it('does not say that host shells are on where the server forbids them', async () => {
    mockOf(api.terminals.settings.get).mockResolvedValueOnce({ hostTerminalEnabled: true, hostTerminalForbiddenByEnv: true, idleTimeoutMinutes: 15, maxSessionMinutes: 240, maxConcurrent: 10, retentionDays: 180 } as never);
    renderWithProviders(<SecuritySection />);
    await waitFor(() => expect(line(/^Terminals/)).toHaveTextContent('Services only'));
  });

  it('never reads a failed load as closed registration', async () => {
    mockOf(api.settings.get).mockRejectedValue(new Error('HTTP 500'));
    renderWithProviders(<SecuritySection />);
    await waitFor(() => expect(line(/^Who can get in/)).toHaveTextContent('Could not be loaded'));
    expect(screen.queryByRole('switch', { name: 'Allow open registration', hidden: true })).not.toBeInTheDocument();
  });

  it('opens the line another page leads to, and saves the panel address there', async () => {
    mockOf(api.settings.setPanelDomain).mockResolvedValue({ ok: true } as never);
    renderWithProviders(<SecuritySection />, { route: '/settings?section=security&open=address' } as never);
    expect(line(/^Panel address and certificates/)).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('button', { name: /^Terminals/ })).toHaveAttribute('aria-expanded', 'false');
    const field = await screen.findByLabelText('Domain of the panel');
    await waitFor(() => expect(saveButtons()[0]).toBeEnabled());
    fireEvent.change(field, { target: { value: ' panel.example.com ' } });
    fireEvent.click(saveButtons()[0]!);
    await waitFor(() => expect(api.settings.setPanelDomain).toHaveBeenCalledWith('panel.example.com'));
  });

  it('keeps what was typed when a save fails, and saves the email and the list of apps', async () => {
    mockOf(api.settings.setPanelDomain).mockRejectedValue(new Error('no'));
    mockOf(api.settings.setAcmeEmail).mockResolvedValue({ ok: true } as never);
    mockOf(api.settings.setTemplatesSource).mockResolvedValue({ ok: true } as never);
    renderWithProviders(<SecuritySection />, { route: '/settings?section=security&open=address' } as never);
    const field = await screen.findByLabelText('Domain of the panel');
    await waitFor(() => expect(saveButtons()[0]).toBeEnabled());
    fireEvent.change(field, { target: { value: 'panel.example.com' } });
    fireEvent.click(saveButtons()[0]!);
    await waitFor(() => expect(toastSpy.toast).toHaveBeenCalledWith('Could not save the panel domain', 'error', expect.anything()));
    expect(field).toHaveValue('panel.example.com');
    fireEvent.change(screen.getByLabelText('Email for certificates'), { target: { value: 'me@example.com' } });
    fireEvent.click(saveButtons()[1]!);
    await waitFor(() => expect(api.settings.setAcmeEmail).toHaveBeenCalledWith('me@example.com'));
    fireEvent.click(line(/^Panel address and certificates/));
    fireEvent.click(line(/^Ready-made apps/));
    fireEvent.change(screen.getByLabelText('Address of your own list'), { target: { value: '/srv/registry.json' } });
    fireEvent.click(saveButtons()[0]!);
    await waitFor(() => expect(api.settings.setTemplatesSource).toHaveBeenCalledWith('/srv/registry.json'));
  });

  it('says http while no certificate can be made, and that SSO opens accounts with sign-up off', async () => {
    settings({ panelDomain: 'panel.example.com' });
    mockOf(api.auth.oidc.list).mockResolvedValue([{ id: 1, name: 'Okta', enabled: true, autoEnroll: true }] as never);
    renderWithProviders(<SecuritySection />);
    await waitFor(() => expect(line(/^Panel address and certificates/)).toHaveTextContent('http://panel.example.com'));
    expect(line(/^Who can get in/)).toHaveTextContent('Open sign-up is off');
    await waitFor(() => expect(line(/^Who can get in/)).toHaveTextContent('SSO opens accounts'));
  });
});
