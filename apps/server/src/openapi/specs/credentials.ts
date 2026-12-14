import { credentialListQuery, credentialInventory } from '@ninedeploy/schemas';
import type { RouteSpecMap } from '../types.js';

/** N16: the inventory of every secret the panel issued (docs/CURRENT_STATUS.md, N16). */
export const credentialsSpecs: RouteSpecMap = {
  'GET /v1/credentials': {
    summary: 'List every credential the panel issued',
    tag: 'credentials',
    description:
      'Every API token, SCIM token, CI runner, node agent, registry webhook, error-ingest key, deploy hook, status badge and the node enrolment secret, in one list ' +
      'for an operator. Metadata only: who made it, how old it is, when it was last used, when it expires and whether it still works; no value and no hash is ever answered. ' +
      '`?kind=` and `?state=` narrow the list; `summary` counts the whole inventory whatever the filter. Sorted by kind, then newest first. ' +
      '`rotation` says where replacing it starts: `owner` (only the member it acts as, from their own API tokens page), `member` (any member of its service, from its page) ' +
      'or `operator` (the panel’s settings). A fine-grained token does not reach this route: a session or an `operator` token does. Added after 0.22.1.',
    floor: 'operator',
    query: credentialListQuery,
    validation: 'zod',
    response: credentialInventory,
  },
};
