import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encrypt } from '../../src/lib/crypto.js';
import { isPushEvent, parsePullRequest, parsePush } from '../../src/lib/webhooks.js';
import { hookReceiveRoutes } from '../../src/modules/hooks.js';
import { buildTestApp, createFakeDb, depRow, svcRow, webhookRow } from '../helpers.js';

const SECRET = 'hook-secret';
const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const push = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ref: 'refs/heads/main', head_commit: { id: 'deadbeef', message: 'fix', author: { username: 'bob' } }, ...extra });

async function receiver(service: unknown = svcRow({ ownerUserId: null }), hooks: string[] = []) {
  const db = createFakeDb({
    // The staging hook of the same service is asked first when `hooks` lists it.
    findFirst: { webhooks: () => webhookRow({ id: 1, secretEncrypted: encrypt(SECRET), branch: hooks.shift() ?? 'main' }), services: service as never },
    insert: { deployments: [depRow({ id: 9 })] },
  });
  const app = await buildTestApp({ db, rawBody: true });
  await app.register(hookReceiveRoutes);
  const send = (payload: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/1',
      payload,
      headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': sign(payload), ...headers },
    });
  return { app, send };
}

describe('a delivery as providers send it', () => {
  it('reads the form that GitHub sends unless told otherwise', async () => {
    const { app, send } = await receiver();
    const form = `payload=${encodeURIComponent(push())}`;
    const res = await send(form, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(res.json()).toMatchObject({ ok: true, deploymentId: 9 });
    const forged = await send(`${form}&x=1`, { 'content-type': 'application/x-www-form-urlencoded', 'x-hub-signature-256': sign(form) });
    expect(forged.statusCode).toBe(401);
    const empty = await send('a=b', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('takes the payload of a big merge', async () => {
    const { app, send } = await receiver();
    const res = await send(push({ commits: [{ added: Array.from({ length: 40_000 }, (_, i) => `packages/generated/some/long/path/file-${i}.ts`) }] }));
    expect(res.json()).toMatchObject({ ok: true });
    await app.close();
  });

  it('deploys for a push only, not for another event that names a branch', async () => {
    const { app, send } = await receiver();
    for (const event of ['create', 'delete', 'workflow_dispatch']) {
      const res = await send(JSON.stringify({ ref: 'main', ref_type: 'branch', event }), { 'x-github-event': event });
      expect(res.json()).toEqual({ ok: 'ignored', reason: 'not_a_push' });
    }
    await app.close();
  });

  it('gives each branch hook of one service its own look at a push', async () => {
    const { app, send } = await receiver(undefined, ['staging', 'main', 'main']);
    // GitHub sends the same signed body to both hooks of the repository.
    expect((await send(push(), { 'x-github-delivery': 'a' })).json()).toMatchObject({ ok: 'skipped', reason: 'branch' });
    expect((await send(push(), { 'x-github-delivery': 'b' })).json()).toMatchObject({ ok: true, deploymentId: 9 });
    expect((await send(push(), { 'x-github-delivery': 'c' })).json()).toEqual({ ok: 'ignored', reason: 'replayed_delivery' });
    await app.close();
  });

  it('accepts a delivery again when handling it failed the first time', async () => {
    let busy = true;
    const { app, send } = await receiver(() => {
      if (busy) throw new Error('SQLITE_BUSY');
      return svcRow({ ownerUserId: null });
    });
    const headers = { 'x-github-delivery': 'd-1' };
    expect((await send(push(), headers)).statusCode).toBe(500);
    busy = false;
    expect((await send(push(), headers)).json()).toMatchObject({ ok: true, deploymentId: 9 });
    expect((await send(push(), headers)).json()).toEqual({ ok: 'ignored', reason: 'replayed_delivery' });
    await app.close();
  });
});

describe('payload shapes', () => {
  const odd = [null, 1, 'x', true, [], {}, [null], [1], ['x'], [[]], { 0: 1 }];

  it('never throws for a value of another kind, in any field', () => {
    const samples = {
      github: [
        { ref: 'refs/heads/main', head_commit: { id: 'a', author: {} }, repository: {}, commits: [] },
        { action: 'opened', number: 1, pull_request: { number: 1, head: { ref: 'b', repo: {} }, user: {} } },
      ],
      gitlab: [
        { ref: 'refs/heads/main', commits: [{ id: 'a', author: {} }], project: {} },
        { object_attributes: { action: 'open', iid: 1, source_branch: 'b', last_commit: { author: {} }, author: {}, source: {} }, project: {} },
      ],
      bitbucket: [
        { push: { changes: [{ new: { type: 'branch', name: 'main', target: { hash: 'a', author: {} } } }] }, repository: {} },
        { event_key: 'pullrequest:created', pullrequest: { id: 1, source: { branch: { name: 'b' }, commit: {}, repository: {} }, author: {} }, repository: {} },
      ],
    } as const;
    const variants = (value: unknown): unknown[] => {
      if (!value || typeof value !== 'object') return odd;
      const own = Object.entries(value).flatMap(([k, v]) =>
        variants(v).map((next) => (Array.isArray(value) ? [next] : { ...value, [k]: next })),
      );
      return [...odd, ...own];
    };
    for (const [provider, bodies] of Object.entries(samples)) {
      for (const body of bodies.flatMap((b) => variants(b))) {
        const parsed = [parsePush(body, provider as 'github'), parsePullRequest(body, provider as 'github')];
        expect(JSON.stringify(parsed)).not.toContain('[object');
      }
    }
  });

  it('finds the tracked branch when Bitbucket reports several in one push', () => {
    const change = (name: string, hash: string) => ({ new: { type: 'branch', name, target: { hash } } });
    const body = { push: { changes: [change('feature', 'f1'), change('main', 'm1')] } };
    expect(parsePush(body, 'bitbucket', 'main')).toMatchObject({ branch: 'main', sha: 'm1' });
    expect(parsePush(body, 'bitbucket', 'other')).toMatchObject({ branch: 'feature' });
  });

  it('reads a GitLab push that moves the branch to a commit it already knows', () => {
    expect(parsePush({ ref: 'refs/heads/main', after: 'abc1', checkout_sha: 'abc1', commits: [], total_commits_count: 0 }, 'gitlab')).toMatchObject({
      branch: 'main',
      sha: 'abc1',
      changedFiles: [],
    });
  });

  it('knows a push by its event', () => {
    expect(isPushEvent({ 'x-gitea-event': 'create' }, 'gitea', {})).toBe(false);
    expect(isPushEvent({ 'x-gitea-event': 'push' }, 'gitea', {})).toBe(true);
    // A sender that names no event is read by its payload, as before.
    expect(isPushEvent({}, 'gitlab', {})).toBe(true);
    expect(isPushEvent({ 'x-gitlab-event': 'Push Hook' }, 'gitlab', {})).toBe(true);
    expect(isPushEvent({ 'x-gitlab-event': 'Job Hook' }, 'gitlab', {})).toBe(false);
    expect(isPushEvent({ 'x-gitlab-event': 'System Hook' }, 'gitlab', { event_name: 'push' })).toBe(true);
    expect(isPushEvent({ 'x-gitlab-event': 'System Hook' }, 'gitlab', null)).toBe(false);
    expect(isPushEvent({ 'x-event-key': 'repo:push' }, 'bitbucket', {})).toBe(true);
    expect(isPushEvent({ 'x-event-key': 'repo:fork' }, 'bitbucket', {})).toBe(false);
  });
});
