import { credentialListQuery, credentialInventory, credentialRevoked } from '@ninedeploy/schemas';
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
      'or `operator` (the panel’s settings). `revocable` says whether `DELETE /v1/credentials/:kind/:id` withdraws it. A fine-grained token does not reach these routes: a session or an `operator` token does. Added after 0.22.1.',
    floor: 'operator',
    query: credentialListQuery,
    validation: 'zod',
    response: credentialInventory,
  },
  'DELETE /v1/credentials/:kind/:id': {
    summary: 'Withdraw a credential',
    tag: 'credentials',
    description:
      'Withdraws one credential of the inventory, whoever it belongs to, with the write its own page makes: an API token is deleted, a SCIM token and a CI runner are marked revoked ' +
      '(a job the runner is on goes back in the queue), a registry webhook, an error-ingest key, a deploy hook and a status badge are removed, and the node enrolment secret is cleared. ' +
      'Nothing is re-issued and whose credential it was does not change: a service’s hook or ingest key is made again by a member of its service. ' +
      '`id` is the id the inventory lists: the service’s id for its secrets, 0 for the node enrolment secret. A node’s secret is not withdrawn here ' +
      '(409 `credential_not_revocable`: it leaves with its node). 404 when the inventory does not list the credential; 409 `credential_already_revoked` when it already is. ' +
      'The audit entry names the credential and its owner, never a value. Added after 0.22.1.',
    floor: 'operator',
    validation: 'zod',
    response: credentialRevoked,
  },
};
