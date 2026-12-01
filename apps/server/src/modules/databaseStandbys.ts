import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '@ninedeploy/db';
import { databaseStandbyAutoFailover, databaseStandbyCreate, databaseStandbyPromote, standbyWaitsMs } from '@ninedeploy/schemas';
import { conflict, parseId, unprocessable } from '../lib/errors.js';
import { assertDatabaseRole, loadDatabaseForUser } from '../lib/resourceAccess.js';
import { configureFailover, createStandby, finalizeStandby, promoteStandby, removeStandby, rewindStandby, standbyInfo, standbyStatus } from '../lib/databaseStandby.js';

/**
 * N12: a standby replica of a PostgreSQL database, its manual promotion and
 * its automatic failover (lib/databaseStandby.ts). Mounted under /databases.
 *
 *   GET    /:id/standby            the standby, why none can be made, why it cannot be promoted, a failover in waiting, the volume a promotion left, why that volume cannot be brought back (viewer)
 *   POST   /:id/standby            build one, armed for the automatic failover or not, waited for by the database or not (synchronous replication), with its waits; 202, the build runs in the background (admin)
 *   PUT    /:id/standby            arm or disarm the automatic failover, set its waits, and make the database's writes wait for the standby or not (admin)
 *   DELETE /:id/standby            remove a standby that is ready (admin)
 *   POST   /:id/standby/promote    promote it, with or without the handover; 202 (admin)
 *   POST   /:id/standby/rewind     bring the volume the database ran on before the promotion back as the standby; 202 (admin)
 *   POST   /:id/standby/finalize   delete the volume the database ran on before the promotion (admin)
 *
 * Creating, bringing back, arming, removing, promoting and finalizing take
 * the database's admin role, like deleting it: a promotion stops the database
 * for a moment, and the automatic failover does so without asking.
 */
export const databaseStandbyRoutes: FastifyPluginAsync = async (app) => {
  // Resolved per request: the wiring guard mounts this module on a bare Fastify.
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    await (app as FastifyInstance & { authenticate: (r: FastifyRequest, p: FastifyReply) => Promise<void> }).authenticate(req, reply);
  });

  const load = async (req: FastifyRequest, role: 'viewer' | 'admin'): Promise<Database> => {
    const d = await loadDatabaseForUser(app.db, parseId((req.params as { id: string }).id), req.user!);
    await assertDatabaseRole(app.db, d, req.user!, role);
    return d;
  };
  const log = (line: string) => app.log.info({ component: 'database-standby' }, line);
  // Two admissions racing in this process are stopped by the unique index (one live standby per database).
  const admitting = new Set<number>();

  app.get('/:id/standby', async (req) => {
    const d = await load(req, 'viewer');
    return standbyStatus(app.db, d);
  });

  app.post('/:id/standby', async (req, reply) => {
    const d = await load(req, 'admin');
    const body = databaseStandbyCreate.safeParse(req.body ?? {});
    if (!body.success) throw unprocessable(body.error.issues[0]!.message);
    if (admitting.has(d.id)) throw conflict('A standby of this database is being created.');
    admitting.add(d.id);
    let row: Awaited<ReturnType<typeof createStandby>>;
    try {
      row = await createStandby(app.db, d, req.user!.id, log, undefined, { autoFailover: body.data.autoFailover, synchronous: body.data.synchronous, settings: standbyWaitsMs.parse(body.data) });
    } finally {
      admitting.delete(d.id);
    }
    return reply.code(202).send({ databaseId: d.id, standby: standbyInfo(row) });
  });

  app.put('/:id/standby', async (req) => {
    const d = await load(req, 'admin');
    const body = databaseStandbyAutoFailover.safeParse(req.body ?? {});
    if (!body.success) throw unprocessable(body.error.issues[0]!.message);
    const patch = {
      ...standbyWaitsMs.parse(body.data),
      ...(body.data.autoFailover === undefined ? {} : { autoFailover: body.data.autoFailover }),
      ...(body.data.synchronous === undefined ? {} : { synchronous: body.data.synchronous }),
    };
    return { databaseId: d.id, standby: standbyInfo(await configureFailover(app.db, d, req.user!.id, patch, log)) };
  });

  app.delete('/:id/standby', async (req) => {
    const d = await load(req, 'admin');
    await removeStandby(app.db, d, req.user!.id, log);
    return { ok: true };
  });

  app.post('/:id/standby/promote', async (req, reply) => {
    const d = await load(req, 'admin');
    const body = databaseStandbyPromote.safeParse(req.body ?? {});
    if (!body.success) throw unprocessable(body.error.issues[0]!.message);
    if (admitting.has(d.id)) throw conflict('A standby of this database is being created.');
    const row = await promoteStandby(app.db, d, body.data, req.user!.id, log);
    return reply.code(202).send({ databaseId: d.id, standby: standbyInfo(row) });
  });

  app.post('/:id/standby/rewind', async (req, reply) => {
    const d = await load(req, 'admin');
    if (admitting.has(d.id)) throw conflict('A standby of this database is being created.');
    admitting.add(d.id);
    let row: Awaited<ReturnType<typeof rewindStandby>>;
    try {
      row = await rewindStandby(app.db, d, req.user!.id, log);
    } finally {
      admitting.delete(d.id);
    }
    return reply.code(202).send({ databaseId: d.id, standby: standbyInfo(row) });
  });

  app.post('/:id/standby/finalize', async (req) => {
    const d = await load(req, 'admin');
    await finalizeStandby(app.db, d, req.user!.id, log);
    return { ok: true };
  });
};
