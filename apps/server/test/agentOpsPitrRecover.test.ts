/** O1: the agent's side of a recovery on a node. The real op, registry and binding; the Docker process and the replay engine are replaced. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Labels = Record<string, string>;
const h = vi.hoisted(() => ({
  volumes: new Map<string, Record<string, string>>(), containers: new Map<string, Record<string, string>>(), users: '' as string, calls: [] as string[][], helpersStopped: 0, inUse: false,
  engine: null as null | ((signal: AbortSignal, log: (line: string) => void) => Promise<unknown>), engineArgs: [] as unknown[][],
}));
vi.mock('../src/lib/exec.js', async (original) => ({
  ...await original<typeof import('../src/lib/exec.js')>(),
  sleep: () => new Promise((r) => setTimeout(r, 1)),
  capture: vi.fn(async (_exe: string, args: string[]) => {
    h.calls.push(args);
    if (args[0] === 'volume' && args[1] === 'ls') return [...h.volumes.keys()].join('\n');
    if (args[0] === 'volume' && args[1] === 'inspect') { const l = h.volumes.get(args.at(-1)!); if (!l) throw new Error('no such volume'); return JSON.stringify([{ Labels: l }]); }
    if (args[0] === 'volume' && args[1] === 'rm') { if (h.inUse) throw new Error('volume is in use'); h.volumes.delete(args[2]!); return ''; }
    if (args[0] === 'ps') return args.includes('{{.Names}}') ? [...h.containers.keys()].join('\n') : h.users;
    if (args[0] === 'rm') { h.containers.delete(args.at(-1)!); return ''; }
    if (args[0] === 'inspect' && args[1] === '--type') return JSON.stringify(h.containers.get(args.at(-1)!));
    if (args[0] === 'inspect') throw new Error('no such container');
    return '';
  }),
}));
vi.mock('../src/lib/pitrHousekeeping.js', async (original) => ({ ...await original<typeof import('../src/lib/pitrHousekeeping.js')>(), stopPitrRecoveryOn: vi.fn(async () => { h.helpersStopped++; }) }));
vi.mock('../src/engine/postgresPitr.js', async (original) => ({
  ...await original<typeof import('../src/engine/postgresPitr.js')>(),
  recoverPostgresToPoint: vi.fn((...args: unknown[]) => { h.engineArgs.push(args); return h.engine!((args[4] as { signal: AbortSignal }).signal, args[3] as (line: string) => void); }),
}));

import { advertisedCapabilities, runRegisteredOp } from '../src/agentOps/index.js';
import { PitrRefusal } from '../src/engine/postgresPitr.js';
import { NODE_PITR_REPLY } from '../src/lib/nodePitrContract.js';
import { isSealedOnlyAgentOp } from '../src/lib/agentClient.js';

const source = { databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data', version: '18', username: 'nine', dbName: 'app' };
const outcome = { baseBackup: 'nd-20261117T090000000Z', recoveredTo: 'the end of the archive (0/5000000)', restoreMs: 10 };
const labels = (id: number, slug: string): Labels => ({ 'ninedeploy.managed': 'database', 'ninedeploy.database.engine': 'postgres', 'ninedeploy.database.id': String(id), 'ninedeploy.database.slug': slug });
let n = 100;
/** A new database per test: the jobs of the module outlive a test. */
const fresh = () => { const id = n++; const t = { databaseId: id, slug: `copy-${id}`, container: `nd-db-copy-${id}`, volume: `nd-db-copy-${id}-data` }; h.volumes.set(t.volume, labels(id, t.slug)); return t; };
const op = async (params: Record<string, unknown>) => {
  const lines: string[] = [];
  const code = await runRegisteredOp('db.pitr.recover', params, (s) => lines.push(s), { sealed: true });
  return { code, value: JSON.parse(lines.at(-1)!.slice(NODE_PITR_REPLY.length)) as Record<string, unknown> };
};
const start = (target: object, extra: Record<string, unknown> = {}) => op({ action: 'start', source, target, targetTime: null, password: 'the-new-password', memLimitMb: 256, cpuLimitMilli: 0, ...extra });
const status = (target: object, after = 0) => op({ action: 'status', target, after });
const discard = (target: object) => op({ action: 'discard', target });

beforeEach(() => {
  h.volumes.clear(); h.containers.clear(); h.users = ''; h.calls = []; h.helpersStopped = 0; h.inUse = false; h.engineArgs = []; h.engine = async () => outcome;
  h.volumes.set('nd-db-main-data', labels(42, 'main'));
  h.volumes.set('nd-db-main-data-wal', { 'ninedeploy.managed': 'pitr-archive', 'ninedeploy.database.id': '42', 'ninedeploy.database.slug': 'main' });
});

describe('db.pitr.recover', () => {
  it('is sealed only on both sides, and both switches of the node owner turn it off', async () => {
    expect(isSealedOnlyAgentOp('db.pitr.recover')).toBe(true);
    const target = fresh();
    await expect(runRegisteredOp('db.pitr.recover', { action: 'discard', target }, () => undefined, { sealed: false })).rejects.toThrow(/sealed/);
    for (const env of [{ NINEDEPLOY_AGENT_DATABASES: 'off' }, { NINEDEPLOY_AGENT_PITR: 'off' }]) {
      expect(advertisedCapabilities(env)).not.toContain('db.pitr.recover');
      await expect(runRegisteredOp('db.pitr.recover', { action: 'discard', target }, () => undefined, { sealed: true }, env)).rejects.toThrow(/disabled/);
    }
    expect(h.calls).toEqual([]);
  });

  it('answers at once, reports the lines after a cursor, and ends with what the engine measured', async () => {
    const target = fresh();
    let finish!: () => void;
    h.engine = (_signal, log) => { log('one'); log('two'); return new Promise((resolve) => { finish = () => { log('three'); resolve(outcome); }; }); };
    expect(await start(target)).toEqual({ code: 0, value: { started: true } });
    expect(await status(target)).toEqual({ code: 0, value: { state: 'running', lines: ['one', 'two'], next: 2 } });
    expect(await start(fresh())).toMatchObject({ code: 1, value: { error: { status: 409, code: 'pitr_recovery_busy' } } });
    finish();
    await vi.waitFor(async () => expect((await status(target, 2)).value).toEqual({ state: 'completed', outcome, lines: ['three'], next: 3 }));
    const [from, into, at, , deps] = h.engineArgs[0] as [Record<string, unknown>, Record<string, unknown>, Date | null, unknown, Record<string, unknown>];
    expect(from).toMatchObject({ slug: 'main', volumeName: 'nd-db-main-data', memLimitMb: 256, cpuLimitMilli: 0 });
    expect(into).toMatchObject({ volumeName: target.volume, slug: target.slug, username: 'nine' });
    expect(at).toBeNull();
    expect(deps).toMatchObject({ password: 'the-new-password', volumeReady: true });
    expect(JSON.stringify(h.calls)).not.toContain('the-new-password');
  });

  it('keeps the words of a refusal and not those of a failure', async () => {
    const refused = fresh();
    h.engine = async () => { throw new PitrRefusal('Pick an earlier time.'); };
    await start(refused);
    await vi.waitFor(async () => expect((await status(refused)).value).toMatchObject({ state: 'refused', refusal: 'Pick an earlier time.' }));
    const failed = fresh();
    h.engine = async () => { throw new Error('docker said no'); };
    await start(failed);
    await vi.waitFor(async () => expect((await status(failed)).value).toMatchObject({ state: 'failed', lines: ['recovery failed: docker said no'] }));
    expect((await status(failed)).value).not.toHaveProperty('refusal');
    expect((await status(fresh())).value).toMatchObject({ state: 'unknown' });
  });

  it.each([
    ['the volume is missing', (t: { volume: string }) => { h.volumes.delete(t.volume); }],
    ['the volume is another database’s', (t: { volume: string }) => { h.volumes.set(t.volume, labels(7, 'other')); }],
    ['a container uses it', () => { h.users = 'abc123'; }],
    ['a container has the new database’s name', (t: { container: string }) => { h.containers.set(t.container, labels(7, 'main')); }],
  ])('writes nothing when %s', async (_name, arrange: (t: { volume: string; container: string }) => void) => {
    const target = fresh();
    arrange(target);
    expect(await start(target)).toMatchObject({ code: 1, value: { error: { status: 409, code: 'node_pitr_identity' } } });
    expect(h.engineArgs).toEqual([]);
  });

  it('never writes the source itself', async () => {
    expect(await start({ databaseId: 42, slug: 'main', container: 'nd-db-main', volume: 'nd-db-main-data' })).toMatchObject({ code: 1, value: { error: { code: 'node_pitr_identity' } } });
    expect(h.engineArgs).toEqual([]);
  });

  it('discard ends the replay before the volume goes, and the next recovery may start', async () => {
    const target = fresh();
    h.engine = (signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason as Error)); });
    await start(target);
    expect(await discard(target)).toEqual({ code: 0, value: { removed: true } });
    expect(h.helpersStopped).toBeGreaterThan(0);
    expect(h.volumes.has(target.volume)).toBe(false);
    expect((await status(target)).value).toMatchObject({ state: 'unknown' });
    expect(await discard(target)).toEqual({ code: 0, value: { removed: true } });
    h.engine = async () => outcome;
    expect((await start(fresh())).code).toBe(0);
  });

  it('discard leaves another database’s volume, and says so when the volume is still in use', async () => {
    const target = fresh();
    h.volumes.set(target.volume, labels(7, 'other'));
    expect(await discard(target)).toEqual({ code: 0, value: { removed: false } });
    expect(h.volumes.has(target.volume)).toBe(true);
    const mine = fresh();
    h.inUse = true;
    expect(await discard(mine)).toMatchObject({ code: 1, value: { error: { status: 502 } } });
    expect(h.volumes.has(mine.volume)).toBe(true);
  });

  it('discard removes the new database’s container, and never one that belongs to another (a standby with the same name)', async () => {
    const mine = fresh(), other = fresh();
    h.containers.set(mine.container, labels(mine.databaseId, mine.slug));
    h.containers.set(other.container, { ...labels(42, 'main'), 'ninedeploy.database.standby': '5' });
    expect((await discard(mine)).value).toEqual({ removed: true });
    expect((await discard(other)).value).toEqual({ removed: true });
    expect([...h.containers.keys()]).toEqual([other.container]);
  });

  it('a finished job of an earlier database with the same name does not stand in the way', async () => {
    const first = fresh();
    await start(first);
    await vi.waitFor(async () => expect((await status(first)).value).toMatchObject({ state: 'completed' }));
    const again = { ...first, databaseId: n++ };
    h.volumes.set(again.volume, labels(again.databaseId, again.slug));
    expect((await status(again)).value).toMatchObject({ state: 'unknown' });
    expect(await discard(again)).toEqual({ code: 0, value: { removed: true } });
    expect(h.volumes.has(again.volume)).toBe(false);
  });
});
