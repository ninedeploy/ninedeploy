import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/index.js';

/** N12: the SDK surface of a database's standby replica. */
const info = (over: Record<string, unknown> = {}) => ({
  id: 4, databaseId: 9, status: 'ready', phase: null, containerName: 'nd-db-orders-standby', volumeName: 'nd-db-orders-data-sb4',
  baseBackup: 'nd-20261128T110000000Z', previousVolume: null, replayLsn: '0/4000000', lagBytes: 0, measuredAt: '2026-11-28T11:00:10.000Z',
  handover: null, error: null, createdAt: '2026-11-28T11:00:00.000Z', readyAt: '2026-11-28T11:00:08.000Z', promotedAt: null, finalizedAt: null,
  ...over,
});

function client(respond: (method: string, path: string, body: unknown) => unknown) {
  const calls: string[] = [];
  const api = createClient({
    baseUrl: 'https://panel.example',
    token: 't',
    fetch: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push(`${method} ${path}${body !== undefined ? ` ${JSON.stringify(body)}` : ''}`);
      return new Response(JSON.stringify(respond(method, path, body)), { status: 200 });
    }),
  });
  return { api, calls };
}

describe('databases.standby', () => {
  it('reads the status, creates, promotes with and without the handover, finalizes and removes, on the documented paths', async () => {
    const { api, calls } = client((method, path) =>
      path.endsWith('/promote') ? { databaseId: 9, standby: info({ status: 'promoting', phase: 'catchup' }) }
        : path.endsWith('/rewind') ? { databaseId: 9, standby: info({ id: 5, status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '' }) }
          : method === 'GET' ? { databaseId: 9, standby: info(), refusal: null, promoteRefusal: null }
            : method === 'DELETE' || path.endsWith('/finalize') ? { ok: true }
              : { databaseId: 9, standby: info() });
    expect((await api.databases.standby.status(9)).standby?.lagBytes).toBe(0);
    expect((await api.databases.standby.create(9)).volumeName).toBe('nd-db-orders-data-sb4');
    expect((await api.databases.standby.promote(9)).status).toBe('promoting');
    expect((await api.databases.standby.promote(9, { handover: 'unplanned' })).status).toBe('promoting');
    // The previous volume, brought back as the standby: the row runs on that volume, and names no base backup.
    expect(await api.databases.standby.rewind(9)).toMatchObject({ id: 5, status: 'building', phase: 'rewind', volumeName: 'nd-db-orders-data', baseBackup: '' });
    await api.databases.standby.finalize(9);
    await api.databases.standby.remove(9);
    expect(calls).toEqual([
      'GET /v1/databases/9/standby',
      'POST /v1/databases/9/standby {}',
      'POST /v1/databases/9/standby/promote {}',
      'POST /v1/databases/9/standby/promote {"handover":"unplanned"}',
      'POST /v1/databases/9/standby/rewind {}',
      'POST /v1/databases/9/standby/finalize {}',
      'DELETE /v1/databases/9/standby',
    ]);
  });

  it('creates a standby armed, arms and disarms one, and reads a failover in waiting (the automatic failover)', async () => {
    const { api, calls } = client((method) => ({
      databaseId: 9,
      standby: info({ autoFailover: true }),
      // The stand-in answers the same row to an arming and to a disarming; what is asked is the call.
      ...(method === 'GET' ? { refusal: null, promoteRefusal: null, failover: { since: '2026-11-28T11:05:00.000Z', at: '2026-11-28T11:07:00.000Z', reason: 'its container is restarting' } } : {}),
    }));
    expect((await api.databases.standby.create(9, { autoFailover: true })).autoFailover).toBe(true);
    expect((await api.databases.standby.setAutoFailover(9, true)).autoFailover).toBe(true);
    expect((await api.databases.standby.setAutoFailover(9, false)).autoFailover).toBe(true);
    expect((await api.databases.standby.status(9)).failover?.reason).toBe('its container is restarting');
    expect(calls).toEqual([
      'POST /v1/databases/9/standby {"autoFailover":true}',
      'PUT /v1/databases/9/standby {"autoFailover":true}',
      'PUT /v1/databases/9/standby {"autoFailover":false}',
      'GET /v1/databases/9/standby',
    ]);
  });

  it('sets the waits with or without arming, and a standby is created with them', async () => {
    const { api, calls } = client(() => ({ databaseId: 9, standby: info({ autoFailover: true, goneAfterSeconds: 30 }) }));
    await api.databases.standby.create(9, { autoFailover: true, goneAfterSeconds: 30, silentAfterSeconds: 60, pauseAfter: 2 });
    await api.databases.standby.setAutoFailover(9, { goneAfterSeconds: 30 });
    await api.databases.standby.setAutoFailover(9, { autoFailover: false, pauseAfter: 2 });
    // Arming alone is still a boolean away.
    await api.databases.standby.setAutoFailover(9, true);
    expect(calls).toEqual([
      'POST /v1/databases/9/standby {"autoFailover":true,"goneAfterSeconds":30,"silentAfterSeconds":60,"pauseAfter":2}',
      'PUT /v1/databases/9/standby {"goneAfterSeconds":30}',
      'PUT /v1/databases/9/standby {"autoFailover":false,"pauseAfter":2}',
      'PUT /v1/databases/9/standby {"autoFailover":true}',
    ]);
  });
});
