import type { NineDeployClient } from '../client.js';
import { c, error, fmtTime, header, info, spinner, success, table } from '../lib/format.js';
import { withProof } from '../lib/proof.js';
import { prompt } from '../prompts.js';

/** F537: canonical decimal ids only — the server's `parseId` rule (r260).
 *  Bare `Number()` turned `0x10`/`1e1`/`0b11` into 16/10/3 and `""` into 0,
 *  so a destructive call (rm, restore, revoke) hit an id nobody typed. */
const CANONICAL_ID = /^[1-9]\d*$/;

const num = (v: string, usage: string): number => {
  const n = CANONICAL_ID.test(v) ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(n)) {
    error(usage);
    // error() sets the exit code; throw so execution never continues with
    // NaN (and tests can observe the failure).
    throw new Error(usage);
  }
  return n;
};

const fail = (err: unknown): void => {
  error(err instanceof Error ? err.message : String(err));
};

// ── env ────────────────────────────────────────────────────────────────────

/**
 * 0.12: `--preview` targets the service's preview-only set — values only its
 * PR previews receive — instead of the service's own (production) env.
 */
interface EnvTarget { preview?: boolean }
const envApi = (client: NineDeployClient, opts: EnvTarget = {}) => (opts.preview ? client.previewEnv : client.env);

/** `ninedeploy env list <serviceId> [--preview]` */
export async function envList(client: NineDeployClient, idStr: string, opts: EnvTarget = {}): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy env list <serviceId>');
  header(opts.preview ? 'Preview-only Environment Variables' : 'Environment Variables');
  await spinner('Fetching', async () => {
    const vars = await envApi(client, opts).list(id);
    if (vars.length === 0) { info('No env vars.'); return; }
    table(vars.map((v) => ({ id: v.id, key: v.key, secret: v.isSecret ? '•••' : 'plain', value: v.isSecret ? '—' : v.value })), ['id', 'key', 'secret', 'value']);
  });
}

/** `ninedeploy env set <serviceId> <key> <value> [--public] [--preview]` */
export async function envSet(client: NineDeployClient, idStr: string, key: string, value: string, opts: { public?: boolean } & EnvTarget): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy env set <serviceId> <key> <value>');
  if (!key || value === undefined) return error('Usage: ninedeploy env set <serviceId> <key> <value>');
  const input = { key, value, isSecret: !opts.public };
  const api = envApi(client, opts);
  try {
    const vars = await api.list(id);
    const existing = vars.find((v) => v.key === key);
    if (existing) {
      await api.update(id, existing.id, input);
    } else {
      await api.create(id, input);
    }
    success(`Set ${c.cyan(key)}${input.isSecret ? ' (secret)' : ''}${opts.preview ? ' for PR previews only' : ''}.`);
  } catch (err) { fail(err); }
}

/** `ninedeploy env rm <serviceId> <key> [--preview]` */
export async function envRemove(client: NineDeployClient, idStr: string, key: string, opts: EnvTarget = {}): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy env rm <serviceId> <key>');
  if (!key) return error('Usage: ninedeploy env rm <serviceId> <key>');
  const api = envApi(client, opts);
  try {
    const vars = await api.list(id);
    const existing = vars.find((v) => v.key === key);
    if (!existing) return info(`No env var named "${key}".`);
    await api.remove(id, existing.id);
    success(`Removed ${c.cyan(key)}.`);
  } catch (err) { fail(err); }
}

// ── domains ────────────────────────────────────────────────────────────────

/** `ninedeploy domains list` */
export async function domainsList(client: NineDeployClient): Promise<void> {
  header('Domains');
  await spinner('Fetching', async () => {
    const rows = await client.domains.all();
    if (rows.length === 0) { info('No domains yet.'); return; }
    table(rows.map((d) => ({
      id: d.id,
      host: d.hostname,
      path: d.path,
      ssl: d.ssl ? '🔒' : '',
      cert: d.certExpiresAt ? `${Math.ceil((new Date(d.certExpiresAt).getTime() - Date.now()) / 86_400_000)}d` : '—',
      service: d.serviceName ?? '—',
    })), ['id', 'host', 'path', 'ssl', 'cert', 'service']);
  });
}

/** `ninedeploy domains add <serviceId> <host> [--path p] [--no-ssl]` */
export async function domainsAdd(client: NineDeployClient, idStr: string, host: string, opts: { path?: string; ssl?: boolean }): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy domains add <serviceId> <host>');
  if (!host) return error('Usage: ninedeploy domains add <serviceId> <host>');
  try {
    const d = await client.domains.create(id, { hostname: host, path: opts.path ?? '/', ssl: opts.ssl !== false });
    success(`Domain ${c.cyan(d.hostname)} added (id: ${d.id}).`);
    // r332: a hostname outside the instance zone is stored `pending` and is
    // not routed until its DNS owner publishes the TXT challenge — say so,
    // and how to finish, instead of leaving a silently dead domain.
    if (d.verification) {
      info('Pending ownership proof — this domain is not routed yet. Publish this DNS record:');
      info(`  ${d.verification.recordType}  ${c.cyan(d.verification.recordName)}  "${d.verification.recordValue}"`);
      info(`then run: ninedeploy domains verify ${id} ${d.id}`);
    }
  } catch (err) { fail(err); }
}

/** `ninedeploy domains verify <serviceId> <domainId>` — r332: check the TXT
 *  ownership challenge of a pending domain and bring it live. Safe to re-run
 *  while DNS propagates. */
export async function domainsVerify(client: NineDeployClient, idStr: string, domainIdStr: string): Promise<void> {
  const serviceId = num(idStr, 'Usage: ninedeploy domains verify <serviceId> <domainId>');
  const domainId = num(domainIdStr, 'Usage: ninedeploy domains verify <serviceId> <domainId>');
  try {
    const res = await spinner('Checking DNS', () => client.domains.verify(serviceId, domainId));
    if (res.verified) {
      success(`Domain ${c.cyan(res.hostname)} verified — it is live.`);
      if (res.dnsWarning) info(`DNS provider: ${res.dnsWarning}`);
      return;
    }
    error(res.error ?? `Domain ${res.hostname} is not verified yet.`);
    if (res.found?.length) info(`TXT values found: ${res.found.join(', ')}`);
    if (res.verification) {
      info(`Expected: ${res.verification.recordType}  ${c.cyan(res.verification.recordName)}  "${res.verification.recordValue}"`);
    }
  } catch (err) { fail(err); }
}

/** `ninedeploy domains rm <domainId>` */
export async function domainsRemove(client: NineDeployClient, idStr: string, domainIdStr: string): Promise<void> {
  const serviceId = num(idStr, 'Usage: ninedeploy domains rm <serviceId> <domainId>');
  const domainId = num(domainIdStr, 'Usage: ninedeploy domains rm <serviceId> <domainId>');
  try {
    await client.domains.remove(serviceId, domainId);
    success('Domain removed.');
  } catch (err) { fail(err); }
}

/**
 * `ninedeploy domains transfer <domainId> --to <email>` —
 * start a transfer. Prints the accept URL so the operator
 * can forward it to the target user out-of-band (email,
 * chat, etc.). The token in the URL is the only secret;
 * the database stores only its SHA-256.
 */
export async function domainsTransfer(
  client: NineDeployClient,
  domainIdStr: string,
  opts: { to: string },
): Promise<void> {
  const domainId = num(domainIdStr, 'Usage: ninedeploy domains transfer <domainId> --to <email>');
  if (!opts.to) return error('Usage: ninedeploy domains transfer <domainId> --to <email>');
  let res: Awaited<ReturnType<NineDeployClient['domains']['transfer']>>;
  try {
    res = await spinner('Starting transfer', () => client.domains.transfer(domainId, { targetEmail: opts.to }));
  } catch (err) { fail(err); return; }
  success(`Transfer started. Forward this URL to ${opts.to}:`);
  console.log();
  console.log(`  ${c.cyan(res.acceptUrl)}`);
  console.log();
  const expiresIn = Math.max(0, res.expiresAt - Math.floor(Date.now() / 1000));
  info(`Token expires in ${Math.ceil(expiresIn / 86400)} day(s). The target user accepts with`);
  info(`  ninedeploy domains accept-transfer <token> --service-id <id>`);
  info(`(the token is the last URL segment above).`);
}

/**
 * `ninedeploy domains preview-transfer <token>` — read-only
 * preview of a transfer. No auth required (the token is
 * the secret); used by the panel's accept page.
 */
export async function domainsPreviewTransfer(
  client: NineDeployClient,
  token: string,
): Promise<void> {
  if (!token) return error('Usage: ninedeploy domains preview-transfer <token>');
  let res: Awaited<ReturnType<NineDeployClient['domains']['previewTransfer']>>;
  try {
    res = await client.domains.previewTransfer(token);
  } catch (err) { fail(err); return; }
  if (res.status === 'expired' || res.effectivelyExpired) {
    header('Transfer (expired)');
    info(`This transfer expired and can no longer be accepted.`);
    info(`Source: ${res.sourceEmail} -> Target: ${res.targetEmail} (${res.hostname})`);
    return;
  }
  header(`Transfer (${res.status})`);
  info(`Domain:    ${c.cyan(res.hostname)}`);
  info(`From:      ${res.sourceEmail}`);
  info(`To:        ${res.targetEmail}`);
  info(`Status:    ${res.status}`);
  const expiresIn = Math.max(0, res.expiresAt - Math.floor(Date.now() / 1000));
  info(`Expires:   in ${Math.ceil(expiresIn / 86400)} day(s)`);
  if (res.acceptedAt) info(`Accepted:  ${new Date(res.acceptedAt * 1000).toISOString()}`);
  if (res.cancelledAt) info(`Cancelled: ${new Date(res.cancelledAt * 1000).toISOString()}`);
}

/**
 * `ninedeploy domains accept-transfer <token> --service-id <id>` —
 * accept a transfer as the target user. The CLI refuses if
 * the caller's panel email does not match the transfer's
 * `targetEmail`; the same check is enforced server-side.
 */
export async function domainsAcceptTransfer(
  client: NineDeployClient,
  token: string,
  opts: { serviceId: string },
): Promise<void> {
  if (!token) return error('Usage: ninedeploy domains accept-transfer <token> --service-id <id>');
  if (!opts.serviceId) return error('Usage: ninedeploy domains accept-transfer <token> --service-id <id>');
  const serviceId = num(opts.serviceId, 'Usage: ninedeploy domains accept-transfer <token> --service-id <id>');
  let res: Awaited<ReturnType<NineDeployClient['domains']['acceptTransfer']>>;
  try {
    res = await spinner('Accepting transfer', () =>
      client.domains.acceptTransfer(token, { targetServiceId: serviceId }),
    );
  } catch (err) { fail(err); return; }
  success(`Domain ${c.cyan(res.hostname)} transferred to service ${res.serviceId}.`);
}

/**
 * `ninedeploy domains cancel-transfer <token>` — cancel a
 * pending transfer. Only the source user (or an instance
 * operator) can cancel; the server enforces the same gate.
 */
export async function domainsCancelTransfer(
  client: NineDeployClient,
  token: string,
): Promise<void> {
  if (!token) return error('Usage: ninedeploy domains cancel-transfer <token>');
  try {
    await client.domains.cancelTransfer(token);
    success('Transfer cancelled.');
  } catch (err) { fail(err); }
}

// ── volumes ────────────────────────────────────────────────────────────────

/** `ninedeploy volumes list [--server <id>]` (0.16 T8: `--server` lists a node's volumes through its agent) */
export async function volumesList(client: NineDeployClient, opts: { server?: string } = {}): Promise<void> {
  const serverId = opts.server === undefined ? undefined : num(opts.server, 'Usage: ninedeploy volumes list [--server <id>]');
  header(serverId === undefined ? 'Volumes' : `Volumes on server #${serverId}`);
  await spinner('Fetching', async () => {
    const rows = await client.volumes.list(serverId === undefined ? undefined : { serverId });
    if (rows.length === 0) { info('No volumes.'); return; }
    table(rows.map((v) => ({ name: v.name, owner: v.owner ? `${v.owner.kind}: ${v.owner.name}` : '—', size: v.sizeBytes })), ['name', 'owner', 'size']);
  });
}

/** `ninedeploy volumes rm <name> [--server <id>]` (0.16 T8: `--server` deletes it on that node) */
export async function volumesRemove(client: NineDeployClient, name: string, opts: { server?: string } = {}): Promise<void> {
  if (!name) return error('Usage: ninedeploy volumes rm <name> [--server <id>]');
  const serverId = opts.server === undefined ? undefined : num(opts.server, 'Usage: ninedeploy volumes rm <name> [--server <id>]');
  const where = serverId === undefined ? '' : ` on server #${serverId}`;
  const confirm = await prompt(`Type the volume name (${name}) to confirm deletion${where}`);
  if (confirm !== name) return error('Cancelled.');
  try {
    await spinner('Removing volume', () => (serverId === undefined ? client.volumes.remove(name) : client.volumes.remove(name, { serverId })));
    success(`Volume ${c.cyan(name)} removed${where}.`);
  } catch (err) { fail(err); }
}

// ── networks ───────────────────────────────────────────────────────────────

/** `ninedeploy networks list` */
export async function networksList(client: NineDeployClient, opts: { server?: string } = {}): Promise<void> {
  const serverId = opts.server === undefined ? undefined : num(opts.server, 'Usage: ninedeploy networks list [--server <id>]');
  header(serverId === undefined ? 'Docker Networks' : `Docker networks on server #${serverId}`);
  await spinner('Fetching', async () => {
    const { networks } = await client.networks.list(serverId === undefined ? undefined : { serverId });
    if (networks.length === 0) { info('No user-defined networks.'); return; }
    table(networks.map((n) => ({ name: n.name, driver: n.driver, members: n.members.join(', ') || '—' })), ['name', 'driver', 'members']);
  });
}

/** `ninedeploy networks create <name> [driver]` */
export async function networksCreate(client: NineDeployClient, name: string, driver: 'bridge' | 'overlay'): Promise<void> {
  try {
    await spinner('Creating network', () => client.networks.create({ name, driver }));
    success(`Network ${c.cyan(name)} created.`);
  } catch (err) { fail(err); }
}

/** `ninedeploy networks rm <name>` */
export async function networksRemove(client: NineDeployClient, name: string): Promise<void> {
  if (!name) return error('Usage: ninedeploy networks rm <name>');
  const confirm = await prompt(`Type the network name (${name}) to confirm deletion`);
  if (confirm !== name) return error('Cancelled.');
  try {
    await spinner('Removing network', () => client.networks.remove(name));
    success(`Network ${c.cyan(name)} removed.`);
  } catch (err) { fail(err); }
}

// ── sessions ───────────────────────────────────────────────────────────────

/** `ninedeploy sessions list` */
export async function sessionsList(client: NineDeployClient): Promise<void> {
  header('Active Sessions');
  await spinner('Fetching', async () => {
    const rows = await client.auth.sessions.list();
    if (rows.length === 0) { info('No active sessions.'); return; }
    table(rows.map((s) => ({
      id: s.id,
      current: s.current ? 'yes' : '',
      ip: s.ip ?? '—',
      lastUsed: s.lastUsedAt ?? s.createdAt,
      userAgent: (s.userAgent ?? '—').slice(0, 60),
    })), ['id', 'current', 'ip', 'lastUsed', 'userAgent']);
  });
}

/** `ninedeploy sessions revoke <id>` */
export async function sessionsRevoke(client: NineDeployClient, idStr: string): Promise<void> {
  const id = Number(idStr);
  if (!CANONICAL_ID.test(idStr) || !Number.isSafeInteger(id)) return error('Usage: ninedeploy sessions revoke <id>');
  try {
    await spinner('Revoking session', () => client.auth.sessions.revoke(id));
    success(`Session #${id} revoked.`);
  } catch (err) { fail(err); }
}

// ── backups ────────────────────────────────────────────────────────────────

/** Human label for a backup row: prefer the database name, fall back to its id. */
function backupDbLabel(b: { databaseName?: string; databaseId?: number | null }): string {
  if (b.databaseName) return b.databaseName;
  if (b.databaseId != null) return String(b.databaseId);
  return '—';
}

/** `ninedeploy backups list [databaseId]` */
export async function backupsList(client: NineDeployClient, idStr?: string): Promise<void> {
  header('Backups');
  const dbId = idStr ? num(idStr, 'Usage: ninedeploy backups list [databaseId]') : undefined;
  const fetchRows = () => (dbId === undefined ? client.backups.list() : client.backups.listForDb(dbId));
  await spinner('Fetching', async () => {
    const rows = await fetchRows();
    if (rows.length === 0) { info('No backups.'); return; }
    table(rows.map((b) => ({ id: b.id, db: backupDbLabel(b), status: b.status, size: b.sizeBytes, created: fmtTime(b.createdAt) })), ['id', 'db', 'status', 'size', 'created']);
  });
}

/** `ninedeploy backups create <databaseId>` */
export async function backupsCreate(client: NineDeployClient, idStr: string): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy backups create <databaseId>');
  try {
    const b = await spinner('Backing up', () => client.backups.backupNow(id));
    success(`Backup #${b.id} ${b.status}.`);
  } catch (err) { fail(err); }
}

/** `ninedeploy backups restore <databaseId> <backupId>` */
export async function backupsRestore(client: NineDeployClient, idStr: string, backupIdStr: string): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy backups restore <databaseId> <backupId>');
  const backupId = num(backupIdStr, 'Usage: ninedeploy backups restore <databaseId> <backupId>');
  const confirm = await prompt('Restore OVERWRITES the database. Type "yes" to continue');
  if (confirm.toLowerCase() !== 'yes') return error('Cancelled.');
  try {
    await spinner('Restoring', () => client.backups.restore(id, backupId));
    success(`Backup #${backupId} restored.`);
  } catch (err) { fail(err); }
}

/**
 * `ninedeploy backups drill <databaseId> <backupId>` — prove a
 * backup is at least restorable without overwriting the live
 * database. The drill is an engine-specific smoke check
 * (pg_restore --list, redis-check-rdb, mysqldump header parse,
 * ...) and is safe to run on production backups because it
 * never touches the live container.
 *
 * R3: `--restore-query <query> --expect <value>` (PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse, Meilisearch, RabbitMQ, Redis, Valkey, KeyDB or Dragonfly; database admin)
 * restores the backup into an isolated, networkless helper and runs the
 * query there; the panel answers at once and the CLI polls the drill until
 * its verdict (`--no-wait` returns right after admission).
 */
export async function backupsDrill(
  client: NineDeployClient,
  idStr: string,
  backupIdStr: string,
  opts: { restoreQuery?: string; expect?: string; wait?: boolean; pollMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy backups drill <databaseId> <backupId>');
  const backupId = num(backupIdStr, 'Usage: ninedeploy backups drill <databaseId> <backupId>');
  // R3: --restore-query really restores the backup into an isolated helper of
  // its own engine and compares the query's output with --expect (empty allowed).
  if ((opts.restoreQuery === undefined) !== (opts.expect === undefined)) {
    error('--restore-query and --expect go together: the drill passes only when the query prints exactly the expected value.');
    process.exitCode = 1;
    return;
  }
  const restore = opts.restoreQuery !== undefined ? { query: opts.restoreQuery, expected: opts.expect! } : undefined;
  let result: Awaited<ReturnType<NineDeployClient['databases']['drillBackup']>>;
  try {
    result = await spinner(restore ? 'Starting restore verification' : 'Drilling', () =>
      client.databases.drillBackup(id, restore ? { backupId, restore } : { backupId }));
  } catch (err) { fail(err); return; }
  if (result.status === 'running') {
    if (opts.wait === false) {
      info(`Restore verification started as drill #${result.drillId}. See it with: ninedeploy backups drills ${id}`);
      return;
    }
    // The verdict is not in the 202 answer: poll the drill until it settles.
    const pollMs = opts.pollMs ?? 3000;
    const deadline = Date.now() + (opts.timeoutMs ?? 20 * 60_000);
    try {
      result = await spinner(`Restoring backup #${backupId} into an isolated helper`, async () => {
        for (;;) {
          const drill = await client.databases.drill(id, result.drillId);
          if (drill.status !== 'running' && drill.status !== 'pending') {
            return { ok: true, drillId: drill.id, status: drill.status, durationMs: drill.durationMs, details: drill.details, error: drill.error } as typeof result;
          }
          if (Date.now() >= deadline) throw new Error(`drill #${result.drillId} is still running; see it with: ninedeploy backups drills ${id}`);
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      });
    } catch (err) { fail(err); return; }
  }
  const restoreMs = result.details?.verification === 'restore' ? result.details.restoreMs : undefined;
  if (result.status === 'passed' && typeof restoreMs === 'number') {
    // R3: the measured recovery time of the real restore, apart from setup.
    success(`Backup #${backupId} restored and matched the expected data: the restore took ${restoreMs} ms (${result.durationMs} ms with setup and cleanup).`);
  } else if (result.status === 'passed') {
    success(`Backup #${backupId} passed the drill in ${result.durationMs} ms.`);
  } else if (result.status === 'unverifiable') {
    // r356: the check could not run (docker / engine image / tool missing) —
    // not a verdict on the backup. Exit 2 keeps it apart from a real failure.
    console.log(`  ${c.yellow('!')} ${c.yellow(`Backup #${backupId} could not be verified: ${result.error ?? 'tool unavailable'}`)}`);
  } else {
    error(`Backup #${backupId} FAILED the drill: ${result.error ?? 'unknown reason'}`);
  }
  if (result.details) {
    for (const [k, v] of Object.entries(result.details)) {
      console.log(`  ${c.dim(`${k}:`)} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
  process.exitCode = result.status === 'passed' ? 0 : result.status === 'unverifiable' ? 2 : 1;
}

/**
 * `ninedeploy backups drills <databaseId>` — list the most
 * recent drill results for a database, newest first.
 */
export async function backupsDrills(client: NineDeployClient, idStr: string): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy backups drills <databaseId>');
  const rows = await client.databases.drills(id);
  if (rows.length === 0) {
    info('No drills yet.');
    return;
  }
  table(
    rows.map((r) => ({
      id: r.id,
      backup: r.backupId,
      engine: r.engine,
      status: r.status,
      durationMs: r.durationMs,
      // The server serializes startedAt as epoch milliseconds (Date.getTime());
      // scale defensively so a seconds-precision value still renders correctly.
      started: fmtTime(new Date(r.startedAt < 1e12 ? r.startedAt * 1000 : r.startedAt).toISOString()),
      error: r.error ?? '',
    })),
    ['id', 'backup', 'engine', 'status', 'durationMs', 'started', 'error'],
  );
}

// ── alerts ─────────────────────────────────────────────────────────────────

/** `ninedeploy alerts list` */
export async function alertsList(client: NineDeployClient): Promise<void> {
  header('Alert Rules');
  await spinner('Fetching', async () => {
    const rules = await client.alerts.list();
    if (rules.length === 0) { info('No alert rules.'); return; }
    table(rules.map((r) => ({
      id: r.id,
      name: r.name,
      rule: `${r.metric} ${r.operator} ${r.threshold}`,
      status: r.status,
      current: r.lastValue ?? '—',
      enabled: r.enabled ? '✓' : '',
    })), ['id', 'name', 'rule', 'status', 'current', 'enabled']);
  });
}

/** `ninedeploy alerts create <name> <metric> <operator> <threshold> [--windows n] [--service id]` */
export async function alertsCreate(client: NineDeployClient, name: string, metric: string, operator: string, thresholdStr: string, opts: { windows?: string; service?: string }): Promise<void> {
  if (!name || !metric || !operator || !thresholdStr) {
    return error('Usage: ninedeploy alerts create <name> <cpu|memory|cert-expiry|disk|server_offline> <|<> <threshold>');
  }
  const threshold = Number(thresholdStr);
  // F536: 0 is a valid threshold; only a non-number (or blank) is refused.
  if (thresholdStr.trim() === '' || !Number.isFinite(threshold)) return error('Threshold must be a number.');
  // F536: `Number('web')` is NaN, which JSON-serializes to null — the server
  // reads null as "host-wide", so a typoed scope silently watched the host.
  if (opts.service !== undefined && (!CANONICAL_ID.test(opts.service) || !Number.isSafeInteger(Number(opts.service)))) return error('--service must be a service id.');
  if (opts.windows !== undefined && (!CANONICAL_ID.test(opts.windows) || !Number.isSafeInteger(Number(opts.windows)))) return error('--windows must be a positive integer.');
  try {
    const rule = await client.alerts.create({
      name,
      metric: metric as Parameters<NineDeployClient['alerts']['create']>[0]['metric'],
      operator: operator as '>' | '<',
      threshold,
      serviceId: opts.service !== undefined ? Number(opts.service) : null,
      durationWindows: opts.windows ? Number(opts.windows) : undefined,
    });
    success(`Alert "${rule.name}" created (id: ${rule.id}).`);
  } catch (err) { fail(err); }
}

/** `ninedeploy alerts rm <id>` */
export async function alertsRemove(client: NineDeployClient, idStr: string): Promise<void> {
  const id = num(idStr, 'Usage: ninedeploy alerts rm <id>');
  try {
    await client.alerts.remove(id);
    success(`Alert #${id} removed.`);
  } catch (err) { fail(err); }
}

// ── users & activity ───────────────────────────────────────────────────────

/** `ninedeploy users list` */
export async function usersList(client: NineDeployClient): Promise<void> {
  header('Users');
  await spinner('Fetching', async () => {
    const users = await client.users.list();
    if (users.length === 0) { info('No users.'); return; }
    table(
      users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name ?? '—',
        role: u.isOperator ? 'operator' : 'member',
        workspaces: u.workspaceCount,
      })),
      ['id', 'email', 'name', 'role', 'workspaces'],
    );
  });
}

/** `ninedeploy reset-link <id|email>` — mint a one-time reset link. */
export async function usersResetLink(client: NineDeployClient, who: string): Promise<void> {
  header('Password reset link');
  try {
    const target = await spinner('Resolving user', async () => {
      const users = await client.users.list();
      const found = users.find((u) => String(u.id) === who || u.email === who);
      if (!found) throw new Error(`No user matches "${who}"`);
      return found;
    });
    const link = await withProof((proof) => (proof ? client.users.resetLink(target.id, proof) : client.users.resetLink(target.id)));
    success('One-time reset link (copy it now — shown once):');
    console.log(`  ${c.cyan(link.url)}`);
    info(`Expires ${new Date(link.expiresAt).toLocaleString()}`);
  } catch (err) { fail(err); }
}

/** `ninedeploy activity list` */
export async function activityList(client: NineDeployClient): Promise<void> {
  header('Activity');
  await spinner('Fetching', async () => {
    const { entries } = await client.activity.list();
    if (entries.length === 0) { info('No activity yet.'); return; }
    table(entries.slice(0, 30).map((a) => ({ id: a.id, action: a.action, entity: a.entity ?? '—', time: fmtTime(a.ts) })), ['id', 'action', 'entity', 'time']);
  });
}

// ── system export / import ─────────────────────────────────────────────────

/** `ninedeploy system export [file]` — downloads the full system bundle. */
export async function systemExport(file?: string): Promise<void> {
  const { chmodSync, writeFileSync } = await import('node:fs');
  const { authedFetch } = await import('../client.js');
  // r192: the export is a gzip'd tar (`application/gzip`). It used to be read
  // with `res.text()` — UTF-8 decoding replaces every invalid byte with U+FFFD —
  // and saved as `.json`, so the file was corrupt and could never be imported.
  const filename = file ?? `ninedeploy-export-${new Date().toISOString().slice(0, 10)}.tar.gz`;
  try {
    const data = await spinner('Exporting system', async () => {
      // r550: refresh-aware and base-path preserving (was a bare fetch).
      const res = await authedFetch('/v1/system/export');
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const bytes = Buffer.from(await res.arrayBuffer());
      // A proxy's page answers 200 too. Saved as the export, it would be found out on the day it is needed.
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error('Export failed: the answer is not an archive. Is there a proxy or a sign-in page before the panel?');
      return bytes;
    });
    // It holds the database and the master key: for its owner only, also when it replaces a file.
    writeFileSync(filename, data, { mode: 0o600 });
    chmodSync(filename, 0o600);
    success(`Exported to ${filename}`);
  } catch (err) { fail(err); }
}

/**
 * F538: a build log is repo-controlled text (Dockerfile RUN output, install
 * scripts), so its frames must not drive the operator's terminal. SGR colour
 * sequences (`ESC [ … m`) are kept; every other control is dropped — OSC
 * strings (OSC 52 clipboard write, window title, hyperlinks) and the other
 * ESC P/X/^/_ strings, non-SGR CSI (cursor moves / line erase that hide
 * output), stray escapes, and C0/DEL/C1 controls other than tab, LF and CR.
 */
const ESC = String.fromCharCode(27);
const TERMINAL_CONTROL = new RegExp(
  `${ESC}[\\]PX^_][\\s\\S]*?(?:${String.fromCharCode(7)}|${ESC}\\\\|$)` +
    `|${ESC}\\[[0-?]*[ -/]*[@-~]` +
    `|${ESC}[\\s\\S]?` +
    '|[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]',
  'g',
);
const SGR_ONLY = new RegExp(`^${ESC}\\[[0-9;]*m$`);
const terminalSafe = (s: string): string => s.replace(TERMINAL_CONTROL, (m) => (SGR_ONLY.test(m) ? m : ''));

/** `ninedeploy deploys watch <serviceId> <deployId>` — stream deploy logs over WebSocket. */
export async function deploysWatch(serviceIdStr: string, deployIdStr: string, timeoutMs = 30 * 60_000): Promise<void> {
  const serviceId = Number(serviceIdStr);
  const deployId = Number(deployIdStr);
  if (!CANONICAL_ID.test(serviceIdStr) || !CANONICAL_ID.test(deployIdStr) || !Number.isSafeInteger(serviceId) || !Number.isSafeInteger(deployId)) {
    return error('Usage: ninedeploy deploys watch <serviceId> <deployId>');
  }
  const { loadConfig } = await import('../config.js');
  const { apiUrl, refreshAccessToken, tokenExpiresSoon } = await import('../client.js');
  const { WebSocket } = await import('ws');
  // r550: built by concatenation so a sub-path base URL keeps its prefix
  // (`new URL('/v1/…', base)` dropped it), and the token is refreshed before
  // connecting — a WebSocket handshake never went through the client's 401
  // refresh-and-retry, so `deploys watch` failed once the 15-minute access
  // token expired.
  const url = apiUrl(`/v1/services/${serviceId}/deploys/${deployId}/logs`).replace(/^http/, 'ws');
  if (tokenExpiresSoon(loadConfig().token)) await refreshAccessToken();
  let closed = false;
  let ws: InstanceType<typeof WebSocket> | undefined;
  /** 'failed' / 'cancelled' when this deploy ended badly, else null (also when unreadable). */
  const finalStatus = async (): Promise<string | null> => {
    try {
      const { authedFetch } = await import('../client.js');
      const res = await authedFetch(`/v1/services/${serviceId}/deploys`);
      if (!res.ok) return null;
      const body = (await res.json()) as unknown;
      const all = (Array.isArray(body) ? body : ((body as { deploys?: unknown } | null)?.deploys ?? [])) as Array<{ id?: number; status?: string }>;
      const status = all.find((d) => d.id === deployId)?.status;
      return status === 'failed' || status === 'cancelled' ? status : null;
    } catch {
      return null;
    }
  };
  const connect = (retryOn401: boolean): void => {
    // L-3: the token travels as a WebSocket subprotocol, not `?token=`. A query
    // string lands in Traefik's access log (`accessLog: {}` is on by default)
    // and in any intermediate proxy's log; a subprotocol is a header.
    const socket = new WebSocket(url, [`ninedeploy.bearer.${loadConfig().token ?? ''}`]);
    ws = socket;
    let retrying = false;
    // r550: the server accepts the upgrade and then closes 1008 "unauthorized"
    // for a dead token (a proxy may instead answer the handshake with 401).
    // Refresh once and reconnect; a second rejection is final.
    // An access token that ran out while the log streamed is not a rejection: the fresh one may run out as well.
    const retryAfterRefresh = (why: string, expired = false): boolean => {
      if (!retryOn401 && !expired) return false;
      retrying = true;
      void refreshAccessToken().then((ok) => {
        if (closed) return; // Ctrl-C while refreshing
        if (ok) {
          if (expired) info('Session renewed; the log follows from its start.');
          return connect(expired);
        }
        closed = true;
        error(`Stream rejected (${why}): the session expired. Run \`ninedeploy login\` again.`);
      });
      return true;
    };
    socket.on('message', (data) => process.stdout.write(terminalSafe(String(data))));
    socket.on('close', (code?: number, reason?: Buffer) => {
      if (retrying) return;
      if (code === 1008 && String(reason ?? '') === 'unauthorized') {
        if (retryAfterRefresh('unauthorized')) return;
        closed = true;
        error('Stream rejected (unauthorized). Run `ninedeploy login` again.');
        return;
      }
      // The server closes a stream whose access token expired as it closes a revoked session.
      if (code === 1008 && String(reason ?? '') === 'session revoked' && tokenExpiresSoon(loadConfig().token) && retryAfterRefresh('session revoked', true)) return;
      // F956/F980: only a normal close (1000, the server's 'deploy finished')
      // is a clean end. A policy close (1008 'not found' for a wrong or foreign
      // deploy id, 'forbidden' for a scoped token, 'session revoked' / 'access
      // revoked' mid-stream) or an abnormal one (1006: server crash or network
      // drop, which ws reports without an 'error' event) must fail, or
      // `deploys watch && next-step` carries on as if the deploy had finished.
      // A close we started (Ctrl-C, the hard cap) or one following an already
      // reported error is not re-reported.
      if (code !== 1000 && !closed) {
        closed = true;
        const why = String(reason ?? '');
        error(code === 1008 ? `Stream rejected (${why || 'policy violation'}).` : `Log stream ended abnormally (${code ?? 'no close code'}${why ? `: ${why}` : ''}).`);
        return;
      }
      // A normal close only says the stream ended, not how the deploy did.
      // Read its final status so `deploys watch && next-step` stops after a
      // failed or cancelled deploy. If the status cannot be read the old
      // behaviour stands: the stream ended cleanly, exit 0.
      void finalStatus().then((bad) => {
        closed = true;
        if (bad) error(`Deploy #${deployId} ${bad}.`);
        else info('Log stream closed.');
      });
    });
    // `close` normally follows `error`, but `unexpected-response` (handshake
    // rejection) never reaches the close event on some ws versions — flag the
    // loop here too or it spins to the hard cap printing nothing.
    socket.on('error', (err: Error) => {
      if (retrying) return;
      closed = true;
      error(`Stream error: ${err.message}`);
    });
    socket.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 && retryAfterRefresh('401')) return;
      closed = true;
      error(`Stream rejected (${res.statusCode}).`);
    });
  };
  connect(true);
  // Exit when the server closes the stream (deploy finished) or on Ctrl-C.
  const interrupt = (): void => {
    closed = true;
    ws?.close();
    process.exitCode = 0;
  };
  process.on('SIGINT', interrupt);
  try {
    // Hard cap so a stuck stream can never hang the CLI forever.
    const deadline = Date.now() + timeoutMs;
    while (!closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    process.off('SIGINT', interrupt);
  }
  if (!closed) {
    closed = true; // F956/F980: our own close is not a server rejection
    ws?.close();
    // F997 (D8): the cap is not a finished deploy — exit 1 like every other
    // unfinished end (F956/F980), or `deploys watch && next-step` carries on.
    const waited = timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000} min` : `${Math.ceil(timeoutMs / 1000)} s`;
    error(
      `Stopped waiting after ${waited} — the deploy may still be running. ` +
        `Check \`ninedeploy deploys list ${serviceId}\` or re-attach with \`ninedeploy deploys watch ${serviceId} ${deployId}\`.`,
    );
  }
}

/** `ninedeploy system import <file>` — restores a system bundle (destructive). */
export async function systemImport(file: string): Promise<void> {
  if (!file) return error('Usage: ninedeploy system import <file>');
  const { readFileSync } = await import('node:fs');
  const { authedFetch } = await import('../client.js');
  const confirm = await prompt('Import OVERWRITES the current system state. Type "yes" to continue');
  if (confirm.toLowerCase() !== 'yes') return error('Cancelled.');
  try {
    // r192: the server reads the raw archive (`application/octet-stream`),
    // as the web panel sends it. A multipart form was refused (415) or, at
    // best, restored from the multipart envelope instead of the archive.
    // r550: refresh-aware and base-path preserving (was a bare fetch).
    const res = await spinner('Importing system', () =>
      authedFetch('/v1/system/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: readFileSync(file),
      }),
    );
    if (!res.ok) throw new Error(`Import failed (${res.status})`);
    success('System imported.');
  } catch (err) { fail(err); }
}
