import { credentialKinds, credentialStates, type CredentialKind, type CredentialState, type CredentialView } from '@ninedeploy/schemas';
import type { NineDeployClient } from '../client.js';
import { c, error, fmtTime, header, info, spinner, success, table } from '../lib/format.js';
import { prompt } from '../prompts.js';
import { plain } from './sources.js';

/**
 * N16: the inventory of every secret the panel issued, and withdrawing one.
 *
 *   ninedeploy credentials list [--kind <kind>] [--state <state>] [--json]
 *   ninedeploy credentials revoke <kind> <id> [--yes] [--json]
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
    const { credentials, summary, external } = await (opts.json
      ? client.credentials.list(filter)
      : spinner('Loading credentials', () => client.credentials.list(filter)));
    if (opts.json) {
      console.log(JSON.stringify({ credentials, summary, external }, null, 2));
      return;
    }
    header('Credentials');
    info(`${summary.total} in total: ${summary.active} active, ${summary.expired} expired, ${summary.revoked} revoked, ${summary.pending} pending`);
    // N16: credentials that live outside the panel — printed whatever the filter matched,
    // because the operator rotating keys wants them beside the inventory whatever it shows.
    if (external.length > 0) {
      info('Credentials that live outside the panel (the panel cannot see or revoke these):');
      for (const g of external) {
        console.log(`  ${c.bold(g.title)}`);
        console.log(`    ${c.dim(g.lives)}`);
        console.log(`    ${c.dim('Rotation:')} ${g.rotation}`);
        console.log(`    ${c.dim('Note:')} ${g.caveat}`);
      }
      console.log();
    }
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

/** What withdrawing a kind means for whatever uses it; said before the word is typed. */
const CONSEQUENCE: Record<CredentialKind, string> = {
  api_token: 'Anything using it stops working at once.',
  scim_token: 'The identity provider\u2019s calls are refused from now on.',
  ci_runner: 'A job it is on goes back in the queue.',
  node_agent: 'The node has to be enrolled again.',
  registry_hook: 'Pushes no longer redeploy the service.',
  error_ingest: 'Events sent with this key are refused.',
  deploy_hook: 'The URL stops working at once.',
  status_badge: 'The badge shows nothing.',
  agent_enrolment: 'No node can enrol until a new secret is made.',
};

/** Where one that was withdrawn is made again; the panel does not re-issue it. */
const AGAIN: Record<CredentialView['rotation'], string> = {
  owner: 'Its owner makes another under Settings → Security → API tokens.',
  member: 'A member of the service makes another on the service\u2019s page.',
  operator: 'An operator makes another in the panel\u2019s settings.',
};

/** `ninedeploy credentials revoke <kind> <id> [--yes] [--json]` (operator) */
export async function credentialsRevoke(
  client: NineDeployClient,
  kindArg: string,
  idArg: string,
  opts: { yes?: boolean; json?: boolean } = {},
): Promise<void> {
  if (!(credentialKinds.options as readonly string[]).includes(kindArg)) {
    error(`kind must be one of: ${credentialKinds.options.join(', ')}`);
    return;
  }
  if (!/^\d{1,9}$/.test(idArg)) return error('Usage: ninedeploy credentials revoke <kind> <id> [--yes] [--json]');
  const kind = kindArg as CredentialKind;
  const id = Number(idArg);
  try {
    // The inventory names what is about to be withdrawn, so the word is typed for the right one.
    const view = (await client.credentials.list({ kind })).credentials.find((c) => c.id === id);
    if (!view) return error(`No ${kind} with id ${id} on this panel.`);
    // What the panel refuses is said here first, before the word is typed.
    if (kind === 'node_agent') return error("A node's secret leaves with its node: remove the node under Servers and enrol it again");
    if (view.state === 'revoked') return error('This credential is already revoked.');
    if (!opts.yes) {
      const answer = await prompt(`Type "revoke" to withdraw "${view.name}" (${kind} ${id}). ${CONSEQUENCE[kind]}`, '');
      if (answer.trim() !== 'revoke') return info('Aborted.');
    }
    const revoked = await (opts.json ? client.credentials.revoke(kind, id) : spinner('Withdrawing', () => client.credentials.revoke(kind, id)));
    if (opts.json) return console.log(JSON.stringify(revoked, null, 2));
    success(`"${revoked.name}" withdrawn`);
    info(AGAIN[view.rotation]);
  } catch (err) {
    error(message(err));
  }
}
