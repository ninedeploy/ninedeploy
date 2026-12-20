import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialInventory, CredentialView } from '@ninedeploy/schemas';
import { credentialsList, credentialsRevoke } from '../src/commands/credentials.js';
import { prompt } from '../src/prompts.js';

/** N16: `ninedeploy credentials list` and `revoke`: every secret the panel issued, and withdrawing one. */

const prompts = vi.hoisted(() => ({ answer: '' }));
vi.mock('../src/prompts.js', () => ({ prompt: vi.fn(async () => prompts.answer) }));

const ESC = String.fromCharCode(27);
const strip = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
const out = () => strip(logSpy.mock.calls.map((c) => String(c[0])).join('\n'));
const err = () => strip(errorSpy.mock.calls.map((c) => String(c[0])).join('\n'));

function makeClient() {
  return { credentials: { list: vi.fn(), revoke: vi.fn() } };
}
type Client = ReturnType<typeof makeClient>;
const asClient = (c: Client) => c as never;

beforeEach(() => {
  vi.resetAllMocks();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  process.exitCode = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

const view = (over: Partial<CredentialView> = {}): CredentialView => ({
  kind: 'api_token',
  id: 3,
  name: 'cli',
  owner: { id: 2, email: 'member@example.test' },
  subject: null,
  scopes: ['read'],
  createdAt: '2026-11-04T12:00:00.000Z',
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  ageDays: 40,
  state: 'active',
  rotation: 'owner',
  revocable: true,
  ...over,
});

const counts = { api_token: 1, scim_token: 1, ci_runner: 0, node_agent: 1, registry_hook: 0, error_ingest: 0, deploy_hook: 1, status_badge: 0, agent_enrolment: 0 };
const inventory = (credentials: CredentialView[]): CredentialInventory => {
  const summary = {
    total: credentials.length,
    active: credentials.filter((c) => c.state === 'active').length,
    expired: credentials.filter((c) => c.state === 'expired').length,
    revoked: credentials.filter((c) => c.state === 'revoked').length,
    pending: credentials.filter((c) => c.state === 'pending').length,
    byKind: counts,
  };
  return { credentials, summary, external: [] } as CredentialInventory;
};

describe('ninedeploy credentials list', () => {
  it('prints every credential with its owner, age, last use and state, and the counts above them', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(
      inventory([
        view(),
        view({ kind: 'scim_token', id: 1, name: 'Okta', owner: null, subject: { id: 1, name: 'Acme', kind: 'workspace' }, rotation: 'operator', ageDays: 100 }),
        view({ kind: 'node_agent', id: 7, name: 'node-b', owner: null, ageDays: 1, state: 'pending' }),
        view({ kind: 'deploy_hook', id: 4, name: 'api', owner: null, subject: { id: 4, name: 'api', kind: 'service' }, ageDays: null, createdAt: null, rotation: 'member' }),
        view({ kind: 'ci_runner', id: 5, name: 'old-runner', state: 'revoked', revokedAt: '2026-11-01T00:00:00.000Z', lastUsedAt: '2026-10-30T00:00:00.000Z' }),
        view({ id: 6, name: 'dead-script', state: 'expired', expiresAt: '2026-10-31T00:00:00.000Z' }),
      ]),
    );
    await credentialsList(asClient(client));
    expect(client.credentials.list).toHaveBeenCalledWith({ kind: undefined, state: undefined });
    const text = out();
    expect(text).toContain('Credentials');
    expect(text).toContain('6 in total: 3 active, 1 expired, 1 revoked, 1 pending');
    for (const cell of [
      'member@example.test', 'workspace Acme', 'service api', '40d', '100d', '1d', 'unknown', 'never', 'not tracked', 'pending', 'expired', 'revoked', 'rotate',
      'old-runner', 'dead-script',
    ]) {
      expect(text, cell).toContain(cell);
    }
    expect(text).toContain('"rotate" says where replacing one starts');
    expect(text).not.toContain('nd://scope');
  });


  it('N16: prints the credentials that live outside the panel, with where each lives and how it rotates', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue({ ...inventory([]), external: [{ id: 'docker_registry_login', title: "The hosts' Docker registry login", lives: 'In the Docker daemon credential store.', rotation: 'docker login again on each host.', caveat: 'Pulls of private images fail until rotated.' }] } as CredentialInventory);
    await credentialsList(asClient(client));
    const text = out();
    expect(text).toContain('live outside the panel');
    expect(text).toContain("The hosts' Docker registry login");
    expect(text).toContain('docker login again on each host.');
    expect(text).toContain('Pulls of private images fail until rotated.');
  });
  it('passes --kind and --state to the panel', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(inventory([]));
    await credentialsList(asClient(client), { kind: 'api_token', state: 'expired' });
    expect(client.credentials.list).toHaveBeenCalledWith({ kind: 'api_token', state: 'expired' });
    expect(out()).toContain('None match. Drop --kind or --state to see every credential.');
  });

  it('prints the answer as JSON with --json, and nothing else', async () => {
    const client = makeClient();
    const answer = inventory([view()]);
    client.credentials.list.mockResolvedValue(answer);
    await credentialsList(asClient(client), { json: true });
    expect(client.credentials.list).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out())).toEqual(answer);
  });

  it('refuses a kind or a state it does not know before asking the panel', async () => {
    const client = makeClient();
    await credentialsList(asClient(client), { kind: 'password' });
    await credentialsList(asClient(client), { state: 'gone' });
    expect(client.credentials.list).not.toHaveBeenCalled();
    expect(err()).toContain('--kind must be one of: api_token, scim_token, ci_runner, node_agent, registry_hook, error_ingest, deploy_hook, status_badge, agent_enrolment');
    expect(err()).toContain('--state must be one of: active, expired, revoked, pending');
  });

  it('prints the panel’s refusal and sets the exit code, for an Error and for a bare reason', async () => {
    const client = makeClient();
    client.credentials.list.mockRejectedValue(new Error('Operator access required'));
    await credentialsList(asClient(client), { json: true });
    client.credentials.list.mockRejectedValue('Operator access required');
    await credentialsList(asClient(client));
    // The formatter frames each refusal with "✗"; both reasons reach the console.
    expect(err().match(/Operator access required/g)).toHaveLength(2);
    expect(process.exitCode).toBe(1);
  });
});

describe('ninedeploy credentials revoke', () => {
  const withdrawn = { kind: 'api_token', id: 3, name: 'cli', state: 'revoked', revokedAt: '2026-12-14T12:00:00.000Z' };

  it('names the credential before the word, and withdraws it once the word is typed', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(inventory([view()]));
    client.credentials.revoke.mockResolvedValue(withdrawn);
    prompts.answer = 'revoke';
    await credentialsRevoke(asClient(client), 'api_token', '3');
    expect(client.credentials.list).toHaveBeenCalledWith({ kind: 'api_token' });
    expect(prompt).toHaveBeenCalledWith('Type "revoke" to withdraw "cli" (api_token 3). Anything using it stops working at once.', '');
    expect(client.credentials.revoke).toHaveBeenCalledWith('api_token', 3);
    const text = out();
    expect(text).toContain('"cli" withdrawn');
    expect(text).toContain('Its owner makes another under Settings → Security → API tokens.');
    expect(process.exitCode).toBe(0);
  });

  it('stops when another word is typed', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(inventory([view()]));
    prompts.answer = 'revok';
    await credentialsRevoke(asClient(client), 'api_token', '3');
    expect(client.credentials.revoke).not.toHaveBeenCalled();
    expect(out()).toContain('Aborted.');
  });

  it('withdraws without the word with --yes, and says where a service’s secret is made again', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(
      inventory([view({ kind: 'deploy_hook', id: 4, name: 'api', owner: null, subject: { id: 4, name: 'api', kind: 'service' }, rotation: 'member', ageDays: null, createdAt: null })]),
    );
    client.credentials.revoke.mockResolvedValue({ ...withdrawn, kind: 'deploy_hook', id: 4, name: 'api' });
    await credentialsRevoke(asClient(client), 'deploy_hook', '4', { yes: true });
    expect(prompt).not.toHaveBeenCalled();
    expect(client.credentials.revoke).toHaveBeenCalledWith('deploy_hook', 4);
    expect(out()).toContain('A member of the service makes another on the service’s page.');
  });

  it('prints the answer as JSON with --json, and nothing else', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(inventory([view()]));
    client.credentials.revoke.mockResolvedValue(withdrawn);
    await credentialsRevoke(asClient(client), 'api_token', '3', { yes: true, json: true });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out())).toEqual(withdrawn);
  });

  it('refuses a kind or an id it does not know before asking the panel', async () => {
    const client = makeClient();
    await credentialsRevoke(asClient(client), 'password', '3');
    await credentialsRevoke(asClient(client), 'api_token', 'abc');
    expect(client.credentials.list).not.toHaveBeenCalled();
    expect(err()).toContain('kind must be one of: api_token, scim_token, ci_runner, node_agent, registry_hook, error_ingest, deploy_hook, status_badge, agent_enrolment');
    expect(err()).toContain('Usage: ninedeploy credentials revoke <kind> <id> [--yes] [--json]');
    expect(process.exitCode).toBe(1);
  });

  it('says when the panel lists no such credential, and withdraws nothing', async () => {
    const client = makeClient();
    client.credentials.list.mockResolvedValue(inventory([]));
    await credentialsRevoke(asClient(client), 'api_token', '9', { yes: true });
    expect(client.credentials.revoke).not.toHaveBeenCalled();
    expect(err()).toContain('No api_token with id 9 on this panel.');
    expect(process.exitCode).toBe(1);
  });

  it('says what the panel refuses before asking for the word, and asks the panel for nothing', async () => {
    // A node's secret leaves with its node, and one already revoked is not withdrawn twice.
    const client = makeClient();
    client.credentials.list.mockResolvedValue(
      inventory([
        view({ kind: 'node_agent', id: 7, name: 'node-a', owner: null, revocable: false, rotation: 'operator' }),
        view({ kind: 'scim_token', id: 1, name: 'Okta', owner: null, state: 'revoked', revokedAt: '2026-11-01T00:00:00.000Z', revocable: false, rotation: 'operator' }),
      ]),
    );
    await credentialsRevoke(asClient(client), 'node_agent', '7');
    await credentialsRevoke(asClient(client), 'scim_token', '1');
    expect(prompt).not.toHaveBeenCalled();
    expect(client.credentials.revoke).not.toHaveBeenCalled();
    expect(err()).toContain('A node\'s secret leaves with its node: remove the node under Servers and enrol it again');
    expect(err()).toContain('This credential is already revoked.');
    expect(process.exitCode).toBe(1);
  });
});
