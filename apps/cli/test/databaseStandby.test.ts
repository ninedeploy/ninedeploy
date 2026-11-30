import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prompts = vi.hoisted(() => ({ answer: '' }));
vi.mock('../src/prompts.js', () => ({ prompt: vi.fn(async () => prompts.answer) }));

import { standbyAutoFailover, standbyCreate, standbyFinalize, standbyPromote, standbyRemove, standbyStatusCmd, standbyWaits } from '../src/commands/databaseStandby.js';
import { prompt } from '../src/prompts.js';

/** N12: `ninedeploy databases standby …`. */
const info = (over: Record<string, unknown> = {}) => ({
  id: 4, databaseId: 9, status: 'ready', phase: null, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb4',
  baseBackup: 'nd-20261128T110000000Z', previousVolume: null, replayLsn: '0/4000000', lagBytes: 4096, measuredAt: '2026-11-28T11:00:10.000Z', streaming: true,
  handover: null, autoFailover: false, goneAfterSeconds: 120, silentAfterSeconds: 600, pauseAfter: 3, failoverReason: null, error: null, createdAt: '2026-11-28T11:00:00.000Z', readyAt: '2026-11-28T11:00:08.000Z', promotedAt: null,
  finalizedAt: null,
  ...over,
});
const status = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({ databaseId: 9, standby: info(over), refusal: null, promoteRefusal: null, failover: null, previous: null, streamingRefusal: null, ...rest });

function client(over: Record<string, unknown> = {}) {
  const standby = {
    status: vi.fn(async () => status()),
    create: vi.fn(async (_id: number, _input?: Record<string, unknown>) => info({ status: 'building', phase: 'backup', baseBackup: '' })),
    setAutoFailover: vi.fn(async (_id: number, on: boolean) => info({ autoFailover: on })),
    remove: vi.fn(async () => ({ ok: true as const })),
    promote: vi.fn(async (_id: number, input?: { handover?: string }) => info({ status: 'promoting', phase: 'catchup', handover: input?.handover ?? 'planned' })),
    finalize: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
  return { standby, client: { databases: { standby } } as never };
}

let out: string[];
beforeEach(() => {
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  process.exitCode = 0;
  prompts.answer = '';
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});
const text = () => out.join('\n');

describe('databases standby', () => {
  it('status shows a ready standby, how it receives, its lag and the next step', async () => {
    const { client: c } = client();
    await standbyStatusCmd(c, '9');
    expect(text()).toContain('ready');
    expect(text()).toContain('Receiving');
    expect(text()).toContain('streaming from the primary (a commit is on it within a second)');
    expect(text()).toContain('4096');
    expect(text()).toContain('nd-db-orders-standby');
    expect(text()).toContain('ninedeploy databases standby promote 9');
    expect(text()).not.toContain('No standby can be created');
  });

  it('status says of a standby on the archive alone that it is about a minute behind, and why when its node’s agent is too old to stream', async () => {
    const alone = client({ status: vi.fn(async () => status({ streaming: false }, { streamingRefusal: { code: 'standby_agent_streams', message: 'The node’s agent is too old to stream a standby from its primary.' } })) });
    await standbyStatusCmd(alone.client, '9');
    expect(text()).toContain('Receiving');
    expect(text()).toContain('the WAL archive (about a minute behind)');
    expect(text()).toContain('The node’s agent is too old to stream a standby from its primary.');
  });

  it('status says of a standby that fell back to the archive for now, on a host that can stream, how it receives and nothing more', async () => {
    const fellBack = client({ status: vi.fn(async () => status({ streaming: false })) });
    await standbyStatusCmd(fellBack.client, '9');
    expect(text()).toContain('the WAL archive (about a minute behind)');
    expect(text()).not.toContain('too old to stream');
  });

  it('status says why none can be made, and why one cannot be promoted with the handover', async () => {
    const none = client({ status: vi.fn(async () => ({ databaseId: 9, standby: null, refusal: { code: 'standby_pitr', message: 'Turn on point-in-time recovery first.' }, promoteRefusal: { code: 'conflict', message: 'This database has no standby to promote.' } })) });
    await standbyStatusCmd(none.client, '9');
    expect(text()).toContain('This database has no standby.');
    expect(text()).toContain('No standby can be created now: Turn on point-in-time recovery first.');
    const down = client({ status: vi.fn(async () => status({}, { promoteRefusal: { code: 'standby_primary_down', message: 'The primary does not answer.' } })) });
    await standbyStatusCmd(down.client, '9');
    expect(text()).toContain('It cannot be promoted with the handover now: The primary does not answer.');
    const promoted = client({ status: vi.fn(async () => status({ status: 'promoted', previousVolume: 'nd-db-orders-data', handover: 'planned', promotedAt: '2026-11-28T11:05:00.000Z' })) });
    await standbyStatusCmd(promoted.client, '9');
    expect(text()).toContain('nd-db-orders-data: kept until finalize');
    expect(text()).toContain('ninedeploy databases standby finalize 9');
  });

  it('create asks the panel and says the build runs in the background', async () => {
    const { client: c, standby } = client();
    await standbyCreate(c, '9');
    expect(standby.create).toHaveBeenCalledWith(9, { autoFailover: false });
    expect(text()).toContain('is being built');
    expect(text()).toContain('ninedeploy databases standby status 9');
    // Armed from its creation.
    await standbyCreate(c, '9', { autoFailover: true });
    expect(standby.create).toHaveBeenLastCalledWith(9, { autoFailover: true });
    expect(text()).toContain('armed for the automatic failover');
  });

  it('auto-failover asks first when arming, then arms or disarms; a word that is neither is a usage error', async () => {
    prompts.answer = 'no';
    const { client: c, standby } = client();
    await standbyAutoFailover(c, '9', 'on');
    expect(standby.setAutoFailover).not.toHaveBeenCalled();
    expect(text()).toContain('Aborted');
    // The question says what arming costs.
    expect(vi.mocked(prompt).mock.calls.at(-1)?.[0]).toContain('What the primary had not passed on is then missing (with streaming, the commits of its last moment; with the archive alone, up to a minute)');
    prompts.answer = 'arm';
    await standbyAutoFailover(c, '9', 'on');
    expect(standby.setAutoFailover).toHaveBeenLastCalledWith(9, true);
    expect(text()).toContain('#4 is armed: it takes over when the primary does not come back');
    await standbyAutoFailover(c, '9', 'off');
    expect(standby.setAutoFailover).toHaveBeenLastCalledWith(9, false);
    expect(text()).toContain('#4 is disarmed: it is promoted by hand only');
    await standbyAutoFailover(c, '9', 'maybe');
    expect(standby.setAutoFailover).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBe(1);
  });

  it('status shows whether it is armed, a failover in waiting, and a promotion by the automatic failover', async () => {
    const armed = client({ status: vi.fn(async () => status({ autoFailover: true }, { failover: { since: '2026-11-28T11:05:00.000Z', at: '2026-11-28T11:07:00.000Z', reason: 'its container is restarting' } })) });
    await standbyStatusCmd(armed.client, '9');
    expect(text()).toContain('armed');
    expect(text()).toContain('The primary has not answered since 2026-11-28T11:05:00.000Z (its container is restarting). The standby is promoted at 2026-11-28T11:07:00.000Z unless the primary comes back.');
    expect(text()).toContain('ninedeploy databases standby auto-failover 9 off');
    const failed = client({
      status: vi.fn(async () => status({ status: 'promoted', handover: 'unplanned', previousVolume: 'nd-db-orders-data', promotedAt: '2026-11-28T11:07:10.000Z', failoverReason: 'The primary did not answer: its container is restarting.' })),
    });
    await standbyStatusCmd(failed.client, '9');
    expect(text()).toContain('by the automatic failover (unplanned handover)');
    expect(text()).toContain('The primary did not answer: its container is restarting.');
    expect(text()).toContain('There is no standby now');
  });

  it('create takes the waits as minutes and a count', async () => {
    // The panel answers the row it admitted: what it says about the waits is what it was given.
    const { client: c, standby } = client({ create: vi.fn(async (_id: number, input?: Record<string, unknown>) => info({ status: 'building', phase: 'backup', baseBackup: '', ...(input ?? {}) })) });
    await standbyCreate(c, '9', { autoFailover: true, goneAfter: '1.5', silentAfter: '4', pauseAfter: '2' });
    expect(standby.create).toHaveBeenLastCalledWith(9, { autoFailover: true, goneAfterSeconds: 90, silentAfterSeconds: 240, pauseAfter: 2 });
    expect(text()).toContain('Its waits: a primary gone for 90 s, or silent for 4 min; paused after 2 automatic failovers a day.');
    await standbyCreate(c, '9', { goneAfter: 'abc' });
    expect(standby.create).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it('waits shows them, and sets the ones given', async () => {
    const { client: c, standby } = client({ setAutoFailover: vi.fn(async (_id: number, input: unknown) => info({ ...(input as object) })) });
    await standbyWaits(c, '9');
    expect(standby.setAutoFailover).not.toHaveBeenCalled();
    expect(text()).toContain('A primary that is gone');
    expect(text()).toContain('after 2 min');
    expect(text()).toContain('after 10 min');
    expect(text()).toContain('3 automatic failovers of this database in 24 hours');
    await standbyWaits(c, '9', { goneAfter: '0.5', silentAfter: '20', pauseAfter: '5' });
    expect(standby.setAutoFailover).toHaveBeenCalledWith(9, { goneAfterSeconds: 30, silentAfterSeconds: 1200, pauseAfter: 5 });
    expect(text()).toContain('after 30 s');
    expect(text()).toContain('after 20 min');
    expect(text()).toContain('The waits are saved.');
    await standbyWaits(c, '9', { pauseAfter: '0' });
    expect(standby.setAutoFailover).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    const none = client({ status: vi.fn(async () => ({ databaseId: 9, standby: null, refusal: null, promoteRefusal: null, failover: null, previous: null })) });
    await standbyWaits(none.client, '9', { goneAfter: '1' });
    expect(text()).toContain('This database has no standby.');
  });

  it('promote asks first, then promotes with the handover by default and without it when asked', async () => {
    prompts.answer = 'no';
    const { client: c, standby } = client();
    await standbyPromote(c, '9');
    expect(standby.promote).not.toHaveBeenCalled();
    expect(text()).toContain('Aborted');
    prompts.answer = 'promote';
    await standbyPromote(c, '9');
    expect(standby.promote).toHaveBeenLastCalledWith(9, {});
    expect(text()).toContain('Promotion of standby #4 is running');
    await standbyPromote(c, '9', { yes: true, handover: false });
    expect(standby.promote).toHaveBeenLastCalledWith(9, { handover: 'unplanned' });
    expect(text()).toContain('up to a minute of commits');
  });

  it('remove and finalize ask first; finalize names the volume and refuses when there is none to finalize', async () => {
    prompts.answer = 'yes';
    const kept = { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:05:00.000Z', automatic: false };
    const { client: c, standby } = client({ status: vi.fn(async () => status({ status: 'promoted', previousVolume: 'nd-db-orders-data' }, { previous: kept })) });
    await standbyRemove(c, '9');
    expect(standby.remove).not.toHaveBeenCalled();
    await standbyFinalize(c, '9');
    expect(standby.finalize).not.toHaveBeenCalled();
    prompts.answer = 'remove';
    await standbyRemove(c, '9', {});
    expect(standby.remove).toHaveBeenCalledWith(9);
    prompts.answer = 'finalize';
    await standbyFinalize(c, '9', {});
    expect(standby.finalize).toHaveBeenCalledWith(9);
    expect(text()).toContain('Deleted nd-db-orders-data.');
    const none = client();
    await standbyFinalize(none.client, '9', { yes: true });
    expect(text()).toContain('no volume kept from a promotion to finalize');
    expect(process.exitCode).toBe(1);
  });

  it('names the volume kept from before beside a standby built since (after an armed standby took over), and finalizes it from there', async () => {
    prompts.answer = 'finalize';
    const kept = { standbyId: 4, volumeName: 'nd-db-orders-data', promotedAt: '2026-11-28T11:07:10.000Z', automatic: true };
    const { client: c, standby } = client({ status: vi.fn(async () => status({ id: 6, status: 'ready', autoFailover: true, volumeName: 'nd-db-orders-data-sb6' }, { previous: kept })) });
    await standbyStatusCmd(c, '9');
    expect(text()).toContain('armed');
    expect(text()).toContain('nd-db-orders-data: kept until finalize, and never to be started again as this database');
    expect(text()).toContain('Delete it: ninedeploy databases standby finalize 9');
    expect(text()).not.toContain('There is no standby now');
    await standbyFinalize(c, '9');
    expect(standby.finalize).toHaveBeenCalledWith(9);
    expect(text()).toContain('Deleted nd-db-orders-data.');
  });

  it('reports what the panel refuses', async () => {
    const { client: c } = client({ promote: vi.fn(async () => { throw new Error('The primary does not answer. Promote without the handover to switch anyway.'); }) });
    await standbyPromote(c, '9', { yes: true });
    expect(text()).toContain('Promote without the handover');
    expect(process.exitCode).toBe(1);
  });
});
