/** Autoscale windows stored without a time zone. */
import { expect, it, vi } from 'vitest';
import { autoscaleFormFrom, parseAutoscaleForm } from '../src/routes/service/AutoscaleCard.js';

// Contract: packages/schemas/src/autoscale.ts ("UTC when unset"), docs/DEPLOYMENTS.md:184.
it('opening and saving the form keeps the zone the stored windows run in', () => {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...real.call(this), timeZone: 'America/New_York' };
  });
  const base = { minReplicas: 1, maxReplicas: 4, metric: 'cpu', target: 70, scaleUpSeconds: 60, scaleDownSeconds: 300, schedules: [{ days: [1], from: '08:00', to: '18:00', minReplicas: 3 }] };
  const zoneAfterSave = (cfg: object) => {
    const { config } = parseAutoscaleForm(autoscaleFormFrom(cfg as never));
    if (!config) throw new Error('setup: form did not parse');
    return config.timezone ?? 'UTC';
  };
  expect(zoneAfterSave({ ...base, timezone: 'Europe/Istanbul' }) === 'Europe/Istanbul').toBe(true);
  expect(zoneAfterSave(base)).toEqual('UTC');
});
