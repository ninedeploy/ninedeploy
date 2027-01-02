import { desc, eq, inArray } from 'drizzle-orm';
import { alertRules, alertState, services, settings } from '@ninedeploy/db';
import type { FastifyPluginAsync } from 'fastify';
import {
  HOST_ONLY_ALERT_METRICS,
  SERVICE_ONLY_ALERT_METRICS,
  alertRuleCreate,
  alertRulePatch,
  type AlertInvestigation,
  type AlertMetric,
} from '@ninedeploy/schemas';
import { closeFiringAlert, ensureAlertState, resetAlertState } from '../lib/alerting.js';
import { ALERT_INVESTIGATION_PREFIX, loadAlertInvestigations } from '../lib/alertInvestigation.js';
import { badRequest, notFound, parseId } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { visibleServiceIdSet } from '../lib/resourceAccess.js';
import { maySeeLaneSecrets } from '../lib/protectedLanes.js';

/**
 * `alert_rules.metric` is a free-text SQLite column; the drizzle `enum` on it is
 * a TypeScript-only annotation that still lists the pre-0.12 metrics. The zod
 * schema is the real gate, so the wider value is written through as-is.
 */
type StoredMetric = typeof alertRules.$inferInsert.metric;
const storedMetric = (m: AlertMetric) => m as StoredMetric;

function serialize(rule: typeof alertRules.$inferSelect, state?: typeof alertState.$inferSelect, investigation?: AlertInvestigation) {
  return {
    id: rule.id,
    serviceId: rule.serviceId,
    name: rule.name,
    metric: rule.metric,
    operator: rule.operator,
    threshold: rule.threshold,
    durationWindows: rule.durationWindows,
    enabled: !!rule.enabled,
    status: state?.status ?? 'ok',
    lastValue: state?.lastValue ?? null,
    // Proof of liveness for the UI — null means the collector hasn't
    // evaluated this rule yet (fresh rule, or the target has no samples).
    lastEvaluatedAt: state?.updatedAt ? new Date(state.updatedAt).toISOString() : null,
    firedAt: state?.firedAt?.toISOString() ?? null,
    createdAt: rule.createdAt.toISOString(),
    ...(investigation ? { investigation } : {}),
  };
}

/** Alert rule management. Mounted under /alerts. Members read (their services' rules); admins manage. */
export const alertRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/', async (req) => {
    const all = await app.db.query.alertRules.findMany({ orderBy: desc(alertRules.id) });
    // r281: rules are instance-wide rows, but a service-scoped rule names a
    // service and carries its live metric value and fire time. Non-operators
    // see only the rules on services they can already see; host-wide rules
    // (serviceId null — host CPU/disk, cert expiry) are operator material.
    const visible = await visibleServiceIdSet(app.db, req.user!);
    const rules = visible === null ? all : all.filter((r) => r.serviceId !== null && visible.has(r.serviceId));
    if (rules.length === 0) return [];
    const states = await app.db.query.alertState.findMany();
    const byRule = new Map(states.map((s) => [s.ruleId, s]));
    const investigations = await loadAlertInvestigations(app.db);
    // An investigation quotes the service's logs: shown only to a caller who
    // may read them now. A service moved into a protected lane after its
    // alert was investigated keeps the answer from its members.
    const withAnswer = [...new Set(rules.filter((r) => investigations.has(r.id) && r.serviceId != null).map((r) => r.serviceId!))];
    const readable = new Set<number>();
    if (withAnswer.length > 0) {
      for (const svc of await app.db.select().from(services).where(inArray(services.id, withAnswer))) {
        if (await maySeeLaneSecrets(app.db, svc, req.user!)) readable.add(svc.id);
      }
    }
    return rules.map((r) => serialize(r, byRule.get(r.id), r.serviceId != null && readable.has(r.serviceId) ? investigations.get(r.id) : undefined));
  });

  // Everything below mutates system-wide config — admin-only per the RBAC model.
  app.post('/', { preHandler: [app.requireAdmin] }, async (req) => {
    const input = alertRuleCreate.parse(req.body);
    const [rule] = await app.db
      .insert(alertRules)
      .values({
        name: input.name,
        serviceId: input.serviceId ?? null,
        metric: storedMetric(input.metric),
        operator: input.operator,
        threshold: input.threshold,
        durationWindows: input.durationWindows,
        enabled: input.enabled,
      })
      .returning();
    await ensureAlertState(app.db, rule!.id);
    void audit(app.db, req.user!.id, 'alert.create', rule!.name);
    return serialize(rule!);
  });

  app.patch('/:id', { preHandler: [app.requireAdmin] }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const input = alertRulePatch.parse(req.body ?? {});
    // The schema rejects a host-only metric + service in ONE body; a patch that
    // supplies only one half is checked against the stored other half.
    const scoping =
      input.serviceId !== undefined ||
      (input.metric !== undefined && (HOST_ONLY_ALERT_METRICS.includes(input.metric) || SERVICE_ONLY_ALERT_METRICS.includes(input.metric)));
    if (scoping && !(input.metric !== undefined && input.serviceId !== undefined)) {
      const current = await app.db.query.alertRules.findFirst({ where: eq(alertRules.id, id) });
      if (current) {
        const metric = (input.metric ?? current.metric) as AlertMetric;
        const serviceId = input.serviceId !== undefined ? input.serviceId : current.serviceId;
        if (HOST_ONLY_ALERT_METRICS.includes(metric) && serviceId != null) {
          throw badRequest(`${metric} rules are host-wide (omit serviceId)`);
        }
        if (SERVICE_ONLY_ALERT_METRICS.includes(metric) && serviceId == null) {
          throw badRequest(`${metric} rules are per service (name a serviceId)`);
        }
      }
    }
    const patch: Partial<typeof alertRules.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.serviceId !== undefined) patch.serviceId = input.serviceId;
    if (input.metric !== undefined) patch.metric = storedMetric(input.metric);
    if (input.operator !== undefined) patch.operator = input.operator;
    if (input.threshold !== undefined) patch.threshold = input.threshold;
    if (input.durationWindows !== undefined) patch.durationWindows = input.durationWindows;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (Object.keys(patch).length === 0) {
      // Nothing to change: an empty SET is an SQL error, and a firing alert must keep firing.
      const unchanged = await app.db.query.alertRules.findFirst({ where: eq(alertRules.id, id) });
      if (!unchanged) throw notFound('Alert rule not found');
      const state = await app.db.query.alertState.findFirst({ where: eq(alertState.ruleId, id) });
      return serialize(unchanged, state);
    }
    const [rule] = await app.db.update(alertRules).set(patch).where(eq(alertRules.id, id)).returning();
    if (!rule) throw notFound('Alert rule not found');
    // Edits invalidate stale breach state so the rule re-evaluates from scratch.
    await closeFiringAlert(app.db, rule, 'was changed while it fired');
    await resetAlertState(app.db, rule.id);
    await ensureAlertState(app.db, rule.id);
    void audit(app.db, req.user!.id, 'alert.update', rule.name);
    return serialize(rule);
  });

  app.delete('/:id', { preHandler: [app.requireAdmin] }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const rule = await app.db.query.alertRules.findFirst({ where: eq(alertRules.id, id) });
    if (rule) await closeFiringAlert(app.db, rule, 'was deleted while it fired');
    const [gone] = await app.db.delete(alertRules).where(eq(alertRules.id, id)).returning();
    await app.db.delete(settings).where(eq(settings.key, `${ALERT_INVESTIGATION_PREFIX}${id}`));
    if (gone) void audit(app.db, req.user!.id, 'alert.delete', gone.name);
    return { ok: true };
  });
};
