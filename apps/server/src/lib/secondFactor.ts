import { and, eq, type SQL, sql } from 'drizzle-orm';
import { type DB, type User, users } from '@ninedeploy/db';
import type { StepUpWithCode } from '@ninedeploy/schemas';
import { audit } from './audit.js';
import { badRequest, HttpError, unauthorized } from './errors.js';
import { isLocked, recordFailure, recordSuccess } from './loginLockout.js';
import { clearRecoveryCodes, consumeRecoveryCode, remainingRecoveryCodes } from './recoveryCodes.js';
import { revokeAllSessions } from './sessions.js';
import { assertStepUp } from './stepUp.js';
import { consumeTotpCode } from './totpReplay.js';

/**
 * Codes tried from a signed-in session: five wrong ones refuse the source for
 * 15 minutes, or a stolen session and the password could try codes at the pace
 * of the rate limit. The rules are those of sign-in, the count is its own:
 * anyone can fill the sign-in one with wrong passwords, and would then keep the
 * signed-in owner from managing two-factor.
 */
export async function tryCode(db: DB, user: User, ip: string, accepts: () => Promise<boolean>, refusal: [message: string, code: string]): Promise<void> {
  const key = `2fa:${user.id}`;
  if (isLocked(key, ip)) throw new HttpError(429, 'second_factor_locked', 'Too many wrong codes. Try again in 15 minutes.');
  if (!(await accepts())) {
    if (recordFailure(key, ip)) void audit(db, user.id, 'auth.lockout', user.email);
    throw badRequest(...refusal);
  }
  recordSuccess(key, ip);
}

/** Spend the second proof of a signed-in account with 2FA on: a code of its authenticator app, or a recovery code. */
export async function spendSecondProof(db: DB, user: User, ip: string, input: { code?: string; recoveryCode?: string }, meta: Record<string, unknown> = {}): Promise<void> {
  const { code, recoveryCode } = input;
  if (code) {
    await tryCode(db, user, ip, () => consumeTotpCode(db, user, code), ['Invalid two-factor code', 'totp_invalid']);
  } else if (recoveryCode) {
    await tryCode(db, user, ip, () => consumeRecoveryCode(db, user.id, recoveryCode), ['Invalid recovery code', 'recovery_code_invalid']);
    void audit(db, user.id, 'auth.recovery_code_used', user.email, { remaining: await remainingRecoveryCodes(db, user.id), ...meta });
  } else {
    throw badRequest('Enter a code from the authenticator app you use now, or a recovery code', 'totp_required');
  }
}

/**
 * The person signed in is present: their password (or a sign-in of the last 10
 * minutes, for an account that has none), and with 2FA on a code too.
 */
export async function assertPresent(db: DB, req: { headers: { authorization?: string }; ip: string }, user: User, input: StepUpWithCode, meta?: Record<string, unknown>): Promise<void> {
  await assertStepUp(db, req, user, input.password);
  if (user.totpEnabled) await spendSecondProof(db, user, req.ip, input, meta);
}

/** For the routes that check the caller's proof: guessing a password or a code is slowed as at sign-in. */
export const PROOF_LIMIT = { max: 20, timeWindow: '1 minute' };

/**
 * `assertPresent` for the account that makes the request. For what outlives a
 * session or leads to a new one: a way to sign in, or where the mail with the
 * password reset links goes. A stolen session alone must not be enough.
 */
export async function assertCallerPresent(
  db: DB,
  req: { headers: { authorization?: string }; ip: string; user: { id: number } | null },
  input: StepUpWithCode,
  meta?: Record<string, unknown>,
): Promise<void> {
  const caller = req.user && (await db.query.users.findFirst({ where: eq(users.id, req.user.id) }));
  if (!caller) throw unauthorized();
  await assertPresent(db, req, caller, input, meta);
}

/**
 * Turn an account's 2FA off: the app, a replacement under way and the recovery
 * codes go, and every session ends. The password, passkeys and API tokens stay.
 * False when `onlyIf` does not hold, and then nothing has changed.
 */
export async function turnOffSecondFactor(db: DB, userId: number, onlyIf?: SQL): Promise<boolean> {
  const off = await db
    .update(users)
    .set({ totpEnabled: false, totpSecretEncrypted: null, totpPendingSecretEncrypted: null, tokenVersion: sql`${users.tokenVersion} + 1` })
    .where(and(eq(users.id, userId), onlyIf))
    .returning({ id: users.id });
  if (off.length === 0) return false;
  await revokeAllSessions(db, userId);
  await clearRecoveryCodes(db, userId);
  return true;
}
