/**
 * Retention guard (0.15, DESIGN §5): every table added from 0.15 on must be
 * either swept by a named housekeeping step or declared bounded configuration.
 *
 * Retention here is per table and hand-maintained (`plugins/housekeeping.ts`),
 * and nothing failed when a new event table shipped without a sweep — the
 * "unbounded tables" defect class. This reads the table list from the real
 * migration chain, diffs it against the frozen v0.14.0 list, and requires an
 * entry in `RETENTION` for every table outside it:
 *   - `swept: <step>` — the step must exist in housekeeping.ts;
 *   - `config: <reason>` — bounded by something other than time.
 *
 * Tables that predate 0.15 are out of scope (extending this to them is
 * deferred, DESIGN §9).
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '@ninedeploy/db';

type Retention = { swept: string } | { config: string };

/** Every table added from 0.15 on, and how it stays bounded. */
const RETENTION: Record<string, Retention> = {
  node_proxy_write_heads: { config: 'one revision per historical node ID, retained after node deletion to prevent reusing agent fences; never age-evicted' },
  node_autoscale_transitions: { config: 'one unresolved scale decision per service, retained for reconciliation and cascading only with service deletion; never age-evicted' },
  node_sleep_transitions: { config: 'one journal per service (service_id primary key), replaced only after settlement or supersession and cascading with service deletion; never age-evict fallback routing or recovery authority' },
  node_wake_maintenance: { config: 'one maintenance barrier per historical node ID; unresolved remote effects remain fenced after worker expiry or node deletion, and a later settled cycle replaces the same row; never age-evicted' },
  deployment_runtime_owners: { config: 'one immutable authority per deployment; cascades only with deployment history or service deletion, never independently age-evicted because that could let an old attempt reserve authority again' },
  service_runtime_owners: { config: 'one monotonic authority per service, cascading only with service deletion; never expire with command history because that would reuse agent revisions' },
  node_lifecycle_intents: { swept: 'node-lifecycle-history' },
  swarm_transitions: { config: 'one unresolved transition per service; encrypted spec and recovery lease retained until confirmed settlement, cascading with service deletion; never age-evicted' },
  primary_transitions: { config: 'one unresolved transition per service; deleted after confirmed cleanup and cascading with service/node; pending safety records are never age-evicted' },
  fanout_transitions: { config: 'at most one unresolved transition per service/node (unique service_id,server_id); deleted after confirmed cleanup and cascading with service/node; pending safety records are never age-evicted' },
  metric_rollups: { swept: 'resource-metric-history' },
  log_drain_cursors: { swept: 'log-drain-cursors' },
  node_serving_traffic_receipts: { swept: 'serving-traffic-receipts' },
  log_drain_batches: { config: 'encrypted payload capped per drain (1–256 MiB and 10000 batches); retained until acknowledgement or explicit operator discard, cascading with drain/service' },
  deployment_release_records: { config: 'one immutable record per deployment (unique deployment_id); cascades when deployment history is pruned or deleted' },
  node_autoscale_capacity: { config: 'one immutable capacity receipt per deployment; cascades with deployment or service deletion' },
  node_deployment_preparations: { config: 'one unresolved preparation per deployment; retained until safe recovery or handoff, protected from history pruning and cascading with service deletion' },
  // 0.15 (migration 0071)
  terminal_sessions: { swept: 'terminal-sessions' },
  traffic_rollups: { swept: 'traffic-rollups' },
  access_grants: { config: 'bounded by users × projects/environments; rows cascade with their user, workspace, project and environment' },
  // multi-node (migration 0072)
  image_transfers: { swept: 'image-transfers' },
  deployment_stages: { config: 'one finished pipeline stage per deployment, cascading only with deployment history; never independently age-evicted because a stage span is the deploy trace\'s child' },
  // 0.16.1 (migration 0078)
  host_ips: { config: "bounded by the panel host's addresses: one row per address an operator annotated (unique ip)" },
  // 0.16.3 (migration 0081)
  // 0.16.3 (migration 0082)
  service_files: { config: 'bounded by services: at most 20 files per service (MAX_SERVICE_FILES), cascading with the service' },
  // 0.16.8 (migration 0086)
  uptime_checks: { swept: 'uptime' },
  error_events: { swept: 'error-events' },
  error_issues: { swept: 'error-events' },
  // N15: the maps of a release whose last event is past the event retention.
  service_source_maps: { swept: 'source-maps' },
  uptime_daily: { swept: 'uptime' },
  uptime_monitors: { config: 'operator configuration: one row per monitor an operator created; checks and rollups cascade with it' },
  status_pages: { config: 'operator configuration: one row per status page an operator created (unique slug)' },
  user_recovery_codes: { config: 'bounded by users: one set of ten per account, replaced on regenerate, deleted with 2FA and cascading with the user' },
  // R5 (migration 0117)
  ci_jobs: { swept: 'ci-jobs' },
  ci_attempts: { swept: 'ci-jobs' },
  ci_runners: { config: 'operator configuration: one row per runner an operator enrolled; a revoked runner stays listed for its attempts' },
  // R3 (migration 0123)
  pitr_recoveries: { swept: 'pitr-recoveries' },
  // A1 (migration 0124)
  database_upgrades: { config: "swept by the import plugin (plugins/databaseImports.ts step 'upgrade-retention'): failed and finalized rows go after 180 days; completed and rolled-back ones still hold a volume and stay until finalized; cascades with the database" },
  // N12 (migration 0130)
  database_standbys: { config: "swept by the import plugin (plugins/databaseImports.ts step 'standby-retention'): failed, finalized and removed rows go after 180 days; a promoted row names the previous volume until it is finalized; cascades with the database" },
  volume_imports: { config: "swept by the import plugin (plugins/databaseImports.ts step 'volume-retention'): finished rows go after 90 days, idle uploads expire after 24h; cascades with the service" },
  // N07 (migration 0127): the replay window. A row is taken over when its time has passed (lib/replayWindow.ts), and swept after it.
  replay_window: { swept: 'replay-window' },
};

/** The tables of v0.14.0 (migrations through 0070), frozen. */
const FROZEN_014_TABLES = [
  'alert_rules', 'alert_state', 'api_tokens', 'audit_log', 'backup_destinations', 'backup_drills', 'backups',
  'build_configs', 'cache_registry_blobs', 'config_entries', 'database_attachments', 'database_backup_policies',
  'database_imports', 'database_public_access', 'databases', 'deployments', 'domain_transfers', 'domains',
  'email_template_overrides', 'env_vars', 'environments', 'github_app_installations', 'github_apps',
  'github_pr_comments', 'installed_plugins', 'job_runs', 'labels', 'log_drains', 'metrics', 'notification_channels',
  'notification_log', 'oauth_identities', 'oidc_providers', 'password_reset_tokens', 'preview_env_vars', 'projects',
  'repo_insights', 'scheduled_jobs', 'scim_tokens', 'secret_providers', 'servers', 'service_github_links',
  'service_labels', 'service_notification_channels', 'service_projects', 'service_targets',
  'service_volume_attachments', 'service_workspaces', 'services', 'sessions', 'settings', 'sources', 'sso_providers',
  'swarm_stacks', 'tls_certificates', 'tunnels', 'users', 'webauthn_credentials', 'webhooks', 'workspace_invitations',
  'workspace_members', 'workspaces',
] as const;

const LAST_014_TAG = '0070_network_data_access';
const migrationsFolder = fileURLToPath(new URL('../../../packages/db/src/migrations', import.meta.url));
const scratch = mkdtempSync(path.join(os.tmpdir(), 'nd-retention-'));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The migrations folder with its journal cut after `tag` (inclusive), or whole. */
function folderThrough(tag?: string): string {
  if (!tag) return migrationsFolder;
  const dir = path.join(scratch, `m-${Math.random().toString(36).slice(2)}`);
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = path.join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  expect(at).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, at + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

async function tablesAfter(tag?: string): Promise<string[]> {
  const { db, client } = createDb({ url: ':memory:' });
  await migrate(db, { migrationsFolder: folderThrough(tag) });
  const rows = await client!.execute(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name`,
  );
  client!.close();
  return rows.rows.map((r) => String(r['name']));
}

/** Tables outside the frozen 0.14 list that have no RETENTION entry. */
function uncoveredTables(tables: string[], retention: Record<string, Retention>): string[] {
  const frozen = new Set<string>(FROZEN_014_TABLES);
  return tables.filter((t) => !frozen.has(t) && !(t in retention));
}

const housekeepingSteps = (): Set<string> => {
  const src = readFileSync(new URL('../src/plugins/housekeeping.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  return new Set([...src.matchAll(/\bstep\('([a-z0-9-]+)'/g)].map((m) => m[1]!));
};

describe('retention coverage for tables added from 0.15 on', () => {
  it('the frozen list is exactly what migrations through 0070 create', async () => {
    expect(await tablesAfter(LAST_014_TAG)).toEqual([...FROZEN_014_TABLES].sort());
  });

  it('every table outside the frozen 0.14 list has a RETENTION entry', async () => {
    expect(uncoveredTables(await tablesAfter(), RETENTION), 'add a housekeeping step, or a `config:` reason').toEqual([]);
  });

  it('every RETENTION entry names a table the migrations create (no stale entries)', async () => {
    const tables = new Set(await tablesAfter());
    expect(Object.keys(RETENTION).filter((t) => !tables.has(t))).toEqual([]);
    expect(Object.keys(RETENTION).filter((t) => (FROZEN_014_TABLES as readonly string[]).includes(t))).toEqual([]);
  });

  it('every `swept:` step is a real housekeeping step', () => {
    const steps = housekeepingSteps();
    // Non-vacuous: the scan finds the long-standing steps too.
    expect(steps.has('audit-log')).toBe(true);
    for (const [table, rule] of Object.entries(RETENTION)) {
      if ('swept' in rule) expect(steps.has(rule.swept), `${table} → step('${rule.swept}')`).toBe(true);
      else expect(rule.config.length, table).toBeGreaterThan(10);
    }
  });

  it('flags a new table with no entry (keeps the check non-vacuous)', () => {
    expect(uncoveredTables(['users', 'terminal_sessions', 'shiny_events'], RETENTION)).toEqual(['shiny_events']);
  });
});
