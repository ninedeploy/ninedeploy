import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, deferred, renderWithProviders } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    env: {
      list: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
    },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

import { ToastProvider } from '../src/components/Toast.js';
import { EnvCard } from '../src/components/EnvCard.js';

const VARS = [
  { id: 1, key: 'PORT', value: '3000', isSecret: false },
  { id: 2, key: 'API_KEY', value: 'hunter2', isSecret: true },
];

function renderCard() {
  return renderWithProviders(<EnvCard serviceId={7} />, {
    queryClient: createQueryClient(),
  });
}

/** Locate the Add submit button inside the new-env form. */
function getAddButton() {
  return screen.getByRole('button', { name: 'Add variable' });
}

/** Locate the <form> element wrapping the new-variable inputs. */
function getAddForm() {
  return document.querySelector('form') as HTMLFormElement;
}

describe('EnvCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.api.env.list.mockResolvedValue(VARS);
    apiMock.api.env.create.mockResolvedValue({ id: 3, key: 'K', value: 'v', isSecret: false });
    apiMock.api.env.update.mockResolvedValue({ id: 1, key: 'PORT', value: '8080', isSecret: false });
    apiMock.api.env.remove.mockResolvedValue(undefined);
  });

  it('shows a skeleton while loading', () => {
    apiMock.api.env.list.mockReturnValue(new Promise(() => {}));
    const { container } = renderCard();
    expect(container.querySelector('.nd-shimmer, .animate-pulse')).not.toBeNull();
  });

  it('shows an empty state when there are no variables', async () => {
    apiMock.api.env.list.mockResolvedValue([]);
    renderCard();
    await waitFor(() => expect(screen.getByText('No environment variables.')).toBeInTheDocument());
  });

  it('r562: a failed load shows an error with retry, not "no variables", and locks the raw editor', async () => {
    apiMock.api.env.list.mockRejectedValueOnce(new Error('HTTP 500'));
    renderCard();
    expect(await screen.findByText('Could not load environment variables')).toBeInTheDocument();
    expect(screen.queryByText('No environment variables.')).toBeNull();
    // The raw editor diffs against the loaded list — over an unloaded one,
    // Apply would delete every existing variable. It must be unreachable.
    const rawToggle = screen.getByRole('button', { name: /Edit as \.env/ });
    expect(rawToggle).toBeDisabled();
    fireEvent.click(rawToggle);
    expect(screen.queryByLabelText('Raw .env content')).toBeNull();
    // Retry recovers.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('PORT')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Edit as \.env/ })).not.toBeDisabled();
  });

  it('renders the variable rows with secret markers', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    expect(screen.getByText('API_KEY')).toBeInTheDocument();
    expect(screen.getByText('secret')).toBeInTheDocument();
    const passwordInputs = document.querySelectorAll('input[type="password"]');
    expect(passwordInputs.length).toBeGreaterThan(0);
  });

  it('0.16.13: marks values a protected lane keeps from this caller', async () => {
    apiMock.api.env.list.mockResolvedValue([{ id: 7, key: 'DATABASE_URL', value: '', isSecret: false, hidden: true }]);
    renderCard();
    expect(await screen.findByText('DATABASE_URL')).toBeInTheDocument();
    expect(screen.getByText(/This service is in a protected lane/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('•••• protected lane')).toHaveAttribute('type', 'password');
  });

  it('adds a new variable on submit', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const keyInput = screen.getByPlaceholderText('KEY') as HTMLInputElement;
    const valueInput = screen.getByPlaceholderText('value') as HTMLInputElement;
    await act(async () => {
      await user.type(keyInput, 'FOO');
      await user.type(valueInput, 'bar');
    });
    await waitFor(() => {
      expect(keyInput.value).toBe('FOO');
      expect(valueInput.value).toBe('bar');
      expect(getAddButton()).not.toBeDisabled();
    });
    await act(async () => {
      fireEvent.submit(getAddForm());
    });
    await waitFor(() =>
      expect(apiMock.api.env.create).toHaveBeenCalledWith(7, { key: 'FOO', value: 'bar', isSecret: false }),
    );
    expect(screen.getByPlaceholderText('KEY')).toHaveValue('');
    expect(screen.getByPlaceholderText('value')).toHaveValue('');
  });

  // N10: the browser journeys found these controls without a name: the add
  // button is an icon, and a placeholder leaves with the first character typed.
  it('N10: keeps a name on the new-variable fields and button, and names each value after its key', async () => {
    const user = userEvent.setup();
    renderCard();
    await screen.findByDisplayValue('3000');
    const key = screen.getByRole('textbox', { name: 'Key' });
    await user.type(key, 'GREETING');
    expect(key).toHaveAccessibleName('Key');
    expect(screen.getByRole('textbox', { name: 'Value' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add variable' })).toBeInTheDocument();
    // A secret's value field is a password input; it is named the same way.
    await user.click(screen.getByRole('checkbox', { name: /Secret/ }));
    expect(screen.getByLabelText('Secret value')).toHaveAttribute('type', 'password');
    // An existing variable's value is named after its key, placeholder or not.
    expect(screen.getByLabelText('Value of PORT')).toHaveValue('3000');
    expect(screen.getByLabelText('Value of API_KEY')).toHaveAttribute('type', 'password');
  });

  it('splits a pasted KEY=VALUE over both fields, and leaves a plain name alone', async () => {
    apiMock.api.env.list.mockResolvedValue([]);
    renderCard();
    const name = await screen.findByRole('textbox', { name: 'Key' });
    const paste = (text: string) => fireEvent.paste(name, { clipboardData: { getData: () => text } });
    expect(paste('JUST_A_NAME')).toBe(true);
    expect(paste('API_URL="https://api.example.com?a=b"')).toBe(false);
    expect(name).toHaveValue('API_URL');
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('https://api.example.com?a=b');
  });

  it('puts a pasted .env below what is there, and says what Apply will do', async () => {
    apiMock.api.env.list.mockResolvedValue([{ id: 1, key: 'OLD', value: '1', isSecret: false }, { id: 2, key: 'KEEP', value: '2', isSecret: false }] as never);
    renderCard();
    await screen.findByText('OLD');
    fireEvent.paste(screen.getByRole('textbox', { name: 'Key' }), { clipboardData: { getData: () => 'KEEP=9\nNEW=3' } });
    const text = screen.getByRole('textbox', { name: 'Raw .env content' });
    expect(text).toHaveValue('OLD=1\nKEEP=2\nKEEP=9\nNEW=3');
    expect(screen.getByRole('status')).toHaveTextContent('1 new, 1 changed, 0 deleted');
    fireEvent.change(text, { target: { value: 'KEEP=2' } });
    expect(screen.getByRole('status')).toHaveTextContent('0 new, 0 changed, 1 deleted: OLD');
  });

  it('says that a saved variable waits for the next deploy, for a service only', async () => {
    apiMock.api.env.list.mockResolvedValue([]);
    renderCard();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Key' }), { target: { value: 'A' } });
    expect(screen.queryByText(/next deploy/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    expect(await screen.findByText('Saved. The running app gets the change with the next deploy.')).toBeInTheDocument();
  });

  it('adds a secret variable when the checkbox is checked', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const keyInput = screen.getByPlaceholderText('KEY') as HTMLInputElement;
    const valueInput = screen.getByPlaceholderText('value') as HTMLInputElement;
    await act(async () => {
      await user.type(keyInput, 'SEC');
      await user.type(valueInput, 'x');
      await user.click(screen.getByRole('checkbox'));
    });
    expect(screen.getByPlaceholderText('secret value')).toBeInTheDocument();
    await waitFor(() => {
      expect(keyInput.value).toBe('SEC');
      expect(getAddButton()).not.toBeDisabled();
    });
    await act(async () => {
      fireEvent.submit(getAddForm());
    });
    await waitFor(() =>
      expect(apiMock.api.env.create).toHaveBeenCalledWith(7, { key: 'SEC', value: 'x', isSecret: true }),
    );
  });

  it('does not submit when the key is empty', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText('value'), 'v');
    expect(getAddButton()).toBeDisabled();
    fireEvent.submit(getAddForm());
    expect(apiMock.api.env.create).not.toHaveBeenCalled();
  });

  it('disables the add button while a create is pending', async () => {
    const d = deferred();
    apiMock.api.env.create.mockReturnValue(d.promise);
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText('KEY'), 'FOO');
    await waitFor(() => expect(getAddButton()).toBeEnabled());
    fireEvent.submit(getAddForm());
    await waitFor(() => expect(getAddButton()).toBeDisabled());
    d.resolve({ id: 9, key: 'FOO', value: 'b', isSecret: false });
  });

  it('r217: a refused add keeps what was typed', async () => {
    apiMock.api.env.create.mockRejectedValueOnce(new Error('key must match [A-Z_][A-Z0-9_]*'));
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText('KEY'), 'my-key');
    fireEvent.submit(getAddForm());
    await waitFor(() => expect(apiMock.api.env.create).toHaveBeenCalled());
    await waitFor(() => expect(getAddButton()).toBeEnabled());
    expect(screen.getByPlaceholderText('KEY')).toHaveValue('my-key');
  });

  it('saves an edited draft with the save button', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const input = screen.getByDisplayValue('3000');
    const row = input.closest('div.flex.items-center') as HTMLElement;
    await user.type(input, 'X');
    await user.click(within(row).getByTitle('Save'));
    await waitFor(() =>
      expect(apiMock.api.env.update).toHaveBeenCalledWith(7, 1, {
        key: 'PORT',
        value: expect.stringContaining('3000'),
        isSecret: false,
      }),
    );
  });

  it('sends isSecret: true when saving an edit on a secret row', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('API_KEY')).toBeInTheDocument());
    const input = screen.getByPlaceholderText('•••• hidden');
    const row = input.closest('div.flex.items-center') as HTMLElement;
    await user.type(input, '9');
    await user.click(within(row).getByTitle('Save'));
    await waitFor(() =>
      // The classification must ride along on the PATCH — the server preserves
      // it when omitted, but a missing field is exactly how secrets used to be
      // silently demoted to plain vars.
      expect(apiMock.api.env.update).toHaveBeenCalledWith(7, 2, {
        key: 'API_KEY',
        value: expect.stringContaining('hunter2'),
        isSecret: true,
      }),
    );
  });

  it('toasts the failure when a save is rejected', async () => {
    const user = userEvent.setup();
    renderWithProviders(<EnvCard serviceId={7} />, {
      queryClient: createQueryClient(),
      wrapper: (children) => <ToastProvider>{children}</ToastProvider>,
    });
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const input = screen.getByDisplayValue('3000');
    const row = input.closest('div.flex.items-center') as HTMLElement;
    apiMock.api.env.update.mockRejectedValueOnce(new Error('409'));
    await user.type(input, 'X');
    await user.click(within(row).getByTitle('Save'));
    // A silent failure left users believing the edit had landed — the toast
    // makes the rejection visible.
    expect(await screen.findByText('Could not save the variable')).toBeInTheDocument();
  });

  it('treats a cleared draft as a real edit (value can be blanked)', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const input = screen.getByDisplayValue('3000');
    const row = input.closest('div.flex.items-center') as HTMLElement;
    expect(within(row).getByTitle('Save')).toBeDisabled();
    await user.clear(input);
    // Clearing is a legitimate edit now — Save enables and the field stays empty.
    expect(within(row).getByTitle('Save')).toBeEnabled();
    expect(input).toHaveValue('');
  });

  it('deletes a variable with the delete button', async () => {
    const user = userEvent.setup();
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    const input = screen.getByDisplayValue('3000');
    const row = input.closest('div.flex.items-center') as HTMLElement;
    await user.click(within(row).getByTitle('Delete'));
    // Asked first: the value cannot be brought back.
    expect(apiMock.api.env.remove).not.toHaveBeenCalled();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(apiMock.api.env.remove).toHaveBeenCalledWith(7, 1));
  });

  it('filters the variable list once there are more than five rows', async () => {
    apiMock.api.env.list.mockResolvedValue(
      Array.from({ length: 7 }, (_, i) => ({ id: i + 1, key: `VAR_${i}`, value: String(i), isSecret: false })),
    );
    const user = userEvent.setup();
    renderCard();
    // With >5 variables the filter input appears and every row renders.
    const filter = await screen.findByPlaceholderText('Filter keys…');
    expect(screen.getByText('VAR_0')).toBeInTheDocument();
    expect(screen.getByText('VAR_6')).toBeInTheDocument();
    await user.type(filter, 'var_3');
    // Case-insensitive substring match keeps only VAR_3.
    expect(screen.queryByText('VAR_0')).not.toBeInTheDocument();
    expect(screen.getByText('VAR_3')).toBeInTheDocument();
  });

  // ── Raw .env text mode ──────────────────────────────────────────────────

  it('round-trips an edited .env through create / update / remove on apply', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit as .env' }));
    // Entering raw mode pre-fills the textarea with the current variables.
    const text = screen.getByLabelText('Raw .env content') as HTMLTextAreaElement;
    expect(text.value).toBe('PORT=3000\nAPI_KEY=hunter2');

    fireEvent.change(text, { target: { value: 'PORT=8080\nNEW_FLAG=1\n# trailing comment\nexport OLD_STYLE="quoted"' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply 3 vars/ }));

    await waitFor(() => {
      expect(apiMock.api.env.update).toHaveBeenCalledWith(7, 1, { key: 'PORT', value: '8080' });
      expect(apiMock.api.env.create).toHaveBeenCalledWith(7, { key: 'NEW_FLAG', value: '1', isSecret: false });
      // export prefix and surrounding quotes are syntactic, not stored.
      expect(apiMock.api.env.create).toHaveBeenCalledWith(7, { key: 'OLD_STYLE', value: 'quoted', isSecret: false });
      // API_KEY no longer exists in the pasted text → deleted.
      expect(apiMock.api.env.remove).toHaveBeenCalledWith(7, 2);
    });
  });

  it('refetches the table after a partially applied .env edit fails (r297)', async () => {
    // The create lands but the update is refused: the table must not keep
    // showing the pre-edit rows for what was in fact saved.
    const create = deferred<unknown>();
    apiMock.api.env.create.mockReturnValueOnce(create.promise);
    apiMock.api.env.update.mockRejectedValueOnce(new Error('refused'));
    renderWithProviders(<EnvCard serviceId={7} />, {
      queryClient: createQueryClient(),
      wrapper: (children) => <ToastProvider>{children}</ToastProvider>,
    });
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    expect(apiMock.api.env.list).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Edit as .env' }));
    const text = screen.getByLabelText('Raw .env content') as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: 'PORT=8080\nAPI_KEY=hunter2\nNEW_FLAG=1' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply 3 vars/ }));
    await waitFor(() => expect(apiMock.api.env.update).toHaveBeenCalled());
    // Still waiting on the create: nothing is reported (or refetched) yet.
    expect(screen.queryByText(/Could not apply the .env edit/)).not.toBeInTheDocument();

    await act(async () => create.resolve({ id: 3, key: 'NEW_FLAG', value: '1', isSecret: false }));
    expect(await screen.findByText(/Could not apply the .env edit/)).toBeInTheDocument();
    await waitFor(() => expect(apiMock.api.env.list).toHaveBeenCalledTimes(2));
  });

  it('blocks Apply and lists problems when a line is malformed', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('PORT')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit as .env' }));
    const text = screen.getByLabelText('Raw .env content') as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: 'GOOD=1\nthis line has no equals' } });

    expect(screen.getByText(/Line 2: expected KEY=VALUE/)).toBeInTheDocument();
    const apply = screen.getByRole('button', { name: /Apply/ });
    expect(apply).toBeDisabled();

    // Fixing the line re-enables saving.
    fireEvent.change(text, { target: { value: 'GOOD=1' } });
    expect(screen.getByRole('button', { name: /Apply 1 var\b/ })).toBeEnabled();
  });
});
