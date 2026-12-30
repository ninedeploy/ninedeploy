import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const fault = vi.hoisted(() => ({ active: false, hit: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    fs.writeFileSync(...args);
    if (fault.active && String(args[0]).endsWith('script.sh')) { fault.hit = true; throw new Error('script IO failure'); }
  } };
});
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0); });
    return child;
  },
}));
const { runRunner } = await import('../src/ciRunner.js');
afterEach(() => { fault.active = false; vi.unstubAllGlobals(); });
it.each([false, true])('removes its workspace after preparation failure=%s', async (fail) => {
  const dir = mkdtempSync(path.join(process.env['NINEDEPLOY_DATA_DIR']!, 'prepare-'));
  const stop = new AbortController();
  let claimed = false;
  fault.active = fail;
  fault.hit = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/claim')) {
      if (claimed) { stop.abort(); return new Response(null, { status: 204 }); }
      claimed = true;
      return Response.json({ attemptId: 1, jobId: 1, number: 1, script: 'true', image: 'alpine', env: {}, timeoutSeconds: 600, heartbeatSeconds: 15 });
    }
    return Response.json({ ok: true });
  });
  await runRunner({
    url: 'http://fixture.invalid', token: 'test', capacity: 1, pollMs: 1, memory: '1g', cpus: '1', pidsLimit: 1,
    docker: 'fixture', network: 'none', workDir: dir, version: 'test', log: () => {},
  }, stop.signal);
  expect(fault.hit).toBe(fail);
  expect(readdirSync(dir).filter(f => f.startsWith('nd-ci-'))).toEqual([]);
});
