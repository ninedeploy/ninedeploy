# The singleton settings keys

Every whole-instance value the panel keeps in its `settings` table is declared
in one registry: [`lib/singletonSettings.ts`](../apps/server/src/lib/singletonSettings.ts)
(N20). A key that belongs to an entity instead — `restart_limit:<service id>`,
`forward_auth:<domain id>` — is not a singleton; those are declared, with their
own shapes and their owner, in [`lib/ownedSettings.ts`](../apps/server/src/lib/ownedSettings.ts).
A row that does not match its declared shape reads as unset, and the reader's
own default takes over; the mismatch is logged once per key, so a legacy row
written before a shape changed degrades instead of throwing.

Reading goes through `readSingletonSetting(db, key)`, which parses the row with
the key's own schema. The declarations are guarded twice by
`test/singletonSettings.test.ts`: every singleton key the source touches must
be declared (the scan resolves `KEY`-name constants through their imports), and
every declaration must still be used — the registry cannot drift from reality
in either direction.

A **secret** row holds an encrypted value (or the node enrolment token). The
same rule the owned settings keep applies: a secret is never exported or
cloned; a fresh one is made on the target.

The key rows below are generated from the registry
(`apps/server/scripts/genSettingsKeysDoc.mts`) — edit the registry, not this
table.

<!-- generated: keys -->
| Key | What it stores | Secret |
|---|---|---|
| `acme_email` | The ACME account email the certificate requests use | no |
| `panel_domain` | The domain the panel itself is served from | no |
| `panel_access` | The IP allowlist in front of the panel (enabled, CIDRs, includeTokens) | no |
| `auto_url_mode` | What a service without a domain advertises: a domain, an sslip address, or nothing | no |
| `auto_url_domain` | The suffix an auto URL domain is built from | no |
| `auto_url_ip` | The address an auto URL IP points at | no |
| `wildcard_domain` | The wildcard domain template a service domain may claim | no |
| `dns_provider` | The DNS provider the panel writes zones with | no |
| `dns_token_encrypted` | The DNS provider token, encrypted | yes |
| `dns_records_provider` | The provider the shared record presets are managed with | no |
| `dns_records_token_encrypted` | The record-preset provider token, encrypted | yes |
| `dns_records_credentials_encrypted` | The record-preset provider credentials, encrypted | yes |
| `dns_records_content` | The content the record presets point at | no |
| `dns_records_account_id` | The account id the record presets are written under | no |
| `namecheap_api_user` | The Namecheap API user | no |
| `namecheap_api_key_encrypted` | The Namecheap API key, encrypted | yes |
| `namecheap_client_ip` | The client IP the Namecheap API allowlists | no |
| `vault_provider` | The vault provider secrets are read from | no |
| `vault_token_encrypted` | The vault token, encrypted | yes |
| `vault_project_id` | The vault project the secrets live in | no |
| `vault_environment` | The vault environment the secrets live in | no |
| `vault_allowlist` | The services allowed to ask the vault, by workspace and service ids | no |
| `digitalocean_token_encrypted` | The DigitalOcean API token, encrypted | yes |
| `hetzner_cloud_token_encrypted` | The Hetzner Cloud API token, encrypted | yes |
| `vultr_token_encrypted` | The Vultr API token, encrypted | yes |
| `allow_registration` | Whether a visitor may open an account | no |
| `studio.cookie_epoch` | Bumped to sign every studio session out at once | no |
| `onboarding_dismissed` | The onboarding was dismissed | no |
| `agent_enrolment_token` | The secret a node presents to enrol | yes |
| `autoprune_config` | The auto-prune switches and thresholds | no |
| `autoprune_last_at` | When auto-prune ran last (ISO text) | no |
| `autoprune_last_freed` | What auto-prune freed last, in bytes (text) | no |
| `deploy_freezes` | The deploy freezes in force | no |
| `domain_policy` | The domain policy: own-zone domains per service, creates per hour, pending expiry days | no |
| `image_scan_policy` | The image scan schedule and its deploy gate | no |
| `image_transfer_retention_days` | How many days a finished image transfer is kept | no |
| `traffic_analytics_enabled` | Whether Traefik access logs are collected | no |
| `traffic_retention_days` | How many days of traffic samples are kept | no |
| `traffic_log_cursor` | Where the traffic reader stopped in the access log | no |
| `usage_costs` | The instance costs the usage report prices with | no |
| `traefik_custom_config_encrypted` | The Traefik custom dynamic configuration, encrypted | yes |
| `traefik_custom_config_last_good_encrypted` | The last Traefik custom configuration that loaded, encrypted | yes |
| `traefik_custom_config_status` | What the last Traefik custom configuration did (applied, or the error) | no |
| `traefik_http3_udp` | Whether Traefik serves HTTP/3 over UDP | no |
| `node_shared_certificates` | Certificate names the nodes share with the panel host | no |
| `templates_source` | Where the Hub fetches its template catalogue from | no |
| `update_channel` | Which channel the updater watches (stable, or the default release channel) | no |
| `swarm_enabled` | Whether the panel host runs as a Swarm manager | no |
| `swarm_advertise_addr` | The address Swarm advertises to workers | no |
| `panel_backup` | The panel backup schedule (enabled, cron, destination, retain) | no |
| `panel_backup_passphrase_encrypted` | The panel backup passphrase, encrypted | yes |
| `panel_backup_state` | How the last panel backup run went | no |
| `registry_source_hosts` | Per registry id, the image hosts a webhook may redeploy | no |
| `git_source_token_hosts` | Per Git source id, the hosts its token may be sent to besides its own | no |
| `ai_diagnosis_config` | The AI diagnosis provider, base URL, model and its alert switch | no |
| `ai_diagnosis_key_encrypted` | The AI diagnosis key, encrypted | yes |
| `instance_gitops` | Where the instance file is read from and how often | no |
| `instance_gitops_check` | How the last instance GitOps check went | no |
| `workspace_default_limits` | The limits every workspace made afterwards starts with, and requireWorkspace | no |
| `mcp_http` | The MCP HTTP entry policy | no |
| `ownership_backfill_r710` | That the r710 ownership backfill ran | no |
| `ownership_repair_deactivated_owner_r976` | That the r976 deactivated-owner repair ran | no |

<!-- /generated: keys -->

## Keys with prefixes, and keys in other tables

Two families live beside the singletons and are deliberately not in the
registry:

- **Owned prefixes** (per entity): every key like `restart_limit:42` or
  `sticky_session:7:enabled` belongs to the row the id names. Their shapes and
  their export policy are in `lib/ownedSettingSchemas.ts`, and a service's or
  domain's rows travel with it (S3).
- **`config_entries`**: the per-module kernel configuration (for example
  `observability.settings`) is its own table with its own readers, not the
  `settings` table.

## History

Declared on December 21, 2026 (N20, unreleased): the registry, the safe read,
and the two guard tests. Before it, `getSettingJson<T>` cast without
validating, and each singleton key was documented nowhere but its call site.
