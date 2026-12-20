import { describe, expect, it } from 'vitest';
import {
  credentialInventory,
  credentialKinds,
  credentialListQuery,
  credentialRefParams,
  credentialRevoked,
  credentialRotation,
  credentialStates,
  credentialSummary,
  credentialView,
} from '../src/credentials.js';

const owner = { id: 2, email: 'member@example.test' };
const at = '2026-12-14T12:00:00.000Z';
const view = {
  kind: 'api_token',
  id: 3,
  name: 'cli',
  owner,
  subject: null,
  scopes: ['read'],
  createdAt: at,
  lastUsedAt: null,
  expiresAt: at,
  revokedAt: null,
  ageDays: 40,
  state: 'active',
  rotation: 'owner',
  revocable: true,
};
const counts = { api_token: 1, scim_token: 0, ci_runner: 0, node_agent: 0, registry_hook: 0, error_ingest: 0, deploy_hook: 0, status_badge: 0, agent_enrolment: 0 };
const summary = { total: 1, active: 1, expired: 0, revoked: 0, pending: 0, byKind: counts };

describe('credential inventory contracts', () => {
  it('names nine kinds, four states and the three places a rotation starts', () => {
    expect(credentialKinds.options).toEqual([
      'api_token', 'scim_token', 'ci_runner', 'node_agent', 'registry_hook', 'error_ingest', 'deploy_hook', 'status_badge', 'agent_enrolment',
    ]);
    expect(credentialStates.options).toEqual(['active', 'expired', 'revoked', 'pending']);
    expect(credentialRotation.options).toEqual(['owner', 'member', 'operator']);
  });

  it('accepts a view without an owner, a subject, scopes or a recorded time', () => {
    const bare = { kind: 'status_badge', id: 1, name: 'api', owner: null, subject: { id: 1, name: 'api', kind: 'service' }, createdAt: null, lastUsedAt: null, expiresAt: null, revokedAt: null, ageDays: null, state: 'active', rotation: 'member', revocable: true };
    expect(credentialView.parse(bare)).toEqual(bare);
    expect(credentialView.parse(view)).toEqual(view);
    const workspace = { ...bare, kind: 'scim_token', subject: { id: 1, name: 'Acme', kind: 'workspace' }, rotation: 'operator' };
    expect(credentialView.parse(workspace)).toEqual(workspace);
  });

  it('refuses a view that names no kind, state or rotation, or carries something that is not metadata', () => {
    for (const bad of [
      { ...view, kind: 'password' },
      { ...view, state: 'deleted' },
      { ...view, rotation: 'anyone' },
      { ...view, id: -1 },
      { ...view, ageDays: -1 },
      { ...view, ageDays: 1.5 },
      { ...view, createdAt: 'yesterday' },
      { ...view, createdAt: '2026-12-14T15:00:00.000+03:00' },
      { ...view, lastUsedAt: 1792681200 },
      { ...view, owner: { id: 2 } },
      { ...view, owner: { id: 0, email: 'x@example.test' } },
      { ...view, subject: { id: 1, name: 'api', kind: 'node' } },
      { ...view, subject: { id: 0, name: 'api', kind: 'service' } },
      { ...view, scopes: 'read' },
      { ...view, name: '' },
    ]) {
      expect(credentialView.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    // 0 is the one enrolment secret's id.
    expect(credentialView.parse({ ...view, id: 0, name: 'Node enrolment' }).id).toBe(0);
  });

  it('requires the summary to count every kind, and never below zero', () => {
    expect(credentialSummary.parse(summary)).toEqual(summary);
    const { agent_enrolment: _dropped, ...withoutOne } = counts;
    for (const bad of [{ ...summary, total: -1 }, { ...summary, active: 0.5 }, { ...summary, byKind: withoutOne }]) {
      expect(credentialSummary.safeParse(bad).success).toBe(false);
    }
  });

  it('takes one kind and one state from the query, or neither', () => {
    expect(credentialListQuery.parse({})).toEqual({});
    expect(credentialListQuery.parse({ kind: 'ci_runner', state: 'pending' })).toEqual({ kind: 'ci_runner', state: 'pending' });
    expect(credentialListQuery.parse({ kind: 'api_token' })).toEqual({ kind: 'api_token' });
    for (const bad of [{ kind: 'nope' }, { state: 'gone' }, { kind: '' }, { kind: ['api_token', 'scim_token'] }]) {
      expect(credentialListQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('says of each view whether an operator can withdraw it, and never without the word', () => {
    expect(credentialView.parse({ ...view, revocable: false }).revocable).toBe(false);
    for (const bad of [{ ...view, revocable: undefined }, { ...view, revocable: 'yes' }, { ...view, revocable: 1 }]) {
      expect(credentialView.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('names a credential in a path by its kind and an id of digits only', () => {
    expect(credentialRefParams.parse({ kind: 'api_token', id: '7' })).toEqual({ kind: 'api_token', id: 7 });
    expect(credentialRefParams.parse({ kind: 'agent_enrolment', id: '0' })).toEqual({ kind: 'agent_enrolment', id: 0 });
    for (const bad of [
      { kind: 'api_token', id: 'abc' },
      { kind: 'api_token', id: '-1' },
      { kind: 'api_token', id: '1.5' },
      { kind: 'api_token', id: '' },
      { kind: 'api_token', id: '1234567890' },
      { kind: 'nope', id: '7' },
      { kind: 'api_token' },
    ]) {
      expect(credentialRefParams.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('answers a withdrawal with the fact and the time, and nothing else', () => {
    const revoked = { kind: 'api_token', id: 7, name: 'cli', state: 'revoked', revokedAt: at };
    expect(credentialRevoked.parse(revoked)).toEqual(revoked);
    for (const bad of [{ ...revoked, state: 'active' }, { ...revoked, revokedAt: null }, { ...revoked, revokedAt: 'now' }, { ...revoked, id: -1 }, { ...revoked, kind: 'password' }]) {
      expect(credentialRevoked.safeParse(bad).success).toBe(false);
    }
  });

  it('an inventory is the filtered list beside the summary of the whole', () => {
    const inventory = { credentials: [view], summary, external: [] };
    expect(credentialInventory.parse(inventory)).toEqual(inventory);
    expect(credentialInventory.parse({ credentials: [], summary: { ...summary, total: 0, active: 0, byKind: { ...counts, api_token: 0 } }, external: [] }).credentials).toEqual([]);
    expect(credentialInventory.safeParse({ credentials: view, summary }).success).toBe(false);
    expect(credentialInventory.safeParse({ credentials: [{ ...view, state: 'revoked' }], summary, external: [] }).success).toBe(true);
  });

  it('N16: an inventory carries the outside-the-panel guidance, and an entry without its caveat is refused', () => {
    const entry = { id: 'docker_registry_login', title: 'Login', lives: 'In the daemon store.', rotation: 'docker login again.', caveat: 'Pulls fail until rotated.' };
    const inventory = { credentials: [view], summary, external: [entry] };
    expect(credentialInventory.parse(inventory).external).toEqual([entry]);
    expect(credentialInventory.parse({ credentials: [], summary, external: [] }).external).toEqual([]);
    expect(credentialInventory.safeParse({ credentials: [], summary, external: [{ ...entry, caveat: undefined }] }).success).toBe(false);
    expect(credentialInventory.safeParse({ credentials: [], summary, external: [{ ...entry, id: '' }] }).success).toBe(false);
  });
});
