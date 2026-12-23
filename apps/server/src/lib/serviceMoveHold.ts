import { and, eq, inArray, sql } from 'drizzle-orm';
import { deployments, type DB } from '@ninedeploy/db';
import { logBus } from '../engine/logs.js';

/**
 * While a service moves with its data (modules/serviceMoveWithData.ts) and
 * the copy is not whole, none of its deploys may start: the service row
 * already names the target host, so a push or a schedule would start the
 * service there on a half-restored volume. The worker holds such a deploy in
 * the queue; the move's own deploy is queued once the copy is done.
 */
export const noDataCopyRunning = sql`NOT EXISTS (
  SELECT 1 FROM settings AS service_move
  WHERE service_move.key = 'service_move:' || ${deployments.serviceId}
    AND json_extract(service_move.value, '$.state') = 'running'
    AND json_extract(service_move.value, '$.step') = 'copying'
)`;

/** A copy that failed leaves the service undeployed on the target: what was held for it is cancelled, not started on incomplete data. */
export async function cancelDeploysHeldForMove(db: DB, serviceId: number): Promise<number[]> {
  const ended = await db
    .update(deployments)
    .set({ status: 'cancelled', finishedAt: new Date() })
    .where(and(eq(deployments.serviceId, serviceId), inArray(deployments.status, ['queued', 'awaiting_ci'])))
    .returning({ id: deployments.id });
  for (const { id } of ended) {
    logBus.publish(id, '⏹ Cancelled: the move of this service with its data failed before the copy was whole');
    logBus.end(id);
  }
  return ended.map((row) => row.id);
}
