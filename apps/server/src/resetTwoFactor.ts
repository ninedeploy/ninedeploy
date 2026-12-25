import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditLog, createDb, type DB, sql, users } from '@ninedeploy/db';
import { config } from './config.js';
import { turnOffSecondFactor } from './lib/secondFactor.js';

/**
 * Turn two-factor sign-in off for one account, from the server itself: for the
 * operator who lost both the authenticator app and the recovery codes and has
 * nobody to do it in the panel.
 *
 *   node apps/server/dist/resetTwoFactor.js you@example.com
 *
 * Whoever can run this can read the database anyway, so it asks for no proof.
 * It works beside a running panel, starts none and applies no migration.
 */
export async function resetTwoFactor(db: DB, email: string): Promise<{ ok: boolean; message: string }> {
  const user = await db.query.users.findFirst({ where: sql`lower(${users.email}) = lower(${email})` });
  if (!user) return { ok: false, message: `No account has the address ${email}. Nothing was changed.` };
  if (!user.totpEnabled) return { ok: false, message: `Two-factor sign-in is already off for ${user.email}. Nothing was changed.` };
  await turnOffSecondFactor(db, user.id);
  await db.insert(auditLog).values({ userId: null, action: 'user.2fa_reset', entity: user.email, meta: { from: 'server' } });
  return { ok: true, message: `Two-factor sign-in is off for ${user.email}, and every session has ended. Sign in with the password, then turn it on again in Settings → Account.` };
}

/* v8 ignore start */
async function main(): Promise<void> {
  const [email, ...rest] = process.argv.slice(2);
  if (!email || rest.length > 0 || !email.includes('@')) {
    console.error('Usage: node apps/server/dist/resetTwoFactor.js <email>');
    process.exitCode = 1;
    return;
  }
  const file = config.paths.dbFile.replace(/^file:/, '');
  // Opening a path that is not there would create an empty database.
  if (!existsSync(file)) {
    console.error(`There is no panel database at ${file}. Run this in the folder of the panel, or in its container.`);
    process.exitCode = 1;
    return;
  }
  const { db, client, ready } = createDb({ url: config.dbUrl });
  try {
    await ready;
    const { ok, message } = await resetTwoFactor(db, email);
    (ok ? console.log : console.error)(message);
    if (!ok) process.exitCode = 1;
  } finally {
    client?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
/* v8 ignore stop */
