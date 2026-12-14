// Client surface: credentials (N16: every secret the panel issued, in one list).
import type { CredentialInventory, CredentialKind, CredentialState } from '@ninedeploy/schemas';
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
  };
}

export function credentialsApi(t: Transport): CredentialsApi {
  const { get } = t;
  // Both values are enum literals, so they need no encoding.
  const query = (opts?: { kind?: CredentialKind; state?: CredentialState }) =>
    [opts?.kind === undefined ? '' : `kind=${opts.kind}`, opts?.state === undefined ? '' : `state=${opts.state}`].filter(Boolean).join('&');
  return {
    credentials: {
      list: (opts) => {
        const q = query(opts);
        return get<CredentialInventory>(`/v1/credentials${q ? `?${q}` : ''}`);
      },
    },
  };
}
