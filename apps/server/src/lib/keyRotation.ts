import { and, type Column, eq, getTableName, type SQL, sql } from 'drizzle-orm';
import {
  backupDestinations,
  backups,
  configEntries,
  databases,
  deploymentReleaseRecords,
  envVars,
  githubApps,
  logDrains,
  logDrainBatches,
  notificationChannels,
  oidcProviders,
  previewEnvVars,
  primaryTransitions,
  secretProviders,
  servers,
  serviceFiles,
  serviceSourceMaps,
  settings,
  sources,
  swarmTransitions,
  ssoProviders,
  tlsCertificates,
  tunnels,
  users,
  webhooks,
  type DB,
  type PrimaryRuntimeSnapshot,
} from '@ninedeploy/db';
import { activeKeyVersion, reencrypt } from './crypto.js';
import { conflict } from './errors.js';
import { createLogger } from './log.js';

const log = createLogger('KeyRotation');

/**
 * Rotations before 0.24.6 skipped service files and source maps. Where the old
 * key is gone since, such a row cannot be read by anyone: it is left as it is
 * and named, so that it does not stop the rotation of every other secret.
 */
function reencryptReadable(what: string, id: number, value: string): string | null {
  try {
    return reencrypt(value);
  } catch (err) {
    log.warn(`${what} #${id} cannot be read with any configured master key and was left as it is: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Single registry of every encrypted column in the schema. `rotateSecrets`
 * walks it, so adding a new encrypted column is a one-line change here —
 * forgetting it silently leaves that secret on the retired key forever.
 *
 * The id-keyed loop cannot reach the two string-keyed stores — the settings
 * table and the config center's `config_entries` — because their rows have no
 * `id` and hold mostly PLAINTEXT values. `rotateKeyedStoreSecrets` covers them
 * with an explicit key list; the same one-line-change rule applies there.
 *
 * Each entry selects the row id + the encrypted value(s) from the table, and
 * maps them back onto the column name(s) for the UPDATE. `re` keeps nulls
 * (nullable columns) as-is so they are never passed through `reencrypt`.
 */
const ENCRYPTED_COLUMNS = [
  {
    table: primaryTransitions,
    select: { id: primaryTransitions.id, v: primaryTransitions.previous },
    pick: (r: { id: number; v: PrimaryRuntimeSnapshot | null }) => r.v?.native ? { previous: { ...r.v, native: reencrypt(r.v.native) } } : {},
  },
  {
    table: swarmTransitions,
    select: { id: swarmTransitions.id, v: swarmTransitions.payloadEncrypted },
    pick: (r: { id: number; v: string }) => ({ payloadEncrypted: reencrypt(r.v) }),
  },
  {
    table: logDrainBatches,
    select: { id: logDrainBatches.id, v: logDrainBatches.payloadEncrypted },
    pick: (r: { id: number; v: string }) => ({ payloadEncrypted: reencrypt(r.v) }),
  },
  {
    table: deploymentReleaseRecords,
    select: { id: deploymentReleaseRecords.id, v: deploymentReleaseRecords.payloadEncrypted },
    pick: (r: { id: number; v: string }) => ({ payloadEncrypted: reencrypt(r.v) }),
  },
  {
    table: envVars,
    select: { id: envVars.id, v: envVars.valueEncrypted },
    pick: (r: { id: number; v: string }) => ({ valueEncrypted: reencrypt(r.v) }),
  },
  // 0.12: the preview-only env set has the same envelope as env_vars.
  {
    table: previewEnvVars,
    select: { id: previewEnvVars.id, v: previewEnvVars.valueEncrypted },
    pick: (r: { id: number; v: string }) => ({ valueEncrypted: reencrypt(r.v) }),
  },
  {
    table: webhooks,
    select: { id: webhooks.id, v: webhooks.secretEncrypted },
    pick: (r: { id: number; v: string }) => ({ secretEncrypted: reencrypt(r.v) }),
  },
  {
    table: databases,
    select: { id: databases.id, v: databases.passwordEncrypted },
    pick: (r: { id: number; v: string }) => ({ passwordEncrypted: reencrypt(r.v) }),
  },
  {
    table: tunnels,
    select: { id: tunnels.id, v: tunnels.tokenEncrypted },
    pick: (r: { id: number; v: string }) => ({ tokenEncrypted: reencrypt(r.v) }),
  },
  {
    table: notificationChannels,
    select: { id: notificationChannels.id, v: notificationChannels.targetEncrypted },
    pick: (r: { id: number; v: string }) => ({ targetEncrypted: reencrypt(r.v) }),
  },
  // r473: notificationChannels.configJson is an envelope over the whole
  // provider config blob — webhook HMAC signing secrets and FCM
  // service-account private keys ride inside it. Pre-r473 plaintext rows are
  // rewritten at boot by the notifications module's normalization; a survivor
  // (normalization is best-effort) is SKIPPED here like the ssoProviders
  // entry, never fed to reencrypt.
  {
    table: notificationChannels,
    select: { id: notificationChannels.id, c: notificationChannels.configJson },
    pick: (r: { id: number; c: string | null }) =>
      r.c === null || r.c.startsWith('{')
        ? ({} as Partial<{ configJson: string }>)
        : { configJson: reencrypt(r.c) },
  },
  // sources has two independent nullable credential columns.
  {
    table: sources,
    select: { id: sources.id, t: sources.tokenEncrypted, k: sources.deployKeyEncrypted },
    pick: (r: { id: number; t: string | null; k: string | null }) => ({
      tokenEncrypted: r.t === null ? null : reencrypt(r.t),
      deployKeyEncrypted: r.k === null ? null : reencrypt(r.k),
    }),
  },
  // 0.13: a GitHub App carries three secrets. The private key and webhook
  // secret are NOT NULL; the OAuth client secret is optional (manual entry).
  {
    table: githubApps,
    select: {
      id: githubApps.id,
      k: githubApps.privateKeyEncrypted,
      w: githubApps.webhookSecretEncrypted,
      c: githubApps.clientSecretEncrypted,
    },
    pick: (r: { id: number; k: string; w: string; c: string | null }) => ({
      privateKeyEncrypted: reencrypt(r.k),
      webhookSecretEncrypted: reencrypt(r.w),
      clientSecretEncrypted: r.c === null ? null : reencrypt(r.c),
    }),
  },
  // 0.14: an uploaded TLS certificate's private key (the chain is plaintext).
  {
    table: tlsCertificates,
    select: { id: tlsCertificates.id, v: tlsCertificates.keyEncrypted },
    pick: (r: { id: number; v: string }) => ({ keyEncrypted: reencrypt(r.v) }),
  },
  // 0.14: one envelope over the provider's JSON credential object (Vault
  // token / AppRole, AWS access keys).
  {
    table: secretProviders,
    select: { id: secretProviders.id, v: secretProviders.credentialEncrypted },
    pick: (r: { id: number; v: string }) => ({ credentialEncrypted: reencrypt(r.v) }),
  },
  // 0.16.3: mounted service config files (encrypted at rest, like env_vars).
  {
    table: serviceFiles,
    select: { id: serviceFiles.id, v: serviceFiles.contentEncrypted },
    pick: (r: { id: number; v: string }): Partial<{ contentEncrypted: string }> => {
      const contentEncrypted = reencryptReadable('Service file', r.id, r.v);
      return contentEncrypted === null ? {} : { contentEncrypted };
    },
  },
  // N15: uploaded error-tracking source maps (encrypted at rest, like service_files).
  {
    table: serviceSourceMaps,
    select: { id: serviceSourceMaps.id, v: serviceSourceMaps.mapEncrypted },
    pick: (r: { id: number; v: string }): Partial<{ mapEncrypted: string }> => {
      const mapEncrypted = reencryptReadable('Source map', r.id, r.v);
      return mapEncrypted === null ? {} : { mapEncrypted };
    },
  },
  {
    table: users,
    select: { id: users.id, v: users.totpSecretEncrypted, pending: users.totpPendingSecretEncrypted },
    pick: (r: { id: number; v: string | null; pending: string | null }) => ({
      totpSecretEncrypted: r.v === null ? null : reencrypt(r.v),
      totpPendingSecretEncrypted: r.pending === null ? null : reencrypt(r.pending),
    }),
  },
  {
    table: oidcProviders,
    select: { id: oidcProviders.id, v: oidcProviders.clientSecretEncrypted },
    pick: (r: { id: number; v: string }) => ({ clientSecretEncrypted: reencrypt(r.v) }),
  },
  {
    table: backupDestinations,
    select: { id: backupDestinations.id, v: backupDestinations.secretKeyEncrypted },
    pick: (r: { id: number; v: string }) => ({ secretKeyEncrypted: reencrypt(r.v) }),
  },
  {
    table: servers,
    select: { id: servers.id, v: servers.tokenEncrypted },
    pick: (r: { id: number; v: string }) => ({ tokenEncrypted: reencrypt(r.v) }),
  },
  {
    table: logDrains,
    select: { id: logDrains.id, v: logDrains.apiKeyEncrypted },
    pick: (r: { id: number; v: string | null }) => ({ apiKeyEncrypted: r.v === null ? null : reencrypt(r.v) }),
  },
  // ssoProviders.configJson is an envelope over the WHOLE provider config
  // (r435) — the OIDC clientSecret lives inside it. Pre-r435 plaintext rows
  // are rewritten at boot by sso.ts's normalization; a survivor (the
  // normalization is best-effort) is SKIPPED here rather than letting
  // reencrypt's decrypt throw mid-sweep — the next boot normalizes it.
  {
    table: ssoProviders,
    select: { id: ssoProviders.id, v: ssoProviders.configJson },
    pick: (r: { id: number; v: string }) =>
      r.v.startsWith('{') ? ({} as Partial<{ configJson: string }>) : { configJson: reencrypt(r.v) },
  },
] as const;

/**
 * Re-encrypt every stored secret with the ACTIVE master-key version.
 *
 * Rotation procedure:
 *   1. Generate a new 32-byte key and add it to NINEDEPLOY_MASTER_KEYS under a
 *      higher version than the current one (e.g. `0:<old>,1:<new>`).
 *   2. Restart the server (it now encrypts new secrets with the new key but can
 *      still decrypt old ones).
 *   3. Call rotateSecrets(db) to migrate every existing secret onto the new key.
 *   4. Remove the old key version from NINEDEPLOY_MASTER_KEYS and restart again
 *      — but see the warning below first.
 *
 * **Step 4 is not safe while old backups matter.** This function rewrites the
 * encrypted COLUMNS listed above and nothing else. Database and volume dumps on
 * disk (and in S3) are sealed by `createBackupCipher` under a `NDBK1:v<version>`
 * header, and `createBackupDecipher` throws when that version is not in the
 * ring. Dropping the retired key therefore makes every backup taken under it
 * permanently unrestorable. Keep the old version in `NINEDEPLOY_MASTER_KEYS`
 * until those backups have aged out of retention; `rotateSecrets` reports the
 * count so the caller can say so.
 *
 * Re-running is safe (idempotent — `reencrypt` is a no-op for values already on
 * the active version). So is running it while the panel serves: a row is only
 * written while it still holds what was read (see `moveRow`).
 */
export interface RotationResult {
  /** Encrypted column values moved onto the active key. */
  rotated: number;
  /** The key version everything is now sealed under. */
  activeVersion: number;
  /**
   * Backup rows that exist on disk. Their envelopes are NOT rewritten by this
   * routine — the caller warns the operator not to retire the old key while
   * any of them are still needed.
   */
  backupsNotRotated: number;
}

/**
 * Rotate every encrypted column onto the active key and report what happened.
 * Thin wrapper over `rotateSecrets` so the route/CLI have one honest answer to
 * render rather than a bare number.
 */
export async function rotateSecretsWithReport(db: DB): Promise<RotationResult> {
  const rotated = await rotateSecrets(db);
  let backupsNotRotated = 0;
  try {
    backupsNotRotated = (await db.select({ id: backups.id }).from(backups)).length;
  } catch {
    // The table may not exist on a very old database; a missing count must not
    // fail a rotation that already succeeded.
  }
  return { rotated, activeVersion: activeKeyVersion(), backupsNotRotated };
}

/**
 * Encrypted rows in the two string-keyed stores. The settings table holds
 * mostly PLAINTEXT values (booleans, strings, JSON) and most `config_entries`
 * rows are plaintext too, so neither store can ride the id-keyed registry
 * loop — a blanket entry would run plaintext through `reencrypt` and die.
 * Their encrypted rows are enumerated explicitly: adding a new encrypted
 * settings key (or flipping a config entry to `isSecret`) is a one-line
 * change in one of these lists — forgetting it leaves that secret on the
 * retired key forever, exactly like a missed registry column.
 */
export const SETTINGS_ENCRYPTED_KEYS = [
  'ai_diagnosis_key_encrypted', // modules/ai.ts (AI_KEY_KEY) — r178: was missing
  'vault_token_encrypted', // lib/vault.ts
  'agent_enrolment_token', // lib/enrolment.ts (ENROLMENT_SETTING_KEY)
  'namecheap_api_key_encrypted', // lib/namecheap.ts (KEY_API_KEY)
  'dns_token_encrypted', // /settings /dns route (encryptDnsToken)
  'dns_records_token_encrypted', // lib/cloudflare.ts
  'dns_records_credentials_encrypted', // G3.5 lib/dnsProviderCredentials.ts (Route 53, OVH, Porkbun, Hetzner)
  'hetzner_cloud_token_encrypted', // G4.3 lib/hetznerCloud.ts (Hetzner Cloud API token)
  'digitalocean_token_encrypted', // G4.3 lib/digitaloceanCloud.ts (DigitalOcean API token)
  'vultr_token_encrypted', // G4.3 lib/vultrCloud.ts (Vultr API key)
  'panel_backup_passphrase_encrypted', // lib/panelBackup.ts (recovery passphrase)
  'traefik_custom_config_encrypted', // 0.14 lib/traefikCustomConfig.ts (custom dynamic config)
  'traefik_custom_config_last_good_encrypted', // 0.14 lib/traefikCustomConfig.ts (last good version)
] as const;

/** Encrypted settings keyed per row (`<prefix><id>`). */
export const SETTINGS_ENCRYPTED_PREFIXES = [
  'pitr_remote_passphrase:', // N04 operator-held checkpoint recovery passphrase
  'cloud_rekey:', // G4.3 lib/hetznerCloud.ts (a cloud node's pending agent key)
  'node_wake_key_', // R2 lib/nodeWakeKey.ts (the node proxy's wake credential)
] as const;

/** How often a row that keeps changing is read again before the rotation gives up. */
const MAX_TRIES = 5;

/** What the database holds in a column, as text: no JSON is decoded, so it can be compared as it is. */
const stored = (column: Column): SQL<string | null> => sql<string | null>`${column}`;
const unchanged = (column: Column, value: string | null | undefined): SQL => sql`${column} IS ${value ?? null}`;

const wrote = (result: unknown): boolean => ((result as { rowsAffected?: number }).rowsAffected ?? 0) > 0;

/**
 * Move one row onto the active key, and say whether it was moved.
 *
 * The panel goes on serving during a rotation, so a secret can be replaced
 * between the read and the write; writing back what was read would undo that.
 * `write` is therefore conditional on the values read, and answers false when
 * they are no longer there (null: nothing to move). The row is then read again,
 * not skipped: another of its columns may still be on the retired key.
 */
async function moveRow<Row>(
  table: string,
  first: Row,
  read: () => PromiseLike<Row[]>,
  write: (row: Row) => Promise<boolean | null>,
): Promise<boolean> {
  let row: Row | undefined = first;
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    if (row === undefined) return false; // deleted meanwhile
    const done = await write(row);
    if (done !== false) return done === true;
    row = (await read())[0];
  }
  throw conflict(`A row of ${table} kept changing while its secrets were re-encrypted. Run the rotation again.`);
}

async function rotateKeyedStoreSecrets(db: DB): Promise<number> {
  let count = 0;

  const readSettings = () => db.select({ key: settings.key, v: settings.value, was: stored(settings.value) }).from(settings);
  const settingRows = await readSettings();
  for (const row of settingRows) {
    if (
      !(SETTINGS_ENCRYPTED_KEYS as readonly string[]).includes(row.key) &&
      !SETTINGS_ENCRYPTED_PREFIXES.some((p) => row.key.startsWith(p))
    )
      continue;
    const moved = await moveRow(
      'settings',
      row,
      () => readSettings().where(eq(settings.key, row.key)),
      async ({ v, was }) => {
        if (typeof v !== 'string' || v === '') return null;
        return wrote(
          await db
            .update(settings)
            .set({ value: reencrypt(v), updatedAt: new Date() })
            .where(and(eq(settings.key, row.key), unchanged(settings.value, was))),
        );
      },
    );
    if (moved) count++;
  }

  const readConfig = () =>
    db
      .select({ key: configEntries.key, v: configEntries.value, s: configEntries.isSecret, was: stored(configEntries.value) })
      .from(configEntries);
  const configRows = await readConfig();
  for (const row of configRows) {
    const moved = await moveRow(
      'config_entries',
      row,
      () => readConfig().where(eq(configEntries.key, row.key)),
      async ({ v, s, was }) => {
        if (s !== true || typeof v !== 'string' || v === '') return null;
        return wrote(
          await db
            .update(configEntries)
            .set({ value: reencrypt(v), updatedAt: new Date() })
            .where(and(eq(configEntries.key, row.key), unchanged(configEntries.value, was))),
        );
      },
    );
    if (moved) count++;
  }

  return count;
}

export async function rotateSecrets(db: DB): Promise<number> {
  let count = 0;

  for (const entry of ENCRYPTED_COLUMNS) {
    // Next to every encrypted column its stored text, which the write is conditional on.
    const { id: _id, ...encrypted } = entry.select as Record<string, Column>;
    const columns = Object.entries(encrypted);
    const was = Object.fromEntries(columns.map(([name, column]) => [`was_${name}`, stored(column)]));
    const read = () => db.select({ ...entry.select, ...was }).from(entry.table);
    type Row = Record<string, string | number | null>;

    const rows = (await read()) as Row[];
    for (const row of rows) {
      const id = row['id'];
      if (typeof id !== 'number') continue;
      const moved = await moveRow(
        getTableName(entry.table),
        row,
        () => read().where(eq(entry.table.id, id)) as unknown as PromiseLike<Row[]>,
        async (current) => {
          const patch = entry.pick(current as never);
          // r466: a tolerant entry (the ssoProviders pre-r435 plaintext survivor)
          // yields an EMPTY patch — no update, no count. Counting it would report
          // a rotation that never happened.
          if (Object.keys(patch).length === 0) return null;
          return wrote(
            await db
              .update(entry.table)
              // @ts-expect-error — drizzle's update types are not tuple-shaped for a
              // generic pick; the registry itself is the schema-drift guard.
              .set(patch)
              .where(
                and(
                  eq(entry.table.id, id),
                  ...columns.map(([name, column]) => unchanged(column, current[`was_${name}`] as string | null)),
                ),
              ),
          );
        },
      );
      if (moved) count++;
    }
  }

  count += await rotateKeyedStoreSecrets(db);

  return count;
}
