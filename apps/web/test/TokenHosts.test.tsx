import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Source } from '@ninedeploy/sdk';
import { TokenHosts } from '../src/components/TokenHosts.js';
import { api } from '../src/lib/api.js';
import { Sources } from '../src/routes/Sources.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAuth: vi.fn(() => ({ user: { id: 1, isOperator: true }, loading: false })),
}));

const source = (over: Partial<Source> = {}) => ({ id: 4, name: 'work', type: 'github', hasToken: true, hasDeployKey: false, baseUrl: null, tokenHosts: [], createdAt: 'x', ...over }) as unknown as Source;
const show = (over: Partial<Source> = {}) => renderWithProviders(<TokenHosts source={source(over)} />);
const edit = () => fireEvent.click(screen.getByRole('button', { name: 'Edit the allowed hosts of work' }));
const field = () => screen.getByLabelText('Other hosts that may get the token');

describe('TokenHosts', () => {
  beforeEach(() => mockOf(api.sources.update).mockResolvedValue(source() as never));

  it.each([
    [{}, 'The token goes only to github.com.'],
    [{ tokenHosts: ['ghe.corp'] }, 'The token goes only to github.com, ghe.corp.'],
    [{ type: 'gitlab', baseUrl: 'https://git.corp:8443/x' }, 'The token goes only to git.corp.'],
    [{ type: 'gitlab', baseUrl: 'not an address' }, 'The token goes only to gitlab.com.'],
    [{ type: 'custom' }, 'The token goes only to the server of the first repository you save with this source.'],
  ])('says where the token goes: %j', (over, text) => {
    const { container } = show(over as Partial<Source>);
    expect(container).toHaveTextContent(text);
  });

  it('is absent on an older panel and for a source without a token', () => {
    expect(show({ tokenHosts: undefined }).container).not.toHaveTextContent('The token goes');
    expect(show({ hasToken: false }).container).not.toHaveTextContent('The token goes');
  });

  it('saves the other hosts as a list, and an empty field clears it', async () => {
    show({ tokenHosts: ['old.example'] });
    edit();
    expect(field()).toHaveValue('old.example');
    fireEvent.change(field(), { target: { value: ' ghe.corp,  git.example.com ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.sources.update).toHaveBeenCalledWith(4, { tokenHosts: ['ghe.corp', 'git.example.com'] }));
    await waitFor(() => expect(screen.queryByLabelText('Other hosts that may get the token')).not.toBeInTheDocument());
    edit();
    fireEvent.change(field(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.sources.update).toHaveBeenLastCalledWith(4, { tokenHosts: [] }));
  });

  it('keeps what was typed when the server refuses it, and says why', async () => {
    mockOf(api.sources.update).mockRejectedValueOnce(new Error('Expected a host name such as git.example.com'));
    show({ type: 'custom' });
    edit();
    fireEvent.change(field(), { target: { value: 'https://x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Expected a host name');
    expect(field()).toHaveValue('https://x');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('is on the card of the Sources page', async () => {
    mockOf(api.sources.list).mockResolvedValue([source()] as never);
    renderWithProviders(<Sources />);
    expect(await screen.findByRole('button', { name: 'Edit the allowed hosts of work' })).toBeInTheDocument();
  });
});
