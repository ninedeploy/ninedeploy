import type { StepUpWithCode } from '@ninedeploy/schemas';
import { prompt, promptHidden } from '../prompts.js';

/**
 * Run a call that may need your own password, and with two-factor on a code:
 * each is asked for only when the server says so, and never taken from argv.
 * Soon after a sign-in the server may want the code alone.
 */
export async function withProof<T>(call: (proof?: StepUpWithCode) => Promise<T>): Promise<T> {
  let proof: StepUpWithCode | undefined;
  for (;;) {
    try {
      return await call(proof);
    } catch (err) {
      const refusal = (err as { code?: string } | null)?.code;
      if (refusal === 'reauth_required' && proof?.password === undefined) {
        proof = { ...proof, password: await promptHidden('Your own password') };
      } else if (refusal === 'totp_required' && !proof?.code && !proof?.recoveryCode) {
        const code = (await prompt('Two-factor code (or a recovery code)')).trim();
        // Nothing typed: the same call again would only ask again.
        if (!code) throw err;
        proof = { ...proof, ...(/^\d{6}$/.test(code) ? { code } : { recoveryCode: code }) };
      } else {
        throw err;
      }
    }
  }
}
