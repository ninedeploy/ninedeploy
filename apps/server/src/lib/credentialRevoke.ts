import { and, eq, isNull } from 'drizzle-orm';
import { apiTokens, scimTokens, services, type DB } from '@ninedeploy/db';
import type { CredentialKind } from '@ninedeploy/schemas';
import { revokeRunner } from './ci.js';
import { listCredentials } from './credentialInventory.js';
import { clearEnrolmentToken } from './enrolment.js';
import { removeIngestKey } from './errorIngest.js';
import { HttpError, notFound } from './errors.js';
import { deleteRegistryHook } from './registryHooks.js';

/**
 * N16: withdrawing a credential the inventory lists, where it lives. Until
 * now only the member a credential acted as could withdraw it, so the token
 * of a member who had left, or a hook nobody remembered, stayed for good.
 *
 * Each kind gets the write its own page makes, so nothing changes whose
 * credential it was. A service's hook or ingest key is removed here and
 * never re-issued: the service routes make the caller the identity a hook
 * deploys as, so an operator who re-issued one there would raise its
 * authority. A node's secret is not withdrawn here; it leaves with its node.
 */

/** Turn a service's deploy hook off: its URL stops working, and the hook keeps no identity. */
export async function disableDeployHook(db: Pick<DB, 'update'>, serviceId: number): Promise<void> {
  await db
    .update(services)
    .set({ deployHookToken: null, deployHookUserId: null, deployHookOperator: false })
    .where(eq(services.id, serviceId));
}

/** Turn a service's status badge off: its URL stops answering. */
export async function disableBadge(db: Pick<DB, 'update'>, serviceId: number): Promise<void> {
  await db.update(services).set({ badgeToken: null }).where(eq(services.id, serviceId));
}

/** What a revocation names in the audit log and in the answer: never a value. */
export interface RevokedCredential {
  kind: CredentialKind;
  id: number;
  name: string;
  /** The member the credential acted as, or who made it, when the panel records one. */
  ownerId: number | null;
  /** The service or the workspace it was made for, when it belongs to one. */
  subjectId: number | null;
}

/**
 * Withdraw one credential. `notFound` when the inventory does not list it; a
 * conflict when it cannot be withdrawn here or already is.
 */
export async function revokeCredential(db: DB, kind: CredentialKind, id: number, now = new Date()): Promise<RevokedCredential> {
  if (kind === 'node_agent') {
    throw new HttpError(409, 'credential_not_revocable', "A node's secret leaves with its node: remove the node under Servers and enrol it again");
  }
  // Only what the inventory lists is withdrawn: a row outside its declared
  // shape, or one without its service, is no working credential.
  const view = (await listCredentials(db, { kind }, now)).credentials.find((c) => c.id === id);
  if (!view) throw notFound('No such credential');
  if (view.state === 'revoked') throw new HttpError(409, 'credential_already_revoked', 'This credential is already revoked');
  switch (kind) {
    case 'api_token':
      await db.delete(apiTokens).where(eq(apiTokens.id, id));
      break;
    case 'scim_token':
      await db.update(scimTokens).set({ revokedAt: now }).where(and(eq(scimTokens.id, id), isNull(scimTokens.revokedAt)));
      break;
    case 'ci_runner':
      await revokeRunner(db, id, now);
      break;
    case 'registry_hook':
      await deleteRegistryHook(db, id);
      break;
    case 'error_ingest':
      await removeIngestKey(db, id);
      break;
    case 'deploy_hook':
      await disableDeployHook(db, id);
      break;
    case 'status_badge':
      await disableBadge(db, id);
      break;
    case 'agent_enrolment':
      await clearEnrolmentToken(db);
      break;
  }
  return { kind, id, name: view.name, ownerId: view.owner?.id ?? null, subjectId: view.subject?.id ?? null };
}
