import { z, type ZodType } from '@oxog/vld';
import { eq } from 'drizzle-orm';
import { settings, type DB } from '@ninedeploy/db';
import {
  AI_PROVIDERS,
  autoPruneConfig,
  gitopsConfigInput,
  imageScanPolicy,
  mcpHttpPolicy,
  usageCostsInput,
} from '@ninedeploy/schemas';
import { createLogger } from './log.js';
import { panelAccessConfig } from './panelAccess.js';

const log = createLogger('ninedeploy:settings');

/**
 * N20: the declared shapes of the settings table's singleton keys — one row
 * per key, whole-instance (a key with an entity id in it belongs to
 * `lib/ownedSettings.ts` instead). Each key declares what it stores, whether
 * the row is a secret, and the shape the row keeps. The declaration is the
 * inventory: `test/singletonSettings.test.ts` scans the source and refuses an
 * undeclared key, so a new one is added here, with its shape, first.
 *
 * A secret row holds an encrypted value (or the enrolment token): the same
 * rule the owned settings keep — a secret is never exported or cloned, and a
 * new one is made on the target instead. Reading goes through
 * `readSingletonSetting`: a row that does not match its shape reads as unset
 * and is logged once per key, so a legacy row written before a shape changed
 * degrades to the reader's own default instead of throwing.
 */

export interface SingletonSetting<T = unknown> {
  /** What the key stores, one clause — the same wording the inventory document uses. */
  title: string;
  /** An encrypted value (or the enrolment token): never exported or cloned. */
  secret: boolean;
  /** The stored shape. */
  schema: ZodType<T>;
}

/** The AES ciphertext rows hold: `encrypt()` output, read back as text. */
const encrypted = z.string().min(1);

/** An IPv4/IPv6 address or a CIDR range, as the settings route stores it (the text is trusted here). */
const domainText = z.string();

const storedFreeze = z.object({
  id: z.string(),
  scope: z.enum(['instance', 'workspace', 'project', 'environment']),
  targetId: z.number().int().nullable(),
  reason: z.string(),
  until: z.string().nullable(),
  createdAt: z.string(),
  createdByUserId: z.number().int().nullable(),
});

const gitopsDriftItem = z.object({
  kind: z.enum(['project', 'service', 'domain', 'grant', 'database', 'attachment', 'volume', 'secret']),
  key: z.string(),
  change: z.enum(['missing', 'extra', 'changed']),
  fields: z.array(z.object({ field: z.string(), desired: z.unknown(), actual: z.unknown() })).optional(),
});

const panelBackupRunState = z.object({
  status: z.enum(['running', 'completed', 'failed']),
  trigger: z.enum(['schedule', 'manual']),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  key: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  error: z.string().nullable(),
  warning: z.string().nullable(),
});

/**
 * A per-field-tolerant copy of an object schema: a field of the wrong type
 * reads as absent while its siblings keep their values — the contract of the
 * two readers that map each field over its own default (the panel backup
 * config and the auto-prune config), where a legacy partial row must keep its
 * stored fields instead of losing all of them.
 */
const perField = (full: z.ZodObject) =>
  z.object(
    Object.fromEntries(
      Object.entries(full.shape).map(([name, field]) => [name, (field as z.ZodType).optional().catch(undefined)]),
    ),
  );

const panelBackupConfig = z.object({
  enabled: z.boolean(),
  cron: z.string(),
  destinationId: z.number().int().nullable(),
  retain: z.number().int(),
});

export const SINGLETON_SETTINGS = {
  // ── ACME and the panel's own routing ─────────────────────────────────────
  acme_email: { title: 'The ACME account email the certificate requests use', secret: false, schema: z.string() },
  panel_domain: { title: 'The domain the panel itself is served from', secret: false, schema: domainText },
  panel_access: { title: 'The IP allowlist in front of the panel (enabled, CIDRs, includeTokens)', secret: false, schema: panelAccessConfig },
  // ── URLs the panel advertises ────────────────────────────────────────────
  auto_url_mode: { title: 'What a service without a domain advertises: a domain, an sslip address, or nothing', secret: false, schema: z.enum(['off', 'domain', 'sslip']) },
  auto_url_domain: { title: 'The suffix an auto URL domain is built from', secret: false, schema: domainText },
  auto_url_ip: { title: 'The address an auto URL IP points at', secret: false, schema: domainText },
  wildcard_domain: { title: 'The wildcard domain template a service domain may claim', secret: false, schema: domainText },
  // ── DNS (the panel's own resolver, and the record presets) ───────────────
  dns_provider: { title: 'The DNS provider the panel writes zones with', secret: false, schema: z.string() },
  dns_token_encrypted: { title: 'The DNS provider token, encrypted', secret: true, schema: encrypted },
  dns_records_provider: { title: 'The provider the shared record presets are managed with', secret: false, schema: z.string() },
  dns_records_token_encrypted: { title: 'The record-preset provider token, encrypted', secret: true, schema: encrypted },
  dns_records_credentials_encrypted: { title: 'The record-preset provider credentials, encrypted', secret: true, schema: encrypted },
  dns_records_content: { title: 'The content the record presets point at', secret: false, schema: z.string() },
  dns_records_account_id: { title: 'The account id the record presets are written under', secret: false, schema: z.string() },
  // ── Other providers the panel holds credentials for ──────────────────────
  namecheap_api_user: { title: 'The Namecheap API user', secret: false, schema: z.string() },
  namecheap_api_key_encrypted: { title: 'The Namecheap API key, encrypted', secret: true, schema: encrypted },
  namecheap_client_ip: { title: 'The client IP the Namecheap API allowlists', secret: false, schema: domainText },
  vault_provider: { title: 'The vault provider secrets are read from', secret: false, schema: z.string() },
  vault_token_encrypted: { title: 'The vault token, encrypted', secret: true, schema: encrypted },
  vault_project_id: { title: 'The vault project the secrets live in', secret: false, schema: z.string() },
  vault_environment: { title: 'The vault environment the secrets live in', secret: false, schema: z.string() },
  vault_allowlist: {
    title: 'The services allowed to ask the vault, by workspace and service ids',
    secret: false,
    schema: z.object({ workspaceIds: z.array(z.number().int()), serviceIds: z.array(z.number().int()) }),
  },
  digitalocean_token_encrypted: { title: 'The DigitalOcean API token, encrypted', secret: true, schema: encrypted },
  hetzner_cloud_token_encrypted: { title: 'The Hetzner Cloud API token, encrypted', secret: true, schema: encrypted },
  vultr_token_encrypted: { title: 'The Vultr API token, encrypted', secret: true, schema: encrypted },
  // ── Registration, sign-in and accounts ───────────────────────────────────
  allow_registration: { title: 'Whether a visitor may open an account', secret: false, schema: z.boolean() },
  'studio.cookie_epoch': { title: 'Bumped to sign every studio session out at once', secret: false, schema: z.number() },
  onboarding_dismissed: { title: 'The onboarding was dismissed', secret: false, schema: z.boolean() },
  agent_enrolment_token: { title: 'The secret a node presents to enrol', secret: true, schema: encrypted },
  // ── Housekeeping and pruning ─────────────────────────────────────────────
  autoprune_config: { title: 'The auto-prune switches and thresholds', secret: false, schema: perField(autoPruneConfig) },
  autoprune_last_at: { title: 'When auto-prune ran last (ISO text)', secret: false, schema: z.string() },
  autoprune_last_freed: { title: 'What auto-prune freed last, in bytes (text)', secret: false, schema: z.string() },
  // ── Deploy gating ────────────────────────────────────────────────────────
  deploy_freezes: { title: 'The deploy freezes in force', secret: false, schema: z.array(storedFreeze) },
  domain_policy: {
    title: 'The domain policy: own-zone domains per service, creates per hour, pending expiry days',
    secret: false,
    schema: z.object({
      maxOwnZoneDomainsPerService: z.number(),
      maxDomainCreatesPerHour: z.number(),
      pendingExpiryDays: z.number(),
    }),
  },
  image_scan_policy: { title: 'The image scan schedule and its deploy gate', secret: false, schema: imageScanPolicy },
  image_transfer_retention_days: { title: 'How many days a finished image transfer is kept', secret: false, schema: z.number().int() },
  traffic_analytics_enabled: { title: 'Whether Traefik access logs are collected', secret: false, schema: z.boolean() },
  traffic_retention_days: { title: 'How many days of traffic samples are kept', secret: false, schema: z.number().int() },
  traffic_log_cursor: { title: 'Where the traffic reader stopped in the access log (dev, ino, offset)', secret: false, schema: z.object({ dev: z.string(), ino: z.string(), offset: z.number().min(0) }) },
  usage_costs: { title: 'The instance costs the usage report prices with', secret: false, schema: usageCostsInput },
  // ── Proxy and terminals ──────────────────────────────────────────────────
  traefik_custom_config_encrypted: { title: 'The Traefik custom dynamic configuration, encrypted', secret: true, schema: encrypted },
  traefik_custom_config_last_good_encrypted: { title: 'The last Traefik custom configuration that loaded, encrypted', secret: true, schema: encrypted },
  traefik_custom_config_status: { title: 'What the last Traefik custom configuration did (applied, or the error)', secret: false, schema: z.string() },
  traefik_http3_udp: { title: 'Whether Traefik serves HTTP/3 over UDP', secret: false, schema: z.boolean() },
  node_shared_certificates: { title: 'Certificate names the nodes share with the panel host', secret: false, schema: z.string() },
  templates_source: { title: 'Where the Hub fetches its template catalogue from', secret: false, schema: z.string() },
  update_channel: { title: 'Which channel the updater watches (stable, or the default release channel)', secret: false, schema: z.string() },
  // ── Swarm ────────────────────────────────────────────────────────────────
  swarm_enabled: { title: 'Whether the panel host runs as a Swarm manager', secret: false, schema: z.boolean() },
  swarm_advertise_addr: { title: 'The address Swarm advertises to workers', secret: false, schema: domainText },
  // ── Panel backup ─────────────────────────────────────────────────────────
  panel_backup: { title: 'The panel backup schedule (enabled, cron, destination, retain)', secret: false, schema: perField(panelBackupConfig) },
  panel_backup_passphrase_encrypted: { title: 'The panel backup passphrase, encrypted', secret: true, schema: encrypted },
  panel_backup_state: { title: 'How the last panel backup run went', secret: false, schema: z.object({ lastRun: panelBackupRunState.nullable(), lastSuccessAt: z.string().nullable() }) },
  // ── Registry webhook hosts and AI diagnosis ──────────────────────────────
  registry_source_hosts: { title: 'Per registry id, the image hosts a webhook may redeploy', secret: false, schema: z.record(z.string().regex(/^\d+$/), z.array(z.string())) },
  git_source_token_hosts: { title: 'Per Git source id, the hosts its token may be sent to besides its own', secret: false, schema: z.record(z.string().regex(/^\d+$/), z.array(z.string())) },
  ai_diagnosis_config: {
    title: 'The AI diagnosis provider, base URL, model and its alert switch',
    secret: false,
    schema: z.object({
      provider: z.enum(AI_PROVIDERS).optional(),
      baseUrl: z.string().optional(),
      model: z.string().optional(),
      alertInvestigation: z.boolean().optional(),
    }),
  },
  ai_diagnosis_key_encrypted: { title: 'The AI diagnosis key, encrypted', secret: true, schema: encrypted },
  // ── Instance GitOps ──────────────────────────────────────────────────────
  instance_gitops: { title: 'Where the instance file is read from and how often', secret: false, schema: gitopsConfigInput },
  instance_gitops_check: { title: 'How the last instance GitOps check went', secret: false, schema: z.object({ at: z.string(), commit: z.string().nullable(), error: z.string().nullable(), drift: z.array(gitopsDriftItem) }) },
  // ── Workspace quotas (N17) ───────────────────────────────────────────────
  workspace_default_limits: {
    title: 'The limits every workspace made afterwards starts with, and requireWorkspace',
    secret: false,
    schema: z.object({
      maxServices: z.number(),
      maxDatabases: z.number(),
      maxConcurrentDeploys: z.number(),
      maxCpuMilli: z.number(),
      maxMemoryMb: z.number(),
      maxBackupStorageMb: z.number(),
      maxVolumeStorageMb: z.number(),
      requireWorkspace: z.boolean(),
    }),
  },
  // ── One-shot migration markers (read once, written once) ─────────────────
  mcp_http: { title: 'The MCP HTTP entry policy', secret: false, schema: mcpHttpPolicy },
  ownership_backfill_r710: { title: 'When the r710 ownership backfill ran (ISO text)', secret: false, schema: z.string() },
  ownership_repair_deactivated_owner_r976: { title: 'When the r976 deactivated-owner repair ran (ISO text)', secret: false, schema: z.string() },
} satisfies Record<string, SingletonSetting>;

export type SingletonKey = keyof typeof SINGLETON_SETTINGS;

export type SingletonValue<K extends SingletonKey> = (typeof SINGLETON_SETTINGS)[K]['schema'] extends ZodType<infer T> ? T : never;

const warned = new Set<string>();

/** Cleared by the tests, so two cases can exercise the same warning. */
export function resetSingletonWarningsForTests(): void {
  warned.clear();
}

/**
 * Read a singleton row through its declared shape. A missing row, or one that
 * does not match, is `null` — the reader's own default takes over — and a
 * mismatch is logged once per key. Throws for a key the registry does not
 * declare (a programming error, not data): the guard test keeps that from
 * happening, and the declaration is where a new key is born.
 */
export async function readSingletonSetting<K extends SingletonKey>(db: Pick<DB, 'query'>, key: K): Promise<SingletonValue<K> | null> {
  // The registry entry's own schema, keyed: the generic only names its output for the caller.
  const schema = SINGLETON_SETTINGS[key].schema as unknown as ZodType<SingletonValue<K>, unknown>;
  // The stored column is ambiguous for scalars: the driver returns objects
  // parsed but scalars as text, so a JSON-written number arrives as `'42'`
  // and a plain-text row written by `setSettingString` as `'1010'` — the same
  // bytes with two meanings. The schema is what disambiguates them: the
  // decoded form is tried first, and the stored text is tried as itself.
  const row = await db.query.settings.findFirst({ where: eq(settings.key, key) });
  const stored = row?.value;
  if (stored === null || stored === undefined) return null;
  const candidates: unknown[] = typeof stored === 'object' ? [stored] : [stored];
  if (typeof stored === 'string') {
    try {
      candidates.unshift(JSON.parse(stored));
    } catch {
      /* plain text — the stored form is the only candidate */
    }
  }
  let firstError: string | null = null;
  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    firstError = parsed.error.issues[0]?.message ?? 'invalid';
  }
  if (!warned.has(key)) {
    warned.add(key);
    log.warn(`settings row ${key} does not match its declared shape; it reads as unset (${firstError ?? 'invalid'})`);
  }
  return null;
}
