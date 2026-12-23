import { eq } from 'drizzle-orm';
import { domains, servers, services, settings, type DB } from '@ninedeploy/db';
import { writeDynamicConfig } from '../engine/proxy.js';
import { HttpError } from './errors.js';
import { proxySettingJournal } from './proxySettingState.js';
import { setForwardAuthStored, storedForwardAuth } from './forwardAuth.js';
import { getErrorPages, setErrorPages } from './maintenance.js';
import { setSettingJson } from './settings.js';
import { settingRowsWithPrefixes } from './settingRows.js';
import { clearNodePagesOutcome, nodePagesFailure } from './nodePagesSync.js';

export type ProxySetting = { owner: 'domain'; id: number; feature: 'forward_auth' } | { owner: 'service'; id: number; feature: 'maintenance' | 'error_pages' };
const keyOf = (s: ProxySetting) => `${s.feature}:${s.id}`;
const journalOf = (s: ProxySetting) => `proxy_apply_${s.owner}:${s.id}:${s.feature}`;
/** S5: forward auth lives on the domain row now; the settings row is only its one-release fallback. */
const onColumn = (s: ProxySetting) => s.owner === 'domain' && s.feature === 'forward_auth';

/**
 * What a failed apply must put back: the column's raw value for forward auth,
 * every page (each lives on its own row now) for error pages, the row for the
 * rest.
 */
async function previousValue(db: DB, s: ProxySetting): Promise<{ present: boolean; value: unknown }> {
  if (onColumn(s)) {
    const value = await storedForwardAuth(db, s.id);
    return { present: value != null, value };
  }
  if (s.feature === 'error_pages') {
    const pages = (await getErrorPages(db, s.id)).pages;
    return { present: Object.keys(pages).length > 0, value: pages };
  }
  const row = await db.query.settings.findFirst({ where: eq(settings.key, keyOf(s)) });
  return { present: !!row, value: row?.value ?? null };
}

/** A journal written before pages moved to their own rows holds `{ pages: { … } }`. */
function pagesOf(value: unknown): Record<string, string> {
  const raw = value && typeof value === 'object' ? value as { pages?: unknown } : null;
  const pages = raw?.pages && typeof raw.pages === 'object' ? raw.pages as Record<string, unknown> : (value as Record<string, unknown> | null) ?? {};
  return Object.fromEntries(Object.entries(pages).filter(([, html]) => typeof html === 'string')) as Record<string, string>;
}

async function restoreValue(db: DB, s: ProxySetting, previous: { present: boolean; value: unknown }): Promise<void> {
  if (onColumn(s)) {
    await setForwardAuthStored(db, s.id, previous.present ? previous.value : null);
    return;
  }
  if (s.feature === 'error_pages') {
    await setErrorPages(db, s.id, previous.present ? pagesOf(previous.value) : {});
    return;
  }
  if (previous.present) await setSettingJson(db, keyOf(s), previous.value);
  else await db.delete(settings).where(eq(settings.key, keyOf(s)));
}
const tails = new WeakMap<DB, Promise<unknown>>();

/** Serialize reads and writes too: a second request cannot adopt or undo an in-flight setting. */
function exclusive<T>(db: DB, run: () => Promise<T>): Promise<T> {
  const next = (tails.get(db) ?? Promise.resolve()).then(run);
  const tail = next.catch(() => undefined);
  tails.set(db, tail);
  void tail.then(() => { if (tails.get(db) === tail) tails.delete(db); });
  return next;
}

const unconfirmed = () => new HttpError(503, 'proxy_setting_unconfirmed', 'The previous routing could not be confirmed. This setting is not shown as applied. Retry the change after the proxy is available; the panel also retries restoration after a restart and during its proxy checks.');
function parseJournal(value: unknown) {
  try { return proxySettingJournal.parse(typeof value === 'string' ? JSON.parse(value) : value); }
  catch { throw unconfirmed(); }
}

async function rollback(db: DB, s: ProxySetting): Promise<void> {
  const row = await db.query.settings.findFirst({ where: eq(settings.key, journalOf(s)) });
  if (!row) return;
  const saved = parseJournal(row.value);
  const owner = s.owner === 'domain'
    ? await db.query.domains.findFirst({ where: eq(domains.id, s.id) })
    : await db.query.services.findFirst({ where: eq(services.id, s.id) });
  // A deleted owner must not be resurrected by a delayed rollback.
  if (owner) await restoreValue(db, s, saved.previous);
  else if (s.feature === 'error_pages') await setErrorPages(db, s.id, {});
  else if (!onColumn(s)) await db.delete(settings).where(eq(settings.key, keyOf(s)));
  // A node that was removed since routes nothing any more: what counts is where the service is now.
  let serverId = saved.serverId;
  if (serverId != null && !(await db.query.servers.findFirst({ where: eq(servers.id, serverId), columns: { id: true } }))) {
    serverId = owner && 'serverId' in owner ? owner.serverId : null;
  }
  if (serverId != null) clearNodePagesOutcome(serverId);
  await writeDynamicConfig(db, serverId == null ? { confirmLocalRouting: true } : { requireNode: serverId, confirmNodeRouting: true });
  if (serverId != null && s.owner === 'service' && await nodePagesFailure(db, serverId, s.id) !== null) throw unconfirmed();
  await db.delete(settings).where(eq(settings.key, journalOf(s)));
}

export function readAppliedProxySetting<T>(db: DB, s: ProxySetting, read: () => Promise<T>): Promise<T> {
  return exclusive(db, async () => {
    if (await db.query.settings.findFirst({ where: eq(settings.key, journalOf(s)) })) throw unconfirmed();
    return read();
  });
}

/** Safe abort: success requires acknowledgement; all other outcomes restore the previous value. */
export function applyProxySetting<T>(
  db: DB, s: ProxySetting, serverId: number | null,
  save: () => Promise<void>, read: () => Promise<T>, log: (err: unknown) => void,
  afterApply?: () => Promise<void>,
): Promise<T> {
  return exclusive(db, async () => {
    try { await rollback(db, s); } catch (err) { log(err); throw unconfirmed(); }
    const previous = await previousValue(db, s);
    await setSettingJson(db, journalOf(s), { serverId, previous });
    try {
      await save();
      await writeDynamicConfig(db, serverId == null ? { confirmLocalRouting: true } : { requireNode: serverId, confirmNodeRouting: true });
      await afterApply?.();
      const result = await read();
      await db.delete(settings).where(eq(settings.key, journalOf(s)));
      return result;
    } catch (err) {
      log(err);
      try { await rollback(db, s); }
      catch (rollbackError) { log(rollbackError); throw unconfirmed(); }
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'proxy_setting_unapplied', 'The change was not applied: the proxy did not confirm it. The previous setting and routing were restored. Retry when the proxy is available.');
    }
  });
}

/** Boot/watchdog: abort unfinished writes, including a crash after a successful write but before its acknowledgement. */
export function recoverProxySettings(db: DB): Promise<void> {
  return exclusive(db, async () => {
    const rows = await settingRowsWithPrefixes(db, ['proxy_apply_domain:', 'proxy_apply_service:']);
    const undo = async (row: { key: string }) => {
      const m = /^proxy_apply_(domain|service):([1-9]\d*):(forward_auth|maintenance|error_pages)$/.exec(row.key);
      if (!m) throw unconfirmed();
      const id = Number(m[2]);
      if (!Number.isSafeInteger(id)) throw unconfirmed();
      if (m[1] === 'domain' && m[3] === 'forward_auth') await rollback(db, { owner: 'domain', id, feature: 'forward_auth' });
      else if (m[1] === 'service' && (m[3] === 'maintenance' || m[3] === 'error_pages')) await rollback(db, { owner: 'service', id, feature: m[3] });
      else throw unconfirmed();
    };
    // One that cannot be undone yet (its node is away) keeps no other waiting; the first failure is said at the end.
    const failures: unknown[] = [];
    for (const row of rows) await undo(row).catch((err: unknown) => failures.push(err));
    if (failures.length) throw failures[0];
  });
}
