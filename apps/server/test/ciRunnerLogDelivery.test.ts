import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { runRunner } from '../src/ciRunner.js';

const docker = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: docker }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  docker.mockReset();
});

async function deliver(action: 'continue' | 'stop') {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stop = new AbortController();
  const logs: string[] = [];
  const requests: string[] = [];
  docker.mockImplementation((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      if (args[0] === 'run') {
        for (const byte of Buffer.from('iş\n')) child.stdout.write(Buffer.from([byte]));
        for (const byte of Buffer.from('警告\n')) child.stderr.write(Buffer.from([byte]));
      }
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const route = url.split('/').at(-1)!;
    if (route === 'claim' && requests.length) {
      stop.abort();
      return new Response(null, { status: 204 });
    }
    requests.push(route);
    if (route === 'claim') return Response.json({
      attemptId: 1, jobId: 1, number: 1, image: 'alpine', script: 'true', env: {},
      leaseToken: 'test', heartbeatSeconds: 15, timeoutSeconds: 600,
    });
    if (route === 'heartbeat') return Response.json({ action, reason: 'cancelled' });
    if (route === 'log') {
      logs.push(JSON.parse(String(init.body)).data);
      // Only the heartbeat is still active while the last upload is pending.
      await vi.advanceTimersByTimeAsync(15_000);
    }
    return Response.json({ ok: true });
  });
  await runRunner({
    url: 'http://fixture.invalid', token: 'test', capacity: 1, pollMs: 1, memory: '1g', cpus: '1', pidsLimit: 10,
    docker: 'fixture', network: 'none', workDir: process.env['NINEDEPLOY_DATA_DIR']!, version: 'test', log: () => {},
  }, stop.signal);
  return { requests, output: logs.join('') };
}

it('preserves UTF-8 characters split across pipe reads on both streams', async () => {
  const { requests, output } = await deliver('continue');
  expect(requests).toEqual(['claim', 'log', 'heartbeat', 'finish']);
  expect(output).toContain('iş\n警告\n');
});

it('does not report a result after the panel stops the attempt during log delivery', async () => {
  const { requests } = await deliver('stop');
  expect(requests).toEqual(['claim', 'log', 'heartbeat']);
});
