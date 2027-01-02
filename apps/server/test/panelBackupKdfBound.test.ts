/** r26: decryptPanelBackupFile bounds the scrypt parameters per field
 *  (N ≤ 2^20, r ≤ 32, p ≤ 16) — the maxima together are 4 GiB of memory
 *  (128·N·r) and 2048× the writer's work (N·r·p vs 2^15·8·1), while the
 *  guard's own comment promises a crafted header "must not make the panel
 *  burn gigabytes on the KDF". The header comes from an object in the backup
 *  destination (a planted .ndpb passes the name pattern) — the r645 threat
 *  model — so this bound is the only guard before the KDF runs. scrypt is
 *  mocked so a reverted guard cannot allocate 4 GiB here. */

import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const plan = vi.hoisted(() => ({ calls: [] as Array<{ N: number; r: number; p: number }> }));

vi.mock('node:crypto', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    scrypt: (
      _pw: string,
      _salt: Buffer,
      keylen: number,
      opts: { N: number; r: number; p: number },
      cb: (err: Error | null, key: Buffer) => void,
    ) => {
      plan.calls.push({ N: opts.N, r: opts.r, p: opts.p });
      cb(null, Buffer.alloc(keylen, 0x5a));
    },
  };
});

import { decryptPanelBackupFile, PANEL_BACKUP_DECRYPT_ERROR } from '../src/lib/panelBackup.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'nd-r26-'));
const craft = (name: string, N: number, r: number, p: number) => {
  const header = Buffer.from(
    `NDPB1:scrypt:${N}:${r}:${p}:${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(12).toString('base64')}\n`,
  );
  const file = path.join(root, name);
  writeFileSync(file, Buffer.concat([header, Buffer.alloc(64)]));
  return file;
};

it('refuses the per-field maxima together instead of burning 4 GiB on the KDF', async () => {
  plan.calls = [];
  const file = craft('maxed.ndpb', 2 ** 20, 32, 16);
  await expect(decryptPanelBackupFile(file, `${file}.out`, 'pw')).rejects.toThrow(/Unsupported/);
  expect(plan.calls, 'the KDF must not be called for refused parameters').toEqual([]);
});

it("refuses a p beyond the writer's work budget, N and r at the writer's own", async () => {
  plan.calls = [];
  const file = craft('high-p.ndpb', 32768, 8, 5);
  await expect(decryptPanelBackupFile(file, `${file}.out`, 'pw')).rejects.toThrow(/Unsupported/);
  expect(plan.calls, 'the KDF must not be called for refused parameters').toEqual([]);
});

it("still runs the KDF for the writer's own parameters (the control)", async () => {
  plan.calls = [];
  const file = craft('normal.ndpb', 32768, 8, 1);
  await expect(decryptPanelBackupFile(file, `${file}.out`, 'pw')).rejects.toThrow(PANEL_BACKUP_DECRYPT_ERROR);
  expect(plan.calls).toEqual([{ N: 32768, r: 8, p: 1 }]);
});
