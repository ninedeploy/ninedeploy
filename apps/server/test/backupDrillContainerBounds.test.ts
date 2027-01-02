/** r25: the drill's throwaway container parses untrusted backup bytes (an
 *  uploaded RDB through validateDumpFile — a database ADMIN can start that
 *  import; a backup dump on the drill route) on the panel host's daemon. Its
 *  create args must carry the same capacity bounds as the restore-verification
 *  helper (lib/backupRestoreVerification.ts: `--memory 1536m --cpus 1
 *  --pids-limit`), and a tool killed at that bound must read `unverifiable`
 *  (r356), not a verdict on the backup. */

import { expect, it, vi } from 'vitest';

const plan = vi.hoisted(() => ({
  createArgs: null as string[] | null,
  startFails: false,
  oomKilled: false,
}));

vi.mock('../src/lib/exec.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    capture: vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === 'image' && args[1] === 'inspect') return `sha256:${'a'.repeat(64)}`;
      if (args[0] === 'create') {
        plan.createArgs = args;
        return 'b'.repeat(64);
      }
      if (args[0] === 'inspect') return plan.oomKilled ? 'true' : 'false';
      return '';
    }),
    run: vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === 'start' && plan.startFails) throw new Error('`docker start -a` exited with code 137');
    }),
  };
});

import { validateDumpFile } from '../src/lib/backupDrill.js';

it('bounds the drill container like the restore verification helper', async () => {
  plan.createArgs = null; plan.startFails = false; plan.oomKilled = false;
  const result = await validateDumpFile('redis', '/tmp/nd-r25.dump', 'redis:8.8');
  expect(result.outcome, JSON.stringify(result)).toBe('passed');
  expect(plan.createArgs, 'the drill container must carry a memory bound').toContain('--memory');
  expect(plan.createArgs, 'the drill container must carry a cpu bound').toContain('--cpus');
  expect(plan.createArgs, 'the drill container must carry a pids bound').toContain('--pids-limit');
});

it('treats a tool killed by the bound as unverifiable, not a verdict on the backup', async () => {
  plan.createArgs = null; plan.startFails = true; plan.oomKilled = true;
  const result = await validateDumpFile('redis', '/tmp/nd-r25.dump', 'redis:8.8');
  expect(result.outcome, JSON.stringify(result)).toBe('unverifiable');
});

it('still passes a healthy check (the control)', async () => {
  plan.createArgs = null; plan.startFails = false; plan.oomKilled = false;
  const result = await validateDumpFile('redis', '/tmp/nd-r25.dump', 'redis:8.8');
  expect(result.outcome, JSON.stringify(result)).toBe('passed');
});
