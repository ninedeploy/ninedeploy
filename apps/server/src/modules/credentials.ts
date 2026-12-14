import type { FastifyPluginAsync } from 'fastify';
import { credentialListQuery } from '@ninedeploy/schemas';
import { listCredentials } from '../lib/credentialInventory.js';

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
};
