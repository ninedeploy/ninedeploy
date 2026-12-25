import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ prompt: vi.fn(), promptHidden: vi.fn() }));
vi.mock('../src/prompts.js', () => h);

import { ssoAddAction } from '../src/commands/sso.js';
import { withProof } from '../src/lib/proof.js';

const refusal = (code: string) => Object.assign(new Error(code), { code });

describe('withProof', () => {
  beforeEach(() => {
    h.prompt.mockReset().mockResolvedValue('123456');
    h.promptHidden.mockReset().mockResolvedValue('mine');
  });

  it('asks for nothing when the server does not', async () => {
    await expect(withProof(async (proof) => proof)).resolves.toBeUndefined();
    expect(h.promptHidden).not.toHaveBeenCalled();
  });

  it('asks for the code alone soon after a sign-in', async () => {
    const call = vi.fn().mockRejectedValueOnce(refusal('totp_required')).mockResolvedValueOnce('done');
    await expect(withProof(call)).resolves.toBe('done');
    expect(call).toHaveBeenLastCalledWith({ code: '123456' });
    expect(h.promptHidden).not.toHaveBeenCalled();
  });

  it('asks once for each: a refusal that repeats ends it', async () => {
    const call = vi.fn().mockRejectedValue(refusal('reauth_required'));
    await expect(withProof(call)).rejects.toThrow('reauth_required');
    expect(call).toHaveBeenCalledTimes(2);
    h.prompt.mockResolvedValue('  ');
    const code = vi.fn().mockRejectedValue(refusal('totp_required'));
    await expect(withProof(code)).rejects.toThrow('totp_required');
    expect(code).toHaveBeenCalledTimes(1);
  });

  it('`sso add` sends the proof with the provider', async () => {
    const addProvider = vi.fn().mockRejectedValueOnce(refusal('reauth_required')).mockResolvedValueOnce({ ok: true, id: 1 });
    await ssoAddAction({ sso: { addProvider } } as never, 'oidc', 'corp', { a: 1 });
    expect(addProvider.mock.calls).toEqual([[{ type: 'oidc', name: 'corp', config: { a: 1 } }], [{ type: 'oidc', name: 'corp', config: { a: 1 }, password: 'mine' }]]);
  });
});
