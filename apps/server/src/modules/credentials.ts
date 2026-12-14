import type { FastifyPluginAsync } from 'fastify';
import { credentialListQuery, credentialRefParams } from '@ninedeploy/schemas';
import { audit } from '../lib/audit.js';
import { listCredentials } from '../lib/credentialInventory.js';
import { revokeCredential } from '../lib/credentialRevoke.js';

/**
 * `/v1/credentials` — the inventory of every secret the panel issued, for
 * operators (N16). Each kind had its own page and nothing listed them
 * together. The answer is metadata only: who made a credential, how old it
 * is, when it was last used and whether it still works. A fine-grained token
 * does not reach it (plugins/auth.ts fails closed on an unlisted mount), so
 * a session or an `operator` token asks.
 */
export const credentialRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);
  app.addHook('preHandler', app.requireOperator);

  app.get('/', async (req) => listCredentials(app.db, credentialListQuery.parse(req.query ?? {})));

  // Withdraw one, whoever it belongs to, without changing whose it is: the
  // write is the one its own page makes, and the audit entry names the
  // credential and its owner, never a value.
  app.delete('/:kind/:id', async (req) => {
    const { kind, id } = credentialRefParams.parse(req.params);
    const now = new Date();
    const revoked = await revokeCredential(app.db, kind, id, now);
    void audit(app.db, req.user!.id, 'credential.revoked', revoked.name, { kind, id, ownerId: revoked.ownerId, subjectId: revoked.subjectId });
    return { kind, id, name: revoked.name, state: 'revoked', revokedAt: now.toISOString() };
  });
};
