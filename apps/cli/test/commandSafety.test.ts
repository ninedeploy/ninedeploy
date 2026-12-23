import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NineDeployClient } from '../src/client.js';
import { configCenterSet } from '../src/commands/configCenter.js';
import { logsSearch } from '../src/commands/logs.js';
import { servicesCreate, servicesLogs } from '../src/commands/services.js';
import { samlConfigFrom } from '../src/commands/sso.js';
import { tunnelDb, type TunnelSocket } from '../src/commands/tunnel.js';
import { resolveServiceRef } from '../src/commands/uptime.js';
import { workspacesDelete, workspacesGet, workspacesLimits, workspacesUsage } from '../src/commands/workspaces.js';
import { isServerReachable } from '../src/lib/serverRunner.js';
import { prompt } from '../src/prompts.js';

/** Commands that acted on something nobody named, or printed what a script or a terminal must not get. */

let out: string[];
let err: string[];
beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = 0;
});
const mute = () => vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
const as = (c: unknown) => c as NineDeployClient;

it.each(['12-staging', '1e1', '0x10', '012', '0', '-1', '', ' 12'])('workspace id %j is refused before any call', async (id) => {
  const client = as(new Proxy({}, { get: () => { throw new Error('called'); } }));
  for (const command of [workspacesDelete, workspacesGet, workspacesLimits, workspacesUsage]) await expect(command(client, id)).rejects.toThrow('Workspace ID must be an integer');
});

describe('a service named by hand', () => {
  const services = [{ id: 9, slug: 'web-2', name: 'web' }, { id: 1, slug: 'web', name: 'Site' }, { id: 3, slug: 'a', name: 'twin' }, { id: 4, slug: 'b', name: 'twin' }];
  const client = as({ services: { list: async () => services } });
  it('is found by its slug before another one is by its name', async () => {
    expect(await resolveServiceRef(client, 'web')).toBe(1);
    expect(await resolveServiceRef(client, 'Site')).toBe(1);
  });
  it('is refused when several have the name', async () => {
    expect(await resolveServiceRef(client, 'twin')).toBeNull();
    expect(err.join()).toMatch(/a \(#3\), b \(#4\)/);
    expect(process.exitCode).toBe(1);
  });
});

it('an answered prompt lets go of stdin, and the next one takes it back', async () => {
  const stdin = Object.assign(new EventEmitter(), { resume: vi.fn(), pause: vi.fn(), ref: vi.fn(), unref: vi.fn(), setEncoding: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  mute();
  const first = prompt('Sure?');
  expect(stdin.unref).not.toHaveBeenCalled();
  stdin.emit('data', 'no\n');
  await first;
  expect(stdin.pause).toHaveBeenCalledTimes(1);
  expect(stdin.unref).toHaveBeenCalledTimes(1);
  const second = prompt('Again?');
  expect(stdin.ref).toHaveBeenCalledTimes(2);
  stdin.emit('data', 'yes\n');
  expect(await second).toBe('yes');
});

it('each connection of a tunnel asks for the token again, and keeps what the client sent first', async () => {
  let asked = 0;
  const sockets: Array<EventEmitter & { protocols: string[]; readyState: number; sent: Buffer[] }> = [];
  let server!: net.Server;
  let port = 0;
  await tunnelDb(as({ databases: { get: async () => ({ name: 'db', engine: 'postgres', port: 0 }) } }), '1', { port: '0' }, {
    credentials: async () => ({ url: (p) => `ws://panel${p}`, token: `token-${++asked}` }),
    socketFactory: (_url, protocols) => {
      const ws = Object.assign(new EventEmitter(), { protocols, readyState: 0, sent: [] as Buffer[], send: (d: Uint8Array) => void ws.sent.push(Buffer.from(d)), close: () => undefined });
      sockets.push(ws);
      return ws as unknown as TunnelSocket;
    },
    onListening: (address, s) => { server = s; port = address.port; },
  });
  const clients = [1, 2].map(() => { const c = net.connect(port, '127.0.0.1'); c.on('error', () => undefined); c.write('hello'); return c; });
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  expect(new Set(sockets.map((s) => s.protocols[1])).size).toBe(2);
  sockets[0]!.readyState = 1;
  sockets[0]!.emit('open');
  await vi.waitFor(() => expect(Buffer.concat(sockets[0]!.sent).toString()).toBe('hello'));
  for (const c of clients) c.destroy();
  server.close();
});

it('a tunnel connection whose token cannot be fetched is closed, not left hanging', async () => {
  let server!: net.Server;
  let port = 0;
  await tunnelDb(as({ databases: { get: async () => ({ name: 'db', engine: 'postgres', port: 0 }) } }), '1', { port: '0' }, {
    credentials: async () => { throw new Error('offline'); },
    socketFactory: () => { throw new Error('unused'); },
    onListening: (address, s) => { server = s; port = address.port; },
  });
  const c = net.connect(port, '127.0.0.1');
  c.on('error', () => undefined);
  await new Promise<void>((resolve) => c.on('close', () => resolve()));
  expect(err.join()).toContain('Tunnel refused: offline');
  server.close();
});

it('runtime log lines cannot drive the terminal', async () => {
  const esc = String.fromCharCode(27);
  await servicesLogs(as({ services: { logs: async () => ({ lines: `${esc}]52;c;eA==${String.fromCharCode(7)}one${esc}[2J` }) } }), '1');
  const line = out.find((l) => l.includes('one'))!;
  expect(line).not.toContain(`${esc}]52`);
  expect(line).not.toContain(`${esc}[2J`);
});

it('logs search --json prints JSON only, and clamps every unit to seven days', async () => {
  mute();
  const search = vi.fn(async (_q: { sinceMinutes: number }) => ({ lines: [] }));
  for (const [since, minutes] of [['20160m', 10080], ['9999999s', 10080], ['15m', 15], ['30s', 1]] as const) {
    out = [];
    await logsSearch(as({ logDrains: { search } }), 'q', { json: true, since });
    expect(search.mock.calls.at(-1)![0].sinceMinutes).toBe(minutes);
    expect(JSON.parse(out.join(''))).toEqual({ lines: [] });
  }
});

it('a secret is stored as typed, and a plain number still as a number', async () => {
  const set = vi.fn(async (_k: string, _v: { value: unknown }) => ({ key: 'k' }));
  const value = async (v: string, secret: boolean) => { await configCenterSet(as({ config: { set } }), 'k', v, { secret }); return set.mock.calls.at(-1)![1].value; };
  for (const v of ['004217', '12345678901234567890', '1e10', '0x10']) expect(await value(v, true)).toBe(v);
  expect(await value('1e3', false)).toBe(1000);
});

it('services create refuses a host port that is not one', async () => {
  const answers = ['web', '2', 'nginx', '80', '8O80', ''];
  const stdin = Object.assign(new EventEmitter(), { resume: vi.fn(), pause: vi.fn(), setEncoding: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  mute();
  const create = vi.fn();
  const done = servicesCreate(as({ services: { create } }));
  stdin.emit('data', `${answers.join('\n')}\n`);
  await done;
  expect(create).not.toHaveBeenCalled();
  expect(err.join()).toContain('Direct host port must be a number from 1 to 65535');
});

it('the health probe keeps the path prefix a panel is published under', async () => {
  const fetchMock = vi.fn(async (_url: string) => ({ status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await isServerReachable('https://host.example/panel/')).toBe(true);
  expect(fetchMock.mock.calls[0]![0]).toBe('https://host.example/panel/health');
});

it('a SAML provider without metadata or email domains is refused before any call', () => {
  expect(samlConfigFrom(undefined, ['x.test'])).toBeNull();
  expect(samlConfigFrom('nope.xml', [])).toBeNull();
  expect(samlConfigFrom('/no/such/file.xml', ['x.test'])).toBeNull();
  expect(process.exitCode).toBe(1);
});
