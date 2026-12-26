import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backupDestinations,
  configEntries,
  databases,
  deploymentReleaseRecords,
  envVars,
  logDrains,
  notificationChannels,
  oidcProviders,
  primaryTransitions,
  servers,
  settings,
  sources,
  tunnels,
  users,
  ssoProviders,
  webhooks,
} from '@ninedeploy/db';

const cryptoMock = vi.hoisted(() => ({ reencrypt: vi.fn((v: string) => `re:${v}`) }));
vi.mock('../../src/lib/crypto.js', () => ({ reencrypt: cryptoMock.reencrypt, activeKeyVersion: () => 1 }));

beforeEach(() => {
  cryptoMock.reencrypt.mockClear();
});

const { rotateSecrets } = await import('../../src/lib/keyRotation.js');

interface FakeDb {
  select: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}

function makeDb(rowsByTable: Map<unknown, Array<Record<string, unknown>>>, updates: Array<{ table: unknown; values: Record<string, unknown> }>): FakeDb {
  return {
    select: vi.fn(() => ({ from: vi.fn(async (table: unknown) => rowsByTable.get(table) ?? []) })),
    update: vi.fn((table: unknown) => ({
      set: (values: Record<string, unknown>) => ({ where: vi.fn(async () => { updates.push({ table, values }); return { rowsAffected: 1 }; }) }),
    })),
  };
}

describe('rotateSecrets', () => {
  it('rotates remote PITR passphrases without touching checkpoint status', async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(new Map([[settings, [{ key: 'pitr_remote_passphrase:7', v: 'sealed' }, { key: 'pitr_remote_state:7', v: { status: 'completed' } }]]]), updates);
    await rotateSecrets(db as never);
    expect(updates.filter((u) => u.table === settings).map((u) => u.values.value)).toEqual(['re:sealed']);
  });
  it('rotates encrypted native provenance while preserving ordinary Docker snapshots', async () => {
    const previous = { runtimeId: 'nd-web_web', containers: [], native: 'native-enc' };
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(new Map([[primaryTransitions, [{ id: 1, v: previous }, { id: 2, v: null }, { id: 3, v: { runtimeId: 'web-7' } }]]]), updates);
    expect(await rotateSecrets(db as never)).toBe(1);
    expect(updates).toEqual([{ table: primaryTransitions, values: { previous: { ...previous, native: 're:native-enc' } } }]);
  });
  it('rotates encrypted release records with the instance key ring', async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(new Map([[deploymentReleaseRecords, [{ id: 1, v: 'release-enc' }]]]), updates);
    expect(await rotateSecrets(db as never)).toBe(1);
    expect(updates).toEqual([{ table: deploymentReleaseRecords, values: { payloadEncrypted: 're:release-enc' } }]);
  });
  it('re-encrypts every stored secret with the active key version', async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const rows = new Map<unknown, Array<Record<string, unknown>>>([
      [envVars, [{ id: 1, v: 'ev-enc' }]],
      [webhooks, [{ id: 2, v: 'wh-enc' }]],
      [databases, [{ id: 3, v: 'db-enc' }]],
      [tunnels, [{ id: 4, v: 'tn-enc' }]],
      // r473: the channel carries BOTH encrypted columns — the target AND the
      // (now envelope-encrypted) provider config blob; each rotates once.
      [notificationChannels, [{ id: 5, v: 'nc-enc', c: 'nc-cfg-enc' }]],
      // sources: one null credential column to exercise the nullable path
      [sources, [{ id: 6, t: 'src-tok', k: null }]],
      [users, [{ id: 7, v: 'totp-enc', pending: 'totp-new' }]],
      [oidcProviders, [{ id: 8, v: 'oidc-enc' }]],
      [backupDestinations, [{ id: 9, v: 'bkd-enc' }]],
      [servers, [{ id: 10, v: 'srv-enc' }]],
      [logDrains, [{ id: 11, v: 'drain-enc' }]],
      // Keyed stores: only the enumerated encrypted rows rotate; plaintext
      // settings rows and non-secret config entries must be skipped.
      [settings, [{ key: 'vault_token_encrypted', v: 'enc-vault' }, { key: 'allow_registration', v: true }]],
      [configEntries, [{ key: 'cfg-1', v: 'enc-cfg', s: true }, { key: 'cfg-2', v: 'plain-value', s: false }]],
    ]);
    const db = makeDb(rows, updates);

    const count = await rotateSecrets(db as never);

    expect(count).toBe(14); // 12 registry rows (target + config blob) + 1 settings secret + 1 config-center secret
    // reencrypt was applied to every non-null secret (null source key is skipped).
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('ev-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('wh-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('db-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('tn-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('nc-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('nc-cfg-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('src-tok');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('totp-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('oidc-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('bkd-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('srv-enc');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('drain-enc');

    // The sources row keeps a null deploy key (not passed through reencrypt).
    const srcUpdate = updates.find((u) => u.table === sources);
    expect(srcUpdate?.values).toEqual({ tokenEncrypted: 're:src-tok', deployKeyEncrypted: null });
    // Nullable columns on users/logDrains also stay null.
    const userUpdate = updates.find((u) => u.table === users);
    expect(userUpdate?.values).toEqual({ totpSecretEncrypted: 're:totp-enc', totpPendingSecretEncrypted: 're:totp-new' });
    const drainUpdate = updates.find((u) => u.table === logDrains);
    expect(drainUpdate?.values).toEqual({ apiKeyEncrypted: 're:drain-enc' });

    // Keyed stores: encrypted rows rotate onto the active key; plaintext
    // settings values and non-secret config entries are never touched.
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('enc-vault');
    expect(cryptoMock.reencrypt).toHaveBeenCalledWith('enc-cfg');
    expect(cryptoMock.reencrypt).not.toHaveBeenCalledWith(true);
    expect(cryptoMock.reencrypt).not.toHaveBeenCalledWith('plain-value');
    const settingsUpdates = updates.filter((u) => u.table === settings);
    expect(settingsUpdates).toHaveLength(1);
    expect(String(settingsUpdates[0]!.values.value)).toBe('re:enc-vault');
    expect(settingsUpdates[0]!.values.updatedAt).toBeInstanceOf(Date);
    const cfgUpdates = updates.filter((u) => u.table === configEntries);
    expect(cfgUpdates).toHaveLength(1);
    expect(String(cfgUpdates[0]!.values.value)).toBe('re:enc-cfg');
  });

  it('keeps nullable encrypted columns null without calling reencrypt', async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const rows = new Map<unknown, Array<Record<string, unknown>>>([
      [users, [{ id: 7, v: null, pending: null }]],
      [sources, [{ id: 6, t: null, k: null }]],
    ]);
    const db = makeDb(rows, updates);

    const count = await rotateSecrets(db as never);

    expect(count).toBe(2);
    expect(cryptoMock.reencrypt).not.toHaveBeenCalled();
    expect(updates.find((u) => u.table === users)?.values).toEqual({ totpSecretEncrypted: null, totpPendingSecretEncrypted: null });
    expect(updates.find((u) => u.table === sources)?.values).toEqual({ tokenEncrypted: null, deployKeyEncrypted: null });
  });

  it('0.12: rotates the preview-only env set like env_vars', async () => {
    const { previewEnvVars } = await import('@ninedeploy/db');
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(new Map([[previewEnvVars, [{ id: 1, v: 'pev-enc' }]]]), updates);

    expect(await rotateSecrets(db as never)).toBe(1);
    expect(updates).toEqual([{ table: previewEnvVars, values: { valueEncrypted: 're:pev-enc' } }]);
  });

  it('0.13: rotates all three GitHub App secrets and keeps a null client secret null', async () => {
    const { githubApps } = await import('@ninedeploy/db');
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(
      new Map([
        [
          githubApps,
          [
            { id: 1, k: 'pem-enc', w: 'whs-enc', c: 'cs-enc' },
            { id: 2, k: 'pem2-enc', w: 'whs2-enc', c: null },
          ],
        ],
      ]),
      updates,
    );

    expect(await rotateSecrets(db as never)).toBe(2);
    expect(updates).toEqual([
      {
        table: githubApps,
        values: { privateKeyEncrypted: 're:pem-enc', webhookSecretEncrypted: 're:whs-enc', clientSecretEncrypted: 're:cs-enc' },
      },
      {
        table: githubApps,
        values: { privateKeyEncrypted: 're:pem2-enc', webhookSecretEncrypted: 're:whs2-enc', clientSecretEncrypted: null },
      },
    ]);
    expect(cryptoMock.reencrypt).not.toHaveBeenCalledWith(null);
  });

  it('0.14: rotates certificate keys, secret-provider credentials and the custom Traefik config settings', async () => {
    const { tlsCertificates, secretProviders } = await import('@ninedeploy/db');
    const { SETTINGS_ENCRYPTED_KEYS } = await import('../../src/lib/keyRotation.js');
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(
      new Map<unknown, Array<Record<string, unknown>>>([
        [tlsCertificates, [{ id: 1, v: 'key-enc' }]],
        [secretProviders, [{ id: 2, v: 'cred-enc' }]],
        [
          settings,
          [
            { key: 'traefik_custom_config_encrypted', v: 'cc-enc' },
            { key: 'traefik_custom_config_last_good_encrypted', v: 'cclg-enc' },
          ],
        ],
      ]),
      updates,
    );

    expect(await rotateSecrets(db as never)).toBe(4);
    expect(updates.find((u) => u.table === tlsCertificates)?.values).toEqual({ keyEncrypted: 're:key-enc' });
    expect(updates.find((u) => u.table === secretProviders)?.values).toEqual({ credentialEncrypted: 're:cred-enc' });
    expect(updates.filter((u) => u.table === settings).map((u) => u.values.value)).toEqual(['re:cc-enc', 're:cclg-enc']);
    expect(SETTINGS_ENCRYPTED_KEYS).toEqual(
      expect.arrayContaining(['traefik_custom_config_encrypted', 'traefik_custom_config_last_good_encrypted']),
    );
  });

  it('reports zero when there is nothing to rotate', async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = makeDb(new Map(), updates);
    const count = await rotateSecrets(db as never);
    expect(count).toBe(0);
    expect(cryptoMock.reencrypt).not.toHaveBeenCalled();
  });
});

// ── r466 coverage: the report wrapper and the ssoProviders tolerant entry ──
describe('rotateSecretsWithReport', () => {
  it('reports the rotated count, the active version and the backup warning', async () => {
    const { rotateSecretsWithReport } = await import('../../src/lib/keyRotation.js');
    const { backups } = await import('@ninedeploy/db');
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const rows = new Map<unknown, Array<Record<string, unknown>>>([
      [envVars, [{ id: 1, v: 'ev-enc' }]],
      // r446: an unnormalized pre-r435 SSO row is SKIPPED, not fatal.
      [ssoProviders, [{ id: 2, v: JSON.stringify({ issuer: 'x' }) }]],
      [backups, [{ id: 9 }]],
    ]);
    const db = makeDb(rows, updates);
    const report = await rotateSecretsWithReport(db as never);
    expect(report.rotated).toBe(1);
    expect(typeof report.activeVersion).toBe('number');
    expect(report.backupsNotRotated).toBe(1);
    // The plaintext SSO survivor produced no update at all.
    expect(updates.every((u) => u.table !== ssoProviders)).toBe(true);
  });

  it('leaves a service file or source map no configured key can read, and still rotates the rest', async () => {
    cryptoMock.reencrypt.mockImplementation((v: string) => {
      if (v.startsWith('lost')) throw new Error('Unknown master key version 0');
      return `re:${v}`;
    });
    try {
      const { serviceFiles, serviceSourceMaps } = await import('@ninedeploy/db');
      const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
      const db = makeDb(new Map<unknown, Array<Record<string, unknown>>>([
        [serviceFiles, [{ id: 1, v: 'lost-file' }, { id: 2, v: 'file-enc' }]],
        [serviceSourceMaps, [{ id: 3, v: 'lost-map' }]],
      ]), updates);
      expect(await rotateSecrets(db as never)).toBe(1);
      expect(updates.map((u) => u.values)).toEqual([{ contentEncrypted: 're:file-enc' }]);
    } finally {
      cryptoMock.reencrypt.mockImplementation((v: string) => `re:${v}`);
    }
  });

  it('rotates serviceFiles.contentEncrypted and serviceSourceMaps.mapEncrypted (F2285)', async () => {
    const { rotateSecrets } = await import('../../src/lib/keyRotation.js');
    const { serviceFiles, serviceSourceMaps } = await import('@ninedeploy/db');
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const rows = new Map<unknown, Array<Record<string, unknown>>>([
      [serviceFiles, [{ id: 1, v: 'file-enc' }]],
      [serviceSourceMaps, [{ id: 2, v: 'map-enc' }]],
    ]);
    const db = makeDb(rows, updates);
    expect(await rotateSecrets(db as never)).toBe(2);
    expect(updates.find((u) => u.table === serviceFiles)?.values).toEqual({ contentEncrypted: 're:file-enc' });
    expect(updates.find((u) => u.table === serviceSourceMaps)?.values).toEqual({ mapEncrypted: 're:map-enc' });
  });
});
