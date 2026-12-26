import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  connected = true;
  killed = false;
  closedSends = 0;
  stdout = Object.assign(new EventEmitter(), { resume: () => undefined });
  stderr = new EventEmitter();
  send(msg: any, cb?: (err: Error | null) => void) {
    if (!this.connected) {
      this.closedSends++;
      const err = Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
      if (cb) process.nextTick(() => cb(err));
      else if (this.closedSends <= 12) process.nextTick(() => this.emit('error', err));
      return false;
    }
    if (msg?.type === 'INIT') {
      queueMicrotask(() => {
        this.emit('message', { type: 'REGISTER_HOOK', payload: { hookId: 'h1', hookName: 'deploy:before', priority: 100 } });
        this.emit('message', { type: 'READY', payload: { configSchema: [], menuItems: [] } });
      });
    }
    return true;
  }
  kill() {
    this.killed = true;
    this.connected = false;
    return true;
  }
}

const h = vi.hoisted(() => ({ children: [] as FakeChild[] }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (p: any) => (String(p).endsWith('processBootstrap.js') ? true : actual.existsSync(p)),
  };
});
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  fork: vi.fn(() => {
    const child = new FakeChild();
    h.children.push(child);
    return child as any;
  }),
}));

const { NineDeployKernel } = await import('../../src/kernel/kernel.js');
const { SandboxPlugin } = await import('../../src/kernel/sandbox/sandboxPlugin.js');
const { createFakeDb } = await import('../helpers.js');

describe('SandboxPlugin crash teardown (F2252)', () => {
  it('drains event and hook subscriptions on unexpected child exit without looping ERR_IPC_CHANNEL_CLOSED', async () => {
    const kernel = new NineDeployKernel(createFakeDb(), { paths: { dataDir: '/tmp/test' } } as any);
    let statusChanges = 0;
    kernel.events.on('plugin.status_changed', () => { statusChanges++; });
    const plugin = new SandboxPlugin({ id: 'crash-p', name: 'Crash', version: '1.0.0', code: 'export default {}' });
    await kernel.registerPlugin(plugin);
    const child = h.children.at(-1)!;

    child.connected = false;
    child.emit('exit', 1);
    kernel.events.emit('service.created', { serviceId: 1 });
    await new Promise((r) => setImmediate(r));

    expect(child.closedSends).toBe(0);
    expect(statusChanges).toBe(1);
    expect(kernel.events.listenerCount('*')).toBe(0);
    expect(kernel.hooks.hasListeners('deploy:before')).toBe(false);
  });
});
