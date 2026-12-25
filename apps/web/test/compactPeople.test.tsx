import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { About } from '../src/routes/About.js';
import { Users } from '../src/routes/Users.js';
import { api } from '../src/lib/api.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => {
  const { createFakeApiModule } = await import('./apiMock.js');
  return createFakeApiModule();
});
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: ReactNode }) => children,
  useAuth: () => ({ user: { id: 1, email: 'admin@example.com', name: 'Admin', isOperator: true }, loading: false }),
}));

const NEW_PASSWORD = ['fresh', 'pass', '123'].join('-');
beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); localStorage.setItem('ninedeploy_layout', 'compact'); });
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('the compact list of people', () => {
  const person = (id: number, email: string, name: string | null, isOperator: boolean, workspaceCount: number) =>
    ({ id, email, name, isOperator, workspaceCount, ownedWorkspaces: [], createdAt: '2026-01-01T00:00:00Z' });
  const row = async (text: string) => (await screen.findByText(text)).closest('li')!;
  const pick = async (name: string, action: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
    fireEvent.click(screen.getByRole('button', { name: action }));
  };
  beforeEach(() => {
    mockOf(api.users.list).mockResolvedValue([
      person(1, 'admin@example.com', 'Admin', true, 0), person(2, 'elif@example.com', 'Elif', false, 0),
      person(3, 'mert@example.com', null, false, 1), person(4, 'co@example.com', 'Co', true, 3),
    ] as never);
    renderWithProviders(<Users />);
  });

  it('says who is an operator, and who can do nothing yet', async () => {
    expect(within(await row('Admin')).getByText('Operator')).toBeInTheDocument();
    expect(within(await row('Admin')).queryByRole('link')).toBeNull();
    expect(within(await row('Elif')).getByRole('link', { name: /In no workspace yet/ })).toHaveAttribute('href', '/workspaces');
    expect(within(await row('mert@example.com')).getByText('1 workspace')).toBeInTheDocument();
    expect(within(await row('Co')).getByText('3 workspaces')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Actions for Admin' })).toBeNull();
  });

  it('sets a new password in the row, once it is long enough', async () => {
    mockOf(api.users.resetPassword).mockResolvedValue({ ok: true } as never);
    await pick('Elif', 'Set a new password');
    const input = screen.getByLabelText('New password for Elif');
    fireEvent.change(input, { target: { value: 'short' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(input, { target: { value: NEW_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.users.resetPassword).toHaveBeenCalledWith(2, { newPassword: NEW_PASSWORD }));
    await waitFor(() => expect(screen.queryByLabelText('New password for Elif')).toBeNull());
    await pick('Elif', 'Set a new password');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('New password for Elif')).toBeNull();
  });

  it('asks before it makes an operator, takes it back or deletes', async () => {
    await pick('Elif', 'Make operator');
    expect(api.users.setOperator).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Grant' }));
    await waitFor(() => expect(api.users.setOperator).toHaveBeenCalledWith(2, true, { password: 'mine' }));
    await waitFor(() => expect(screen.queryByLabelText('Your password')).toBeNull());
    await pick('Co', 'Revoke operator access');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(api.users.setOperator).toHaveBeenCalledWith(4, false));
    await pick('mert@example.com', 'Delete user');
    expect(api.users.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.users.remove).toHaveBeenCalledWith(3));
  });

  it('turns two-factor off for who has it on, with the password and the code the server asks for', async () => {
    mockOf(api.users.list).mockResolvedValue([person(1, 'admin@example.com', 'Admin', true, 0), { ...person(2, 'elif@example.com', 'Elif', false, 1), totpEnabled: true }] as never);
    cleanup();
    renderWithProviders(<Users />);
    expect(within(await row('Elif')).getByText('Two-factor on')).toBeInTheDocument();
    await pick('Elif', 'Turn off two-factor');
    expect(screen.getByText(/sure who is asking/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'mine' } });
    // This page does not know yet that the operator turned two-factor on elsewhere.
    mockOf(api.users.reset2fa).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'totp_required' }) as never);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    fireEvent.change(await screen.findByLabelText('Code from your authenticator app'), { target: { value: '12345' } });
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Code from your authenticator app'), { target: { value: '123456' } });
    mockOf(api.users.reset2fa).mockResolvedValue({ ok: true } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(api.users.reset2fa).toHaveBeenLastCalledWith(2, { password: 'mine', code: '123456' }));
    await waitFor(() => expect(screen.queryByLabelText('Your password')).toBeNull());
  });

  it('offers that for nobody who has it off', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Elif' }));
    expect(screen.queryByRole('button', { name: 'Turn off two-factor' })).toBeNull();
  });

  it('asks for the own password before it touches the password of another operator', async () => {
    const prove = (button: string) => {
      fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'mine' } });
      fireEvent.click(screen.getByRole('button', { name: button }));
    };
    mockOf(api.users.resetLink).mockResolvedValue({ url: 'https://panel.test/reset/op', expiresAt: '2026-03-01T00:00:00Z' } as never);
    await pick('Co', 'Get a one-time reset link');
    expect(api.users.resetLink).not.toHaveBeenCalled();
    prove('Make the link');
    expect(await screen.findByText('https://panel.test/reset/op')).toBeInTheDocument();
    expect(api.users.resetLink).toHaveBeenCalledWith(4, { password: 'mine' });
    await waitFor(() => expect(screen.queryByLabelText('Your password')).toBeNull());

    mockOf(api.users.resetPassword).mockResolvedValue({ ok: true } as never);
    await pick('Co', 'Set a new password');
    fireEvent.change(screen.getByLabelText('New password for Co'), { target: { value: NEW_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.users.resetPassword).not.toHaveBeenCalled();
    prove('Set password');
    await waitFor(() => expect(api.users.resetPassword).toHaveBeenCalledWith(4, { newPassword: NEW_PASSWORD, password: 'mine' }));
    await waitFor(() => expect(screen.queryByLabelText('New password for Co')).toBeNull());
  });

  it('shows a one-time reset link', async () => {
    mockOf(api.users.resetLink).mockResolvedValue({ url: 'https://panel.test/reset/abc', expiresAt: '2026-03-01T00:00:00Z' } as never);
    await pick('Elif', 'Get a one-time reset link');
    expect(await screen.findByText('https://panel.test/reset/abc')).toBeInTheDocument();
    expect(api.users.resetLink).toHaveBeenCalledWith(2);
  });

  it('adds a person from the button beside the title', async () => {
    mockOf(api.users.create).mockResolvedValue(person(9, 'new@example.com', null, false, 0) as never);
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: NEW_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(api.users.create).toHaveBeenCalledWith({ email: 'new@example.com', password: NEW_PASSWORD, name: 'New' }));
    await waitFor(() => expect(screen.queryByLabelText('Password')).toBeNull());
  });
});

describe('the compact About page', () => {
  const about = {
    name: 'NineDeploy', version: '0.0.1', description: 'd', license: 'MIT', repo: 'https://example.test/repo', docs: 'https://example.test/docs',
    techStack: [{ category: 'Runtime', items: ['Node.js', 'Fastify'] }],
    changelog: [{ version: '0.0.1', date: '2026-01-01', title: 'First', changes: ['one', 'two', 'three', 'four'] }],
  };
  const check = { current: '0.0.1', latest: 'v0.1.0', updateAvailable: true, notesUrl: 'https://example.test/notes', checkedAt: '2026-08-15T00:00:00Z' };
  const open = (updates: object, status: object = { supported: true, phase: 'idle' }) => {
    mockOf(api.about.get).mockResolvedValue(about as never);
    mockOf(api.system.updateCheck).mockResolvedValue(updates as never);
    mockOf(api.system.updateStatus).mockResolvedValue(status as never);
    renderWithProviders(<About />);
  };

  it('says first that the panel is up to date, and keeps the command folded', async () => {
    open({ ...check, latest: 'v0.0.1', updateAvailable: false });
    expect(await screen.findByText('This is the latest release.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update & Restart' })).toBeNull();
    expect(screen.getByText(/install\.sh --version/)).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Update from the command line/ }));
    expect(screen.getByText(/install\.sh --version/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(api.system.updateCheck).toHaveBeenCalledWith(true));
  });

  it('offers a new release with its notes, and asks before it installs', async () => {
    open(check);
    expect(await screen.findByText('v0.1.0 is out.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', check.notesUrl);
    fireEvent.click(await screen.findByRole('button', { name: 'Update & Restart' }));
    expect(api.system.updateStart).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update and Restart' }));
    await waitFor(() => expect(api.system.updateStart).toHaveBeenCalledWith('v0.1.0'));
  });

  it('shows the command where one click cannot update', async () => {
    open(check, { supported: false, reason: 'Not here', phase: 'idle' });
    await waitFor(() => expect(screen.getByText(/install\.sh --version/)).toBeVisible());
    expect(screen.queryByRole('button', { name: 'Update & Restart' })).toBeNull();
  });

  it('says why it cannot tell', async () => {
    open({ ...check, latest: null, updateAvailable: null, reason: 'unreachable', detail: 'ENOTFOUND' });
    expect(await screen.findByText(/Could not reach GitHub/)).toBeInTheDocument();
    expect(screen.getByText('ENOTFOUND')).toBeInTheDocument();
  });

  it('shows three changes, and the rest on a click', async () => {
    open(check);
    await screen.findByText('three');
    expect(screen.queryByText('four')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 4' }));
    expect(screen.getByText('four')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('four')).toBeNull();
  });
});
