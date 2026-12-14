import { credentialKinds, credentialStates, type CredentialKind, type CredentialState, type CredentialView } from '@ninedeploy/schemas';
import type { NineDeployClient } from '../client.js';
import { c, error, fmtTime, header, info, spinner, table } from '../lib/format.js';
import { plain } from './sources.js';

/**
 * N16: the inventory of every secret the panel issued.
 *
 *   ninedeploy credentials list [--kind <kind>] [--state <state>] [--json]
 *
 * Operator. The answer is metadata, so nothing here can print a token, a key
 * or a hash: who made each one, how old it is, when it was last used and
 * whether it still works.
 */

const message = (err: unknown): string => plain(err instanceof Error ? err.message : String(err));

const stateText: Record<CredentialView['state'], (s: string) => string> = {
  active: c.green,
  expired: c.red,
  revoked: c.gray,
  pending: c.yellow,
};

/** The kinds whose use the panel records; the others answer "not tracked". */
const TRACKS_USE: ReadonlySet<CredentialKind> = new Set(['api_token', 'scim_token', 'ci_runner', 'node_agent', 'registry_hook']);

const subjectText = (v: CredentialView): string =>
  v.subject === null ? c.dim('—') : v.subject.kind === 'service' ? `service ${v.subject.name}` : `workspace ${v.subject.name}`;

/** `ninedeploy credentials list [--kind <kind>] [--state <state>] [--json]` (operator) */
export async function credentialsList(
  client: NineDeployClient,
  opts: { kind?: string; state?: string; json?: boolean } = {},
): Promise<void> {
  if (opts.kind && !(credentialKinds.options as readonly string[]).includes(opts.kind)) {
    error(`--kind must be one of: ${credentialKinds.options.join(', ')}`);
    return;
  }
  if (opts.state && !(credentialStates.options as readonly string[]).includes(opts.state)) {
    error(`--state must be one of: ${credentialStates.options.join(', ')}`);
    return;
  }
  const filter = { kind: opts.kind as CredentialKind | undefined, state: opts.state as CredentialState | undefined };
  try {
    const { credentials, summary } = await (opts.json
      ? client.credentials.list(filter)
      : spinner('Loading credentials', () => client.credentials.list(filter)));
    if (opts.json) {
      console.log(JSON.stringify({ credentials, summary }, null, 2));
      return;
    }
    header('Credentials');
    info(`${summary.total} in total: ${summary.active} active, ${summary.expired} expired, ${summary.revoked} revoked, ${summary.pending} pending`);
    if (credentials.length === 0) {
      info('None match. Drop --kind or --state to see every credential.');
      return;
    }
    table(
      credentials.map((v) => ({
        kind: v.kind,
        id: v.id,
        name: v.name,
        owner: v.owner ? v.owner.email : c.dim('—'),
        of: subjectText(v),
        age: v.ageDays === null ? c.dim('unknown') : `${v.ageDays}d`,
        'last used': !TRACKS_USE.has(v.kind) ? c.dim('not tracked') : v.lastUsedAt ? fmtTime(v.lastUsedAt) : c.dim('never'),
        expires: v.expiresAt ? fmtTime(v.expiresAt) : c.dim('—'),
        state: stateText[v.state](v.state),
        rotate: v.rotation,
      })),
      ['kind', 'id', 'name', 'owner', 'of', 'age', 'last used', 'expires', 'state', 'rotate'],
    );
    info('"rotate" says where replacing one starts: owner, the member it acts as; member, any member of its service; operator, the panel\u2019s settings.');
  } catch (err) {
    error(message(err));
  }
}
