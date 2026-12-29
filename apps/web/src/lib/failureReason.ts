import { NineDeployError } from '@ninedeploy/sdk';
import type { Translate } from './i18n.js';

/** Why a call failed, in words for the person at the screen; undefined when nothing is known. */
export function failureReason(cause: unknown, t: Translate): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  // fetch rejects with a TypeError ("Failed to fetch") when no answer came at all.
  if (cause instanceof TypeError) return t('The panel did not answer. Check the connection and try again.');
  if (cause.message === 'Internal server error') return t('The panel ran into an error of its own. Its log has the details.');
  return cause.message.slice(0, 400) || undefined;
}

/** The error of an answer that was not ok, for a call made without the SDK (downloads). */
export async function answerError(res: Response): Promise<Error> {
  const body: unknown = await Promise.resolve().then(() => res.json()).catch(() => null);
  return NineDeployError.fromBody(res.status, body);
}
