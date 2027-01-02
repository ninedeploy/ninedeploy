/** r24: the backup-destination routes can leave several rows active at once,
 *  while every consumer treats "the active destination" as SINGULAR
 *  (lib/backupRemote's resolveDestination finds the one active row, unordered).
 *  A created destination is active only when none is, and PATCHing active=true
 *  leaves exactly that one active: uploads follow the operator's choice. */

import { expect, it, vi } from 'vitest';
import { backupDestinations } from '@ninedeploy/db';
vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
import { activeDestination } from '../src/lib/backupRemote.js';
import { backupDestinationRoutes } from '../src/modules/backupDestinations.js';
import { asUser, buildTestApp } from './helpers.js';
import { freshDb } from './lib/caseKit.js';

const operator = asUser({ id: 6, isOperator: true });
const payload = (name: string) => ({
  name,
  endpoint: 'https://s3.test',
  region: 'r',
  bucket: `b-${name.toLowerCase()}`,
  prefix: 'nd',
  accessKeyId: 'k',
  secretAccessKey: 's',
});
const destinationRows = async (db: Awaited<ReturnType<typeof freshDb>>) =>
  Object.fromEntries((await db.select().from(backupDestinations)).map((r) => [r.name, r]));

it('a further destination waits: uploads keep going where they went', async () => {
  const db = await freshDb();
  const app = await buildTestApp({ db });
  await app.register(backupDestinationRoutes, { prefix: '/backup-destinations' });

  const a = (await app.inject({ method: 'POST', url: '/backup-destinations', headers: operator, payload: payload('Alpha') })).json();
  await app.inject({ method: 'POST', url: '/backup-destinations', headers: operator, payload: payload('Beta') });

  const rows = await destinationRows(db);
  expect(rows.Alpha!.active).toBe(true);
  expect(rows.Beta!.active).toBe(false);
  expect((await activeDestination(db))?.id).toBe(a.id);
  await app.close();
});

it('activating one destination by patch deactivates the others', async () => {
  const db = await freshDb();
  const app = await buildTestApp({ db });
  await app.register(backupDestinationRoutes, { prefix: '/backup-destinations' });

  await app.inject({ method: 'POST', url: '/backup-destinations', headers: operator, payload: payload('Alpha') });
  const b = (await app.inject({ method: 'POST', url: '/backup-destinations', headers: operator, payload: payload('Beta') })).json();
  const patch = await app.inject({ method: 'PATCH', url: `/backup-destinations/${b.id}`, headers: operator, payload: { active: true } });

  expect(patch.statusCode).toBe(200);
  const rows = await destinationRows(db);
  expect(rows.Alpha!.active).toBe(false);
  expect(rows.Beta!.active).toBe(true);
  expect((await activeDestination(db))?.id).toBe(b.id);
  await app.close();
});

it('answers the only destination (the control)', async () => {
  const db = await freshDb();
  const app = await buildTestApp({ db });
  await app.register(backupDestinationRoutes, { prefix: '/backup-destinations' });

  const a = (await app.inject({ method: 'POST', url: '/backup-destinations', headers: operator, payload: payload('Alpha') })).json();
  const rows = await destinationRows(db);
  expect(rows.Alpha!.active).toBe(true);
  expect((await activeDestination(db))?.id).toBe(a.id);
  await app.close();
});
