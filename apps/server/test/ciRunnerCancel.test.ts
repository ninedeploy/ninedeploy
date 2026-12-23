/** A cancel that reaches the runner before the job container exists. */
import { expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRunner } from '../src/ciRunner.js';
const stand = fileURLToPath(new URL('./fixtures/ciDocker.mjs', import.meta.url));
/** One job through the real runner, against a panel that answers as told. Resolves when the runner is done with it. */
async function oneJob(o: { slowStart?: boolean; beat: () => object; onLog?: (data: string) => Promise<void>; onBeat?: () => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nd-run-')); if (o.slowStart) writeFileSync(path.join(dir, 'slow-start'), '');
  const stop = new AbortController(); let given = false; let finished = false;
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => void (async () => {
    const body = JSON.parse(raw || '{}'); const answer = (c: number, b?: object) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(b ? JSON.stringify(b) : undefined); };
    if (req.url!.endsWith('/claim')) { if (given) { stop.abort(); return answer(204); } given = true;
      return answer(200, { attemptId: 1, jobId: 1, number: 1, leaseToken: 'l', leaseSeconds: 60, heartbeatSeconds: 0.05, image: 'alpine', script: 'true', timeoutSeconds: 600, env: {}, commitSha: null, sourcePath: null }); }
    if (req.url!.endsWith('/heartbeat')) { o.onBeat?.(); return answer(200, o.beat()); }
    if (req.url!.endsWith('/log')) { await o.onLog?.(body.data); return answer(200, { stored: true }); }
    finished = true; return answer(200, { ok: true });
  })()); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  await runRunner({ url: `http://127.0.0.1:${port}`, token: 'ndrun_x', capacity: 1, pollMs: 20, memory: '1g', cpus: '1', pidsLimit: 10, docker: process.execPath, dockerPrefix: [stand, dir], workDir: dir, version: 't', log: () => undefined }, stop.signal);
  server.close(); server.closeAllConnections();
  return { scriptFinished: existsSync(path.join(dir, 'script-finished')), reported: finished, killSent: existsSync(path.join(dir, 'kill-sent')) };
}
it('a job cancelled before its container exists', async () => {
  const plain = await oneJob({ beat: () => ({ action: 'continue' }) }); expect(plain.scriptFinished && plain.reported, JSON.stringify(plain)).toBe(true);
  // The network (or the image pull) is slow; the cancel arrives meanwhile and every later heartbeat repeats it.
  const r = await oneJob({ slowStart: true, beat: () => ({ action: 'stop', reason: 'cancelled' }) }); if (!r.killSent) throw new Error('setup: the runner never saw the cancel');
  expect({ cancelledJobRanToItsEnd: r.scriptFinished }).toEqual({ cancelledJobRanToItsEnd: false });
});
