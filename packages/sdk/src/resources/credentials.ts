// Client surface: credentials (N16: every secret the panel issued, in one list, and withdrawing one).
import type { CredentialInventory, CredentialKind, CredentialRevoked, CredentialState } from '@ninedeploy/schemas';
import type { Transport } from '../transport.js';

export interface CredentialsApi {
  credentials: {
    /**
     * Operator. Every API token, SCIM token, CI runner, node agent, registry
     * webhook, error-ingest key, deploy hook, status badge and the node
     * enrolment secret, each with its owner, age, last use and state.
     * Metadata only. `summary` counts the whole inventory whatever the filter.
     */
    list: (opts?: { kind?: CredentialKind; state?: CredentialState }) => Promise<CredentialInventory>;
    /**
     * Operator. Withdraws one credential, whoever it belongs to, without
     * re-issuing it: the id is the one the inventory lists (the service's id
     * for its secrets, 0 for the node enrolment secret). Rejects with a 409
     * for a node's secret, which leaves with its node, and for a credential
     * already revoked; with a 404 for one the inventory does not list.
     */
    revoke: (kind: CredentialKind, id: number) => Promise<CredentialRevoked>;
  };
}

export function credentialsApi(t: Transport): CredentialsApi {
  const { get, send } = t;
  // Both values are enum literals, so they need no encoding.
  const query = (opts?: { kind?: CredentialKind; state?: CredentialState }) =>
    [opts?.kind === undefined ? '' : `kind=${opts.kind}`, opts?.state === undefined ? '' : `state=${opts.state}`].filter(Boolean).join('&');
  // A kind is an enum literal and an id a non-negative integer: neither needs encoding.
  return {
    credentials: {
      list: (opts) => {
        const q = query(opts);
        return get<CredentialInventory>(`/v1/credentials${q ? `?${q}` : ''}`);
      },
      revoke: (kind, id) => send<CredentialRevoked>('DELETE', `/v1/credentials/${kind}/${id}`),
    },
  };
}
