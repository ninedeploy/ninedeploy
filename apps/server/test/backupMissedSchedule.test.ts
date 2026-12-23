/** The missed-backup alert on a schedule with uneven gaps. */
import { mkdirSync } from 'node:fs';
import { buildTestApp } from './helpers.js';
import { expect, it, vi } from 'vitest';
import { eq, gt } from 'drizzle-orm';
import { backups, databaseBackupPolicies, databases } from '@ninedeploy/db';
const seen = vi.hoisted(() => [] as string[]);
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async (_d: unknown, _u: unknown, action: string, target: string) => { if (action === 'backup.missed') seen.push(`${new Date().toString().slice(0, 3)} ${target}`); }) }));
vi.mock('../src/lib/databaseRuntime.js', async () => {
  const { writeFileSync } = await import('node:fs');
  return { databaseRuntime: () => ({ backup: async (f: string) => { writeFileSync(f, 'dump'); } }) };
});
import scheduler from '../src/plugins/backupScheduler.js';
import { config } from '../src/config.js';
import { dbRow, freshDb } from './lib/caseKit.js';
const HOUR = 3_600_000;
/** Ten days of a healthy scheduler: how many runs happened, and which "missed" alerts went out. */
async function week(cron: string) {
  seen.length = 0; mkdirSync(config.paths.backupsDir, { recursive: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: new Date(2026, 9, 5, 0, 30) }); // a Monday
  const db = await freshDb(); const d = await dbRow(db, 'pg', null);
  await db.update(databases).set({ createdAt: new Date() }).where(eq(databases.id, d.id));
  await db.insert(databaseBackupPolicies).values({ databaseId: d.id, enabled: true, cron, retainCount: 100, localOnly: true } as never);
  const app = await buildTestApp({ db }); await app.register(scheduler);
  for (let h = 0; h < 10 * 24; h++) { await vi.advanceTimersByTimeAsync(HOUR); for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r));
    await db.update(backups).set({ createdAt: new Date() }).where(gt(backups.createdAt, new Date())); } // SQLite stamps created_at from the real clock
  const runs = (await db.select().from(backups)).filter((b) => b.status === 'completed').length;
  await app.close(); vi.useRealTimers();
  return { runs, missedAlerts: [...seen] };
}
it('does not alert over the weekend of a weekday schedule', async () => {
  const daily = await week('0 3 * * *');
  expect(daily.runs === 10 && daily.missedAlerts.length === 0, JSON.stringify(daily)).toBe(true);
  const weekdays = await week('0 3 * * 1-5');
  if (weekdays.runs !== 8) throw new Error(`setup: ${JSON.stringify(weekdays)}`); // Mon-Fri, Mon-Wed: every due run happened
  expect({ missedAlerts: weekdays.missedAlerts }).toEqual({ missedAlerts: [] });
}, 120_000);
