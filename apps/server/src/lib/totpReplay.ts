import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { users, type DB } from '@ninedeploy/db';
import { decrypt, encrypt } from './crypto.js';
import { verifyTotpStep } from './totp.js';

/**
 * L-10: spend a TOTP code so it cannot be replayed.
 *
 * `verifyTotp` alone accepts a code for the whole ±1-step window — 90 seconds
 * during which the same six digits authenticate again. That is the window a
 * phishing proxy or a shoulder-surfer works in, and per-account lockout does
 * not help: the attacker is not guessing, they have the code.
 *
 * The fix is one monotonic counter per user (`users.totp_last_step`). A code
 * is accepted only if its step is strictly greater than the last one spent,
 * and the claim is made by a CONDITIONAL UPDATE, so two requests arriving with
 * the same code in the same tick cannot both win — SQLite serialises the
 * writes and the loser gets zero rows back. (This mirrors how single-use
 * password-reset tokens are claimed elsewhere in this codebase.)
 */
export async function consumeTotpCode(
  db: DB,
  user: { id: number; totpSecretEncrypted: string | null },
  code: string,
  timestampMs = Date.now(),
): Promise<boolean> {
  if (!user.totpSecretEncrypted) return false;

  const step = verifyTotpStep(decrypt(user.totpSecretEncrypted), code, timestampMs);
  if (step === null) return false;

  const claimed = await db
    .update(users)
    .set({ totpLastStep: step })
    .where(
      and(
        eq(users.id, user.id),
        eq(users.totpSecretEncrypted, user.totpSecretEncrypted),
        // strictly newer than whatever was last spent; NULL = nothing spent yet
        or(isNull(users.totpLastStep), lt(users.totpLastStep, sql`${step}`)),
      ),
    )
    .returning({ id: users.id });

  return claimed.length > 0;
}

/** A replacement that is not confirmed within this time has to be started again. */
export const PENDING_TOTP_TTL_MS = 15 * 60 * 1000;

/** The stored form of a new app's secret until it is confirmed: when it was made, and the secret. */
export const sealPendingTotp = (secret: string, timestampMs = Date.now()): string => encrypt(`${timestampMs}:${secret}`);

/** The secret that waits to be confirmed, or null when it is too old. */
export function openPendingTotp(sealed: string, timestampMs = Date.now()): string | null {
  const [, madeAt, secret] = /^(\d+):(.+)$/.exec(decrypt(sealed)) ?? [];
  return secret && timestampMs - Number(madeAt) <= PENDING_TOTP_TTL_MS ? secret : null;
}

/**
 * Put a confirmed new authenticator app in the place of the old one.
 *
 * Only a code of the PENDING secret counts, never one of the app in use: that
 * would install a secret nobody has shown to hold, and lock the owner out. The
 * UPDATE is conditional on the pending value that was read, so of two confirms
 * one wins, and a setup started meanwhile ends this one. Steps are counted per
 * secret, so the old app's last step does not hold; the confirming code is
 * spent with the swap and cannot sign in afterwards.
 */
export async function confirmPendingTotp(
  db: DB,
  user: { id: number; totpPendingSecretEncrypted: string | null },
  code: string,
  timestampMs = Date.now(),
): Promise<boolean> {
  const pending = user.totpPendingSecretEncrypted;
  if (!pending) return false;
  const secret = openPendingTotp(pending, timestampMs);
  if (!secret) return false;
  const step = verifyTotpStep(secret, code, timestampMs);
  if (step === null) return false;
  const swapped = await db
    .update(users)
    .set({ totpSecretEncrypted: encrypt(secret), totpPendingSecretEncrypted: null, totpLastStep: step })
    .where(and(eq(users.id, user.id), eq(users.totpEnabled, true), eq(users.totpPendingSecretEncrypted, pending)))
    .returning({ id: users.id });
  return swapped.length > 0;
}
