import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { isCancelled, useProof } from '../src/routes/settings/useProof.js';
import { renderWithProviders } from './web-utils.js';

const refusal = (code: string) => Object.assign(new Error(code), { code });

function Page({ call }: { call: (proof: object) => Promise<string> }) {
  const [result, setResult] = useState('');
  const proof = useProof({ title: 'Sure?', warning: 'Careful', confirmLabel: 'Go' });
  return (
    <>
      <button type="button" onClick={() => void proof.ask(call).then(setResult, (err) => setResult(isCancelled(err) ? 'cancelled' : String(err.message)))}>
        Start
      </button>
      <output>{result}</output>
      {proof.dialog}
    </>
  );
}
const start = async (call: (proof: object) => Promise<string>) => {
  const user = userEvent.setup();
  renderWithProviders(<Page call={call} />);
  await user.click(screen.getByRole('button', { name: 'Start' }));
  return user;
};
const shows = (text: string) => waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text));

describe('useProof', () => {
  it('opens nothing when the server asks for nothing, and passes other errors on', async () => {
    const call = vi.fn().mockResolvedValueOnce('saved').mockRejectedValueOnce(new Error('Slug is taken'));
    const user = await start(call);
    await shows('saved');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await shows('Slug is taken');
    expect(screen.queryByText('Sure?')).toBeNull();
  });

  it('asks for the password, then for the code, and answers with the result', async () => {
    const call = vi.fn().mockRejectedValueOnce(refusal('reauth_required')).mockRejectedValueOnce(refusal('totp_required')).mockResolvedValueOnce('saved');
    const user = await start(call);
    await user.type(await screen.findByLabelText('Your password'), 'mine');
    await user.click(screen.getByRole('button', { name: 'Go' }));
    await user.type(await screen.findByLabelText('Code from your authenticator app'), '123456');
    await user.click(screen.getByRole('button', { name: 'Go' }));
    await shows('saved');
    expect(call.mock.calls).toEqual([[{}], [{ password: 'mine' }], [{ password: 'mine', code: '123456' }]]);
    expect(screen.queryByText('Sure?')).toBeNull();
  });

  it('closing the dialog ends the call', async () => {
    const call = vi.fn().mockRejectedValue(refusal('totp_required'));
    const user = await start(call);
    expect(await screen.findByLabelText('Code from your authenticator app')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await shows('cancelled');
    expect(call).toHaveBeenCalledTimes(1);
  });
});
