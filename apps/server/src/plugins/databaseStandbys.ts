import fp from 'fastify-plugin';
import { inArray } from 'drizzle-orm';
import { databaseStandbys } from '@ninedeploy/db';
import { LIVE_STATUSES, recoverInterruptedStandbys, standbyTick } from '../lib/databaseStandby.js';

/** How often a ready standby's lag is read, and a promotion left by a failure is continued. */
const TICK_MS = 30_000;

/**
 * N12: upkeep of the standby replicas (lib/databaseStandby.ts): the lag of
 * every ready standby, a promotion that a failure or a restart left
 * `promoting`, and a build that belongs to no process any more. One indexed
 * query a tick when no standby is live. At boot it also removes the standbys
 * a previous process was building and continues the promotions it left.
 */
export default fp(
  async (fastify) => {
    let running = true;
    let busy = false;
    const log = (line: string) => fastify.log.info({ component: 'database-standby' }, line);
    const tick = async () => {
      if (!running || busy) return;
      busy = true;
      try {
        const live = await fastify.db.select({ id: databaseStandbys.id }).from(databaseStandbys).where(inArray(databaseStandbys.status, [...LIVE_STATUSES])).limit(1);
        if (live.length) await standbyTick(fastify.db, log);
      } catch (err) {
        fastify.log.error({ err }, 'standby scheduler tick failed');
      } finally {
        busy = false;
      }
    };
    try {
      await recoverInterruptedStandbys(fastify.db, log);
    } catch (err) {
      fastify.log.warn({ err }, 'standbys: could not sweep interrupted builds and promotions at boot');
    }
    const timer = setInterval(() => void tick(), TICK_MS);
    timer.unref?.();
    fastify.addHook('onClose', async () => {
      running = false;
      clearInterval(timer);
    });
  },
  { name: 'ninedeploy-database-standbys' },
);
